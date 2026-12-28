import { getAgentDir, type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export default function (pi: ExtensionAPI) {
  let registration: { dispose(): void } | undefined;
  let readySessionId: string | undefined;
  let registrationError: unknown;

  pi.on('tool_call', (event, ctx) => {
    if (event.toolName !== 'subagent') return;
    if (readySessionId && readySessionId === ctx.sessionManager.getSessionId()) return;
    return { block: true, reason: `Mandatory child extension policy is not ready: ${registrationError instanceof Error ? registrationError.message : String(registrationError ?? 'session not registered')}` };
  });

  pi.on('session_start', async (_event, ctx) => {
    readySessionId = undefined;
    registrationError = undefined;
    try {
      registration?.dispose();
      registration = undefined;
      const agentDir = getAgentDir();
      const { registerRequiredChildExtensions } = await import(pathToFileURL(join(agentDir, 'npm/node_modules/pi-subagents/bundle/required-child-extensions.js')).href);
      const sessionId = ctx.sessionManager.getSessionId();
      registration = registerRequiredChildExtensions({
        sessionId,
        extensions: [
          { id: 'request-metrics', path: join(agentDir, 'extensions/request-metrics.ts') },
          { id: 'summary-thinking', path: join(agentDir, 'extensions/summary-thinking.ts') },
        ],
        requireForAllRunners: true,
      });
      readySessionId = sessionId;
    } catch (error) {
      registrationError = error;
    }
  });

  pi.on('session_shutdown', () => {
    readySessionId = undefined;
    registrationError = undefined;
    registration?.dispose();
    registration = undefined;
  });
}
