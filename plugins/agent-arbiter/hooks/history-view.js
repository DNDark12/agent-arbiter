// How a session's timeline is drawn, shared by the band and the panel: one row
// per run, a gutter for the parent branch, the role's icon, the agent's
// name, and how the run went.
import { t, currentLanguage } from './i18n.js';
import { durationText } from './history.js';
import { COLORS, RUN_COLORS, markedRow, roleIcon, runningTime, stateMark, svgOf, agentTreeGutterSvg, wrappedRows } from './visuals.js';
import { checklistSummary } from './checklist.js';

export const runState = agent => agent.detained ? 'detained' : agent.status;
const shortModel = model => typeof model === 'string' ? model.replace(/^claude-/, '').replace(/-\d{8}$/, '') : '';

export const retainedCalls = count => t(count ? 'history.toolsRetained' : 'history.toolsArchived', { count });

// The facts after the name, most telling first: how it ended, how long, how much it did.
export function runFacts(agent) {
  const calls = agent.toolDetailsMayBePruned ? retainedCalls(agent.calls) : t('history.calls', { count: agent.calls });
  return [t('history.status.' + runState(agent)), durationText(agent.durationMs), calls,
    ...(agent.violations.length ? [t('history.violations', { count: agent.violations.length })] : []),
    ...(agent.quality !== null ? [t('history.quality', { value: agent.quality })] : []),
    ...(agent.withdrawn ? [t('history.qualityWithdrawn')] : [])].filter(Boolean).join(' · ');
}

// agent: a run from sessionTimeline, or a period of the main thread ({ main: true, model, turns, calls }).
export function timelineRow(h, surface, agent, { tree = null, hasChildren = false, onPress = null, size = 18, key, effects = true, columns = 80 } = {}) {
  const Svg = svgOf(h, surface), main = agent.main === true;
  const root = main || agent.missingParent === true, parents = tree?.ancestors.map(row => row.nextSibling) ?? [];
  const color = main ? '#E9A23B' : agent.missingParent ? RUN_COLORS.unfinished : RUN_COLORS[runState(agent)] ?? RUN_COLORS.done;
  // A run leads with its task, the type beside it. In the tree the id tells two alike apart.
  const label = agent.task || agent.name;
  const name = main ? t('pane.agentKind.main') : tree ? `${label} · ${agent.agentId.slice(0, 8)}` : label;
  // Of a session older than what is kept, a zero is not known to be one.
  const facts = main ? [shortModel(agent.model), agent.pruned && !agent.turns ? '' : t('history.turns', { count: agent.turns }),
    agent.pruned ? retainedCalls(agent.calls) : t('history.calls', { count: agent.calls })].filter(Boolean).join(' · ')
    : [agent.task ? agent.name : '', shortModel(agent.model), runFacts(agent)].filter(Boolean).join(' · ');
  // A narrow panel puts what does not fit on the next line; the branch line follows it down.
  const cells = Math.max(12, columns - 5 - (tree ? 3 * (parents.length + 1) : 0));
  const rows = agent.missingParent || !(root || tree) ? 1 : wrappedRows([name, ...(main ? [] : [t('role.' + agent.role)]), facts], cells, Boolean(Svg));
  let gutter;
  if (Svg && (root || tree)) {
    const drawn = agentTreeGutterSvg({ parents, nextSibling: tree?.nextSibling, hasChildren, color, root, rows });
    gutter = Svg({ source: drawn.source, alt: '', width: drawn.width, height: drawn.height });
  } else if (root || tree) gutter = h.Text({ dimColor: true, children: (root ? '◆ ' :
    parents.map(continues => continues ? '│  ' : '   ').join('') + (tree.nextSibling ? '├─ ' : '└─ ')) +
    ('\n' + (root ? hasChildren ? '│ ' : '  ' : parents.map(continues => continues ? '│  ' : '   ').join('') + (tree.nextSibling ? '│  ' : '   '))).repeat(rows - 1) });
  if (agent.missingParent) return h.Box({ key: 'history-missing-root', flexDirection: 'row', alignItems: 'center', gap: 1,
    children: [gutter, h.Text({ dimColor: true, children: t('history.parentUnavailable') })] });
  const icon = roleIcon(h, surface, main ? 'main' : agent.role, size, agent.detained ? { detained: true } : { animate: effects && agent.status === 'running' }, main ? t('pane.agentKind.main') : t('role.' + agent.role));
  const runKey = key ?? 'run:' + (agent.agentId ?? 'main');
  const title = h.Text({ bold: true, children: name });
  return h.Box({ key: onPress ? 'row:' + runKey : runKey, flexDirection: 'row', alignItems: rows > 1 ? 'flex-start' : 'center', gap: 1, children: [
    ...(gutter ? [h.Box({ flexShrink: 0, children: [gutter] })] : []), h.Box({ flexShrink: 0, children: [icon] }),
    h.Box({ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', columnGap: 1, flexGrow: 1, flexShrink: 1, minWidth: 0, children: [
    onPress ? h.Button({ key: runKey, plain: true, onPress, children: [title] }) : title,
    ...(main ? [] : [h.Text({ color, children: t('role.' + agent.role) })]),
    h.Text({ dimColor: true, children: facts })] })] });
}

// mcp__server__tool as the tool with its server. One known by an id only is any MCP server.
function toolLabel(tool) {
  const [, server, name] = /^mcp__(.+?)__(.+)$/.exec(tool) ?? [];
  return name ? `${name} (${/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(server) ? 'MCP' : server})` : tool;
}
// How the calls ended, each figure apart from the next.
const outcomes = (h, item) => [['ok', COLORS.clean], ['failed', COLORS.jail], ['denied', COLORS.review], ['stopped', COLORS.review], ['background', null], ['open', null]].filter(([key]) => item[key])
  .map(([key, color]) => h.Text({ key, ...(color ? { color } : { dimColor: true }), children: t('history.tool.' + key, { count: item[key] }) }));
// What an agent called: a row for each tool, and under it the commands, skills or agents.
export function toolUseRows(h, tools) {
  const row = (key, label, item) => h.Box({ key, flexDirection: 'row', flexWrap: 'wrap', columnGap: 2, children: [
    h.Text({ key: 'name', bold: true, children: label }), h.Text({ key: 'count', children: t('history.tool.calls', { count: item.count }) }), ...outcomes(h, item)] });
  const total = { count: 0, ok: 0, failed: 0, denied: 0, stopped: 0, background: 0, open: 0 };
  for (const item of tools) for (const key of Object.keys(total)) total[key] += item[key];
  return h.Box({ key: 'run-tools', flexDirection: 'column', gap: 1, children: [
    tools.length > 1 ? row('tools-total', t('history.tools'), total) : h.Text({ key: 'tools-total', bold: true, children: t('history.tools') }),
    ...tools.map(item => h.Box({ key: 'tool:' + item.tool, flexDirection: 'column', paddingLeft: 2, children: [
      row('tool-row', toolLabel(item.tool), item),
      ...(item.names.length ? [h.Text({ key: 'names', dimColor: true, children: t('history.tool.names.' + item.tool, {
        names: item.names.map(({ name, count }) => `${name} ×${count}`).join(', ') }) })] : []),
      ...(item.unnamed ? [h.Text({ key: 'unnamed', dimColor: true, children: t('history.tool.unnamed', { count: item.unnamed }) })] : []),
    ] })),
  ] });
}

export function sessionProgressDetails(h, timeline, contextPercent) {
  const metrics = timeline.metrics;
  const counts = [
    ['elapsed', metrics.elapsedMs, durationText], ['work', metrics.workMs, durationText],
    ['wait', metrics.waitMs, durationText], ['input', metrics.input], ['cached', metrics.cached], ['output', metrics.output],
  ].filter(([, value]) => value !== null).map(([key, value, format]) => h.Text({
    key: 'session-' + key, children: t('progress.metric.' + key, { value: format ? format(value) : value.toLocaleString() }),
  }));
  return [
    h.Box({ key: 'session-metrics', flexDirection: 'row', flexWrap: 'wrap', gap: 1, children: counts }),
    ...(metrics.partial ? [h.Text({ dimColor: true, children: t('progress.metric.partial') })] : []),
    ...(Number.isFinite(contextPercent) && contextPercent >= 0 && contextPercent <= 100 ? [h.Text({
      key: 'session-context', bold: contextPercent >= 80,
      children: t(contextPercent >= 80 ? 'progress.contextWarning' : 'progress.context', { percent: contextPercent }),
    })] : []),
  ];
}

const timeOfCheck = at => new Date(at).toLocaleString(currentLanguage() === 'vi' ? 'vi-VN' : undefined, { hour12: false });
const CHECK_STATES = { passed: 'done', resolved: 'done', failed: 'failed' };
export function historyCheckRows(h, checks, agents, surface) {
  const names = new Map(agents.map(agent => [agent.agentId, agent.task || agent.name]));
  return checks.map(check => {
    const agent = check.agentId ? [names.get(check.agentId), check.agentId.slice(0, 8)].filter(Boolean).join(' · ') : t('pane.agentKind.main');
    // Every number that was printed says no test failed, though that all of them ran is not certain.
    const clean = check.outcome === 'unknown' && check.reason !== 'doubted' && check.runs?.every(run => run[1] === 0);
    const status = check.resolvedAt !== null ? 'resolved' : clean ? 'clean' : check.outcome;
    const total = at => check.runs.reduce((sum, run) => sum + (run[at] ?? 0), 0), hidden = check.runs?.some(run => run[1] === null);
    const printed = () => check.outcome === 'failed' && !total(1) ? 'progress.checkPrintedBroken' : hidden ? 'progress.checkPrintedPart' :
      check.runs.every(run => run[0] === null) ? 'progress.checkPrintedFailed' : check.outcome === 'unknown' ? 'progress.checkPrintedUnsure' : 'progress.checkPrinted';
    // One that a later version recorded has no words here.
    const why = name => { const key = 'progress.checkReason.' + name, text = t(key); return text === key ? t('progress.checkReason.legacy') : text; };
    const reason = check.runs ? t(printed(), { passed: total(0), failed: total(1) }) :
      ['chained', 'last', 'said', 'summary'].includes(check.reason) ? why(check.reason) : check.outcome === 'unknown' ? why(check.reason ?? 'legacy') : '';
    const prior = check.outcome === 'unknown' ? check.lastKnownOutcome : check.resolvedAt !== null ? check.previousOutcome : null;
    const priorAt = check.outcome === 'unknown' ? check.lastKnownAt : check.previousAt;
    return markedRow(h, 'check:' + check.id, stateMark(h, surface, CHECK_STATES[status] ?? 'unknown', { key: check.id }), [
      h.Text({ bold: true, children: [check.label || t('progress.check.' + check.kind), t('progress.check.' + status)].join(' · ') }),
      h.Text({ dimColor: true, children: [agent, timeOfCheck(check.at),
        Number.isInteger(check.exitCode) ? t('progress.checkExit', { code: check.exitCode }) : '',
        check.attempts > 1 ? t(check.legacy?'progress.checkRecords':check.untold?'progress.checkTimes':'progress.checkAttempts', { count: check.attempts }) : '',
      ].filter(Boolean).join(' · ') }),
      ...(reason ? [h.Text({ dimColor: true, children: reason })] : []),
      ...(prior ? [
        h.Text({ dimColor: true, children: t(check.outcome==='unknown'?'progress.checkLastKnown':'progress.checkPrevious', {
          status: t('progress.check.' + prior), at: timeOfCheck(priorAt),
        }) }),
      ] : []),
    ]);
  });
}

export const TASK_STATES = { in_progress: 'running', completed: 'done' };
function checklistTaskRows(h, surface, tasks, effects) {
  return tasks.map(task => {
    const state = TASK_STATES[task.status] ?? task.status, running = task.startedAt !== null && task.endedAt === null;
    const clock = running ? runningTime(h, 'task-time:' + task.id, { startedAt: task.startedAt, text: { dimColor: true } }) : null;
    const time = task.startedAt === null ? '' : durationText((task.endedAt ?? Date.now()) - task.startedAt);
    return markedRow(h, 'task:' + task.id, stateMark(h, surface, state, { key: task.id, effects }),
      [h.Text({ ...(state === 'pending' || state === 'skipped' ? { dimColor: true } : {}), children: [task.stage, task.label, t('progress.task.' + task.status)].filter(Boolean).join(' · ') })],
      clock ?? (time ? h.Text({ dimColor: true, tabular: true, children: time }) : null));
  });
}

export function checklistView(h, checklist, { tasks, controls, clear, surface, effects = true }) {
  const summary = checklistSummary(checklist);
  const description = summary.truncated ? t('progress.tasksPartial', summary) : summary.total
    ? t('progress.tasksCount', { ...summary, percent: Math.floor(summary.completed / summary.total * 100) })
    : t('progress.checklistEmpty');
  return h.Box({ key: 'session-checklist', flexDirection: 'column', gap: 1, children: [
    h.Box({ key: 'session-checklist-summary', flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 1, children: [
      h.Text({ dimColor: true, children: description }),
      ...(summary.total && clear ? [h.Button({ key: 'session-checklist-clear', plain: true, label: t('progress.clear'), onPress: clear })] : []),
    ] }),
    ...controls,
    ...checklistTaskRows(h, surface, tasks, effects),
  ] });
}
