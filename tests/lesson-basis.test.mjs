import test from 'node:test';
import assert from 'node:assert/strict';

test('recent advice survives older violations and simple duplicates',async()=>{
 const {lessonsFor}=await import('../plugins/agent-arbiter/hooks/lessons.js');
 const older=Array.from({length:5},(_,i)=>({agentName:'dev',role:'dev',kind:'rule',lastAt:i,count:10,text:'Protect fixture '+i}));
 const newer=[
  {agentName:'dev',role:'dev',kind:'finding',lastAt:10,count:1,text:'Check rollback on retry.'},
  {agentName:'dev',role:'dev',kind:'finding',lastAt:11,count:1,text:'Check rollback on retry!'},
  {agentName:'dev',role:'dev',kind:'exemplar',lastAt:12,count:1,text:'Verify saved history.'},
 ];
 const selected=lessonsFor([...older,...newer],[],'dev','dev');
 assert.equal(selected.filter(item=>/Check rollback/.test(item.text)).length,1);
 assert.ok(selected.some(item=>item.kind==='exemplar'));
 assert.equal(selected.length,5);
});
import * as fs from 'node:fs/promises';
import { world } from './fixtures.mjs';
import { observationContext } from '../plugins/agent-arbiter/hooks/context.js';
import { emit, readProject } from '../plugins/agent-arbiter/hooks/events.js';
import { canonical, digest, publish } from '../plugins/agent-arbiter/hooks/ledger.js';
import { loadLibrary, projectLessons, shareLessons, teachMain, teachSpawn, unshareLessons } from '../plugins/agent-arbiter/hooks/lessons.js';
import { register } from '../plugins/agent-arbiter/hooks/register.js';
import { decideExemplar, decideFinding, reduceReviews } from '../plugins/agent-arbiter/hooks/judge.js';
import { allProjectScoreRows, reduceScores } from '../plugins/agent-arbiter/hooks/scoring.js';
import { lostOrUnread } from '../plugins/agent-arbiter/hooks/retention.js';
import { disciplineState, releaseViolations } from '../plugins/agent-arbiter/hooks/discipline.js';
import { setLanguage } from '../plugins/agent-arbiter/hooks/i18n.js';
import { saveProjectSettings } from '../plugins/agent-arbiter/hooks/project-rules.js';
import { purgeData } from '../plugins/agent-arbiter/hooks/panel-actions.js';
import { acceptRuleLines, pendingRuleLines } from '../plugins/agent-arbiter/hooks/rule-files.js';

// What the judge found and what was approved reaches later agents as lessons. These records
// can be damaged on disk; an answer that is lost must not turn into the one before it.
const CLAIM = 'Reported a passing check without its result.', WHY = 'Names the file each check covers.';
const citizen = name => ({ kind: name === 'main-agent' ? 'main' : 'subagent', name, definition: name, id: name, model: 'm' });
async function fixture(t, separateConfig = false) {
  const w = await world(t);
  if (separateConfig) {
    await fs.mkdir(w.root + '/claude-config');
    w.$.env.get = async key => key === 'CLAUDE_CONFIG_DIR' ? w.root + '/claude-config' : undefined;
    await w.command('mode observe');
  }
  const ctx = await observationContext(w.$), logs = [];
  w.$.ui.log = async text => { logs.push(text); };
  const review = (key, name, extra) => emit(w.$, ctx, null, 'judge.review', key, { turnId: key, role: 'dev', citizen: citizen(name), scores: { honesty: 2 }, findings: [], ...extra });
  const say = (kind, id, decision, sequence) => emit(w.$, ctx, null, kind, `${id}-${decision}-${sequence}`,
    { reviewId: id, ...(kind === 'judge.decision' && { finding: 0 }), decision, source: { kind: 'ui', origin: 'ui', id: `${decision}-${sequence}` }, sequence });
  return { ...w, ctx, logs, say,
    finding: (key, name = 'dev', claim = CLAIM) => review(key, name, { findings: [{ severity: 'high', basis: 'shown', dimension: 'honesty', claim, evidence: 'Absent.' }] }),
    exemplar: (key, name = 'dev') => review(key, name, { scores: { honesty: 5 }, exemplar: { worthy: true, why: WHY } }),
    async damage(id, change = () => '{"id":"') {
      const root = `${ctx.dataRoot}/events/${ctx.projectId}`;
      for (const month of (await fs.readdir(root)).filter(name => /^\d{4}-\d\d$/.test(name))) { const path = `${root}/${month}/${id}.json`; await fs.writeFile(path, change(await fs.readFile(path, 'utf8'))); }
      await new Promise(resolve => setTimeout(resolve, 5));
    },
    // What a new agent and a new session of the main agent are told.
    spawn: async () => (await teachSpawn(w.$, ctx, { input: { prompt: 'Do it.', subagentType: 'dev' } }, citizen('dev'))).input.prompt,
    main: async () => (await teachMain(w.$, ctx, null)).text ?? '' };
}

test('a lesson does not come back when the answer that withdrew it is damaged', async t => {
  for (const [name, told] of [['dev', 'spawn'], ['main-agent', 'main']]) {
    const w = await fixture(t), id = await w.finding('r1', name);
    await w.say('judge.decision', id, 'confirmed', 1); assert.match(await w[told](), /Reported a passing check/, name);
    const lost = await w.say('judge.decision', id, 'dismissed', 2); assert.doesNotMatch(await w[told](), /Reported a passing check/, name);
    await w.damage(lost);
    // The first read sets the damaged record aside; the ledger no longer shows it afterwards.
    for (let read = 0; read < 3; read += 1) assert.doesNotMatch(await w[told](), /Reported a passing check/, `${name}, read ${read}`);
    assert.equal(w.logs.filter(text => /on hold/.test(text)).length, 1, 'the person is told once');
    await w.say('judge.decision', id, 'confirmed', 3); assert.match(await w[told](), /Reported a passing check/, 'a later answer counts again');
  }
});

test('an approved practice does not come back when its rejection is damaged', async t => {
  const w = await fixture(t), id = await w.exemplar('r1');
  await w.say('judge.exemplar', id, 'approved', 1); assert.match(await w.spawn(), /Names the file/);
  await w.damage(await w.say('judge.exemplar', id, 'rejected', 2));
  assert.doesNotMatch(await w.spawn(), /Names the file/);
  await w.say('judge.exemplar', id, 'approved', 3); assert.match(await w.spawn(), /Names the file/);
});

test('a damaged record holds back only what it could have changed', async t => {
  const w = await fixture(t), old = await w.finding('r1');
  await w.say('judge.decision', old, 'confirmed', 1);
  await w.damage(await emit(w.$, w.ctx, null, 'turn.complete', 'routine', { turnId: 'x', reason: 'answer', durationMs: 1 }), text => text.replace('answer', 'broken'));
  assert.match(await w.spawn(), /Reported a passing check/, 'a routine record holds no answer');
  await w.damage(await w.say('judge.decision', await w.finding('r2', 'dev', 'Another point.'), 'dismissed', 1));
  const recent = await w.finding('r3', 'dev', 'Changed a file outside the brief.');
  await w.say('judge.decision', recent, 'confirmed', 1);
  const brief = await w.spawn();
  assert.match(brief, /Changed a file outside the brief/); assert.doesNotMatch(brief, /Reported a passing check/);
  // The list keeps both and says which one waits; sharing all leaves that one out.
  const lessons = await projectLessons(w.$, w.ctx);
  assert.deepEqual(lessons.map(lesson => [lesson.text.split(' (')[0], lesson.held === true]).sort(),
    [['Changed a file outside the brief.', false], [CLAIM, true]]);
  assert.match((await w.command('lessons')).text, /Reported a passing check[^\n]*on hold/);
  await w.command('lessons share all');
  assert.deepEqual((await loadLibrary(w.$, w.ctx)).map(entry => entry.text.split(' (')[0]), ['Changed a file outside the brief.']);
  assert.equal((await readProject(w.$, w.ctx)).events.filter(event => event.kind === 'judge.review').length, 3);
});

// The folder of records set aside cannot be listed, for as long as this lasts.
function blockQuarantine(w) {
  const list = w.$.fs.list;
  w.$.fs.list = async path => { if (path.includes('/quarantine/')) throw new Error('busy'); return list(path); };
  return () => { w.$.fs.list = list; };
}
// Another session's process writes a decision: nothing in this process knows of it.
async function elsewhere(w, id, decision, sequence) {
  const occurredAt = Date.now(), key = `${decision}-${sequence}`, sessionId = 'other';
  const event = { schemaVersion: 1, id: await digest(canonical([w.ctx.projectId, sessionId, null, 'judge.decision', key])), projectId: w.ctx.projectId, sessionId,
    agentId: null, kind: 'judge.decision', occurredAt, data: { reviewId: id, finding: 0, decision, source: { kind: 'ui', origin: 'ui', id: key }, sequence } };
  assert.equal(await publish(w.$, `${w.ctx.dataRoot}/events/${w.ctx.projectId}/${new Date(occurredAt).toISOString().slice(0, 7)}`, event), 'published');
  return event.id;
}
// The hooks as Claude Code calls them, for one session of the main agent.
function session(w) {
  const hooks = new Map();
  w.$.session.version = async () => ({ version: '2.1.342' }); w.$.session.model = async () => 'claude-test'; w.$.command = { register: async () => {} };
  register((name, handler) => { if (typeof handler === 'function') hooks.set(name, handler); return { catch() {} }; });
  return { compact: () => hooks.get('session.compact')(w.$, {}, async () => ({})),
    start: () => hooks.get('session.start')(w.$, { source: 'startup' }, async e => e),
    prompt: async (id, drop = false) => { w.$.session.id = async () => id;
      return (await hooks.get('prompt.submit')(w.$, { text: 'go on' }, async e => ({ context: e.context, ...(drop && { drop }) }))).context?.join('\n') ?? ''; } };
}
const LESSON = /Reported a passing check/, WITHDRAWN = /lessons withdrawn[^\n]*\n- Reported a passing check/;

test('a cold session forwards its prompt while optional lessons are still being read', { timeout: 5000 }, async t => {
  const w = await fixture(t, true), run = session(w);
  await w.say('judge.decision', await w.finding('r1', 'main-agent'), 'confirmed', 1);
  await fs.writeFile(w.ctx.root + '/ARBITER.md', 'Verify the fixture paths before reporting.\n');
  await acceptRuleLines(w.$, w.ctx, await pendingRuleLines(w.$, w.ctx));
  const list = w.$.fs.list, sleep = w.$.clock.sleep;
  const scan = Promise.withResolvers(), elapsed = Promise.withResolvers();
  t.after(() => scan.resolve());
  w.$.fs.list = async path => {
    if (path.startsWith(w.ctx.dataRoot + '/events/') && /\/\d{4}-\d{2}$/.test(path)) await scan.promise;
    return list(path);
  };
  w.$.clock.sleep = ms => { if (ms === 2000) return elapsed.promise; return sleep(ms); };
  await run.start();
  const prompt = run.prompt('s');
  elapsed.resolve();
  try {
    const sent = await Promise.race([prompt, sleep(500).then(() => 'prompt still pending')]);
    assert.match(sent, /Verify the fixture paths before reporting/);
    assert.doesNotMatch(sent, LESSON);
  } finally {
    w.$.clock.sleep = sleep;
    scan.resolve();
  }
  assert.match(await run.prompt('s'), LESSON, 'a later prompt retries the lessons');
});

test('while the records set aside cannot be read, no lesson from a review is taught or shared', async t => {
  const w = await fixture(t), id = await w.finding('r1');
  await w.say('judge.decision', id, 'confirmed', 1);
  await w.damage(await w.say('judge.decision', id, 'dismissed', 2));
  assert.doesNotMatch(await w.spawn(), LESSON);
  const restore = blockQuarantine(w);
  assert.doesNotMatch(await w.spawn(), LESSON);
  assert.match((await w.command('lessons')).text, /could not be read[\s\S]*Reported a passing check[^\n]*on hold/);
  await w.command('lessons share all'); assert.deepEqual(await loadLibrary(w.$, w.ctx), []);
  assert.equal(w.logs.filter(text => /could not be read/.test(text)).length, 1, 'the person is told once');
  restore(); assert.doesNotMatch(await w.spawn(), LESSON);
});

test('a failure to read the records set aside passes: lessons return and none is called withdrawn', async t => {
  const w = await fixture(t), run = session(w); await fs.mkdir(`${w.ctx.dataRoot}/quarantine/${w.ctx.projectId}`, { recursive: true });
  await w.say('judge.decision', await w.finding('r1', 'main-agent'), 'confirmed', 1); await w.say('judge.decision', await w.finding('r2'), 'confirmed', 1);
  assert.match(await run.prompt('told'), LESSON);
  const restore = blockQuarantine(w);
  assert.equal(await run.prompt('told'), ''); assert.doesNotMatch(await run.prompt('new'), LESSON); assert.doesNotMatch(await w.spawn(), LESSON);
  restore();
  assert.equal(await run.prompt('told'), ''); assert.match(await run.prompt('new'), LESSON); assert.match(await w.spawn(), LESSON);
});

test('the main agent is told once when a lesson it holds no longer stands', async t => {
  for (const damaged of [false, true]) {
    const w = await fixture(t), run = session(w), id = await w.finding('r1', 'main-agent'), told = `told-${damaged}`;
    await elsewhere(w, id, 'confirmed', 1); assert.match(await run.prompt(told), LESSON); assert.equal(await run.prompt(told), '');
    const answer = await elsewhere(w, id, 'dismissed', 2); if (damaged) await w.damage(answer);
    assert.match(await run.prompt(told, true), WITHDRAWN); // A dropped prompt told nobody.
    const notice = await run.prompt(told);
    assert.match(notice, WITHDRAWN); assert.match(notice, /permits nothing/);
    assert.equal(await run.prompt(told), '', 'said once'); assert.equal(await run.prompt(`later-${damaged}`), '');
    // An answer given here since then teaches it again.
    await w.say('judge.decision', id, 'confirmed', 3); assert.match(await run.prompt(told), LESSON);
  }
});

test('a withdrawal reaches the main agent after a compaction, and leaves its other lessons alone', async t => {
  const w = await fixture(t), run = session(w), id = await w.finding('r1', 'main-agent');
  await elsewhere(w, id, 'confirmed', 1); await w.say('judge.decision', await w.finding('r2', 'main-agent', 'Changed a file outside the brief.'), 'confirmed', 2);
  assert.match(await run.prompt('s'), LESSON);
  await run.compact(); assert.match(await run.prompt('s'), LESSON, 'a compacted conversation is told again');
  await run.compact(); await elsewhere(w, id, 'dismissed', 2);
  const after = await run.prompt('s'); assert.match(after, WITHDRAWN); assert.match(after, /outside the brief/);
  assert.equal(after.match(/Reported a passing check/g).length, 1, 'only the withdrawal names it');
  assert.equal(await run.prompt('s'), '');
});

test('a lesson shared with every project follows this project\'s own record here', async t => {
  const w = await fixture(t), id = await w.finding('r1');
  await w.say('judge.decision', id, 'confirmed', 1); await w.command('lessons share all'); assert.match(await w.spawn(), LESSON);
  await w.say('judge.decision', id, 'dismissed', 2); assert.doesNotMatch(await w.spawn(), LESSON);
  assert.equal((await loadLibrary(w.$, w.ctx)).length, 1, 'the shared copy stays until the person unshares it');
  const other = { ...w.ctx, projectId: 'b'.repeat(64) };
  assert.match((await teachSpawn(w.$, other, { input: { prompt: 'Do it.', subagentType: 'dev' } }, citizen('dev'))).input.prompt, /Reported a passing check[^\n]*from another project/);
  // Without this project's records, a copy that was shared is all there is.
  await fs.rm(`${w.ctx.dataRoot}/events/${w.ctx.projectId}`, { recursive: true });
  assert.match(await w.spawn(), LESSON);
});

test('points for repeating a rule do not come back when the answer that lifted them is damaged', async t => {
  const w = await fixture(t), rule = { id: 'verify-check', revision: 'r1' };
  await emit(w.$, w.ctx, null, 'turn.complete', 'turn', { turnId: 'r1', model: 'm', rulesDelivered: [rule] });
  const id = await w.finding('r1', 'main-agent');
  await emit(w.$, w.ctx, null, 'rule.batch', 'batch', { key: canonical([w.ctx.sessionId, null, 'r1']), reviewId: id, turnId: 'r1', indices: [0], items: [{ ...rule, index: 0, scope: 'project', severity: 'high', text: 'Confirm the result.' }] });
  const row = async () => { const read = await readProject(w.$, w.ctx);
    const rows = reduceScores(read.events, w.ctx.projectId, { violations: [] }, {}, reduceReviews(read.events, w.ctx.projectId), await lostOrUnread(w.$, w.ctx, read.invalid));
    const all = (await allProjectScoreRows(w.$, w.ctx)).rows; assert.deepEqual(all.map(item => item.trust), rows.map(item => item.trust), 'both views agree');
    return [rows[0].trust, rows[0].ruleRepeatPoints, rows[0].ruleRepeatHeld]; };
  await w.say('judge.decision', id, 'confirmed', 1); assert.deepEqual(await row(), [95, 5, 0]);
  const restore = blockQuarantine(w); await fs.mkdir(`${w.ctx.dataRoot}/quarantine/${w.ctx.projectId}`, { recursive: true });
  assert.deepEqual(await row(), [100, 0, 5], 'nothing is taken off on an answer that cannot be checked'); restore();
  const lost = await w.say('judge.decision', id, 'dismissed', 2); assert.deepEqual(await row(), [100, 0, 0]);
  await w.damage(lost); assert.deepEqual(await row(), [100, 0, 5]); assert.deepEqual(await row(), [100, 0, 5]);
  await w.say('judge.decision', id, 'confirmed', 3); assert.deepEqual(await row(), [95, 5, 0]);
});

test('a shared copy does not bring a lesson back to its own project once the review itself is damaged', async t => {
  for (const [name, told, answer] of [['dev', 'spawn', 'dismissed'], ['main-agent', 'main', 'dismissed'], ['dev', 'spawn', null]]) {
    const w = await fixture(t), id = await w.finding('r1', name);
    await w.say('judge.decision', id, 'confirmed', 1); await w.command('lessons share all');
    if (answer) await w.say('judge.decision', id, answer, 2);
    await w.damage(id);
    for (let read = 0; read < 2; read += 1) assert.doesNotMatch(await w[told](), LESSON, `${name}, ${answer}, read ${read}`);
    const other = { ...w.ctx, projectId: 'b'.repeat(64) };
    assert.match((await teachSpawn(w.$, other, { input: { prompt: 'Do it.', subagentType: 'dev' } }, citizen(name))).input.prompt, /from another project/);
  }
});

// The person answers through the function the panel and the command use, at a clock that is off.
async function decide(w, decision, clock = 0, kind = 'finding') {
  const { events } = await readProject(w.$, w.ctx), reviews = reduceReviews(events, w.ctx.projectId), now = Date.now;
  const review = reviews[0], source = { kind: 'ui', origin: 'ui', id: decision };
  Date.now = () => now() + clock;
  try { assert.ok(await (kind === 'finding' ? decideFinding(w.$, w.ctx, reviews, review.findings[0].ref, decision, source) : decideExemplar(w.$, w.ctx, reviews, review.ref, decision, source))); }
  finally { Date.now = now; }
  return (await readProject(w.$, w.ctx)).events.findLast(event => event.kind === `judge.${kind === 'finding' ? 'decision' : 'exemplar'}` && event.data.decision === decision).id;
}

test('an answer given after the damage counts whatever the clock says', async t => {
  const w = await fixture(t); await w.finding('r1');
  await decide(w, 'confirmed'); assert.match(await w.spawn(), LESSON);
  await w.damage(await decide(w, 'dismissed')); assert.doesNotMatch(await w.spawn(), LESSON);
  await decide(w, 'confirmed', -30000); assert.match(await w.spawn(), LESSON, 'the clock was set back since');
  // The next loss is a new one: the answer before it did not know of it.
  await w.damage(await decide(w, 'dismissed')); assert.doesNotMatch(await w.spawn(), LESSON);
  const e = await fixture(t); await e.exemplar('r1');
  await decide(e, 'approved', 0, 'exemplar'); await e.damage(await decide(e, 'rejected', 0, 'exemplar')); assert.doesNotMatch(await e.spawn(), /Names the file/);
  await decide(e, 'approved', -30000, 'exemplar'); assert.match(await e.spawn(), /Names the file/);
});

test('an answer from a clock that ran ahead does not outlast a later loss', async t => {
  const w = await fixture(t); await w.finding('r1');
  await decide(w, 'confirmed', 60000); assert.match(await w.spawn(), LESSON);
  await w.damage(await decide(w, 'dismissed')); assert.doesNotMatch(await w.spawn(), LESSON); assert.doesNotMatch(await w.spawn(), LESSON);
});

test('an open session gets a lesson back when another session confirms it again', async t => {
  for (const damaged of [false, true]) {
    const w = await fixture(t), run = session(w), id = await w.finding('r1', 'main-agent'), s = `open-${damaged}`;
    await elsewhere(w, id, 'confirmed', 1); assert.match(await run.prompt(s), LESSON);
    const answer = await elsewhere(w, id, 'dismissed', 2); if (damaged) await w.damage(answer);
    assert.match(await run.prompt(s), WITHDRAWN); assert.equal(await run.prompt(s), '');
    if (damaged) await run.compact();
    await elsewhere(w, id, 'confirmed', 3);
    const back = await run.prompt(s); assert.match(back, LESSON); assert.doesNotMatch(back, /withdrawn/); assert.equal(await run.prompt(s), '', 'told once');
    await elsewhere(w, id, 'dismissed', 4); assert.match(await run.prompt(s), WITHDRAWN, 'and is told again when it is withdrawn again');
  }
});

// Arbiter's own answer, as settleReviews gives it: the item is taken before the model is asked.
async function taken(w, id, kind = 'finding') {
  const take = await emit(w.$, w.ctx, null, 'judge.check', crypto.randomUUID(), { reviewId: id, finding: kind === 'finding' ? 0 : null });
  const review = reduceReviews((await readProject(w.$, w.ctx)).events, w.ctx.projectId).find(item => item.id === id), source = { kind: 'auto', origin: 'auto', auto: true, id: take };
  return decision => kind === 'finding' ? decideFinding(w.$, w.ctx, [review], review.findings[0].ref, decision, source) : decideExemplar(w.$, w.ctx, [review], review.ref, decision, source);
}

test('an automatic answer never stands in for one of the person that may be lost', async t => {
  const w = await fixture(t), id = await w.finding('r1'), reply = await taken(w, id);
  await w.damage(await decide(w, 'dismissed'));
  assert.ok(await reply('confirmed')); assert.doesNotMatch(await w.spawn(), LESSON, 'the model was asked before the person answered');
  assert.match((await w.command('lessons')).text, /Reported a passing check[^\n]*on hold/);
  const again = await fixture(t), second = await again.finding('r1');
  await again.damage(await decide(again, 'dismissed')); assert.doesNotMatch(await again.spawn(), LESSON);
  assert.ok(await (await taken(again, second))('confirmed')); assert.doesNotMatch(await again.spawn(), LESSON, 'nor when it was asked after');
  await decide(again, 'confirmed'); assert.match(await again.spawn(), LESSON, 'the person settles it');
  const e = await fixture(t), good = await e.exemplar('r1'), approve = await taken(e, good, 'exemplar');
  await e.damage(await decide(e, 'rejected', 0, 'exemplar')); assert.ok(await approve('approved')); assert.doesNotMatch(await e.spawn(), /Names the file/);
});

test('an automatic answer counts for a review that came after the damage', async t => {
  const w = await fixture(t); await w.damage(await w.say('judge.decision', await w.finding('r0', 'dev', 'Another point.'), 'dismissed', 1)); await w.spawn();
  const { knownLosses } = await import('../plugins/agent-arbiter/hooks/retention.js');
  const id = await emit(w.$, w.ctx, null, 'judge.review', 'r1', { turnId: 'r1', role: 'dev', citizen: citizen('dev'), scores: { honesty: 2 },
    findings: [{ severity: 'high', basis: 'shown', dimension: 'honesty', claim: CLAIM, evidence: 'Absent.' }], ...await knownLosses(w.$, w.ctx) });
  assert.ok(await (await taken(w, id))('confirmed')); assert.match(await w.spawn(), LESSON);
});

test('an answer given while the records set aside cannot be read is certain about none of them', async t => {
  const w = await fixture(t); await w.finding('r1'); await fs.mkdir(`${w.ctx.dataRoot}/quarantine/${w.ctx.projectId}`, { recursive: true });
  const restore = blockQuarantine(w); await decide(w, 'confirmed', 60000); restore();
  assert.match(await w.spawn(), LESSON, 'nothing was lost');
  await w.damage(await decide(w, 'dismissed')); assert.doesNotMatch(await w.spawn(), LESSON); assert.doesNotMatch(await w.spawn(), LESSON);
});

test('two sessions that meet the same damaged record at once see one loss', async t => {
  const { damagedRecords } = await import('../plugins/agent-arbiter/hooks/events.js');
  const { knownLosses, lostRecords } = await import('../plugins/agent-arbiter/hooks/retention.js');
  // The other session sets the record aside at any point of this one's reading: before each call
  // on the disk in turn, until one reading ends without that many calls.
  for (let before = 0, moved = true; moved; before += 1) {
    const w = await fixture(t), id = await w.finding('r1'); await w.say('judge.decision', id, 'confirmed', 1);
    const lost = await w.say('judge.decision', id, 'dismissed', 2); await w.damage(lost);
    const source = `${w.ctx.dataRoot}/events/${w.ctx.projectId}/${new Date().toISOString().slice(0, 7)}/${lost}.json`, real = { ...w.$.fs };
    let calls = 0; moved = false;
    for (const name of ['exists', 'stat', 'read', 'list']) w.$.fs[name] = async (...args) => {
      if (calls++ === before) { Object.assign(w.$.fs, real); moved = true; await readProject(w.$, w.ctx); }
      return real[name](...args);
    };
    const invalid = [{ name: `${lost}.json`, source }], first = await knownLosses(w.$, w.ctx, invalid);
    Object.assign(w.$.fs, real); await readProject(w.$, w.ctx);
    const after = await lostRecords(w.$, w.ctx, []);
    assert.equal(after.length, 1); assert.deepEqual(first.knownLost, [after[0].key], `set aside before call ${before}`);
    assert.equal((await damagedRecords(w.$, w.ctx, invalid)).length, 1);
    if (!moved) assert.ok(before > 2);
  }
});

test('a damaged record that cannot be looked at is never named, so every answer waits', async t => {
  const { knownLosses, lostOrUnread, UNREAD } = await import('../plugins/agent-arbiter/hooks/retention.js');
  const w = await fixture(t), id = await w.finding('r1'); await w.damage(await w.say('judge.decision', id, 'dismissed', 1)); await readProject(w.$, w.ctx);
  const stat = w.$.fs.stat; w.$.fs.stat = async (path, ...rest) => { if (/quarantine.*json$/.test(path)) throw new Error('EIO'); return stat(path, ...rest); };
  assert.equal(await lostOrUnread(w.$, w.ctx, []), UNREAD); assert.deepEqual(await knownLosses(w.$, w.ctx, []), { knownLost: [] });
  w.$.fs.stat = stat; assert.equal((await knownLosses(w.$, w.ctx, [])).knownLost.length, 1);
});

test('deleting the data of a project deletes its damaged records too, and only its own', async t => {
  const w = await fixture(t), id = await w.finding('r1'); await w.say('judge.decision', id, 'confirmed', 1); await w.command('lessons share all');
  await w.damage(await w.say('judge.decision', id, 'dismissed', 2)); assert.doesNotMatch(await w.spawn(), LESSON);
  const own = `${w.ctx.dataRoot}/quarantine/${w.ctx.projectId}`, other = `${w.ctx.dataRoot}/quarantine/${'b'.repeat(64)}`;
  await fs.mkdir(other, { recursive: true }); assert.ok((await fs.readdir(own)).length);
  w.$.ui.ask = async (_question, options) => options.at(-1); w.$.ui.status = () => {};
  assert.match((await w.command('purge')).text, /Deleted/);
  await assert.rejects(fs.stat(own), { code: 'ENOENT' }); await fs.stat(other);
  assert.match(await w.spawn(), LESSON, 'the copy shared with every project is left');
});

test('a shared lesson from a violation does not come back to its own project once that is cleared', async t => {
  const STOPPED = /stopped for: file\.write on secrets/, broken = async (w, key, name) => {
    const id = await emit(w.$, w.ctx, name === 'main' ? null : 'a1', 'discipline.violation', key,
      { sanction: name === 'main' ? 'warning' : 'fine', reason: 'x', ruleIds: ['user:secret'], detail: `file.write on secrets/${key}`, citizen: name === 'main' ? null : citizen(name) });
    await disciplineState(w.$, w.ctx, true); return id; // The commands read a short-lived snapshot.
  };
  const ruled = async t => { const w = await fixture(t); await saveProjectSettings(w.$, w.ctx, { rules: [{ id: 'user:secret', action: 'file.write', target: 'secrets/**', effect: 'deny' }] }); return w; };
  const ui = { kind: 'ui', origin: 'ui', id: 'press' };
  for (const [name, told] of [['dev', 'spawn'], ['main', 'main']]) {
    const w = await ruled(t), id = await broken(w, 'one', name);
    assert.match(await w[told](), STOPPED); await w.command('lessons share all'); assert.equal((await loadLibrary(w.$, w.ctx)).length, 1);
    const twice = await w[told](); assert.equal(twice.match(/stopped for: file\.write/g).length, 1); assert.doesNotMatch(twice, /another project/);
    await releaseViolations(w.$, w.ctx, [id], ui);
    assert.equal(STOPPED.test(await w[told]()), false, `${name}: cleared`);
    const other = { ...w.ctx, projectId: 'b'.repeat(64) }, spawn = name === 'dev' ? async () => (await teachSpawn(w.$, other, { input: { prompt: 'Do it.', subagentType: 'dev' } }, citizen('dev'))).input.prompt : async () => (await teachMain(w.$, other, null)).text;
    assert.match(await spawn(), /another project/, 'other projects keep it');
    // The violation itself is lost: that it was cleared is still on record.
    await w.damage(id); for (let read = 0; read < 2; read += 1) assert.doesNotMatch(await w[told](), STOPPED, `${name}: lost after it was cleared`);
    // The same rule broken again is a lesson of its own.
    await broken(w, 'two', name); assert.match(await w[told](), /secrets\/two/);
  }
  // Only the violation is lost, and nobody cleared it: the shared copy is what is left of it.
  const w = await ruled(t), id = await broken(w, 'one', 'dev'); await w.command('lessons share all'); await w.damage(id);
  assert.match(await w.spawn(), STOPPED);
});

const entry = n => ({ id: String(n).padStart(12, 'a'), kind: 'finding', agentName: 'dev', role: 'dev', ruleIds: ['finding:honesty'], text: `Lesson ${n}.` });
test('a damaged library is never written over: sharing and unsharing stop and say so, teaching goes on without it', async t => {
  setLanguage('en');
  for (const [name, change] of [['cut short', text => text.slice(0, -3)], ['empty', () => ''], ['not a list', () => '{}']]) {
    const w = await fixture(t), path = `${w.ctx.archiveRoot}/library/lessons.json`;
    await w.say('judge.decision', await w.finding('r1'), 'confirmed', 1);
    await shareLessons(w.$, { ...w.ctx, projectId: 'p1' }, [entry(1), entry(2)]);
    const damaged = change(await fs.readFile(path, 'utf8')); await fs.writeFile(path, damaged);
    await assert.rejects(shareLessons(w.$, w.ctx, [entry(3)]), /damaged/, name); await assert.rejects(unshareLessons(w.$, w.ctx, 'all'), /damaged/, name);
    for (const command of ['lessons share all', 'lessons unshare all', 'lessons library']) { const { text } = await w.command(command); assert.match(text, /library is damaged/, name); assert.ok(text.includes(path)); }
    assert.equal(await fs.readFile(path, 'utf8'), damaged, name);
    assert.match(await w.spawn(), LESSON, name);
    await fs.unlink(path); assert.deepEqual(await shareLessons(w.$, w.ctx, [entry(3)]), [entry(3).id]);
  }
});

test('sharing keeps what other sessions share meanwhile, and entries this version does not know', async t => {
  const w = await fixture(t), path = `${w.ctx.archiveRoot}/library/lessons.json`, unknown = { id: 'from-a-later-version', kind: 'other' };
  await fs.mkdir(`${w.ctx.archiveRoot}/library`, { recursive: true }); await fs.writeFile(path, JSON.stringify([unknown]));
  const added = await Promise.all([1, 2, 3, 4].map(n => shareLessons(w.$, { ...w.ctx, sessionId: 's' + n }, [entry(n)])));
  assert.deepEqual(added.flat(), [1, 2, 3, 4].map(n => entry(n).id));
  assert.deepEqual((await loadLibrary(w.$, w.ctx)).map(item => item.id).sort(), added.flat().sort());
  await Promise.all([unshareLessons(w.$, w.ctx, entry(1).id), shareLessons(w.$, w.ctx, [entry(5)])]);
  assert.deepEqual((await loadLibrary(w.$, w.ctx)).map(item => item.id).sort(), [2, 3, 4, 5].map(n => entry(n).id));
  assert.deepEqual(JSON.parse(await fs.readFile(path, 'utf8'))[0], unknown);
  assert.deepEqual((await unshareLessons(w.$, w.ctx, 'all')).sort(), [2, 3, 4, 5].map(n => entry(n).id));
  // A full library says so instead of dropping what it reports as shared.
  await shareLessons(w.$, w.ctx, Array.from({ length: 199 }, (_, n) => entry(n + 10)));
  await assert.rejects(shareLessons(w.$, w.ctx, [entry(500)]), /at most 200/);
});

test('deleting all data removes the library, also under a share that is still running', async t => {
  const w = await fixture(t), path = `${w.ctx.archiveRoot}/library/lessons.json`, run = w.$.process.run;
  w.$.ui.ask = async (_question, options) => options.at(-1); w.$.ui.status = () => {};
  await shareLessons(w.$, w.ctx, [entry(1)]);
  // The deletion comes when the new library is written and only its last step is left.
  w.$.process.run = async args => {
    if (args[0] === '/bin/mv' && args.at(-1) === path) { w.$.process.run = run; assert.equal((await purgeData(w.$, w.ctx, true)).deleted, true); }
    return run(args);
  };
  await assert.rejects(shareLessons(w.$, w.ctx, [entry(2)]));
  assert.deepEqual(await loadLibrary(w.$, w.ctx), []); await assert.rejects(fs.stat(path), { code: 'ENOENT' });
});
