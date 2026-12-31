// The checklist is display data. All operations use stable IDs and are replayable
// from the routine ledger; no task state participates in policy or scoring.
import { emit, readProjectShared } from './events.js';
import { digest, canonical } from './ledger.js';
import { redact } from './privacy.js';
import { RETENTION_DAYS } from './retention.js';
import { redrawActivity } from './notes.js';

const LIMIT = 40;
const STATES = ['pending', 'in_progress', 'completed', 'skipped', 'failed'];
const queues = new Map();
export const CHECKLIST_TOOL = 'mcp__agent-arbiter__session_progress';
// The desktop app keeps the list under Claude's message with tools of its own.
const APP_PLAN = 'mcp__ccd_turn__update_plan', APP_DONE = 'mcp__ccd_turn__wrap_up';
export const NATIVE_TASKS = new Set(['TaskCreate', 'TaskUpdate', 'TaskList', 'TodoWrite', APP_PLAN, APP_DONE]);

function label(value) {
  if (typeof value !== 'string' || value.length > 512) throw new Error('Use short, plain task labels.');
  return [...redact(value).replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim()].slice(0, 120).join('');
}

function taskOf(value, source, required = false) {
  if (!value || typeof value.id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(value.id)) throw new Error('Invalid task ID.');
  const task = { id: source + ':' + value.id };
  if (required || value.label !== undefined) {
    task.label = label(value.label);
    if (!task.label) throw new Error('A new task needs a label.');
  }
  if (value.stage !== undefined) task.stage = label(value.stage);
  if (value.status !== undefined) {
    if (!STATES.includes(value.status) && !(source === 'native' && value.status === 'deleted')) throw new Error('Invalid task status.');
    task.status = value.status;
  }
  return task;
}

function replaceTasks(input, source, truncated = false) {
  if (!Array.isArray(input) || input.length > LIMIT) throw new Error('Use at most 40 tasks.');
  const tasks = input.map(value => taskOf(value, source, true));
  if (new Set(tasks.map(task => task.id)).size !== tasks.length) throw new Error('Duplicate task ID.');
  return { type: 'replace', source, tasks, ...(truncated ? { truncated: true } : {}) };
}

export function reportedOperation(input) {
  if ([input.tasks !== undefined, input.task !== undefined, input.clear === true].filter(Boolean).length !== 1) {
    throw new Error('Send one of tasks, task or clear.');
  }
  if (input.clear === true) return { type: 'clear', source: 'report' };
  if (input.tasks !== undefined) return replaceTasks(input.tasks, 'report');
  return { type: 'patch', source: 'report', task: taskOf(input.task, 'report') };
}

// A whole list as it is given: a task keeps its ID as long as its words stay the same.
async function listedTasks(list) {
  const ids = new Map(), tasks = [];
  for (const { content, status } of list.slice(0, LIMIT)) {
    // The app took this list as it is, so a task whose words cannot be used still keeps its place.
    const subject = label(typeof content === 'string' ? content.slice(0, 512) : '') || '…', key = (await digest(subject)).slice(0, 32);
    const position = (ids.get(key) ?? 0) + 1;
    ids.set(key, position);
    tasks.push({ id: key + '-' + position, label: subject, status: STATES.includes(status) ? status : 'pending' });
  }
  return replaceTasks(tasks, 'native', list.length > LIMIT);
}
// The app's tools move on in the list they were given: which task that is only the list so far tells.
function movedOn(input, state) {
  if (state?.source !== 'native' || !state.tasks.length) return null;
  const done = new Set(Array.isArray(input.done) ? input.done : []), finished = input.tool === APP_DONE;
  let tasks = state.tasks.map((task, index) => finished && !['failed', 'skipped'].includes(task.status) || done.has(index + 1) ||
    (input.advance === true || Number.isInteger(input.start)) && task.status === 'in_progress' && input.start !== index + 1 ? { ...task, status: 'completed' } : task);
  const next = Number.isInteger(input.start) ? input.start - 1 : input.advance === true ? tasks.findIndex(task => task.status === 'pending') : -1;
  tasks = tasks.map((task, index) => index === next ? { ...task, status: 'in_progress' } : task);
  // Said at the end of every turn, also about a list that was finished long ago.
  if (tasks.every((task, index) => task.status === state.tasks[index].status)) return null;
  return { type: 'replace', source: 'native', tasks: tasks.map(({ id, label, stage, status }) => ({ id, label, ...(stage !== undefined && { stage }), status })), ...(state.truncated && { truncated: true }) };
}

// live: whether the list so far is still shown.
export async function nativeOperation(input, reply, state = null, live = true) {
  if ([APP_PLAN, APP_DONE].includes(input.tool)) {
    if (!reply || reply.deny !== undefined || reply.isError) return null;
    return input.tool === APP_PLAN && Array.isArray(input.items) ? listedTasks(input.items) : input.tool === APP_DONE && !live ? null : movedOn(input, state);
  }
  const result = reply?.result;
  if (reply?.deny !== undefined || reply?.isError || !result) return null;
  if (input.tool === 'TaskCreate' && result.task) {
    return { type: 'patch', source: 'native', task: taskOf({ id: result.task.id, label: result.task.subject, status: 'pending' }, 'native', true) };
  }
  if (input.tool === 'TaskUpdate' && result.success === true && result.updatedFields?.length) {
    const status = result.statusChange?.to ?? (result.updatedFields.includes('status') ? input.status : undefined);
    const subject = result.updatedFields.includes('subject') ? input.subject : undefined;
    if (!status && subject === undefined) return null;
    return { type: 'patch', source: 'native', task: taskOf({ id: result.taskId, label: subject, status }, 'native') };
  }
  if (input.tool === 'TaskList' && Array.isArray(result.tasks)) {
    return replaceTasks(result.tasks.slice(0, LIMIT).map(task => ({ id: task.id, label: task.subject, status: task.status })), 'native', result.tasks.length > LIMIT);
  }
  if (input.tool === 'TodoWrite' && Array.isArray(result.newTodos)) return listedTasks(result.newTodos);
  return null;
}

const done = status => status === 'completed' || status === 'skipped';

function withTask(previous, patch, at) {
  const status = patch.status ?? previous?.status ?? 'pending';
  const changed = status !== previous?.status;
  const startedAt = changed && status === 'in_progress' ? at : previous?.startedAt ?? null;
  const endedAt = done(status) || status === 'failed' ? (changed ? at : previous?.endedAt ?? at) : null;
  return { ...previous, ...patch, status, startedAt, endedAt };
}

function apply(state, operation, at) {
  if (operation.type === 'clear') return { ...state, tasks: [], source: null, truncated: false };
  const tasks = state.source === operation.source ? state.tasks : [];
  if (operation.type === 'replace') {
    const previous = new Map(tasks.map(task => [task.id, task]));
    return { ...state, source: operation.source, truncated: operation.truncated === true, tasks: operation.tasks.map(task => withTask(previous.get(task.id), task, at)) };
  }
  if (operation.type !== 'patch' || !operation.task) return state;
  const patch = operation.task, existing = tasks.find(task => task.id === patch.id);
  if (patch.status === 'deleted') return { ...state, tasks: tasks.filter(task => task.id !== patch.id) };
  if (!existing && !patch.label) return state;
  if (!existing && tasks.length >= LIMIT) return operation.source === 'native' ? { ...state, truncated: true } : state;
  const task = withTask(existing, patch, at);
  return { ...state, source: operation.source, truncated: state.source === operation.source && state.truncated === true, tasks: existing ? tasks.map(row => row.id === task.id ? task : row) : [...tasks, task] };
}

function validStoredOperation(operation) {
  if (!operation || !['native', 'report'].includes(operation.source)) return false;
  if (operation.type === 'clear') return true;
  const taskIsValid = (task, requiredLabel) => task && typeof task.id === 'string' &&
    task.id.startsWith(operation.source + ':') && /^[\w-]{1,64}$/.test(task.id.split(':')[1]) &&
    (!requiredLabel && task.label === undefined || typeof task.label === 'string' && task.label.length > 0 && task.label.length <= 240) &&
    (task.stage === undefined || typeof task.stage === 'string' && task.stage.length <= 240) &&
    (task.status === undefined || STATES.includes(task.status) || operation.source === 'native' && task.status === 'deleted');
  if (operation.type === 'patch') return Boolean(taskIsValid(operation.task, false));
  return operation.type === 'replace' && (operation.truncated === undefined || operation.source === 'native' && operation.truncated === true) && Array.isArray(operation.tasks) &&
    operation.tasks.length <= LIMIT && operation.tasks.every(task => taskIsValid(task, true)) &&
    new Set(operation.tasks.map(task => task.id)).size === operation.tasks.length;
}

const usable = event => event.kind === 'progress.tasks' && event.agentId === null && Number.isSafeInteger(event.data?.revision) &&
  event.data.revision > 0 && validStoredOperation(event.data.operation);
const byRevision = (a, b) => a.data.revision - b.data.revision || a.occurredAt - b.occurredAt || a.id.localeCompare(b.id);
const replay = changes => changes.reduce((state, { data, occurredAt }) => ({ ...apply(state, data.operation, occurredAt), revision: data.revision }),
  { tasks: [], source: null, revision: 0 });
const changesOf = (events, sessionId) => events.filter(event => event.sessionId === sessionId && usable(event)).sort(byRevision);

// A list is as old as its last change: a task that was created long ago and finished since is still in it.
export function checklistOf(events, sessionId, now = Date.now()) {
  const cutoff = now - RETENTION_DAYS * 86400_000, changes = changesOf(events, sessionId);
  return replay(changes.some(event => event.occurredAt >= cutoff) ? changes : []);
}

// Whether the list can be told from this change on, given the list before it. What a new list leaves out
// of a task, its status or its stage, it takes from that one.
function startsAnew({ type, source, tasks }, before) {
  if (type === 'clear' || before.source !== source || !before.tasks.length && !before.truncated) return true;
  const known = new Map(before.tasks.map(task => [task.id, task]));
  return type === 'replace' && tasks.every(task => (task.status !== undefined || (known.get(task.id)?.status ?? 'pending') === 'pending') &&
    (task.stage !== undefined || known.get(task.id)?.stage === undefined));
}
// The records that the lists changed since the cutoff rest on: each from the last time before it that
// the list was written as a whole.
export function checklistRecords(events, cutoff) {
  const lists = new Map(), keep = new Set();
  for (const event of events) if (usable(event)) {
    if (!lists.has(event.sessionId)) lists.set(event.sessionId, []);
    lists.get(event.sessionId).push(event);
  }
  for (const changes of lists.values()) {
    const recent = changes.sort(byRevision).findIndex(event => event.occurredAt >= cutoff);
    if (recent < 0) continue;
    let base = 0, state = { tasks: [], source: null };
    for (const [index, { data, occurredAt }] of changes.slice(0, recent).entries()) {
      const next = apply(state, data.operation, occurredAt);
      // One that changed nothing leaves the list before it in place.
      if (next !== state && startsAnew(data.operation, state)) base = index;
      state = next;
    }
    for (const event of changes.slice(base)) keep.add(event.id);
  }
  return keep;
}

export function checklistSummary(state) {
  const tasks = state?.tasks ?? [], completed = tasks.filter(task => done(task.status)).length;
  return { total: tasks.length, completed, current: tasks.find(task => task.status === 'in_progress') ?? null,
    failed: tasks.find(task => task.status === 'failed') ?? null,
    truncated: state?.truncated === true,
    endedAt: !state?.truncated && completed && completed === tasks.length ? Math.max(...tasks.map(task => task.endedAt ?? 0)) : null };
}

// operation: or what makes one of the list as it is by then; null leaves the list alone.
export function saveChecklist($, ctx, id, wanted) {
  const scope = canonical([ctx.archiveRoot, ctx.projectId, ctx.sessionId]);
  const previous = queues.get(scope);
  const next = (previous ?? Promise.resolve()).catch(() => {}).then(async () => {
    const { events } = await readProjectShared($, ctx), state = replay(changesOf(events, ctx.sessionId));
    const operationId = await digest(id);
    if (events.some(event => event.kind === 'progress.tasks' && event.sessionId === ctx.sessionId && event.data.operationId === operationId)) return state;
    // Of a list that is no longer shown, the same words again show it anew.
    const live = checklistOf(events, ctx.sessionId).revision === state.revision;
    const operation = typeof wanted === 'function' ? await wanted(state, live) : wanted;
    if (!operation) return state;
    if (operation.type === 'patch' && operation.source === 'report' && !operation.task.label &&
        !state.tasks.some(task => task.id === operation.task.id)) throw new Error('Unknown task ID.');
    const updated = apply(state, operation, Date.now());
    if (updated === state || live && canonical(updated) === canonical(state)) return state;
    const revision = state.revision + 1;
    await emit($, ctx, null, 'progress.tasks', operationId, { revision, operationId, operation });
    redrawActivity($);
    const before = checklistSummary(state), after = checklistSummary(updated);
    const existingIds = new Set(live ? state.tasks.map(task => task.id) : []);
    const addedWork = updated.tasks.some(task => (task.status === 'pending' || task.status === 'in_progress') && !existingIds.has(task.id));
    const chime = after.endedAt !== null && before.endedAt === null ? 'checklist-done' :
      after.failed && !before.failed ? 'check-failed' : null;
    return { ...updated, revision, chime, addedWork };
  });
  queues.set(scope, next);
  return next.finally(() => { if (queues.get(scope) === next) queues.delete(scope); });
}

export async function registerChecklistTool($) {
  const tools = await $.tool.list();
  if (tools.some(tool => NATIVE_TASKS.has(tool.name))) return;
  const task = { type: 'object', required: ['id'], additionalProperties: false, properties: {
    id: { type: 'string', description: 'Stable ID, reused when the plan changes.' },
    label: { type: 'string', description: 'Short task label. Keep code, credentials and raw tool output out of labels.' },
    stage: { type: 'string' }, status: { type: 'string', enum: STATES },
  } };
  return $.tool.register({ name: 'session_progress',
    description: 'Optional session checklist for the main conversation. If enabled, send tasks to declare or revise the list, task to update an item, or clear to reset. Use it to report progress when native task tools are unavailable.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {
      tasks: { type: 'array', maxItems: LIMIT, items: { ...task, required: ['id', 'label'] } },
      task, clear: { type: 'boolean' },
    } },
  });
}
