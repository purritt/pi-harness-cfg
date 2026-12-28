import { compact, SettingsManager, type ExtensionAPI } from '@earendil-works/pi-coding-agent';

// Pi's update prompt asks to preserve all previous information. Preserve its
// meaning, not the expanding chronology. A hard token cap would abort compact.
const checkpointPolicy = `Write a continuation checkpoint, not a running log. Use the requested format and respect the user's additional focus.
Preserve the current goal, constraints, corrections, unresolved requests, decisions and reasons, verified results, uncertainties, blockers, and next actions. Keep exact identifiers, paths, commands, measurements and errors needed to resume. Never turn a plan into a completed action.
When updating, reconcile the old summary with new evidence. State each fact once. Group completed work by outcome, retaining pointers to artifacts and failed approaches that must not be repeated. Omit only redundant or superseded details, not active requirements.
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
      // Pi skips file tracking from earlier extension-provided summaries.
      const previous = event.branchEntries.findLast(entry => entry.type === 'compaction');
      if (previous?.fromHook && previous.summary === event.preparation.previousSummary) {
        const details = previous.details as { readFiles?: unknown; modifiedFiles?: unknown } | undefined;
        const ops = event.preparation.fileOps;
        const restore = (files: unknown, target: Set<string>) => {
          if (!Array.isArray(files)) return;
          for (const file of files) if (typeof file === 'string') target.add(file);
        };
        restore(details?.readFiles, ops.read);
        restore(details?.modifiedFiles, ops.edited);
      }

      let hasHistory = false;
      const compaction = await compact(
        event.preparation, model, undefined, undefined, event.customInstructions,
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
