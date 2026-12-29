// Run with node --test tests/compaction.test.mjs against the installed Pi npm CLI.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';

const cli = pathToFileURL(realpathSync(execFileSync('which', ['pi'], { encoding: 'utf8' }).trim()));
const { loadExtensions } = await import(new URL('../core/extensions/loader.js', cli));
const { SessionManager } = await import(new URL('../core/session-manager.js', cli));
const path = fileURLToPath(new URL('../profile/extensions/summary-thinking.ts', import.meta.url));
const { extensions, errors, runtime } = await loadExtensions([path], process.cwd());
assert.deepEqual(errors, []);
runtime.getSettings = () => ({ retry: { enabled: false, provider: { timeoutMs: 40000 } } });
const [before] = extensions[0].handlers.get('session_before_compact');

function fixture(provider = 'openai-codex') {
  const calls = [];
  const contexts = [];
  const ctx = {
    model: { id: 'test', provider, reasoning: true }, thinkingLevel: 'max',
    modelRegistry: { streamSimple(_model, context, options) {
      contexts.push(context);
      calls.push(options);
      const result = Promise.resolve({ stopReason: 'stop', content: [{ type: 'text', text: 'summary' }] });
      return { result: () => result };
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
  return { ctx, event, calls, contexts };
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

test('a long update targets a shorter checkpoint without truncating input or capping output', async () => {
  const { ctx, event, calls, contexts } = fixture();
  event.customInstructions = 'Keep the outstanding migration';
  event.preparation.previousSummary = 'old checkpoint '.repeat(8000) + 'last open issue';
  event.preparation.messagesToSummarize[0].content = 'new decision';
  await before(event, ctx);
  const [system, user] = contexts[0].messages;
  assert.equal(system.role, 'system');
  assert.match(JSON.stringify(system), /8,000/);
  assert.match(JSON.stringify(system), /exceed the target/);
  const prompt = user.content[0].text;
  assert.ok(prompt.includes(event.preparation.previousSummary));
  assert.ok(prompt.includes(event.customInstructions));
  assert.ok(prompt.includes('new decision'));
  assert.equal(calls[0].maxTokens, undefined);
});

test('a split turn gets a separate soft target after the history summary', async () => {
  const { ctx, event, contexts } = fixture();
  event.preparation.isSplitTurn = true;
  event.preparation.turnPrefixMessages = [{ role: 'user', content: 'next', timestamp: 2 }];
  const { compaction } = await before(event, ctx);
  assert.ok(compaction.summary.includes('Turn Context'));
  assert.equal(contexts.length, 2);
  assert.match(JSON.stringify(contexts[0].messages[0]), /8,000/);
  assert.match(JSON.stringify(contexts[1].messages[0]), /2,000/);
});

test('no partial checkpoint if the second part of a split turn is unusable', async () => {
  for (const [stopReason, text] of [['length', 'partial'], ['aborted', 'partial'], ['stop', '  ']]) {
    const { ctx, event } = fixture();
    event.preparation.isSplitTurn = true;
    event.preparation.turnPrefixMessages = [{ role: 'user', content: 'next', timestamp: 2 }];
    let count = 0;
    ctx.modelRegistry.streamSimple = () => {
      const first = ++count === 1;
      const result = Promise.resolve({ stopReason: first ? 'stop' : stopReason,
        content: [{ type: 'text', text: first ? 'valid history summary' : text }] });
      return { result: () => result };
    };
    const response = await before(event, ctx);
    assert.equal(count, 2);
    assert.deepEqual(response, { cancel: true });
  }
});

test('file history stays on disk, not in the next prompt or the visible summary', async t => {
  const { ctx, event, contexts } = fixture();
  const previous = 'Keep decision A\n\n<read-files>\nold.md\nread.md\n</read-files>\n\n<modified-files>\nchanged.md\n</modified-files>';
  event.preparation.previousSummary = previous;
  const details = { readFiles: ['old.md', 'read.md'], modifiedFiles: ['changed.md'] };
  event.branchEntries.push({ type: 'compaction', fromHook: true, summary: previous, details });
  event.preparation.fileOps.read.add('changed.md');
  event.preparation.fileOps.edited.add('read.md');
  const { compaction } = await before(event, ctx);
  const prompt = contexts[0].messages[1].content[0].text;
  assert.ok(prompt.includes('Keep decision A'));
  assert.ok(!prompt.includes('old.md'));
  assert.equal(compaction.summary, 'summary\n\n<read-files>\nchanged.md\n</read-files>\n\n<modified-files>\nread.md\n</modified-files>');
  assert.deepEqual(compaction.details.readFiles, ['old.md']);
  assert.deepEqual(compaction.details.modifiedFiles, ['changed.md', 'read.md']);
  assert.equal(event.preparation.previousSummary, previous);
  assert.deepEqual([...event.preparation.fileOps.read], ['changed.md']);

  const directory = mkdtempSync(join(tmpdir(), 'pi-compact-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const session = SessionManager.create(directory, directory);
  const keep = session.appendMessage({ role: 'user', content: 'recent', timestamp: 1 });
  session.appendCompaction(compaction.summary, keep, compaction.tokensBefore, compaction.details, true);
  const reopened = SessionManager.open(session.getSessionFile());
  const messages = reopened.buildSessionProjection().messages;
  assert.ok(!JSON.stringify(messages).includes('old.md'));
  assert.equal(messages.at(-1).content, 'recent');
  const next = fixture();
  next.event.branchEntries = reopened.getBranch();
  next.event.preparation.previousSummary = next.event.branchEntries.at(-1).summary;
  const result = await before(next.event, next.ctx);
  assert.ok(!next.contexts[0].messages[1].content[0].text.includes('changed.md'));
  assert.equal(result.compaction.summary, 'summary');
  assert.deepEqual(result.compaction.details.modifiedFiles, ['changed.md', 'read.md']);
  assert.deepEqual(result.compaction.details.readFiles, ['old.md']);
});

test('native migration keeps repeated operations and nested calls, including a split prefix', async () => {
  const { ctx, event } = fixture();
  const previous = 'history\n\n<read-files>\nold\nrepeat\n</read-files>';
  event.branchEntries.push({ type: 'compaction', summary: previous, details: { readFiles: ['old', 'repeat'] } });
  Object.assign(event.preparation, {
    previousSummary: previous, isSplitTurn: true, messagesToSummarize: [],
    turnPrefixMessages: [
      { role: 'assistant', content: [{ type: 'toolCall', id: 'a', name: 'read', arguments: { path: 'repeat' } }] },
      { role: 'toolResult', content: [], nestedCalls: { calls: [{ name: 'write', arguments: { path: 'nested' } }] } },
    ],
    fileOps: { read: new Set(['old', 'repeat']), written: new Set(['nested']), edited: new Set() },
  });
  const { compaction } = await before(event, ctx);
  assert.ok(compaction.summary.startsWith('history\n\n---'));
  assert.ok(!compaction.summary.includes('old'));
  assert.match(compaction.summary, /<read-files>\nrepeat\n/);
  assert.match(compaction.summary, /<modified-files>\nnested\n/);
  assert.deepEqual(compaction.details.readFiles, ['old', 'repeat']);
  assert.deepEqual(compaction.details.modifiedFiles, ['nested']);
});

test('legacy split summaries lose embedded footers only for an exact prior checkpoint', async () => {
  const { ctx, event, contexts } = fixture();
  const original = 'Keep A\n\n<read-files>\na.md\n</read-files>';
  const split = `${original}\n\n---\n\n**Turn Context (split turn):**\n\nKeep B\n\n<read-files>\na.md\nb.md\n</read-files>`;
  event.branchEntries.push(
    { type: 'compaction', fromHook: true, summary: original, details: { readFiles: ['a.md'] } },
    { type: 'compaction', fromHook: true, summary: split, details: { readFiles: ['a.md', 'b.md'] } },
  );
  event.preparation.previousSummary = split;
  const { compaction } = await before(event, ctx);
  const prompt = contexts[0].messages[1].content[0].text;
  assert.ok(prompt.includes('Keep A') && prompt.includes('Keep B'));
  assert.ok(!prompt.includes('<read-files>'));
  assert.deepEqual(compaction.details.readFiles, ['a.md', 'b.md']);
});

test('file tags that do not match the saved registry are ordinary text', async () => {
  const { ctx, event, contexts } = fixture();
  const summary = 'example\n\n<read-files>\nkeep.md\n</read-files>';
  event.preparation.previousSummary = summary;
  event.branchEntries.push({ type: 'compaction', fromHook: true, summary, details: { readFiles: ['other.md'] } });
  await before(event, ctx);
  assert.ok(contexts[0].messages[1].content[0].text.includes(summary));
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
