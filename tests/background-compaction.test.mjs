// Exercise the real Pi cut-point code with controlled, network-free model responses.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const cli = pathToFileURL(realpathSync(execFileSync('which', ['pi'], { encoding: 'utf8' }).trim()));
const { loadExtensions } = await import(new URL('../core/extensions/loader.js', cli));
const { SessionManager } = await import(new URL('../core/session-manager.js', cli));
const { prepareCompaction } = await import(new URL('../core/compaction/compaction.js', cli));
const path = fileURLToPath(new URL('../profile/extensions/summary-thinking.ts', import.meta.url));
const response = text => ({ stopReason: 'stop', content: [{ type: 'text', text }] });

async function fixture() {
  const { extensions, errors, runtime } = await loadExtensions([path], process.cwd());
  assert.deepEqual(errors, []);
  const settings = { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 };
  runtime.getSettings = () => ({ compaction: settings, retry: { provider: { timeoutMs: 40000 } } });
  const sm = SessionManager.inMemory();
  const append = content => sm.appendMessage({ role: 'user', content, timestamp: Date.now() });
  append('earlier');
  const keep = append('retained ' + 'x'.repeat(81000));
  const usage = { contextWindow: 200000, tokens: 140000 };
  const calls = [], notices = [], recorded = [];
  runtime.appendUsage = record => recorded.push(record);
  const started = Promise.withResolvers();
  const ctx = {
    model: { id: 'm', api: 'openai-codex-responses', provider: 'openai-codex', reasoning: true },
    getContextUsage: () => usage, sessionManager: sm, hasUI: true,
    ui: { notify: text => notices.push(text), setStatus() {} },
    modelRegistry: { streamSimple(_model, context, options) {
      const output = Promise.withResolvers();
      calls.push({ context, options, output });
      started.resolve();
      return { result: () => output.promise };
    } },
  };
  const emit = (type, event = {}) => extensions[0].handlers.get(type)[0](event, ctx);
  const turn = (entries = []) => emit('turn_end', {
    outcome: 'completed', entries, message: { role: 'assistant', stopReason: 'toolUse' },
  });
  const compact = (reason, signal = new AbortController().signal, customInstructions) => {
    const branchEntries = sm.getBranch();
    const preparation = prepareCompaction(branchEntries, settings);
    preparation.tokensBefore = usage.tokens;
    return emit('session_before_compact', { branchEntries, preparation, reason, signal, customInstructions });
  };
  const start = async () => {
    assert.equal(await turn(), undefined);
    await started.promise;
    assert.equal(calls.length, 1);
  };
  return { append, keep, calls, ctx, notices, recorded, emit, start, compact, turn, settings, usage, sm };
}

test('no speculation before 70%, above native threshold or when auto compaction is off', async () => {
  const f = await fixture();
  f.usage.tokens = 139999;
  await f.turn();
  f.usage.tokens = 190000;
  await f.turn();
  f.settings.enabled = false;
  f.usage.tokens = 140000;
  await f.turn();
  await setImmediate();
  assert.equal(f.calls.length, 0);
  f.settings.enabled = true;
  await f.start();
  f.emit('session_shutdown');
  assert.ok(f.calls[0].options.signal.aborted);
});

test('threshold joins one pending summary and retains messages past the original boundary', async () => {
  const f = await fixture();
  await f.start();
  f.append('new request ' + 'y'.repeat(82000));
  assert.equal(await f.turn(), undefined);
  f.usage.tokens = 195000;
  const waiting = f.compact('threshold');
  await setImmediate();
  assert.equal(f.calls.length, 1);
  f.calls[0].output.resolve(response('early summary'));
  const { compaction } = await waiting;
  assert.equal(compaction.tokensBefore, 195000);
  assert.equal(compaction.firstKeptEntryId, f.keep);
  f.sm.appendCompaction(compaction.summary, compaction.firstKeptEntryId, compaction.tokensBefore, compaction.details, true);
  const messages = f.sm.buildSessionProjection().messages;
  assert.equal(messages[0].summary, 'early summary');
  assert.ok(messages[1].content.startsWith('retained'));
  assert.ok(messages[2].content.startsWith('new request'));
});

test('manual focus replaces the speculative request; a late completion is ignored', async () => {
  const f = await fixture();
  await f.start();
  const manual = f.compact('manual', undefined, 'specific focus');
  await setImmediate();
  assert.ok(f.calls[0].options.signal.aborted);
  assert.equal(f.calls.length, 2);
  assert.match(JSON.stringify(f.calls[1].context), /specific focus/);
  f.calls[0].output.resolve(response('stale'));
  f.calls[1].output.resolve(response('manual'));
  assert.equal((await manual).compaction.summary, 'manual');
  f.usage.tokens = 100;
  assert.equal(await f.turn(), undefined);
});

test('failed speculation does not spin or replace context; normal threshold still works', async () => {
  const f = await fixture();
  await f.start();
  f.calls[0].output.resolve({ stopReason: 'error', content: [], errorMessage: 'offline' });
  await setImmediate();
  await f.turn();
  await f.turn();
  await setImmediate();
  assert.equal(f.notices.length, 1);
  assert.equal(f.calls.length, 1);
  assert.equal(f.sm.getBranch().length, 2);
  const normal = f.compact('threshold');
  await setImmediate();
  assert.equal(f.calls.length, 2);
  f.calls[1].output.resolve(response('fresh'));
  assert.equal((await normal).compaction.summary, 'fresh');
});

test('discard stale summaries on branch, session, model, projection or draft changes', async () => {
  for (const change of [
    f => f.emit('session_tree'), f => f.emit('model_select'), f => f.emit('session_shutdown'),
    f => f.emit('agent_settled', { aborted: true }),
    f => f.sm.appendContextEdit(f.keep, null), f => f.sm.appendCompaction('other', f.keep, 10),
    f => { f.ctx.sessionManager = SessionManager.inMemory(); },
    f => { f.ctx.model.id = 'other'; },
    f => { f.settings.keepRecentTokens++; }, f => { f.settings.enabled = false; },
    f => { f.sm.getBranch = () => [f.sm.getEntries()[0], { id: 'missing' }]; },
    f => f.turn([{ type: 'context_edit', targetId: f.keep, replacement: null }]),
  ]) {
    const f = await fixture();
    await f.start();
    f.calls[0].output.resolve(response('obsolete'));
    await setImmediate();
    f.usage.tokens = 10;
    await change(f);
    assert.equal(await f.turn(), undefined);
    assert.ok(f.calls[0].options.signal.aborted);
  }
});

test('cancelling threshold wait returns immediately even if the backend ignores abort', { timeout: 3000 }, async () => {
  const f = await fixture();
  await f.start();
  const controller = new AbortController();
  const waiting = f.compact('threshold', controller.signal);
  controller.abort();
  assert.deepEqual(await waiting, { cancel: true });
  assert.ok(f.calls[0].options.signal.aborted);
  assert.equal(f.calls.length, 1);
});

test('model change cancels a waiter, and the old completion cannot invalidate its successor', async () => {
  const f = await fixture();
  await f.start();
  const waiting = f.compact('threshold');
  f.ctx.model.id = 'replacement';
  f.emit('model_select');
  await f.turn();
  assert.deepEqual(await waiting, { cancel: true });
  await setImmediate();
  f.calls[0].output.reject(new Error('late rejection'));
  await setImmediate();
  assert.equal(f.calls.length, 2);
  assert.deepEqual(f.notices, []);
  f.calls[1].output.resolve(response('replacement'));
  await setImmediate();
  const prior = { type: 'custom', customType: 'fixture', data: null };
  const result = await f.emit('agent_before_settle', { outcome: 'completed', entries: [prior] });
  assert.equal(result.entries[0], prior);
  assert.equal(result.entries[1].summary, 'replacement');
  assert.equal(result.continue, undefined);
  assert.deepEqual(f.recorded, []);
});

test('a failed joined request falls back once, unlike cancellation', async () => {
  const f = await fixture();
  await f.start();
  const waiting = f.compact('threshold');
  f.calls[0].output.reject(new Error('network'));
  await setImmediate();
  assert.equal(f.calls.length, 2);
  f.calls[1].output.resolve(response('fresh'));
  assert.equal((await waiting).compaction.summary, 'fresh');
});

test('idle handoff vetoes drafts and new work until settlement; unused usage is recorded once', async () => {
  const f = await fixture();
  await f.start();
  const usage = { input: 20, cacheRead: 0, cacheWrite: 0, output: 10, totalTokens: 30,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  f.calls[0].output.resolve({ ...response('not for handoff'), usage });
  await setImmediate();
  f.emit('before_agent_start', { messageType: 'user', prompt: 'handoff [automatic-idle-handoff]' });
  assert.equal(await f.turn(), undefined);
  assert.equal(await f.emit('agent_before_settle', { outcome: 'completed', entries: [] }), undefined);
  await setImmediate();
  assert.equal(f.calls.length, 1);
  assert.equal(f.recorded.length, 1);
  assert.equal(f.recorded[0].usage.totalTokens, 30);
  f.emit('agent_settled', { aborted: false });
  await f.turn();
  await setImmediate();
  assert.equal(f.calls.length, 2);
  f.emit('session_shutdown');
});

test('overflow replaces even a ready summary with a fresh snapshot', async () => {
  const f = await fixture();
  await f.start();
  f.calls[0].output.resolve(response('too old'));
  await setImmediate();
  const newKeep = f.append('new request ' + 'x'.repeat(81000));
  const waiting = f.compact('overflow');
  await setImmediate();
  assert.equal(f.calls.length, 2);
  f.calls[1].output.resolve(response('recovered'));
  const { compaction } = await waiting;
  assert.equal(compaction.firstKeptEntryId, newKeep);
  assert.equal(compaction.summary, 'recovered');
});

test('no background jobs on stale usage, virtual routes, unsupported models or terminal print turns', async () => {
  const f = await fixture();
  f.usage.tokens = null;
  await f.turn();
  f.usage.tokens = 140000;
  f.ctx.model.api = 'pi-virtual';
  await f.turn();
  f.ctx.model = { id: 'test', provider: 'offline', reasoning: false };
  await f.turn();
  f.ctx.model.reasoning = true;
  f.ctx.hasUI = false;
  f.ctx.hasPendingMessages = () => false;
  await f.emit('turn_end', { entries: [], outcome: 'completed', message: { role: 'assistant', stopReason: 'stop' } });
  await setImmediate();
  assert.equal(f.calls.length, 0);
});
