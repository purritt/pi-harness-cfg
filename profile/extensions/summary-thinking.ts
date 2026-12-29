import {
  compact, SettingsManager, type CompactionEntry, type ExtensionAPI,
  type FileOperations, type SessionBeforeCompactEvent,
} from '@earendil-works/pi-coding-agent';

type FileLists = { readFiles: string[]; modifiedFiles: string[] };

function fileLists(details: unknown): FileLists {
  const data = details as Partial<FileLists> | undefined;
  const paths = (value: unknown) => Array.isArray(value) ? value.filter(p => typeof p === 'string') : [];
  return { readFiles: paths(data?.readFiles), modifiedFiles: paths(data?.modifiedFiles) };
}

// Only remove the exact footer Pi generated. Earlier versions showed the full registry.
function withoutFileFooter({ summary, details }: CompactionEntry) {
  const visible = (details as { summaryFiles?: unknown } | undefined)?.summaryFiles;
  const files = fileLists(visible ?? details);
  const section = (name: string, paths: string[]) => paths.length
    ? `\n\n<${name}>\n${paths.join('\n')}\n</${name}>` : '';
  const footer = section('read-files', files.readFiles) + section('modified-files', files.modifiedFiles);
  return footer && summary.endsWith(footer) ? summary.slice(0, -footer.length) : summary;
}

function previousText(previous: CompactionEntry, older: CompactionEntry[]) {
  let text = withoutFileFooter(previous);
  // When only a turn prefix was summarized, Pi prepended an entire older checkpoint.
  const separator = '\n\n---\n\n**Turn Context (split turn):**\n\n';
  for (let i = older.length - 1; i >= 0; i--) {
    const entry = older[i];
    if (!text.startsWith(entry.summary + separator)) break;
    text = withoutFileFooter(entry) + text.slice(entry.summary.length);
  }
  return text;
}

// After a native (not fromHook) checkpoint Pi seeds fileOps with the old registry.
// Rebuild from the projected messages so repeated reads and edits aren't subtracted.
function currentFileOps(preparation: SessionBeforeCompactEvent['preparation']): FileOperations {
  const ops: FileOperations = { read: new Set(), written: new Set(), edited: new Set() };
  const add = (name: string, path: unknown) => {
    if (typeof path !== 'string' || !path) return;
    if (name === 'read') ops.read.add(path);
    if (name === 'write') ops.written.add(path);
    if (name === 'edit') ops.edited.add(path);
  };
  for (const msg of [...preparation.messagesToSummarize, ...preparation.turnPrefixMessages]) {
    if (msg.role === 'assistant') {
      for (const block of msg.content) if (block.type === 'toolCall') add(block.name, block.arguments?.path);
    } else if (msg.role === 'toolResult') {
      for (const call of msg.nestedCalls?.calls ?? []) add(call.name, call.arguments?.path);
    }
  }
  return ops;
}

function mergeRegistry(previous: FileLists, current: FileLists) {
  const modified = new Set([...previous.modifiedFiles, ...current.modifiedFiles]);
  const read = new Set([...previous.readFiles, ...current.readFiles]);
  return {
    readFiles: [...read].filter(path => !modified.has(path)).sort(),
    modifiedFiles: [...modified].sort(),
    summaryFiles: current,
  };
}

// Pi's update prompt asks to preserve all previous information. Preserve its
// meaning, not the expanding chronology. A hard token cap would abort compact.
const checkpointPolicy = `Write a continuation checkpoint, not a running log. Use the requested format and respect the user's additional focus.
Preserve the current goal, constraints, corrections, unresolved requests, decisions and reasons, verified results, uncertainties, blockers, and next actions. Keep exact identifiers, paths, commands, measurements and errors needed to resume. Never turn a plan into a completed action.
Rebuild the checkpoint around the current state rather than extending a chronological log. Preserve earlier facts by meaning, not by repeating every step. Reconcile corrections and state each fact once.
For completed work, use one line per outcome with the result and a pointer to the authoritative artifact. Collapse repeated trials into the conclusion, decisive evidence and pitfalls to avoid. Do not copy file inventories, superseded metrics, tool logs or intermediate steps unless needed to resume or explicitly requested. Reserve detail for open work, constraints and decisions.
These are soft targets, not quotas. Be shorter when possible and exceed the target if needed for correctness. Finish all sections.`;

function summaryPolicy(hasHistory: boolean) {
  // In a split turn Pi concatenates the history and a separate turn prefix.
  const budget = hasHistory
    ? 'For this turn prefix aim for at most 2,000 tokens. Focus on the state needed to resume the interrupted turn.'
    : 'For the history aim for at most 8,000 tokens even when the previous summary was much longer.';
  return `${checkpointPolicy}\n${budget}`;
}

export default function (pi: ExtensionAPI) {
  pi.on('session_before_compact', async (event, ctx) => {
    const model = ctx.model;
    if (!model) return;
    const codex = model.provider === 'openai-codex';
    if (!codex && !model.reasoning) return;
    if (event.signal.aborted) return { cancel: true };

    try {
      const settings = SettingsManager.inMemory(pi.getSettings());
      const provider = settings.getProviderRetrySettings();
      const timeoutMs = provider.timeoutMs ?? (settings.getHttpIdleTimeoutMs() || 2_147_483_647);
      const preparation = { ...event.preparation };
      const history = event.branchEntries.filter(entry => entry.type === 'compaction');
      const previous = history.pop();
      let registry: FileLists = { readFiles: [], modifiedFiles: [] };
      if (previous && previous.summary === preparation.previousSummary) {
        registry = fileLists(previous.details);
        preparation.previousSummary = previousText(previous, history);
        if (!previous.fromHook) preparation.fileOps = currentFileOps(preparation);
      }

      let hasHistory = false;
      const compaction = await compact(
        preparation, model, undefined, undefined, event.customInstructions,
        event.signal, 'medium',
        async (target, context, options) => {
          const messages = context.messages.map((message, index) => {
            if (index !== 0 || message.role !== 'system') return message;
            return { ...message, sections: { ...message.sections, checkpointPolicy: summaryPolicy(hasHistory) } };
          });
          const stream = ctx.modelRegistry.streamSimple(target, { messages }, {
            ...provider, timeoutMs, ...options,
            ...(codex ? { transport: 'sse' } : {}),
          });
          // Check each response before Pi merges split turns and appends file lists.
          // result() returns the same promise to Pi. Leave errors to its retry policy.
          const response = await stream.result();
          if (response.stopReason !== 'error' && response.stopReason !== 'length') {
            if (response.stopReason !== 'stop') throw new Error(`Незавершённая сводка: ${response.stopReason}`);
            if (!response.content.some(block => block.type === 'text' && block.text.trim())) {
              throw new Error('Пустая сводка');
            }
            hasHistory = true;
          }
          return stream;
        },
        // Don't automatically repeat a long Codex summary on a dropped SSE connection.
        undefined, codex ? undefined : settings.getRetrySettings(),
      );
      if (event.signal.aborted) return { cancel: true };
      // Only summary enters the next prompt. Pi persists details in the session JSONL.
      compaction.details = mergeRegistry(registry, fileLists(compaction.details));
      return { compaction };
    } catch (error) {
      // Throwing from a hook makes Pi start a second compact with the chat settings.
      if (!event.signal.aborted) {
        const message = `Ошибка сжатия${codex ? ' через SSE' : ''}: ${error instanceof Error ? error.message : String(error)}`;
        if (ctx.hasUI) ctx.ui.notify(message, 'error');
        else console.error(message);
      }
      return { cancel: true };
    }
  });
}
