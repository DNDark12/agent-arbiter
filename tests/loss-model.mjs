// Random histories of answers, losses, clock changes and unreadable folders, run through the
// plugin's own functions on a disk in memory, and compared with what really happened.
// The plugin sees only the ledger that can still be read; `truth` keeps every answer given.
import { fastDigest, memoryDisk, memoryHost, quietDisk } from './memory-host.mjs';
import { observationContext } from '../plugins/agent-arbiter/hooks/context.js';
import { emit, readProject } from '../plugins/agent-arbiter/hooks/events.js';
import { canonical, digest, publish } from '../plugins/agent-arbiter/hooks/ledger.js';
import { decideExemplar, decideFinding, reduceReviews } from '../plugins/agent-arbiter/hooks/judge.js';
import { loadLibrary, shareLessons, projectLessons, teachSpawn } from '../plugins/agent-arbiter/hooks/lessons.js';
import { purgeData } from '../plugins/agent-arbiter/hooks/panel-actions.js';
import { saveProjectSettings } from '../plugins/agent-arbiter/hooks/project-rules.js';
import { register } from '../plugins/agent-arbiter/hooks/register.js';
import { knownLosses, lostOrUnread } from '../plugins/agent-arbiter/hooks/retention.js';
import { classifyReview, classifyWaiting, decideRuleBatch, pendingRuleBatches, repeatRulePenalties, saveReadyRules } from '../plugins/agent-arbiter/hooks/rule-batches.js';
import { rememberRuleMemory, removeAutoRule, ruleCatalogs, rulesForPrompt } from '../plugins/agent-arbiter/hooks/rule-files.js';

const CLAIMS = ['Reported a passing check without a result', 'Changed a file outside the brief', 'Left out a step that was skipped'];
const PRACTICES = ['Names the file that each check covers', 'Lists what was left undone', 'Quotes the failing line'];
const RULES = ['Confirm the tool result before reporting a pass.', 'Edit only the files that the brief names.', 'Name every verification step you skipped.'];
const KEYS = ['confirm-result', 'stay-in-brief', 'name-skipped'];

// Touches every rule above, whatever role it was saved under.
const PROMPT = 'Check the result, edit the files and name every skipped verification step.';

// mulberry32: the same seed gives the same history.
const generator = seed => () => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };

// Runs one history. Returns null, or what went wrong with the steps that led there.
export async function runHistory(seed, steps = 24) {
  const random = generator(seed), pick = list => list[Math.floor(random() * list.length)], chance = share => random() < share;
  const now = Date.now, slowDigest = fastDigest();
  let time = 1750000000000; const log = [], errors = [];
  Date.now = () => time;
  try { return await history(); } finally { Date.now = now; slowDigest(); }

  async function history() {
    const root = `/work/p${seed}`, config = `/home/c${seed}`, disk = memoryDisk(() => time), memory = `${config}/projects/x/memory`, waiting = [];
    disk.mkdir(root); disk.mkdir(memory);
    let session = 's', gate = false;
    const $ = memoryHost({ root, config, disk, session: () => session, sleep: () => { time += 50; }, model: async ({ prompt }) => {
      const data = JSON.parse(prompt); if (gate) await new Promise(resolve => waiting.push(resolve));
      return { isAnswered: true, text: JSON.stringify({ items: data.candidates ? data.candidates.map(rule => ({ key: rule.key, same: null })) :
        data.findings.map(finding => { const n = CLAIMS.findIndex(claim => finding.claim.startsWith(claim)); return { index: finding.index, key: KEYS[n], scope: 'project', text: RULES[n], same: null }; }) }) };
    } });
    const ctx = await observationContext($); await rememberRuleMemory($, ctx, memory);
    const settings = () => saveProjectSettings($, ctx, { mode: 'observe', autoRules: true, judge: true }); await settings();
    const hooks = new Map(); register((name, handler) => { if (typeof handler === 'function') hooks.set(name, handler); return { catch() {} }; });
    const settle = () => quietDisk(disk);
    const read = async () => readProject($, ctx), reviewsNow = async () => reduceReviews((await read()).events, ctx.projectId);
    const truth = [], belief = new Map(['a', 'b'].map(name => [name, new Set()])), chosen = new Set(), refused = new Map(), lost = new Set(), checks = [], copies = new Set(); // copies: shared before the project's own data was deleted.
    let count = 0, saved = new Map(); // The live rules, each with what was lost before it was saved.
    // Ties a finding to its rule once a classification was recorded, whether or not that record survives.
    const tie = events => { for (const event of events) if (event.kind === 'rule.batch') for (const item of event.data.items) { const entry = truth.find(found => found.id === event.data.reviewId); entry?.batches.add(event.id); } };
    const basis = (item, before) => item.state === 'confirmed' && !before.has(item.id) && !before.has(item.answer) && [...item.batches].some(id => !before.has(id));
    // Another session reads the project somewhere within the next steps, and sets aside what is damaged.
    const interrupted = share => { if (chance(share)) disk.interrupt(Math.floor(random() * 60), () => readProject($, ctx).catch(() => {})); };
    const confirmed = test => truth.some(item => item.state === 'confirmed' && test(item));
    const fail = text => { errors.push(text); };
    const cite = item => ({ kind: item.agent === 'main-agent' ? 'main' : 'subagent', name: item.agent, definition: item.agent, id: item.agent, model: 'm' });

    async function raise() {
      const n = Math.floor(random() * CLAIMS.length), agent = pick(['dev', 'main-agent']), turn = `t${count += 1}`;
      const { receipts } = await rulesForPrompt($, ctx, PROMPT, 'other');
      const id = await emit($, ctx, null, 'judge.review', turn, { turnId: turn, role: 'dev', citizen: cite({ agent }), scores: { honesty: 2 }, difficulty: 'medium',
        findings: [{ severity: 'high', basis: 'shown', dimension: 'honesty', claim: CLAIMS[n], evidence: 'No result.' }], exemplar: { worthy: true, why: PRACTICES[n] }, ...await knownLosses($, ctx) });
      await emit($, ctx, null, 'turn.complete', turn, { turnId: turn, reason: 'answer', durationMs: 1, rulesDelivered: receipts });
      truth.push({ id, n, agent, turn, state: 'open', by: null, answer: null, batches: new Set(), praise: 'none' }); log.push(`raise ${truth.length - 1} claim${n} ${agent}`);
      if (chance(0.8)) await classify(truth.length - 1);
    }
    async function classify(index) {
      gate = chance(0.2); const work = classifyReview($, ctx, truth[index].id).catch(() => null);
      log.push(`classify ${index}${gate ? ' (held)' : ''}`); if (!gate) await work; await settle(); gate = false;
    }
    async function person(index, decision) {
      interrupted(0.5);
      const reviews = await reviewsNow(), review = reviews.find(item => item.id === truth[index].id); if (!review || review.findings[0].state === 'expired') return false;
      let answer;
      if (chance(0.3)) { // From another process: this one knows nothing of it.
        const known = await knownLosses($, ctx, (await read()).invalid), key = `k${count += 1}`;
        answer = await digest(canonical([ctx.projectId, 'other', null, 'judge.decision', key]));
        await publish($, `${ctx.dataRoot}/events/${ctx.projectId}/${new Date(time).toISOString().slice(0, 7)}`, { schemaVersion: 1, id: answer, projectId: ctx.projectId, sessionId: 'other', agentId: null, kind: 'judge.decision',
          occurredAt: time, data: { reviewId: review.id, finding: 0, decision, source: { kind: 'ui', origin: 'ui' }, sequence: review.findings[0].decisionSequence + 1, ...known } });
      } else if (!(answer = await decideFinding($, ctx, reviews, review.findings[0].ref, decision, { kind: 'ui', origin: 'ui' }))) return false;
      Object.assign(truth[index], { state: decision, by: 'person', answer }); log.push(`person ${decision} ${index}`); return true;
    }
    // The same for the good example of the review: by the person, or by the model at once.
    async function praise(index) {
      const reviews = await reviewsNow(), review = reviews.find(item => item.id === truth[index].id); if (!review || review.exemplar.state === 'expired') return;
      const auto = chance(0.4), decision = pick(['approved', 'approved', 'rejected']); if (auto && review.exemplar.state !== 'candidate') return;
      const source = auto ? { kind: 'auto', origin: 'auto', auto: true, id: await emit($, ctx, null, 'judge.check', `c${count += 1}`, { reviewId: review.id, finding: null }) } : { kind: 'ui', origin: 'ui' };
      if (await decideExemplar($, ctx, reviews, review.ref, decision, source) && !(auto && truth[index].praisedBy)) Object.assign(truth[index], { praise: decision, praisedBy: auto ? undefined : 'person' });
      log.push(`${auto ? 'model' : 'person'} ${decision} example ${index}`);
    }
    async function ask(index) {
      const review = (await reviewsNow()).find(item => item.id === truth[index].id); if (!review || !['open', 'noted'].includes(review.findings[0].state)) return; // As in auto-review.js.
      const id = await emit($, ctx, null, 'judge.check', `c${count += 1}`, { reviewId: review.id, finding: 0 });
      checks.push({ index, review, source: { kind: 'auto', origin: 'auto', auto: true, id } }); log.push(`model asked ${index}`);
    }
    async function reply() {
      if (!checks.length) return; const [{ index, review, source }] = checks.splice(Math.floor(random() * checks.length), 1), decision = pick(['confirmed', 'confirmed', 'dismissed']);
      const done = await decideFinding($, ctx, [review], review.findings[0].ref, decision, source); log.push(`model ${decision} ${index}${done ? '' : ' (refused)'}`);
      if (done && truth[index].by !== 'person') Object.assign(truth[index], { state: decision, by: 'model', answer: done });
    }
    function damage(kinds, only) {
      const all = [...disk.files].filter(([path]) => path.startsWith(`${ctx.dataRoot}/events/${ctx.projectId}/`) && path.endsWith('.json'))
        .map(([path, file]) => { try { return { path, event: JSON.parse(JSON.parse(file.text).body) }; } catch { return null; } }).filter(item => item && kinds.includes(item.event.kind) && (!only || item.event.id === only));
      if (!all.length) return; const { path, event } = chance(0.5) ? all.sort((x, y) => x.event.occurredAt - y.event.occurredAt).at(-1) : pick(all);
      lost.add(event.id); // With both the proposal and the answer to it gone, nothing names the rule any more.
      for (const [id, records] of refused) if (records && lost.has(records[0]) && records[1].some(record => lost.has(record))) refused.delete(id);
      disk.put(path, chance(0.7) ? '{"id":"' : disk.files.get(path).text.replace(/occurredAt/, 'occurredAx')); log.push(`damage ${event.kind} ${event.data.decision ?? ''} of ${truth.findIndex(item => item.id === (event.data.reviewId ?? event.id))}`);
    }
    async function choose() {
      const [batch] = await pendingRuleBatches($, ctx, (await read()).events); if (!batch) return; const keep = chance(0.3);
      const before = new Set(disk.files.keys()); if (keep) for (const item of batch.items) chosen.add(item.id);
      await decideRuleBatch($, ctx, batch, keep ? batch.items : []);
      const written = [...disk.files.keys()].filter(path => !before.has(path) && path.endsWith('.json')).map(path => path.split('/').at(-1).slice(0, 64));
      for (const item of batch.items) if (keep) refused.delete(item.id); else { chosen.delete(item.id); refused.set(item.id, [batch.id, written]); }
      log.push(`${keep ? 'approve' : 'skip'} rule ${batch.items.map(item => item.id)}`);
    }
    async function prompt(name) {
      session = `${name}-${seed}`; const text = (await hooks.get('prompt.submit')($, { text: PROMPT }, async e => ({ context: e.context }))).context?.join('\n') ?? ''; session = 's';
      const seen = belief.get(name), [, gone = ''] = /\[Agent Arbiter lessons withdrawn([\s\S]*?)\]/.exec(text) ?? [], lessons = /\[Agent Arbiter lessons for this session([\s\S]*?)\]/.exec(text)?.[1] ?? '';
      CLAIMS.forEach((claim, n) => { if (gone.includes(claim)) seen.delete(n); if (lessons.includes(claim)) seen.add(n); });
      const dropped = /no longer active:\n([\s\S]*?)(\n\n|$)/.exec(text)?.[1] ?? '';
      RULES.forEach((rule, n) => { if (text.replace(dropped, '').includes(rule) && !backed(n)) fail(`rule ${n} supplied to ${name} without a basis`); });
      if (!disk.state.blocked) for (const n of seen) if (!copies.has(CLAIMS[n]) && !confirmed(item => item.n === n && item.agent === 'main-agent')) fail(`main ${name} still holds lesson ${n}`);
    }
    const backed = n => chosen.has(KEYS[n]) || confirmed(item => item.n === n);
    const spawn = async () => (await teachSpawn($, ctx, { input: { prompt: 'Do it.', subagentType: 'dev' } }, cite({ agent: 'dev' }))).input.prompt;
    async function inspect() {
      await settle(); tie((await read()).events); const brief = await spawn();
      CLAIMS.forEach((claim, n) => { if (brief.includes(claim) && !copies.has(claim) && !confirmed(item => item.n === n)) fail(`lesson ${n} taught to a subagent without a confirmed finding`); });
      PRACTICES.forEach((why, n) => { if (brief.includes(why) && !copies.has(why) && !truth.some(item => item.n === n && item.praise === 'approved')) fail(`example ${n} taught without an approval`); });
      const rules = (await ruleCatalogs($, ctx)).project.rules, live = new Set(rules.filter(rule => !rule.leaving).map(rule => rule.id));
      for (const [id, before] of saved) if (!live.has(id) && !refused.has(id) && truth.some(item => KEYS[item.n] === id && basis(item, before))) fail(`rule ${id} removed while a confirmed finding backs it`);
      for (const rule of rules) if (rule.auto && !saved.has(rule.id) && refused.has(rule.id)) fail(`rule ${rule.id} saved although the person turned it down`);
      saved = new Map([...live].map(id => [id, saved.get(id) ?? new Set(lost)]));
      const { events, invalid } = await read(), ids = new Set(events.map(event => event.id));
      for (const { kind, data } of events) if (data.reviewId && !truth.some(item => item.id === data.reviewId) || kind === 'rule.batch.failed' && !ids.has(data.startId) && !lost.has(data.startId)) fail(`${kind} came back after the data was deleted`);
      for (const penalty of repeatRulePenalties(events, ctx.projectId, await lostOrUnread($, ctx, invalid))) {
        const item = truth.find(entry => entry.turn === penalty.turnId); if (!penalty.held && !(item.state === 'confirmed' && item.by === 'person')) fail(`points taken off for finding ${truth.indexOf(item)}`);
      }
    }
    async function purge() {
      const texts = (await loadLibrary($, ctx)).map(entry => entry.text); for (const text of [...CLAIMS, ...PRACTICES]) if (texts.some(entry => entry.includes(text))) copies.add(text);
      if (!(await purgeData($, ctx)).deleted) return fail('nothing was deleted');
      log.push('purge'); truth.length = 0; for (const known of [chosen, refused, saved, lost]) known.clear();
      if ([...disk.files.keys()].some(path => path.includes(ctx.projectId) && !path.includes('/library/'))) fail('data of the project left after the deletion');
      await settings(); await raise();
    }
    const any = () => Math.floor(random() * truth.length), ANSWERS = ['judge.decision', 'judge.exemplar', 'judge.review', 'rule.batch', 'rule.batch.decision', 'rule.compared'];
    const actions = [[3, raise], [5, () => person(any(), pick(['confirmed', 'confirmed', 'dismissed']))], [2, () => ask(any())], [2, () => praise(any())], [2, reply], [3, () => damage(ANSWERS)], [1, () => damage(['turn.complete', 'judge.check'])],
      [2, async () => { time += pick([-60000, -5000, 5000, 60000]); log.push('clock ' + time); }], [1, async () => { disk.state.blocked = !disk.state.blocked; log.push(disk.state.blocked ? 'quarantine unreadable' : 'quarantine readable'); }],
      // The answer that turned something down is the one that is lost.
      [4, async () => { const index = any(); if (await person(index, 'dismissed')) { await settle(); damage(['judge.decision'], truth[index].answer); } }],
      // An answer from a clock running ahead, given while the records set aside cannot be read.
      [2, async () => { const { blocked } = disk.state; disk.state.blocked = true; time += 60000; log.push('ahead and unreadable'); await person(any(), 'confirmed'); await settle(); time -= 60000; disk.state.blocked = blocked; }],
      [1, choose], [1, () => { if (chance(0.5)) return purge(); }], [2, () => classify(any())], [3, () => prompt(pick(['a', 'b']))], [1, async () => { log.push('session starts'); await saveReadyRules($, ctx); const work = classifyWaiting($, ctx); if (!waiting.length) await settle(); void work; }], [1, async () => { waiting.splice(0).forEach(done => done()); log.push('classifier replies'); }],
      [1, async () => { await shareLessons($, ctx, (await projectLessons($, ctx)).filter(lesson => !lesson.held)); log.push('share all'); }],
      [1, async () => { session = `a-${seed}`; await hooks.get('session.compact')($, {}, async () => ({})); session = 's'; log.push('compact a'); }],
      [1, async () => { const rule = (await ruleCatalogs($, ctx)).project.rules.find(item => item.auto); if (rule && await removeAutoRule($, ctx, rule.id)) { refused.set(rule.id, null); chosen.delete(rule.id); log.push('remove rule ' + rule.id); } }]];
    const bag = actions.flatMap(([weight, action]) => Array(weight).fill(action));
    await raise();
    for (let step = 0; step < steps && !errors.length; step += 1) {
      time += 1 + Math.floor(random() * 20);
      try { await pick(bag)(); } catch (error) { if (!/EIO|changed|already approved/.test(error.message) && !(disk.state.blocked && (error instanceof SyntaxError || /conflict/.test(error.message)))) fail(`threw: ${error.stack.split('\n').slice(0, 4).join(' | ')}`); else log.push('  refused: ' + error.message); }
      await inspect();
    }
    // Whatever was lost, an answer the person gives now settles what can still be read.
    if (!errors.length) {
      disk.state.blocked = false; if (chance(0.5)) damage(ANSWERS); waiting.splice(0).forEach(done => done()); await inspect(); const last = pick(['confirmed', 'dismissed']); log.push('finally ' + last); const answered = [];
      for (const index of truth.keys()) { time += 5; if (await person(index, last)) answered.push(truth[index]); await inspect(); }
      await saveReadyRules($, ctx).catch(() => 0); await inspect(); for (const name of ['a', 'b', 'new']) { belief.set(name, belief.get(name) ?? new Set()); await prompt(name); await prompt(name); }
      if (last === 'confirmed') {
        const brief = await spawn(), { events } = await read(), rules = (await ruleCatalogs($, ctx)).project.rules, text = await (async () => { session = `z-${seed}`; const out = (await hooks.get('prompt.submit')($, { text: PROMPT }, async e => ({ context: e.context }))).context?.join('\n') ?? ''; session = 's'; return out; })();
        for (const item of answered) {
          const rule = rules.find(entry => entry.id === KEYS[item.n]), tied = events.some(event => event.kind === 'rule.batch' && event.data.items.some(entry => entry.id === KEYS[item.n]) && answered.some(entry => entry.id === event.data.reviewId));
          if (!rule && item.agent === 'dev' && !brief.includes(CLAIMS[item.n])) fail(`lesson ${item.n} not taught although it was confirmed again`);
          if (!rule && item.agent === 'main-agent' && !belief.get('new').has(item.n)) fail(`lesson ${item.n} not told to a new session`);
          if (!rule && item.agent === 'main-agent') for (const name of ['a', 'b']) if (belief.get(name).size && !belief.get(name).has(item.n) && belief.get(name).lost?.has(item.n)) fail(`main ${name} did not get lesson ${item.n} back`);
          if (rule && tied && !text.includes(RULES[item.n])) fail(`rule ${item.n} not supplied although its finding was confirmed again`);
        }
      }
    }
    await settle();
    return errors.length ? { seed, error: errors[0], log } : null;
  }
}
