// Keeps the ledger from growing without bound. Routine records (every tool
// call writes two) are removed after RETENTION_DAYS. What the court decided is
// kept: violations, releases, reviews, the person's decisions, and which agent
// ran as which citizen. A routine record a kept one cites as evidence stays too.
// The hardened (signed) ledger is never pruned: its cases must stay provable.
import { readProject } from './events.js';

export const RETENTION_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
const BATCH = 100;
// Only these kinds are ever removed; a kind not listed here is kept.
const ROUTINE = new Set(['tool.request', 'tool.result', 'turn.complete', 'session.start', 'spawn.request',
  'judge.reservation', 'judge.reservation.released', 'rule.decision', 'tool.consent', 'policy.preview', 'acceptance.delivery', 'progress.wait', 'progress.check', 'progress.tasks']);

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

// The routine events old enough to remove, given every event of the project.
export function prunable(events, now = Date.now(), days = RETENTION_DAYS) {
  const cutoff = now - days * DAY_MS, cited = citedIds(events), turns = citedMainTurns(events, cited);
  const obsolete = events.filter(event => ROUTINE.has(event.kind) && event.occurredAt < cutoff && !cited.has(event.id) &&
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

export async function pruneProject($, ctx, now = Date.now()) {
  if (ctx.signer || ctx.authConfigured || ctx.authError) return { removed: 0, parts: 0, skipped: 'hardened ledger is kept whole' };
  // cleanup = true also sweeps private part files a stopped writer left behind.
  const read = await readProject($, ctx, true);
  const old = prunable(read.events, now);
  let removed = 0;
  for (let index = 0; index < old.length; index += BATCH) {
    const paths = old.slice(index, index + BATCH).map(event =>
      `${ctx.dataRoot}/events/${ctx.projectId}/${new Date(event.occurredAt).toISOString().slice(0, 7)}/${event.id}.json`);
    const result = await $.process.run(['/bin/rm', '-f', ...paths]);
    if (result.exitCode === 0) removed += paths.length;
  }
  return { removed, parts: read.removed, kept: read.events.length - removed };
}

// Once a day per project, from any session. Never throws: maintenance that
// fails changes nothing and is tried again the next day.
export async function maintain($, ctx, now = Date.now()) {
  try {
    const marker = `${ctx.dataRoot}/events/${ctx.projectId}/.maintained`;
    if (await $.fs.exists(marker)) {
      const last = Number(await $.fs.read(marker));
      if (Number.isFinite(last) && now - last < DAY_MS) return null;
    }
    // Mark first, so two sessions starting together do not both prune.
    await $.fs.write(marker, String(now));
    return await pruneProject($, ctx, now);
  } catch { return null; }
}
