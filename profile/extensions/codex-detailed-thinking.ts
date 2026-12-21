import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

export default function (pi: ExtensionAPI) {
  pi.on('before_provider_request', (event, ctx) => {
    const model = ctx.model;
    if (model?.provider !== 'openai-codex' || model.api !== 'openai-codex-responses') return;

    const payload = event.payload as { model?: string; reasoning?: { summary?: string } } | undefined;
    if (payload?.model !== model.id || payload.reasoning?.summary !== 'auto') return;

    return { ...payload, reasoning: { ...payload.reasoning, summary: 'detailed' } };
  });
}
