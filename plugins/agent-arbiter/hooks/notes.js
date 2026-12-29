import { emit } from './events.js';
import { redact } from './privacy.js';

// What Arbiter decided about each tool call it stopped to look at, for the
// short note drawn under that call's row. Process memory only: a row from an
// earlier session draws without one.
const MAX_NOTES = 500;
const notes = new Map();

export function noteDecision(toolUseId, ruleIds, outcome) {
  if (typeof toolUseId !== 'string' || !toolUseId || !Array.isArray(ruleIds) || !ruleIds.length) return;
  notes.delete(toolUseId);
  notes.set(toolUseId, { ruleIds: [...ruleIds], outcome });
  while (notes.size > MAX_NOTES) notes.delete(notes.keys().next().value);
}

export function decisionNote(toolUseId) { return notes.get(toolUseId) ?? null; }
export function forgetNotes() { notes.clear(); }

const active = new Map();
const speeds = new Map();
const waitTicks = new Map();
const speedTicks = new Map();
const SPEED_WINDOW = 60000;
function clearSpeedTick(scope) {
  try { speedTicks.get(scope)?.cancel(); } catch { /* Best effort. */ }
  speedTicks.delete(scope);
}
const activityScope = ctx => JSON.stringify([ctx.archiveRoot, ctx.projectId, ctx.sessionId]);

export function redrawActivity($) {
  try { $.ui.invalidate('ui.render'); } catch { /* Best effort. */ }
}

// Bash may return a job ID before its process ends. Keep completion IDs too: a quick
// job can notify the session before the tool hook receives its result.
const background = new Map();
export const taskId = id => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id);

function recordBackground($, sessionId, id, running, shown = {}) {
  const key = JSON.stringify([sessionId, id]), prior = background.get(key);
  if (prior && (!prior.running || running)) return;
  background.set(key, { sessionId, id, running, ...shown });
  if (background.size > 512) {
    const finished = [...background].find(([, item]) => !item.running);
    background.delete(finished?.[0] ?? background.keys().next().value);
  }
  if (running || prior?.running) redrawActivity($);
}

// What a call says it is for, as one short line without secrets.
export const shortLine = text => typeof text !== 'string' ? '' :
  [...redact(text).replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim()].slice(0, 120).join('');

// The name is for the band alone and never stored: what the call says it does, or else its programs.
export function startBackgroundCommand($, sessionId, id, { description, programs = [], startedAt = Date.now() } = {}) {
  if (!taskId(id)) return;
  recordBackground($, sessionId, id, true, { label: shortLine(description) || programs.join(', '), startedAt });
}

// What a native notification says about a task that was left running: its ID and how it ended.
export function endedTask(text) {
  if (typeof text !== 'string') return null;
  const id = /^<task-notification>\s*<task-id>([a-zA-Z0-9_-]{1,128})<\/task-id>/.exec(text)?.[1];
  const status = /^<status>(completed|failed|stopped|killed)<\/status>\s*$/m.exec(text)?.[1];
  return id && status ? { task: id, status: status === 'killed' ? 'stopped' : status } : null;
}
// The task a call left running, be it a command, an agent or a workflow: its result comes later.
export function startedTask(result) {
  const id = result?.backgroundTaskId ?? (result?.status === 'async_launched' ? result.taskId ?? result.agentId : null);
  return taskId(id) ? id : null;
}

export function endBackgroundCommand($, sessionId, id) {
  if (taskId(id)) recordBackground($, sessionId, id, false);
}

// Newest first by the start shown: one moved to the background late may have started before others.
export function backgroundCommands(ctx) {
  return [...background.values()].filter(item => item.sessionId === ctx.sessionId && item.running).reverse()
    .sort((left, right) => right.startedAt - left.startedAt);
}

function activities(ctx) {
  const scope = activityScope(ctx);
  return [...active.values()].filter(item => item.scope === scope);
}

function syncWaitTick($, ctx) {
  const scope = activityScope(ctx);
  const ticker = waitTicks.get(scope);
  if (!pendingWaits(ctx).length) {
    try { ticker?.cancel(); } catch { /* Best effort. */ }
    waitTicks.delete(scope);
  } else if (!ticker) {
    try { waitTicks.set(scope, $.clock.every(5000, () => redrawActivity($))); } catch { /* Best effort. */ }
  }
}

export function currentActivity(ctx, actor) {
  return activities(ctx).findLast(item => item.actor === actor && item.kind === 'tool') ?? null;
}

export function pendingWaits(ctx) {
  return activities(ctx).filter(item => item.kind !== 'tool');
}

export function outputRate(ctx, now = Date.now()) {
  const sample = speeds.get(activityScope(ctx));
  return sample && now - sample.at < SPEED_WINDOW ? sample.rate : null;
}

export function recordOutputRate($, ctx, tokens, ms) {
  if (!Number.isFinite(tokens) || tokens <= 0 || !Number.isFinite(ms) || ms < 100) return;
  const scope = activityScope(ctx);
  clearSpeedTick(scope);
  speeds.delete(scope);
  const sample = { rate: tokens * 1000 / ms, at: Date.now() };
  speeds.set(scope, sample);
  if (speeds.size > 40) {
    const oldest = speeds.keys().next().value;
    speeds.delete(oldest);
    clearSpeedTick(oldest);
  }
  try {
    speedTicks.set(scope, $.clock.every(SPEED_WINDOW, () => {
      if (speeds.get(scope) !== sample) return;
      speeds.delete(scope);
      clearSpeedTick(scope);
      redrawActivity($);
    }));
  } catch { /* The next render still checks expiry. */ }
  redrawActivity($);
}

export function beginActivity($, ctx, actor, id, kind, label, startedAt = Date.now()) {
  const scope = activityScope(ctx), key = JSON.stringify([scope, actor, kind, id]);
  const item = { scope, actor, id, kind, label: redact(label).slice(0, 70), startedAt, key,
    episode: kind === 'tool' ? null : crypto.randomUUID() };
  active.delete(key);
  active.set(key, item);
  if (active.size > 512) {
    const oldest = active.keys().next().value, scope = active.get(oldest).scope;
    active.delete(oldest);
    if (![...active.values()].some(entry => entry.scope === scope && entry.kind !== 'tool')) {
      try { waitTicks.get(scope)?.cancel(); } catch { /* Best effort. */ }
      waitTicks.delete(scope);
    }
  }
  redrawActivity($);
  return (endedAt = Date.now()) => {
    if (active.get(key) !== item) return null;
    active.delete(key);
    redrawActivity($);
    return { kind, startedAt, endedAt: Math.max(startedAt, endedAt), episode: item.episode };
  };
}

async function saveWait($, ctx, actor, id, wait) {
  if (!wait || wait.kind === 'tool') return;
  const { episode, ...interval } = wait;
  try { await emit($, ctx, actor, 'progress.wait', `${wait.kind}:${id}:${episode}`, interval); }
  catch { /* Progress evidence cannot change an approval or tool result. */ }
  redrawActivity($);
}

export function beginWait($, ctx, actor, id, kind) {
  const finish = beginActivity($, ctx, actor, id, kind, '');
  syncWaitTick($, ctx);
  return () => {
    const wait = finish();
    syncWaitTick($, ctx);
    return saveWait($, ctx, actor, id, wait);
  };
}

export function endActorActivity($, ctx, actor, now = Date.now()) {
  const saves = [];
  for (const item of activities(ctx)) {
    if (item.actor !== actor) continue;
    active.delete(item.key);
    if (item.episode) saves.push(saveWait($, ctx, actor, item.id, { kind: item.kind, startedAt: item.startedAt,
      endedAt: Math.max(item.startedAt, now), episode: item.episode }));
  }
  syncWaitTick($, ctx);
  redrawActivity($);
  return Promise.all(saves);
}

export function forgetActivity(ctx, all = false) {
  const matches = scope => {
    if (all) return true;
    const [archive, project] = JSON.parse(scope);
    return archive === ctx.archiveRoot && project === ctx.projectId;
  };
  for (const [key, item] of active) {
    if (matches(item.scope)) active.delete(key);
  }
  for (const scope of speeds.keys()) if (matches(scope)) {
    speeds.delete(scope);
    clearSpeedTick(scope);
  }
  for (const [scope, ticker] of waitTicks) {
    if (!matches(scope)) continue;
    try { ticker.cancel(); } catch { /* Best effort. */ }
    waitTicks.delete(scope);
  }
}
