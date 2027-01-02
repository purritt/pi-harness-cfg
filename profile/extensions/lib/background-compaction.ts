import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  getPackageDir, SettingsManager, type AgentBeforeSettleEvent, type CompactionResult,
  type ExtensionAPI, type ExtensionContext, type SessionBeforeCompactEvent, type SessionEntry, type TurnEndEvent,
} from '@earendil-works/pi-coding-agent';

const START_FRACTION = 0.70;
const STATUS = 'background-compaction';
type Preparation = SessionBeforeCompactEvent['preparation'];
type Summarize = (event: SessionBeforeCompactEvent, ctx: ExtensionContext) => Promise<CompactionResult>;
type Job = {
  controller: AbortController;
  session: string;
  provider: string;
  model: string;
  settings: Preparation['settings'];
  prefix: string[];
  done: Promise<CompactionResult | undefined>;
  ready?: CompactionResult;
};

function supported(ctx: ExtensionContext) {
  return ctx.model && (ctx.model.provider === 'openai-codex' || ctx.model.reasoning);
}

// Pi 1.12 exposes compact() but not its projection-aware preparation at the package root.
// Load lazily: an incompatible installation must still be able to compact normally.
async function prepare(entries: SessionEntry[], settings: Preparation['settings']): Promise<Preparation | undefined> {
  const path = join(getPackageDir(), 'dist/core/compaction/compaction.js');
  const { prepareCompaction } = await import(pathToFileURL(path).href);
  return prepareCompaction(entries, settings);
}

function report(ctx: ExtensionContext, text: string) {
  if (ctx.hasUI) ctx.ui.notify(text, 'error');
  else console.error(text);
}

export function registerCompaction(pi: ExtensionAPI, summarize: Summarize) {
  let active: Job | undefined;
  let failed = false;
  let handoff = false;
  const settingsFor = (ctx: ExtensionContext) => SettingsManager.inMemory(pi.getSettings()).getCompactionSettings(ctx.model);

  // Entries are immutable. Only ordinary appends preserve the snapshot and cut point.
  function valid(job: Job, ctx: ExtensionContext, branch: SessionEntry[]) {
    const settings = settingsFor(ctx);
    return !job.controller.signal.aborted && job.session === ctx.sessionManager.getSessionId() &&
      job.provider === ctx.model?.provider && job.model === ctx.model.id && settings.enabled &&
      job.settings.reserveTokens === settings.reserveTokens && job.settings.keepRecentTokens === settings.keepRecentTokens &&
      job.prefix.every((id, i) => branch[i]?.id === id) &&
      !branch.slice(job.prefix.length).some(e => e.type === 'compaction' || e.type === 'context_edit');
  }

  function discard(ctx: ExtensionContext) {
    const job = active;
    if (!job) return;
    active = undefined;
    job.controller.abort();
    if (ctx.hasUI) ctx.ui.setStatus(STATUS, undefined);
    if (job.ready?.usage && job.session === ctx.sessionManager.getSessionId()) {
      pi.appendUsage({ kind: 'compaction', provider: job.provider, model: job.model,
        usage: job.ready.usage, note: 'Unused background summary' });
    }
  }

  function reset(_event: unknown, ctx: ExtensionContext) {
    failed = false;
    discard(ctx);
  }
  pi.on('session_shutdown', reset);
  pi.on('session_tree', reset);
  pi.on('model_select', reset);
  pi.on('session_compact', reset);
  // Boundary drafts bypass session_before_compact, including the idle handoff veto.
  pi.on('before_agent_start', (event, ctx) => {
    handoff = event.messageType === 'user' && event.prompt.includes('[automatic-idle-handoff]');
    if (handoff) discard(ctx);
  });
  pi.on('agent_settled', (event, ctx) => {
    handoff = false;
    if (event.aborted) discard(ctx);
  });

  function launch(ctx: ExtensionContext, branch: SessionEntry[], settings: Preparation['settings']) {
    const controller = new AbortController();
    const started = Date.now();
    const ui = ctx.hasUI ? ctx.ui : undefined;
    const done = prepare(branch, settings).then(async preparation => {
      if (!preparation || !branch.some(e => e.id === preparation.firstKeptEntryId)) return;
      controller.signal.throwIfAborted();
      const result = await summarize({
        type: 'session_before_compact', reason: 'threshold', willRetry: false,
        preparation, branchEntries: branch, signal: controller.signal,
      }, ctx);
      if (result.firstKeptEntryId !== preparation.firstKeptEntryId) return;
      result.details = { ...result.details as object, background: { startedTokens: preparation.tokensBefore, durationMs: Date.now() - started } };
      return result;
    }).then(result => {
      if (active !== job) return;
      if (!result) throw new Error('Нет подходящей границы сжатия');
      job.ready = result;
      ui?.setStatus(STATUS, 'Сводка готова · жду конца хода');
      return result;
    }).catch((error): undefined => {
      if (active !== job) return;
      // Failure, unlike cancellation, permits a fresh foreground summary at the native threshold.
      active = undefined;
      failed = true;
      ui?.setStatus(STATUS, undefined);
      const text = `Фоновое сжатие не удалось, история сохранена. На пороге Pi повторит сжатие: ${error instanceof Error ? error.message : String(error)}`;
      if (ui) ui.notify(text, 'warning');
      else console.error(text);
    });
    const job: Job = {
      controller, done, settings, session: ctx.sessionManager.getSessionId(),
      provider: ctx.model!.provider, model: ctx.model!.id, prefix: branch.map(e => e.id),
    };
    active = job;
    ui?.setStatus(STATUS, 'Сжатие в фоне');
  }

  function boundary(event: TurnEndEvent | AgentBeforeSettleEvent, ctx: ExtensionContext) {
    if (handoff || event.entries.some(e => e.type === 'compaction' || e.type === 'context_edit')) {
      discard(ctx);
      return;
    }
    if (event.outcome !== 'completed' || ctx.signal?.aborted) return;
    if ('message' in event && (event.message.role !== 'assistant' || event.message.stopReason === 'length')) return;
    if (!supported(ctx) || ctx.model?.api === 'pi-virtual') return discard(ctx);
    if (active) {
      if (!valid(active, ctx, ctx.sessionManager.getBranch())) return discard(ctx);
      const ready = active.ready;
      if (!ready) return;
      active = undefined;
      if (ctx.hasUI) ctx.ui.setStatus(STATUS, undefined);
      // Pi commits the draft with current tokensBefore. The original boundary
      // retains the recent tail plus all messages written since launch.
      const { summary, firstKeptEntryId, details, usage } = ready;
      return { entries: [...event.entries, { type: 'compaction' as const, summary, firstKeptEntryId, details, usage }] };
    }
    if (failed || !('message' in event) || event.message.role !== 'assistant') return;
    if (!ctx.hasUI && event.message.stopReason === 'stop' && !ctx.hasPendingMessages()) return;
    const usage = ctx.getContextUsage();
    if (!usage?.tokens || usage.tokens < START_FRACTION * usage.contextWindow) return;
    const settings = settingsFor(ctx);
    if (!settings.enabled || usage.tokens > usage.contextWindow - settings.reserveTokens) return;
    const branch = ctx.sessionManager.getBranch();
    if (branch.length) launch(ctx, branch, settings);
  }
  pi.on('turn_end', boundary);
  pi.on('agent_before_settle', boundary);

  pi.on('session_before_compact', async (event, ctx) => {
    const job = active;
    try {
      if (job && event.reason === 'threshold' && !event.customInstructions && !event.signal.aborted &&
          valid(job, ctx, event.branchEntries)) {
        // Never depend on a provider honouring abort, or let a stale waiter clear its successor.
        const signal = AbortSignal.any([event.signal, job.controller.signal]);
        const cancelled = new Promise<undefined>(resolve => signal.addEventListener('abort', () => resolve(undefined), { once: true }));
        const result = await Promise.race([job.done, cancelled]);
        if (signal.aborted || (result ? active !== job : active !== undefined) || !valid(job, ctx, ctx.sessionManager.getBranch())) {
          if (active === job) discard(ctx);
          return { cancel: true };
        }
        if (result) {
          active = undefined;
          if (ctx.hasUI) ctx.ui.setStatus(STATUS, undefined);
          return { compaction: { ...result, tokensBefore: event.preparation.tokensBefore } };
        }
      } else {
        discard(ctx); // manual focus and overflow recovery require a fresh snapshot
      }
      if (!supported(ctx)) return;
      if (event.signal.aborted) return { cancel: true };
      return { compaction: await summarize(event, ctx) };
    } catch (error) {
      // Throwing from a hook makes Pi start a second compact with the chat settings.
      if (!event.signal.aborted) {
        const via = ctx.model?.provider === 'openai-codex' ? ' через SSE' : '';
        report(ctx, `Ошибка сжатия${via}: ${error instanceof Error ? error.message : String(error)}`);
      }
      return { cancel: true };
    }
  });
}
