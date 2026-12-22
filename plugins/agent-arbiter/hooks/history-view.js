// How a session's timeline is drawn, shared by the band and the panel: one row
// per run, a gutter for the parent branch, the role's icon, the agent's
// name, and how the run went.
import { t, currentLanguage } from './i18n.js';
import { durationText } from './history.js';
import { RUN_COLORS, roleIcon, svgOf, agentTreeGutterSvg } from './visuals.js';
import { checklistSummary } from './checklist.js';

export const runState = agent => agent.detained ? 'detained' : agent.status;
const shortModel = model => typeof model === 'string' ? model.replace(/^claude-/, '').replace(/-\d{8}$/, '') : '';

// The facts after the name, most telling first: how it ended, how long, how much it did.
export function runFacts(agent) {
  return [t('history.status.' + runState(agent)), durationText(agent.durationMs), t('history.calls', { count: agent.calls }),
    ...(agent.violations.length ? [t('history.violations', { count: agent.violations.length })] : []),
    ...(agent.quality !== null ? [t('history.quality', { value: agent.quality })] : [])].filter(Boolean).join(' · ');
}

// agent: a run from sessionTimeline, or the main thread ({ main: true, model, turns, calls }).
export function timelineRow(h, surface, agent, { tree = null, hasChildren = false, onPress = null, size = 18, key, effects = true } = {}) {
  const Svg = svgOf(h, surface), main = agent.main === true;
  const root = main || agent.missingParent === true, parents = tree?.ancestors.map(row => row.nextSibling) ?? [];
  const color = main ? '#E9A23B' : agent.missingParent ? RUN_COLORS.unfinished : RUN_COLORS[runState(agent)] ?? RUN_COLORS.done;
  let gutter;
  if (Svg && (root || tree)) {
    const drawn = agentTreeGutterSvg({ parents, nextSibling: tree?.nextSibling, hasChildren, color, root });
    gutter = Svg({ source: drawn.source, alt: '', width: drawn.width, height: drawn.height });
  } else if (root || tree) gutter = h.Text({ dimColor: true, children: root ? '◆ ' :
    parents.map(continues => continues ? '│  ' : '   ').join('') + (tree.nextSibling ? '├─ ' : '└─ ') });
  if (agent.missingParent) return h.Box({ key: 'history-missing-root', flexDirection: 'row', alignItems: 'center', gap: 1,
    children: [gutter, h.Text({ dimColor: true, children: t('history.parentUnavailable') })] });
  const icon = roleIcon(h, surface, main ? 'main' : agent.role, size, agent.detained ? { detained: true } : { animate: effects && agent.status === 'running' }, main ? t('pane.agentKind.main') : t('role.' + agent.role));
  const name = main ? t('pane.agentKind.main') : tree ? `${agent.name} · ${agent.agentId.slice(0, 8)}` : agent.name;
  const facts = main ? [shortModel(agent.model), t('history.turns', { count: agent.turns }), t('history.calls', { count: agent.calls })].filter(Boolean).join(' · ')
    : [shortModel(agent.model), runFacts(agent)].filter(Boolean).join(' · ');
  const runKey = key ?? 'run:' + (agent.agentId ?? 'main');
  const title = h.Text({ bold: true, maxLines: 1, wrap: 'truncate', children: name });
  return h.Box({ key: onPress ? 'row:' + runKey : runKey, flexDirection: 'row', alignItems: 'center', gap: 1, children: [...(gutter ? [gutter] : []), icon,
    onPress ? h.Button({ key: runKey, plain: true, onPress, children: [title] }) : title,
    ...(main ? [] : [h.Text({ color, maxLines: 1, children: t('role.' + agent.role) })]),
    h.Text({ dimColor: true, maxLines: 1, wrap: 'truncate', children: facts })] });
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
export function historyCheckRows(h, checks, agents) {
  const names = new Map(agents.map(agent => [agent.agentId, agent.name]));
  return checks.map(check => {
    const agent = check.agentId ? [names.get(check.agentId), check.agentId.slice(0, 8)].filter(Boolean).join(' · ') : t('pane.agentKind.main');
    const status = check.resolvedAt !== null ? 'resolved' : check.outcome;
    const reason = check.outcome === 'unknown' ? t('progress.checkReason.' + (check.reason ?? 'legacy')) : '';
    const prior = check.outcome === 'unknown' ? check.lastKnownOutcome : check.resolvedAt !== null ? check.previousOutcome : null;
    const priorAt = check.outcome === 'unknown' ? check.lastKnownAt : check.previousAt;
    return h.Box({ key: 'check:' + check.id, flexDirection: 'column', children: [
      h.Text({ bold: true, children: [check.label || t('progress.check.' + check.kind), t('progress.check.' + status)].join(' · ') }),
      h.Text({ dimColor: true, children: [agent, timeOfCheck(check.at),
        Number.isInteger(check.exitCode) ? t('progress.checkExit', { code: check.exitCode }) : '',
        check.attempts > 1 ? t(check.legacy?'progress.checkRecords':'progress.checkAttempts', { count: check.attempts }) : '',
      ].filter(Boolean).join(' · ') }),
      ...(reason ? [h.Text({ dimColor: true, children: reason })] : []),
      ...(prior ? [
        h.Text({ dimColor: true, children: t(check.outcome==='unknown'?'progress.checkLastKnown':'progress.checkPrevious', {
          status: t('progress.check.' + prior), at: timeOfCheck(priorAt),
        }) }),
      ] : []),
    ] });
  });
}

export function checklistTaskRows(h, tasks, compact = false) {
  return tasks.map(task => {
    const time = task.startedAt === null ? '' : durationText((task.endedAt ?? Date.now()) - task.startedAt);
    return h.Text({ key: 'task:' + task.id, ...(compact ? { maxLines: 1, wrap: 'truncate' } : {}), children: [
      task.stage, task.label, t('progress.task.' + task.status), time,
    ].filter(Boolean).join(' · ') });
  });
}

export function checklistView(h, checklist, { tasks, controls, clear }) {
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
    ...checklistTaskRows(h, tasks, true),
  ] });
}
