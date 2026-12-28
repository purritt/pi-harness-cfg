// Run with node --test tests/compaction.test.mjs against the installed Pi npm CLI.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

const cli = pathToFileURL(realpathSync(execFileSync('which', ['pi'], { encoding: 'utf8' }).trim()));
const { loadExtensions } = await import(new URL('../core/extensions/loader.js', cli));
const path = fileURLToPath(new URL('../profile/extensions/summary-thinking.ts', import.meta.url));
const { extensions, errors, runtime } = await loadExtensions([path], process.cwd());
assert.deepEqual(errors, []);
runtime.getSettings = () => ({ retry: { enabled: false, provider: { timeoutMs: 40000 } } });
const [before] = extensions[0].handlers.get('session_before_compact');

function fixture(provider = 'openai-codex') {
  const calls = [];
  const ctx = {
    model: { id: 'test', provider, reasoning: true }, thinkingLevel: 'max',
    modelRegistry: { streamSimple(_model, _context, options) {
      calls.push(options);
      return { result: async () => ({ stopReason: 'stop', content: [{ type: 'text', text: 'summary' }] }) };
    } },
    hasUI: true, ui: { notify() {} },
  };
  const event = {
    reason: 'threshold', signal: new AbortController().signal, branchEntries: [],
    preparation: {
      firstKeptEntryId: 'keep', tokensBefore: 256000, isSplitTurn: false,
      messagesToSummarize: [{ role: 'user', content: 'test', timestamp: 1 }], turnPrefixMessages: [],
      fileOps: { read: new Set(), written: new Set(), edited: new Set() },
    },
  };
  return { ctx, event, calls };
}

for (const reason of ['manual', 'threshold', 'overflow']) {
  test(`${reason}: Codex summaries use medium and SSE without changing chat`, async () => {
    const { ctx, event, calls } = fixture();
    const { compaction } = await before({ ...event, reason }, ctx);
    assert.equal(compaction.firstKeptEntryId, 'keep');
    assert.equal(compaction.summary, 'summary');
    assert.equal(ctx.thinkingLevel, 'max');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].reasoning, 'medium');
    assert.equal(calls[0].transport, 'sse');
    assert.equal(calls[0].timeoutMs, 40000);
    assert.equal(calls[0].signal, event.signal);
  });
}

test('a later compact keeps file lists from the previous summary', async () => {
  const { ctx, event } = fixture();
  event.preparation.previousSummary = 'previous';
  const details = { readFiles: ['read.md'], modifiedFiles: ['changed.md'] };
  event.branchEntries.push({ type: 'compaction', fromHook: true, summary: 'previous', details });
  const { compaction } = await before(event, ctx);
  assert.deepEqual(compaction.details, details);
});

test('unrelated extension metadata does not cancel compaction', async () => {
  const { ctx, event } = fixture();
  event.preparation.previousSummary = 'previous';
  event.branchEntries.push({ type: 'compaction', fromHook: true, summary: 'previous',
    details: { readFiles: 3, modifiedFiles: [null] } });
  assert.equal((await before(event, ctx)).compaction.summary, 'summary');
});

test('other reasoning providers keep their transport', async () => {
  const { ctx, event, calls } = fixture('other');
  await before(event, ctx);
  assert.equal(calls[0].reasoning, 'medium');
  assert.equal(calls[0].transport, undefined);
});

test('cancellation and errors never fall through to a second, default compact', async t => {
  const { ctx, event, calls } = fixture();
  assert.deepEqual(await before({ ...event, signal: AbortSignal.abort() }, ctx), { cancel: true });
  assert.equal(calls.length, 0);
  ctx.hasUI = false;
  const stderr = t.mock.method(console, 'error', () => {});
  ctx.modelRegistry.streamSimple = () => { throw new Error('offline'); };
  assert.deepEqual(await before(event, ctx), { cancel: true });
  assert.match(stderr.mock.calls[0].arguments[0], /offline/);
});
