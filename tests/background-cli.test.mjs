// Run with Node 24 and the bundled Pi 1.12.0 npm CLI on PATH.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const extension = fileURLToPath(new URL('../profile/extensions/summary-thinking.ts', import.meta.url));
const provider = String.raw`
import { appendFileSync, writeFileSync } from 'node:fs';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';

export default function (pi) {
  const trace = event => appendFileSync('events', event + '\n');
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  let turn = 0;
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  pi.registerProvider('offline', {
    baseUrl: 'https://offline.invalid', apiKey: 'fixture', api: 'offline',
    models: [{ id: 'test', name: 'Test', reasoning: true, input: ['text'], cost,
      contextWindow: 200000, maxTokens: 8192 }],
    streamSimple(model, context) {
      const stream = createAssistantMessageEventStream();
      function reply(text, tokens, tool = false) {
        const content = [{ type: 'text', text }];
        if (tool) content.push({ type: 'toolCall', id: 'call-' + turn, name: 'read', arguments: { path: 'sample.txt' } });
        const stopReason = tool ? 'toolUse' : 'stop';
        const message = {
          role: 'assistant', api: model.api, provider: model.provider, model: model.id,
          timestamp: Date.now(), content, stopReason,
          usage: { ...cost, input: tokens, totalTokens: tokens, cost: { ...cost, total: 0 } },
        };
        stream.push({ type: 'start', partial: message });
        stream.push({ type: 'done', reason: stopReason, message });
        stream.end();
      }
      if (context.messages[0]?.sections?.checkpointPolicy) {
        trace('summary started');
        writeFileSync('summary-input', JSON.stringify(context.messages));
        started.resolve();
        release.promise.then(() => {
          trace('summary finished');
          reply('synthetic checkpoint', 500);
        });
      } else if (++turn === 3) {
        // Preparation imports Pi asynchronously. Synchronize on the provider call, not a sleep.
        started.promise.then(() => reply('answer-3', 144000, true));
      } else {
        if (turn === 5) writeFileSync('final-input', JSON.stringify(context.messages));
        reply('answer-' + turn, turn === 1 ? 500 : 144000, turn === 2 || turn === 4);
      }
      return stream;
    },
  });

  // Loaded after summary-thinking: observe its draft, not just the final session.
  pi.on('turn_end', event => {
    trace('persisted ' + event.message.content[0].text);
    if (event.entries.some(entry => entry.type === 'compaction')) trace('checkpoint proposed');
    // Don't complete the summary until a whole continuation has made it to disk.
    if (turn === 3) release.resolve();
  });
}
`;

test('background summary lets tools continue and commits at a later turn_end', async t => {
  const cwd = mkdtempSync(join(tmpdir(), 'pi-background-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const sessions = join(cwd, 'sessions');
  const read = name => readFileSync(join(cwd, name), 'utf8');
  writeFileSync(join(cwd, 'provider.ts'), provider);
  writeFileSync(join(cwd, 'sample.txt'), 'tool output');
  const cli = execFileSync('which', ['pi'], { encoding: 'utf8' }).trim();
  // More than 20k estimated tokens in the recent user message means the first
  // exchange is summarized and the second retained without a split turn.
  const run = spawnSync(process.execPath, [cli, '--offline', '--print', '--no-approve',
    '--agent-dir', join(cwd, 'agent'), '--session-dir', sessions, '--tools', 'read',
    '--no-extensions', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files',
    '-e', extension, '-e', './provider.ts', '--model', 'offline/test',
    'earlier request', 'recent request ' + 'word '.repeat(17000),
  ], { cwd, env: { HOME: cwd, TMPDIR: cwd, PATH: process.env.PATH },
    timeout: 15000, killSignal: 'SIGKILL', encoding: 'utf8' });
  assert.ifError(run.error);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.trim(), 'answer-5', run.stderr);
  assert.deepEqual(read('events').trim().split('\n'), [
    'persisted answer-1', 'persisted answer-2', 'summary started', 'persisted answer-3',
    'summary finished', 'persisted answer-4', 'checkpoint proposed', 'persisted answer-5',
  ]);
  assert.match(read('summary-input'), /earlier request.*answer-1/);
  assert.doesNotMatch(read('summary-input'), /recent request/);
  const final = read('final-input');
  assert.deepEqual(final.match(/synthetic checkpoint|(?:recent|earlier) request|answer-\d|tool output/g), [
    'synthetic checkpoint', 'recent request', 'answer-2', 'tool output',
    'answer-3', 'tool output', 'answer-4', 'tool output',
  ]);
  const [file] = readdirSync(sessions).filter(name => name.endsWith('.jsonl'));
  const entries = readFileSync(join(sessions, file), 'utf8').trim().split('\n').map(JSON.parse);
  const checkpoints = entries.filter(entry => entry.type === 'compaction');
  assert.equal(checkpoints.length, 1);
  const [checkpoint] = checkpoints;
  assert.equal(checkpoint.summary, 'synthetic checkpoint');
  assert.equal(checkpoint.fromHook, true);
  const { startedTokens } = checkpoint.details.background;
  assert.ok(startedTokens >= 144000 && startedTokens < 200000 - 16384);
  const users = entries.filter(entry => entry.message?.role === 'user');
  assert.equal(checkpoint.firstKeptEntryId, users[1].id);
  const tools = entries.filter(entry => entry.message?.role === 'toolResult');
  assert.deepEqual(tools.map(entry => entry.message.toolCallId), ['call-2', 'call-3', 'call-4']);
  assert.ok(tools.every(entry => !entry.message.isError));
  assert.equal(checkpoint.parentId, tools[2].id);
  const { SessionManager } = await import(new URL('../core/session-manager.js', pathToFileURL(realpathSync(cli))));
  const reopened = SessionManager.open(join(sessions, file)).buildSessionProjection();
  assert.equal(reopened.entries[0].sourceEntry.id, checkpoint.id);
  assert.equal(reopened.messages.filter(m => m.role === 'compactionSummary').length, 1);
  assert.deepEqual(reopened.messages.filter(m => m.role === 'toolResult').map(m => m.toolCallId),
    ['call-2', 'call-3', 'call-4']);
  assert.equal(reopened.messages.at(-1).content[0].text, 'answer-5');
});
