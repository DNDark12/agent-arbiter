// Keeps the ledger from growing without bound. Routine records (every tool
// call writes two) are removed after RETENTION_DAYS. What the court decided is
// kept: violations, releases, reviews, the person's decisions, and which agent
// ran as which citizen. A routine record a kept one cites as evidence stays too.
// The hardened (signed) ledger is never pruned: its cases must stay provable.
import { damagedRecords, invalidateProjectScan, noteUpkeep, readProject } from './events.js';
import { storeMark } from './ledger.js';
import { gateSettings } from './project-rules.js';
import { checklistRecords } from './checklist.js';

export const RETENTION_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const BATCH = 100;
// Only these kinds are ever removed; a kind not listed here is kept.
const ROUTINE = new Set(['tool.request', 'tool.result', 'tool.background', 'turn.complete', 'session.start', 'spawn.request',
  'judge.reservation', 'judge.reservation.released', 'judge.check', 'judge.check.released', 'rule.decision', 'tool.consent', 'policy.preview', 'acceptance.delivery', 'progress.wait', 'progress.check', 'progress.tasks']);

// The losses that may have changed what the ledger says about findings, practices and rules: a
// finding marked wrong reads as confirmed again once that answer is damaged. Routine records
// never hold an answer, and neither does the claim of a comparison, which is kept all the same:
// without it its questions would be asked anew. key names one loss, wherever the damaged record lies by now.
export async function lostRecords($, ctx, invalid) {
  return (await damagedRecords($, ctx, invalid)).filter(record => !ROUTINE.has(record.kind) && record.kind !== 'rule.compare.started')
    .map(({ id, at }) => ({ key: `${id.slice(0, 16)}@${Number.isFinite(at) ? Math.floor(at) : ''}`, at }));
}

// Stands for losses that cannot be listed: no answer is certain then.
export const UNREAD = Object.freeze([Object.freeze({ key: '', at: Infinity })]);
export async function lostOrUnread($, ctx, invalid) {
  try { return await lostRecords($, ctx, invalid); } catch { return UNREAD; }
}

// What a review, a proposal and an answer keep beside them: the losses known when they were
// written. None is known while they cannot be listed, so that any found later still counts.
export async function knownLosses($, ctx, invalid) {
  return { knownLost: (await lostOrUnread($, ctx, invalid)).filter(loss => loss.key).map(loss => loss.key) };
}

// Whether something written then came after every loss, so that nothing lost can have replaced
// it. A clock can be set back or run ahead, so its time decides only when it names no losses, as
// in records from before version 1.7.13.
export function outlasts(losses, knownLost, at) {
  return losses.every(loss => Array.isArray(knownLost) ? knownLost.includes(loss.key) : at > loss.at);
}

// The same for the answer recorded under an id. The person may have answered between a review and
// Arbiter's own answer to it, whenever the model was asked: that answer is as certain as the
// review is, and never stands in for one of the person that may be lost.
export function answeredSince(events, losses) {
  if (!losses.length) return () => true;
  const kept = new Map(events.filter(event => ['judge.decision', 'judge.exemplar', 'judge.review'].includes(event.kind)).map(event => [event.id, event]));
  return id => {
    const answer = kept.get(id), basis = answer?.data.source?.auto === true ? kept.get(answer.data.reviewId) : answer;
    return Boolean(basis) && outlasts(losses, basis.data.knownLost, basis.occurredAt);
  };
}

function citedIds(events) {
  const cited = new Set();
  const add = value => { if (typeof value === 'string') cited.add(value); };
  for (const event of events) {
    if (ROUTINE.has(event.kind)) continue;
    const data = event.data ?? {}, judgment = data.judgment ?? {};
    add(data.requestId); add(data.targetId);
    for (const list of [data.evidenceIds, data.dependencyIds, judgment.evidenceIds, judgment.dependencyIds]) {
      if (Array.isArray(list)) list.forEach(add);
    }
  }
  return cited;
}

// The order the history shows them in, also for events of the same millisecond.
const byTime = (left, right) => left.occurredAt - right.occurredAt || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
// The routine events old enough to remove, given every event of the project.
export function prunable(all, now = Date.now(), days = RETENTION_DAYS) {
  const events = [...all].sort(byTime);
  const cutoff = now - days * DAY_MS, cited = citedIds(events), turns = citedMainTurns(events, cited);
  const history=agentHistoryRecords(events), lists=checklistRecords(events,cutoff);
  const obsolete = events.filter(event => ROUTINE.has(event.kind) && event.occurredAt < cutoff && !cited.has(event.id) && !history.has(event.id) && !lists.has(event.id) &&
    !(event.kind === 'turn.complete' && event.agentId === null && turns.has(`${event.sessionId}:${event.data?.turnId}`)));
  const ids = new Set(obsolete.map(event => event.id)), retained = new Set(), starts = new Map();
  for (const event of events) {
    if (!ids.has(event.id)) retained.add(event.sessionId);
    if (event.kind === 'session.start' && (!starts.has(event.sessionId) || event.occurredAt < starts.get(event.sessionId).occurredAt)) {
      starts.set(event.sessionId, event);
    }
  }
  const first = new Set([...retained].map(session => starts.get(session)?.id).filter(Boolean));
  return obsolete.filter(event => !first.has(event.id));
}

// Spawn results are durable. Preserve the task and latest outcome they refer
// to, plus the last sign of later work if the run resumed without completing.
// events: in order, so the last one of a kind is the one the history shows.
function agentHistoryRecords(events){
  const key=(session,value)=>JSON.stringify([session,value]);
  const requests=new Map(),completed=new Map(),used=new Map(),spawns=[];
  for(const event of events){
    if(event.kind==='spawn.request' && event.data?.spawnAttemptId)
      requests.set(key(event.sessionId,event.data.spawnAttemptId),event.id);
    if(event.kind==='spawn.result' && event.data?.status==='started' && event.data.childAgentId)spawns.push(event);
    if(!event.agentId)continue;
    const actor=key(event.sessionId,event.agentId);
    if(event.kind==='turn.complete')completed.set(actor,event);
    if(event.kind==='tool.request')used.set(actor,event);
  }
  const keep=new Set();
  for(const spawn of spawns){
    const {sessionId,data}=spawn,actor=key(sessionId,data.childAgentId);
    const request=requests.get(key(sessionId,data.spawnAttemptId)),end=completed.get(actor),last=used.get(actor);
    if(request)keep.add(request);
    if(end)keep.add(end.id);
    if(end && last?.occurredAt>end.occurredAt)keep.add(last.id);
  }
  return keep;
}

// A main-agent turn is cited by its turn id: by a review of it, or by a kept
// tool request (a warning's evidence) made during it. Its score row needs it.
function citedMainTurns(events, cited) {
  const turns = new Set();
  for (const event of events) {
    if (event.agentId !== null || typeof event.data?.turnId !== 'string') continue;
    if (event.kind === 'judge.review' || event.kind === 'tool.request' && cited.has(event.id)) turns.add(`${event.sessionId}:${event.data.turnId}`);
  }
  return turns;
}

export async function pruneProject($, ctx, now = Date.now(), breathe = null) {
  if (ctx.signer || ctx.authConfigured || ctx.authError) return { removed: 0, parts: 0, skipped: 'hardened ledger is kept whole' };
  // cleanup = true also sweeps private part files a stopped writer left behind.
  const read = await readProject($, ctx, true, undefined, breathe);
  const old = prunable(read.events, now);
  let removed = 0;
  for (let index = 0; index < old.length; index += BATCH) {
    const paths = old.slice(index, index + BATCH).map(event =>
      `${ctx.dataRoot}/events/${ctx.projectId}/${new Date(event.occurredAt).toISOString().slice(0, 7)}/${event.id}.json`);
    const result = await $.process.run(['/bin/rm', '-f', ...paths]);
    if (result.exitCode === 0) removed += paths.length;
    if (index + BATCH < old.length) await breathe?.();
  }
  // The folder of an earlier month changed: what the band and the panel share still lists them.
  if (old.length) invalidateProjectScan(ctx);
  return { removed, parts: read.removed, kept: read.events.length - removed };
}

// Once a day for the marker's project. False when it ran already or the data was deleted meanwhile.
async function doneToday($, marker, now) {
  if (!await $.fs.exists(marker)) return false;
  const last = Number(await $.fs.read(marker));
  return Number.isFinite(last) && now - last < DAY_MS;
}
async function dueUpkeep($, ctx, marker, now) {
  if (await doneToday($, marker, now)) return false;
  // Mark first, so two sessions starting together do not both prune.
  return noteUpkeep($, ctx, marker, String(now));
}

// A project nobody opens keeps its records otherwise: a few a day are pruned from whichever
// session starts, the longest unpruned first. A hardened project is left, as is one whose
// settings cannot tell that it is not.
const OTHERS_A_DAY = 3;
const OTHERS_DELAY_MS = 1500;
const BETWEEN_PROJECTS_MS = 250;
// The person is at work meanwhile: a long history is read in parts.
const BREATH_MS = 5;
// Not every host has a clock: the work goes on without the wait.
async function pause($, ms) { try { await $.clock.sleep(ms); } catch { /* No wait. */ } }
async function maintainOthers($, ctx, now) {
  try {
    if (ctx.signer || ctx.authConfigured || ctx.authError) return;
    const marker = `${ctx.dataRoot}/.maintained-others`;
    if (await doneToday($, marker, now)) return;
    // Waited for first: a session that is over by then leaves the day's turn to the next one.
    await pause($, OTHERS_DELAY_MS);
    if (!await dueUpkeep($, ctx, marker, now)) return;
    const folder = `${ctx.dataRoot}/events`, waiting = [];
    for (const entry of await $.fs.list(folder)) {
      if (entry.kind !== 'dir' || entry.isLink || !/^[a-f0-9]{64}$/.test(entry.name) || entry.name === ctx.projectId) continue;
      let last = 0;
      try { last = Number(await $.fs.read(`${folder}/${entry.name}/.maintained`)) || 0; } catch { /* Never pruned. */ }
      // The mark as it is now: a deletion that comes while others are pruned takes or changes it.
      if (now - last >= DAY_MS) waiting.push({ projectId: entry.name, last, mark: await storeMark($, { ...ctx, projectId: entry.name }).catch(() => undefined) });
    }
    let pruned = 0;
    for (const { projectId, mark } of waiting.sort((left, right) => left.last - right.last)) {
      if (pruned === OTHERS_A_DAY) return;
      try {
        const other = { ...ctx, projectId, mark: undefined };
        const { settings, problem } = await gateSettings($, other);
        if (problem || settings.hardened) continue;
        // A mark that cannot be read is no leave to write. Without one, only the folder shows the data is there.
        if (mark === undefined) continue;
        if (mark) other.mark = mark;
        else if (!await $.fs.exists(`${folder}/${projectId}`)) continue;
        if (!await noteUpkeep($, other, `${folder}/${projectId}/.maintained`, String(now))) continue;
        pruned += 1;
        await pruneProject($, other, now, () => pause($, BREATH_MS));
        if (pruned < OTHERS_A_DAY && waiting.at(-1)?.projectId !== projectId) await pause($, BETWEEN_PROJECTS_MS);
      } catch { /* The others are still pruned. */ }
    }
  } catch { /* As for the opened project. */ }
}

// Once a day per project, from any session. Never throws: maintenance that
// fails changes nothing and is tried again the next day. Returns what was
// pruned of the opened project.
export async function maintain($, ctx, now = Date.now()) {
  let result = null;
  try {
    if (await dueUpkeep($, ctx, `${ctx.dataRoot}/events/${ctx.projectId}/.maintained`, now)) result = await pruneProject($, ctx, now);
  } catch { /* Tried again tomorrow. */ }
  await maintainOthers($, ctx, now);
  return result;
}
