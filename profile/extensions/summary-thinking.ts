import { compact, SettingsManager, type ExtensionAPI } from '@earendil-works/pi-coding-agent';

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

      const compaction = await compact(
        event.preparation, model, undefined, undefined, event.customInstructions,
        event.signal, 'medium',
        (target, context, options) => ctx.modelRegistry.streamSimple(target, context, {
          ...provider, timeoutMs, ...options,
          ...(codex ? { transport: 'sse' } : {}),
        }),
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
