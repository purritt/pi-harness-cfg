import { appendFileSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { getAgentDir } from '@earendil-works/pi-coding-agent';
import { join } from 'node:path';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

export function registerRequestMetrics(pi: ExtensionAPI, file: string) {
  let started = 0;
  function record(values: Record<string, unknown>) {
    try {
      if (existsSync(file) && statSync(file).size >= 2 * 1024 * 1024) return;
      appendFileSync(file, JSON.stringify({ at: new Date().toISOString(), pid: process.pid, ...values }) + '\n', { mode: 0o600 });
    } catch { /* Diagnostics must not interrupt requests. */ }
  }
  pi.on('before_provider_request', (event) => {
    const payload = event.payload as any;
    started = Date.now();
    record({ event: 'request', model: payload?.model, selectedThinking: pi.getThinkingLevel(),
      payloadEffort: payload?.reasoning?.effort, inputItems: payload?.input?.length, tools: payload?.tools?.length });
  });
  pi.on('after_provider_response', (event) => {
    record({ event: 'response_headers', status: event.status, elapsedMs: started ? Date.now() - started : undefined });
  });
  pi.on('message_end', (event) => {
    const message = event.message as any;
    if (message.role !== 'assistant') return;
    record({ event: 'assistant_end', model: message.model, durationMs: message.durationMs,
      stopReason: message.stopReason, inputTokens: message.usage?.input,
      cacheReadTokens: message.usage?.cacheRead, outputTokens: message.usage?.output,
      reasoningTokens: message.usage?.reasoning });
  });
}

export default function (pi: ExtensionAPI) {
  const directory = join(getAgentDir(), 'request-metrics');
  try { mkdirSync(directory, { recursive: true, mode: 0o700 }); } catch { return; }
  registerRequestMetrics(pi, join(directory, `pi-${process.pid}.jsonl`));
}
