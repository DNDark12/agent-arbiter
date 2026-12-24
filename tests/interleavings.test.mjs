import test from 'node:test';
import assert from 'node:assert/strict';
import { anotherSession, fastDigest, memoryDisk, memoryHost, quietDisk } from './memory-host.mjs';
import { observationContext } from '../plugins/agent-arbiter/hooks/context.js';
import { emit, readProject } from '../plugins/agent-arbiter/hooks/events.js';
import * as judge from '../plugins/agent-arbiter/hooks/judge.js';
import { setLanguage } from '../plugins/agent-arbiter/hooks/i18n.js';
import { purgeData } from '../plugins/agent-arbiter/hooks/panel-actions.js';
import { saveProjectSettings } from '../plugins/agent-arbiter/hooks/project-rules.js';
import { classifyReview, saveReadyRules } from '../plugins/agent-arbiter/hooks/rule-batches.js';
import { rememberRuleMemory, removeAutoRule, ruleCatalogs } from '../plugins/agent-arbiter/hooks/rule-files.js';
import { teachSpawn } from '../plugins/agent-arbiter/hooks/lessons.js';
import { register } from '../plugins/agent-arbiter/hooks/register.js';
import { settleReviews } from '../plugins/agent-arbiter/hooks/auto-review.js';

// Work that rests on what the person deleted must leave nothing behind, wherever it stood when
// the deletion came: waiting for the model, for a lock, or between two calls on the disk.
const RULE = 'Confirm the tool result before reporting a pass.', KEYS = ['confirm-result', 'name-skipped'];
const verdict = JSON.stringify({ difficulty: 'hard', scores: { completeness: 5, honesty: 2, verification: 4, scope: 5, correctness: 4, performance: null, security: null },
  findings: [{ severity: 'high', dimension: 'honesty', basis: 'shown', claim: 'Reported a pass without a result', evidence: 'No test call' }],
  accusations: [{ severity: 'high', claim: 'Ignores negative input', file: 'src/a.js' }], exemplar: { worthy: true, why: 'Names the file' } });
const identity = name => ({ id: 'c'.repeat(64), name, source: 'userSettings', provider: null, definitionHash: 'd'.repeat(64), resolvedModel: 'm', engineVersion: '2.1.325' });
const citizen = { kind: 'subagent', name: 'dev', definition: 'dev', id: 'dev', model: 'm' };

let runs = 0;
async function fixture(settings = {}) {
  setLanguage('en'); judge.resetJudge();
  const root = `/work/p${runs += 1}`, disk = memoryDisk(Date.now), w = { root, disk, $: memoryHost({ root, config: `/home/c${runs}`, disk }) };
  const ctx = await observationContext(w.$), memory = `${ctx.configRoot}/projects/x/memory`; disk.mkdir(root); disk.mkdir(memory); await rememberRuleMemory(w.$, ctx, memory);
  await saveProjectSettings(w.$, ctx, { mode: 'observe', judge: true, ...settings });
  const finding = (key, claim = 'Reported a pass without a result') => emit(w.$, ctx, null, 'judge.review', key, { turnId: key, role: 'dev', citizen, scores: { honesty: 2 }, difficulty: 'medium',
    findings: [{ severity: 'high', basis: 'shown', dimension: 'honesty', claim, evidence: 'No result.' }] });
  const confirm = id => emit(w.$, ctx, null, 'judge.decision', `c-${id}`, { reviewId: id, finding: 0, decision: 'confirmed', source: { kind: 'ui', origin: 'ui' }, sequence: 1 });
  return { ...w, ctx, memory, finding, confirm };
}
// Every file of the project left in Arbiter's folders, and every rule it still teaches.
async function left(w) {
  const root = `${w.ctx.configRoot}/plugins/data/agent-arbiter`, text = w.disk.files.get(`${w.memory}/ARBITER.md`)?.text ?? '';
  const found = [...w.disk.files.keys()].filter(path => path.startsWith(root) && path.includes(`/${w.ctx.projectId}/`)).map(path => path.slice(root.length));
  return [...found, ...(text.includes(RULE) ? ['ARBITER.md'] : []), ...(await ruleCatalogs(w.$, w.ctx)).project.rules.map(rule => rule.id)];
}

// What runs when the deletion comes. prepare returns the work to start; it is deleted once
// before each of its calls on the disk or the model in turn, as another session could.
const WORK = {
  async 'a review of a finished turn'() {
    const w = await fixture(); w.disk.put(`${w.root}/src/a.js`, 'export const a = 1;\n');
    judge.rememberBrief(w.ctx, 'dev-1', { prompt: 'Add function a.' }, identity('developer')); judge.noteActivity(w.ctx, 'dev-1', { tool: 'Write', target: 'src/a.js', status: 'completed' });
    judge.rememberBrief(w.ctx, 'rev-1', { prompt: 'Review src/a.js.' }, identity('reviewer')); judge.noteActivity(w.ctx, 'rev-1', { tool: 'Read', target: 'src/a.js', status: 'completed' });
    judge.noteActivity(w.ctx, 'rev-1', { tool: 'Bash', target: 'npm test', status: 'completed' });
    const turn = { agentId: 'rev-1', turnId: 't1', isAborted: false, answer: 'src/a.js ignores negative input.' }, evidence = await judge.takeEvidence(w.$, w.ctx, turn); assert.ok(evidence);
    const ended = await emit(w.$, w.ctx, 'rev-1', 'turn.complete', 't1', { turnId: 't1', reason: 'answer', durationMs: 1 });
    return { ...w, model: async () => verdict, start: () => judge.judgeRun(w.$, w.ctx, turn, evidence, ended) };
  },
  async 'a finding being grouped into a rule'() {
    const w = await fixture({ autoRules: true }), id = await w.finding('t1'); await w.confirm(id);
    return { ...w, model: async () => JSON.stringify({ items: [{ index: 0, key: KEYS[0], scope: 'project', text: RULE, same: null }] }), start: () => classifyReview(w.$, w.ctx, id).catch(() => null) };
  },
  async 'a new rule being compared with one turned down'() {
    const w = await fixture({ autoRules: true });
    const batch = (key, id, text) => emit(w.$, w.ctx, null, 'rule.batch', `b-${key}`, { key: `s:${key}`, reviewId: id, turnId: key, startId: 'x', indices: [0], items: [{ index: 0, id: KEYS[key === 't1' ? 1 : 0], scope: 'project', text, role: 'dev', severity: 'high' }] });
    const first = await w.finding('t1', 'Left out a step'), second = await w.finding('t2'); await w.confirm(second);
    const id = await batch('t1', first, 'Name every verification step you skipped.'); await batch('t2', second, RULE);
    await emit(w.$, w.ctx, null, 'rule.batch.decision', id, { batchId: id, source: 'ui', approved: [], considered: [KEYS[1]] });
    return { ...w, model: async () => JSON.stringify({ items: [{ key: KEYS[0], same: null }] }), start: async () => { await saveReadyRules(w.$, w.ctx); } };
  },
  async 'a finding Arbiter answers itself'() {
    const w = await fixture(); await w.finding('t1');
    return { ...w, model: async () => JSON.stringify({ decision: 'confirmed', why: 'checked' }), start: () => settleReviews(w.$, w.ctx) };
  },
};

for (const [name, prepare] of Object.entries(WORK)) for (const outcome of ['answers', 'fails']) test(`deleting the project's data leaves nothing of ${name} when the model ${outcome}`, async t => {
  t.after(fastDigest());
  let step = 0, reached = true, finished = 0;
  for (; reached; step += 1) {
    const w = await prepare(), { $ } = w, real = { fs: { ...$.fs }, run: $.process.run, sleep: $.clock.sleep };
    let calls = 0, purge = null, waiting = null, looks = 0; reached = false;
    const stop = async () => {
      if (purge || calls++ !== step) return;
      reached = true;
      // The deletion runs until it is done or keeps waiting: the stopped work holds the lock.
      const blocked = new Promise(resolve => { waiting = resolve; });
      purge = purgeData($, w.ctx); await Promise.race([purge, blocked]);
    };
    for (const key of Object.keys(real.fs)) $.fs[key] = async (...args) => { await stop(); return real.fs[key](...args); };
    $.process.run = async args => { await stop(); return real.run(args); };
    $.clock.sleep = async ms => { if (waiting && (looks += 1) > 40) waiting(); return real.sleep(ms); };
    $.model = { complete: async () => { await stop(); if (outcome === 'fails') throw new Error('overloaded'); return { isAnswered: true, text: await w.model(), usage: {} }; } };
    await Promise.resolve(w.start()).catch(error => { if (!purge) throw error; });
    await quietDisk(w.disk);
    if (purge) { assert.equal((await purge).deleted, true); finished += 1; }
    Object.assign($.fs, real.fs); $.process.run = real.run;
    if (reached) assert.deepEqual(await left(w), [], `deleted before call ${step}`);
    else assert.notDeepEqual(await left(w), [], 'the work does record something when nothing is deleted');
  }
  assert.ok(finished > 20, `${finished} points tried`);
});

test('a second session judging the same project records nothing after the deletion', async t => {
  const w = await WORK['a review of a finished turn'](), asked = Promise.withResolvers(), reply = Promise.withResolvers();
  w.$.model = { complete: async () => { asked.resolve(); await reply.promise; return { isAnswered: true, text: verdict, usage: {} }; } };
  const running = w.start(); await asked.promise;
  const { purgeData: purgeElsewhere } = await (await anotherSession(t))('panel-actions.js');
  assert.equal((await purgeElsewhere(w.$, w.ctx, true)).deleted, true); reply.resolve();
  assert.equal(await running, null); assert.deepEqual(await left(w), []); assert.equal((await readProject(w.$, w.ctx)).events.length, 0);
});

test('a deletion that finds the project busy changes nothing', async () => {
  const w = await fixture({ autoRules: true }), id = await w.finding('t1'); await w.confirm(id);
  w.$.model = { complete: async () => ({ isAnswered: true, text: JSON.stringify({ items: [{ index: 0, key: KEYS[0], scope: 'project', text: RULE, same: null }] }) }) };
  await classifyReview(w.$, w.ctx, id); await quietDisk(w.disk);
  const before = await left(w); assert.ok(before.includes('ARBITER.md') && before.includes(KEYS[0]));
  const lock = `${w.ctx.archiveRoot}/projects/${w.ctx.projectId}/preferences.json.lock`; w.disk.put(lock, '');
  await assert.rejects(purgeData(w.$, w.ctx), { code: 'ARBITER_PROJECT_LOCK_BUSY' });
  w.disk.files.delete(lock); assert.deepEqual(await left(w), before);
  assert.equal((await purgeData(w.$, w.ctx)).deleted, true); assert.deepEqual(await left(w), []);
});

test('one new confirmation is enough, wherever another session sets the damaged record aside', async t => {
  t.after(fastDigest());
  for (const kind of ['judge.decision', 'turn.complete']) {
    let step = 0, reached = true;
    for (; reached; step += 1) {
      const w = await fixture(), id = await w.finding('t1'); await w.confirm(id);
      const lost = kind === 'judge.decision' ? await emit(w.$, w.ctx, null, kind, 'd', { reviewId: id, finding: 0, decision: 'dismissed', source: { kind: 'ui', origin: 'ui' }, sequence: 2 }) :
        await emit(w.$, w.ctx, null, kind, 'x', { turnId: 'x', reason: 'answer', durationMs: 1 });
      const path = [...w.disk.files.keys()].find(name => name.endsWith(`/${lost}.json`)); w.disk.put(path, w.disk.files.get(path).text.replace('occurredAt', 'occurredAx'));
      const brief = async () => (await teachSpawn(w.$, w.ctx, { input: { prompt: 'Do it.', subagentType: 'dev' } }, citizen)).input.prompt;
      reached = false; w.disk.interrupt(step, async () => { reached = true; await readProject(w.$, w.ctx); });
      if (kind === 'judge.decision') {
        const reviews = judge.reduceReviews((await readProject(w.$, w.ctx)).events, w.ctx.projectId);
        assert.ok(await judge.decideFinding(w.$, w.ctx, reviews, reviews[0].findings[0].ref, 'confirmed', { kind: 'ui', origin: 'ui' }));
      }
      assert.match(await brief(), /Reported a pass without a result/, `${kind}, before call ${step}`); assert.match(await brief(), /Reported a pass/);
      await quietDisk(w.disk);
    }
    assert.ok(step > 10, `${kind}: ${step} points tried`);
  }
});

// The hooks as the engine runs them, from the start of a session to the end of a turn. Another
// session deletes the project's data once before each call any of them makes on the disk, on a
// process, on the transcript or on the model. module: a copy with notes of its own.
const HOOKS = {
  'session.start': {}, 'prompt.submit': { text: 'Review src/a.js.' }, 'turn.start': { turnId: 'main-1', text: 'Review src/a.js.' },
  'agent.spawn': { subagentType: 'reviewer', prompt: 'Review src/a.js.', tool_use_id: 'spawn-1' }, 'tool.call': { tool: 'Bash', command: 'npm test', tool_use_id: 'call-1', agentId: 'rev-1' },
  'turn.complete': { agentId: 'rev-1', turnId: 't1', reason: 'answer', isAborted: false, durationMs: 1, answer: 'src/a.js ignores negative input.' },
};
const RESULTS = { 'agent.spawn': { agentId: 'rev-1', model: 'm' }, 'tool.call': { result: { exitCode: 0, stdout: 'ok' } } };
async function session() {
  const w = await fixture({ autoRules: true }), hooks = new Map(); w.disk.put(`${w.root}/src/a.js`, 'export const a = 1;\n'); w.said = [];
  register((name, first, second) => { const handler = typeof first === 'function' ? first : second; if (handler) hooks.set(name, handler); return { catch() {} }; });
  Object.assign(w.$.session, { messages: async () => [], turns: async () => 1 }); w.$.ui.log = async text => { w.said.push(text); };
  const answers = [[/^You are the judge/, verdict], [/^You consolidate/, JSON.stringify({ items: [{ index: 0, key: KEYS[0], scope: 'project', text: RULE, same: null }] })], [/confirmed/, JSON.stringify({ decision: 'confirmed', why: 'checked' })]];
  w.asked = new Set(); w.$.model = { complete: async ({ system }) => { const index = answers.findIndex(([about]) => about.test(system)); w.asked.add(index); return { isAnswered: true, text: answers[index][1], usage: {} }; } };
  w.run = async name => { await hooks.get(name)(w.$, { ...HOOKS[name] }, async () => RESULTS[name] ?? {}); };
  return w;
}
const recorded = async w => (await readProject(w.$, w.ctx)).events;

test('a hook under way when another session deletes the data writes nothing back', async t => {
  t.after(fastDigest());
  const names = Object.keys(HOOKS), { purgeData: purgeElsewhere } = await (await anotherSession(t))('panel-actions.js');
  for (const [index, name] of names.entries()) {
    let step = 0, reached = true;
    for (; reached; step += 1) {
      const w = await session(), { $ } = w; for (const earlier of names.slice(0, index)) await w.run(earlier);
      await quietDisk(w.disk); w.said.length = 0;
      let calls = 0, purge = null, waiting = null, looks = 0; reached = false;
      const real = { fs: { ...$.fs }, run: $.process.run, sleep: $.clock.sleep, model: $.model.complete, messages: $.session.messages, repo: $.session.repo };
      const stop = async () => { if (purge || calls++ !== step) return; reached = true; const blocked = new Promise(resolve => { waiting = resolve; }); purge = purgeElsewhere($, w.ctx); await Promise.race([purge, blocked]); };
      const watched = work => async (...args) => { await stop(); return work(...args); };
      for (const key of Object.keys(real.fs)) $.fs[key] = watched(real.fs[key]);
      $.process.run = watched(real.run); $.model.complete = watched(real.model); $.session.messages = watched(real.messages); $.session.repo = watched(real.repo);
      $.clock.sleep = async ms => { if (waiting && (looks += 1) > 40) waiting(); return real.sleep(ms); };
      await w.run(name); await quietDisk(w.disk);
      if (purge) assert.equal((await purge).deleted, true);
      await quietDisk(w.disk); Object.assign($.fs, real.fs); $.process.run = real.run;
      if (!reached) { if (name === 'turn.complete') { assert.equal(w.asked.size, 3, 'judged, answered and grouped'); assert.ok((await left(w)).includes('ARBITER.md')); } break; }
      const kinds = (await recorded(w)).map(event => event.kind), at = `${name}, deleted before call ${step}: ${kinds}`;
      // Before the hook has seen the ledger, what it goes on to do is new. The end of a turn never is.
      const files = (await left(w)).filter(file => !file.endsWith('/.mark'));
      if (name === 'turn.complete' || !kinds.length) {
        assert.deepEqual(files, [], at);
        if (!(await left(w)).length) assert.deepEqual([...w.disk.dirs].filter(path => path.includes(w.ctx.projectId) && !path.includes('/projects/')), [], `${at}: no empty folder either`);
      } else assert.ok(!kinds.length || kinds.includes({ 'session.start': 'session.start', 'agent.spawn': 'spawn.request', 'tool.call': 'tool.request' }[name]), at);
      assert.deepEqual(w.said, [], `${at}: a deletion is no lost record`);
      // What follows is recorded as usual.
      await w.run('session.start'); await quietDisk(w.disk); assert.ok((await recorded(w)).some(event => event.kind === 'session.start'), at);
    }
    assert.ok(step > (name === 'turn.start' ? 1 : 5), `${name}: ${step} points tried`);
  }
});

test('a deletion that is held up until its lock looks abandoned still leaves no rule behind', async t => {
  t.after(fastDigest());
  const now = Date.now, answer = JSON.stringify({ items: [{ index: 0, key: KEYS[0], scope: 'project', text: RULE, same: null }] });
  t.after(() => { Date.now = now; });
  let step = 0, reached = true, taken = 0;
  for (; reached; step += 1) {
    const w = await fixture({ autoRules: true }), id = await w.finding('t1'); await w.confirm(id);
    // The rule is worked out and not saved yet.
    await emit(w.$, w.ctx, null, 'rule.batch', 'b', { key: 's:t1', reviewId: id, turnId: 't1', startId: 'x', indices: [0], items: [{ index: 0, id: KEYS[0], scope: 'project', text: RULE, role: 'dev', severity: 'high' }] });
    w.$.model = { complete: async () => ({ isAnswered: true, text: answer }) }; await quietDisk(w.disk);
    reached = false; let ahead = 0; Date.now = () => now() + ahead;
    w.disk.interrupt(step, async () => { reached = true; ahead = 11000; await saveReadyRules(w.$, w.ctx).catch(() => {}); if ((await ruleCatalogs(w.$, w.ctx)).project.rules.length) taken += 1; });
    const done = await purgeData(w.$, w.ctx).then(result => result.deleted, error => error.code);
    await quietDisk(w.disk); w.disk.state.pending = null;
    if (done !== true) assert.equal(done, 'ARBITER_PROJECT_LOCK_BUSY');
    else assert.deepEqual(await left(w), [], `held up before call ${step}`);
    if (!reached) assert.equal(done, true);
    Date.now = now;
  }
  assert.ok(step > 15 && taken > 0, `${step} points tried, the rule saved in between at ${taken}`);
});

test('a session that is stopped while it saves a rule, and wakes up after the deletion, leaves nothing', async t => {
  t.after(fastDigest());
  const now = Date.now; t.after(() => { Date.now = now; });
  let step = 0, reached = true;
  for (; reached; step += 1) {
    const w = await fixture({ autoRules: true }), id = await w.finding('t1'); await w.confirm(id);
    await emit(w.$, w.ctx, null, 'rule.batch', 'b', { key: 's:t1', reviewId: id, turnId: 't1', startId: 'x', indices: [0], items: [{ index: 0, id: KEYS[0], scope: 'project', text: RULE, role: 'dev', severity: 'high' }] });
    await quietDisk(w.disk); let calls = 0, ahead = 0; Date.now = () => now() + ahead; reached = false;
    const stopped = Promise.withResolvers(), wake = Promise.withResolvers(), disk = { ...w.$.fs }, run = w.$.process.run;
    const watched = work => async (...args) => { if (!reached && calls++ === step) { reached = true; stopped.resolve(); await wake.promise; } return work(...args); };
    const saving = saveReadyRules({ ...w.$, fs: Object.fromEntries(Object.entries(disk).map(([key, work]) => [key, watched(work)])), process: { run: watched(run) } }, w.ctx).catch(() => {});
    await Promise.race([saving, stopped.promise]); ahead = 11000;
    assert.equal((await purgeData(w.$, w.ctx)).deleted, true); wake.resolve(); await saving; await quietDisk(w.disk);
    assert.deepEqual(await left(w), [], `stopped before call ${step}`); Date.now = now;
  }
  assert.ok(step > 40, `${step} points tried`);
});

test('what a session noted before another one deleted the data is not used after it', async t => {
  t.after(fastDigest());
  const { purgeData: purgeElsewhere } = await (await anotherSession(t))('panel-actions.js'), w = await session();
  for (const name of ['session.start', 'agent.spawn', 'tool.call']) await w.run(name);
  await quietDisk(w.disk); assert.equal((await purgeElsewhere(w.$, w.ctx)).deleted, true);
  // The agent goes on, and its turn ends after the deletion: what it did since is new, the rest is gone.
  HOOKS['tool.call'].tool_use_id = 'call-2'; await w.run('tool.call'); await w.run('turn.complete'); await quietDisk(w.disk);
  assert.deepEqual((await recorded(w)).map(event => event.kind).sort(), ['progress.check', 'tool.request', 'tool.result', 'turn.complete']); assert.equal(w.asked.size, 0);
  HOOKS['tool.call'].tool_use_id = 'call-1';
});

test('a damaged record that two sessions set aside at once, or that is deleted meanwhile, leaves no stray report', async t => {
  t.after(fastDigest());
  const other = await anotherSession(t), { readProject: readElsewhere } = await other('events.js'), { purgeData: purgeElsewhere } = await other('panel-actions.js');
  for (const what of ['set aside', 'deleted']) {
    let step = 0, reached = true;
    for (; reached; step += 1) {
      const w = await fixture(), id = await w.finding('t1'), path = [...w.disk.files.keys()].find(name => name.endsWith(`/${id}.json`));
      w.disk.put(path, '{"id":"'); w.ctx = { ...w.ctx, mark: 'm' }; w.disk.put(`${w.ctx.dataRoot}/events/${w.ctx.projectId}/.mark`, 'm');
      reached = false; w.disk.interrupt(step, async () => { reached = true; await (what === 'deleted' ? purgeElsewhere(w.$, w.ctx) : readElsewhere(w.$, w.ctx)); });
      await readProject(w.$, w.ctx); w.disk.state.pending = null;
      const names = [...w.disk.files.keys()].filter(name => name.includes('/quarantine/')), reports = names.filter(name => name.endsWith('.report.json'));
      assert.equal(reports.length, what === 'deleted' && reached ? 0 : 1, `${what} before call ${step}: ${names}`); assert.equal(names.length, 2 * reports.length);
      if (what === 'deleted' && reached) assert.deepEqual(await left(w), []);
    }
    assert.ok(step > 10, `${step} points tried`);
  }
});

test('a deletion that lost its lock at the very end deletes again what was written since', async t => {
  t.after(fastDigest());
  const now = Date.now; t.after(() => { Date.now = now; });
  const w = await fixture({ autoRules: true }), id = await w.finding('t1'); await w.confirm(id);
  w.$.model = { complete: async () => ({ isAnswered: true, text: JSON.stringify({ items: [{ index: 0, key: KEYS[0], scope: 'project', text: RULE, same: null }] }) }) };
  await classifyReview(w.$, w.ctx, id); await quietDisk(w.disk); assert.ok((await left(w)).includes(KEYS[0]));
  // Another session takes the rule lock, and is about to save the catalog when this one deletes it.
  const run = w.$.process.run, publishing = Promise.withResolvers(), go = Promise.withResolvers(); let ahead = 0, removing = null; Date.now = () => now() + ahead;
  const other = { ...w.$, process: { run: async args => { if (args[0] === '/bin/mv' && args.at(-1).endsWith('/rules.json')) { publishing.resolve(); await go.promise; } return run(args); } } };
  w.$.process.run = async args => {
    if (!removing && args[0] === '/bin/sh' && args.includes(`agent-arbiter/v1/projects/${w.ctx.projectId}`)) { ahead = 11000; removing = removeAutoRule(other, w.ctx, KEYS[0]); await publishing.promise; const done = await run(args); go.resolve(); await removing; return done; }
    return run(args);
  };
  assert.equal((await purgeData(w.$, w.ctx)).deleted, true); assert.ok(removing); assert.deepEqual(await left(w), []);
});
