// The surfaces beside the chat: a band above the prompt for what waits for the
// person, a note under each tool call Arbiter stopped to look at, and a row in
// the desktop app's right-click menu. None of them writes to the chat.
import { observationContext } from './context.js';
import { t } from './i18n.js';
import { roleOf } from './roles.js';
import { maybeOpenPinnedPane, openRulesPane } from './rules-pane.js';
import { bandAgents, bandSnapshot, hideBand, refreshStatus, selectBandProgress, setBandExpanded, PULSE_MS } from './status.js';
import { currentActivity, decisionNote, outputRate, pendingWaits } from './notes.js';
import { DAILY_TRIALS, decideFinding, reduceReviews } from './judge.js';
import { COLORS, FOOTER_ICON_PX, MIN_STRIP_WIDTH, RUN_COLORS, agentStripSvg, footerIconSvg, fraction, pillTrackSvg, pillWidth, roleIcon, runningTime, svgOf } from './visuals.js';
import { durationText } from './history.js';
import { checklistTaskRows, runState } from './history-view.js';
import { bandDetail, bandDetailModel, progressTitle } from './progress-view.js';
import { readProjectShared } from './events.js';
import { releaseViolations } from './discipline.js';
import { checklistSummary } from './checklist.js';

let lastContext = null;

async function contextOf($) {
  lastContext = await observationContext($, { recoverPreferences: true });
  return lastContext;
}

// Decisions taken in the band are the person's own presses, as in the panel.
const busy = new Set();
const uiSource = () => ({ kind: 'ui', origin: 'ui', id: crypto.randomUUID() });

async function act($, ctx, ref, work) {
  if (busy.has(ref)) return;
  busy.add(ref);
  try { $.ui.invalidate('ui.render'); } catch { /* Redrawn anyway. */ }
  try { await work(); }
  catch (error) { try { $.ui.toast(t('band.decideFailed', { error: error?.message ?? String(error) })); } catch { /* Best effort. */ } }
  finally { busy.delete(ref); await refreshStatus($, ctx); }
}

function decideInBand($, ctx, ref, decision) {
  return act($, ctx, ref, async () => {
    const reviews = reduceReviews((await readProjectShared($, ctx)).events, ctx.projectId);
    if (!reviews.some(review => review.findings.some(finding => finding.ref === ref && finding.state === 'open'))) throw new Error(t('pane.decideGone'));
    if (!await decideFinding($, ctx, reviews, ref, decision, uiSource())) throw new Error(t('pane.decideGone'));
  });
}

// Releasing lets the agent be sent again, so the person says so once more.
function releaseInBand($, ctx, id) {
  const record = bandSnapshot(ctx)?.detainedRecords?.find(item => item.id === id);
  if (!record) return;
  return act($, ctx, id, async () => {
    let answer = '';
    try { answer = await $.ui.ask(t('band.releaseAsk', { name: record.citizen?.name ?? t('pane.agentKind.subagent') }), [t('band.releaseNo'), t('band.releaseYes')]); }
    catch { /* No answer releases nothing. */ }
    if (answer !== t('band.releaseYes')) return;
    await releaseViolations($, ctx, [id], uiSource());
  });
}

// The inbox collects the decisions waiting in the project.
async function openAtWaiting($) {
  try {
    const ctx = await contextOf($);
    await openRulesPane($, ctx, 'inbox');
  } catch { /* The panel opens from /arbiter as well. */ }
}

// The band's bars, in expanded-list order. The collapsed band chooses from
// waiting and live rows below. The name stays left of the track and the
// count is in the pill. A detention shows a count without a total.
export function bandRows(snapshot, now = Date.now()) {
  const rows = [];
  if (snapshot.detained) rows.push({
    key: 'jail', waiting: true, color: COLORS.jail, pill: t('band.chipJail', { count: snapshot.detained }),
    alt: t('band.jailFigure', { count: snapshot.detained }), stat: '', value: 0, max: null,
    role: snapshot.detainee ? roleOf(snapshot.detainee) : 'other', detained: true, pulse: now - snapshot.detainedAt < PULSE_MS,
  });
  if (snapshot.pending) {
    const total = snapshot.decided + snapshot.pending;
    rows.push({
      key: 'reviews', waiting: true, color: COLORS.review, pill: t('band.chipReview', { count: snapshot.pending }),
      alt: t('band.reviewFigure', { decided: snapshot.decided, total, pending: snapshot.pending }),
      // Nothing decided yet says nothing: the pill already counts what waits.
      stat: snapshot.decided ? t('band.reviewStat', { decided: snapshot.decided, total }) : '', value: snapshot.decided, max: total, role: 'review',
    });
  }
  // This session's subagents, while one works or just ended: how many are done.
  const agents = snapshot.agents ?? [];
  if (bandAgents({ agents }, now).length) {
    const done = agents.filter(agent => agent.status !== 'running').length;
    rows.push({ key: 'agents', waiting: false, live: true, running: done < agents.length, color: COLORS.clean, pill: t('band.chipAgents', { done, total: agents.length }),
      alt: t('band.agentsFigure', { done, total: agents.length }), stat: '', value: done, max: agents.length, role: 'main' });
  }
  if (snapshot.judgedToday) rows.push({
    key: 'judge', waiting: false, color: COLORS.judge, pill: t('band.chipJudge', { count: snapshot.judgedToday, cap: DAILY_TRIALS }),
    alt: t('band.judgeFigure', { count: snapshot.judgedToday, cap: DAILY_TRIALS }), stat: '', value: snapshot.judgedToday, max: DAILY_TRIALS, role: 'research',
  });
  return rows;
}

// Reserve the same room for the action group in every expanded row.
const BUTTON_COLUMNS = 12;
// The track takes the rest of the row; this only keeps a very wide window sane.
const MAX_TRACK_COLUMNS = 160;
const columnsOf = text => [...text].length + 2;
// Desktop cells are wider than the terminal's.
const trackPixels = (surface, cells) => cells * (surface === 'desktop' ? 8.5 : 7.5);

function bandLabel(row, free, small) {
  const folded = !small && row.stat ? `${row.pill} · ${row.stat}` : row.pill;
  return free - columnsOf(folded) >= 8 ? folded : row.pill;
}

// One bar as drawn. columns is the row's width in cells and the track fills
// what the pill leaves; the figure goes first when room runs short, then the
// track, never the pill. small: the one-bar band, with no figure.
export function drawRow(h, surface, row, columns, tail, small = false, onPress = null, layout = null, effects = true, strips = []) {
  const Svg = svgOf(h, surface), free = columns - 4 - (tail || layout ? BUTTON_COLUMNS : 0);
  const labelColumns = layout?.labelColumns;
  const spaceForTrack = label => row.max ? layout?.trackColumns ?? Math.min(MAX_TRACK_COLUMNS, free - columnsOf(label) - 1) : 0;
  const meterLabel = progressTitle(row.key);
  const ratio = onPress && row.max ? `${row.value}/${row.max}` : '';
  const badge = Svg && ratio && trackPixels(surface, spaceForTrack(meterLabel)) >= pillWidth(ratio) + 24 ? ratio : '';
  const label = ratio ? (badge ? meterLabel : `${meterLabel} · ${ratio}`) : bandLabel(row, free, small);
  const trackColumns = spaceForTrack(label);
  const lead = roleIcon(h, surface, row.role, 18, row.detained ? { detained: true, pulse: effects && row.pulse } : { animate: effects && row.waiting }, row.alt);
  const inlineRatio = Svg && ratio && !badge;
  const labelText = h.Text({ bold: true, maxLines: 1, wrap: 'truncate', children: ` ${inlineRatio ? meterLabel : label} ` });
  const content = [lead];
  if (Svg) {
    if (inlineRatio) content.push(h.Box({ flexShrink: 1, minWidth: 0, children: [labelText] }),
      h.Box({ flexShrink: 0, children: [h.Text({ bold: true, children: `· ${ratio}` })] }));
    else if (onPress) content.push(labelColumns ? h.Box({ key: 'label-' + row.key, width: labelColumns, flexShrink: 0, children: [labelText] }) : labelText);
    if (!onPress || trackColumns >= 4) {
      const trackLabel = onPress ? badge : label;
      const width = onPress ? trackPixels(surface, trackColumns) : Math.max(pillWidth(label) + 24, trackPixels(surface, trackColumns));
      const drawn = pillTrackSvg({ label: trackLabel, color: row.color, value: row.value, max: row.max, width, moving: effects });
      content.push(Svg({ source: drawn.source, alt: row.alt, width: drawn.width, height: drawn.height,
        ...(row.value > 0 && row.max > 0 ? { isInteractive: true } : {}) }));
    }
    // Desktop keeps native buttons at their content width. A Client covers
    // the artwork without drawing another label or covering the action buttons.
    if (onPress) content.push(h.Box({ key: 'band-hit-' + row.key, position: 'absolute', top: 0, right: 0, bottom: 0, left: 0,
      flexDirection: 'column', alignItems: 'stretch', justifyContent: 'center',
      children: [surface === 'desktop' && h.Client
        ? h.Client({ key: 'band-toggle-' + row.key, module: './band-hit.js', width: '100%', height: '100%' })
        : h.Button({ key: 'band-toggle-' + row.key, label: '⠀', plain: true, onPress })] }));
  } else {
    const cells = trackColumns >= 4 ? trackColumns : 0, share = fraction({ value: row.value, max: row.max });
    // One decided item must show: never round a started bar back to empty, nor a part-done one to full.
    const done = share > 0 && cells ? Math.min(share < 1 ? cells - 1 : cells, Math.max(1, Math.round(share * cells))) : 0;
    const meter = [
      ...(done ? [h.Text({ color: row.color, dimColor: true, children: '█'.repeat(done) })] : []),
      labelText,
      ...(cells - done ? [h.Text({ dimColor: true, children: '░'.repeat(cells - done) })] : []),
    ];
    if (onPress) content[0] = h.Button({ key: 'band-toggle-' + row.key, label: row.alt, plain: true, onPress,
      children: [lead, ' ', ...meter] });
    else content.push(h.Box({ flexDirection: 'row', flexShrink: 0, children: meter }));
  }
  const bar = h.Box({ position: 'relative', flexDirection: 'row', alignItems: 'center', gap: 1, flexShrink: 1, flexGrow: 1, children: content });
  // The SVG strips have the track's width. Share its right edge before the action buttons.
  const main = strips.length ? h.Box({ key: 'band-agent-column', flexDirection: 'column', alignItems: 'flex-end', gap: 'xs', children: [bar, ...strips] }) : bar;
  return h.Box({ key: row.key, flexDirection: 'row', alignItems: strips.length ? 'flex-start' : 'center', justifyContent: 'space-between', gap: 1, children: [
    main,
    ...(tail ? [tail] : []),
  ] });
}

const redraw = $ => { try { $.ui.invalidate('ui.render'); } catch { /* Next frame. */ } };
// Only for a surface that cannot run a clock of its own; elsewhere the band is
// drawn again when something happens, never because time passes.
let ticker = null;
function tick($, on) {
  if (on === Boolean(ticker)) return;
  try {
    if (on) ticker = $.clock.every(5000, () => redraw($));
    else { ticker?.cancel?.(); ticker = null; }
  } catch { ticker = null; }
}
// One redraw at the moment a finished checklist closes.
let closing = null;
function redrawAt($, at) {
  if ((closing?.at ?? null) === at) return;
  try { closing?.timer?.cancel?.(); } catch { /* Already fired. */ }
  closing = null;
  if (at === null) return;
  try { closing = { at, timer: $.clock.after(Math.max(0, at - Date.now()) + 50, () => { closing = null; redraw($); }) }; } catch { /* The next event redraws. */ }
}

// Running subagents lead the strips, newest first within each group.
// Pressing a strip opens its run in the panel.
const MAX_STRIPS = 6;
const shortModel = model => typeof model === 'string' ? model.replace(/^claude-/, '').replace(/-\d{8}$/, '') : '';
// What stands around the time at a strip's right: { before, startedAt | null, time, after }.
function stripFigure(agent, now) {
  const running = agent.status === 'running';
  if (agent.detained) return { before: t('history.status.detained'), startedAt: null, time: '', after: '' };
  if (running && agent.activity) {
    const label = [...agent.activity.label];
    return { before: (label.length > 25 ? label.slice(0, 24).join('') + '…' : agent.activity.label) + ' · ',
      startedAt: agent.activity.startedAt, time: durationText(now - agent.activity.startedAt), after: '' };
  }
  const startedAt = running && !Number.isFinite(agent.durationMs) && Number.isFinite(agent.startedAt) ? agent.startedAt : null;
  const time = durationText(startedAt === null ? agent.durationMs : now - startedAt);
  const after = [agent.quality !== null && agent.quality !== undefined ? t('score.outOf100', { value: agent.quality }) : '',
    agent.violations?.length ? t('history.violations', { count: agent.violations.length }) : ''].filter(Boolean).map(text => ' · ' + text).join('');
  return { before: t('history.calls', { count: agent.calls }) + (time ? ' · ' : ''), startedAt, time, after };
}
export function agentStrips(h, surface, agents, trackWidth, room, onOpen, now = Date.now(), effects = true) {
  if (!agents?.length || room < 1) return [];
  const reserveMore = agents.length > room && (room > 1 || !agents.some(agent => agent.status === 'running'));
  const Svg = trackWidth >= MIN_STRIP_WIDTH ? svgOf(h, surface) : null;
  const fit = Math.min(MAX_STRIPS, room - Number(reserveMore));
  const shown = fit > 0 ? [...agents].sort((left, right) =>
    Number(right.status === 'running') - Number(left.status === 'running') ||
    (right.endedAt ?? right.startedAt) - (left.endedAt ?? left.startedAt)).slice(0, fit) : [];
  const hidden = agents.length - shown.length;
  const rows = shown.map(agent => {
    const state = runState(agent), name = [agent.name, shortModel(agent.model)].filter(Boolean).join(' · ');
    const figure = stripFigure(agent, now), words = figure.before + figure.time + figure.after;
    const label = `${name} · ${words}`, onPress = () => onOpen(agent), key = 'strip:' + agent.agentId;
    const text = Svg ? { size: 'caption' } : { dimColor: true };
    const shownFigure = runningTime(h, 'strip-time:' + agent.agentId, { ...figure, text })
      ?? h.Text({ ...text, tabular: true, maxLines: 1, wrap: 'truncate', children: words });
    if (!Svg) return h.Box({ key: 'strip-row:' + agent.agentId, flexDirection: 'row', gap: 1, children: [
      h.Button({ key, plain: true, label, onPress, children: [
        h.Text({ color: RUN_COLORS[state] ?? RUN_COLORS.done, children: state === 'running' ? '◉ ' : '● ' }), h.Text({ children: name })] }),
      shownFigure ] });
    const drawn = agentStripSvg({ state, width: trackWidth, effects });
    // The picture and its words are the strip; a clear button over them takes the press.
    return h.Box({ key: 'strip-row:' + agent.agentId, position: 'relative', children: [
      Svg({ source: drawn.source, alt: name, width: drawn.width, height: drawn.height }),
      h.Box({ position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 1,
        paddingLeft: 2, paddingRight: 1, children: [
          h.Box({ flexShrink: 1, minWidth: 0, children: [h.Text({ size: 'caption', maxLines: 1, wrap: 'truncate', children: name })] }),
          h.Box({ flexShrink: 0, children: [shownFigure] }),
        ] }),
      h.Box({ position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, children: [h.Button({ key, plain: true, label: '⠀', onPress })] }),
    ] });
  });
  if (hidden > 0 && shown.length < room) rows.push(h.Button({ key: 'strip-more', plain: true, dimColor: true, label: t('band.moreAgents', { count: hidden }), onPress: () => onOpen(null) }));
  return [h.Box({ key: 'agent-strips', flexDirection: 'column', ...(Svg ? {} : { paddingLeft: 3 }), children: rows })];
}

const outcomeText = outcome => t('note.' + (['approved', 'session-allow', 'refused', 'unanswered', 'denied-by-rule', 'retry-after-refusal'].includes(outcome) ? outcome : 'other'));
const ruleName = id => id.startsWith('user:') ? t('note.custom') : t('rule.' + id);

const CHECKLIST_CLOSE_MS = 30000;
function sessionRows(snapshot, ctx, now) {
  const rows = bandRows(snapshot, now);
  if (snapshot.active === false) return rows;
  const waits = pendingWaits(ctx);
  const afterDecisions = rows.findIndex(row => !row.waiting);
  if (waits.length) {
    const label = t('progress.waitCount', { count: waits.length });
    rows.splice(afterDecisions < 0 ? rows.length : afterDecisions, 0, { key: 'waits', pill: label, alt: label, waiting: true, role: 'main', color: COLORS.review });
  }
  if (ctx.preferences.checklist) {
    const tasks = checklistSummary(snapshot.checklist);
    const closed = ctx.preferences.autoCloseChecklist && tasks.endedAt !== null && now - tasks.endedAt >= CHECKLIST_CLOSE_MS;
    if (tasks.total && !closed) {
      const label = tasks.truncated ? t('progress.tasksPartial', tasks) :
        t('progress.tasksCount', { ...tasks, percent: Math.floor(tasks.completed / tasks.total * 100) });
      rows.push({ key: 'checklist', waiting: false, live: true, running: tasks.endedAt === null, role: 'main', color: tasks.failed ? COLORS.jail : COLORS.clean,
        pill: label, alt: t('progress.checklist') + ' · ' + label, value: tasks.completed, max: tasks.truncated ? null : tasks.total, endedAt: tasks.endedAt });
    }
  }
  return rows;
}

export function registerBand(on) {
  on('ui.message', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (!e.element.startsWith('band-toggle-') || e.data !== 'toggle') return next(e);
    const ctx = await contextOf($), snapshot = bandSnapshot(ctx);
    const key = e.element.slice('band-toggle-'.length);
    if (snapshot && !snapshot.hidden && sessionRows(snapshot, ctx, Date.now()).some(row => row.key === key)) selectBandProgress($, ctx, key);
    return {};
  });
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const { bodyColumns, maxRows, hasSurvey } = e.props;
    let ctx;
    try { ctx = await contextOf($); } catch { return next(e); }
    if (e.surface === 'desktop') void maybeOpenPinnedPane($, ctx);
    if (hasSurvey || maxRows < 1) { tick($, false); return next(e); }
    const snapshot = bandSnapshot(ctx);
    if (!snapshot) { void refreshStatus($, ctx); return next(e); }
    if (snapshot.hidden) { tick($, false); return next(e); }
    const now = Date.now(), rows = sessionRows(snapshot, ctx, now);
    const agents = (snapshot.agents ?? []).map(agent => ({ ...agent, activity: currentActivity(ctx, agent.agentId) }));
    const openRun = agent => void openRulesPane($, ctx, 'citizens', { kind: 'run', sessionId: ctx.sessionId, agentId: agent?.agentId ?? null }).catch(() => {});
    const openChecklist = () => void openRulesPane($, ctx, 'citizens', { kind: 'checklist', sessionId: ctx.sessionId }).catch(() => {});
    // Waiting items lead, then unfinished work, then recent completions.
    const compact = rows.find(row => row.waiting) ?? rows.find(row => row.running) ?? rows.find(row => row.live);
    if (!compact) { tick($, false); return next(e); }
    const h = $.ui.resolve(e);
    tick($, !h.Client && agents.some(agent => agent.status === 'running'));
    const ended = ctx.preferences.autoCloseChecklist === true ? rows.find(row => row.key === 'checklist')?.endedAt ?? null : null;
    redrawAt($, ended === null ? null : ended + CHECKLIST_CLOSE_MS);
    const expanded = snapshot.expanded === true;
    const selected = rows.find(row => row.key === snapshot.selected);
    const icon = (key, label, onPress) => h.Button({ key, label, plain: true, dimColor: true, onPress });
    const showDetails = () => {
      if (selected.key === 'waits') return void openAtWaiting($);
      if (selected.key === 'checklist') return openChecklist();
      if (selected.key === 'agents') return openRun(null);
      void openRulesPane($, ctx, 'progress', { kind: 'progress', key: selected.key });
    };
    const tail = h.Box({ key: 'actions', flexDirection: 'row', gap: 1, flexShrink: 0, children: [
      ...(rows.length > 1 ? [icon('band-list', '≡', () => setBandExpanded($, ctx, Boolean(selected) || !expanded))] : []),
      icon('band-open', '↗', selected ? showDetails : !expanded && compact.key === 'checklist' ? openChecklist : !expanded && compact.key === 'agents' ? () => openRun(null) : () => void openAtWaiting($)),
      icon('band-hide', '×', () => hideBand($, ctx)),
    ] });
    const gap = svgOf(h, e.surface) ? 1 : 0, fit = gap ? Math.floor((maxRows + 1) / 2) : maxRows;
    const columns = bodyColumns ?? 80, visible = selected ? [selected] : expanded ? rows.slice(0, Math.max(1, fit)) : [compact];
    const free = columns - 4 - BUTTON_COLUMNS;
    // Keep the same label and track columns across the group, open or closed.
    // If the common track cannot fit every badge, show counts beside the titles.
    const widestLabel = Math.max(...rows.map(row => columnsOf(row.max ? progressTitle(row.key) : row.pill)));
    const widestBadge = Math.max(0, ...rows.filter(row => row.max).map(row => pillWidth(`${row.value}/${row.max}`)));
    const trackColumns = Math.min(MAX_TRACK_COLUMNS, free - widestLabel - 1);
    const layout = gap ? (trackColumns >= 4 && trackPixels(e.surface, trackColumns) >= widestBadge + 24
      ? { labelColumns: widestLabel, trackColumns } : { trackColumns: 0 }) : null;
    const room = maxRows - 1, effects = ctx.preferences.effects !== false;
    const trackWidth = trackPixels(e.surface, layout?.trackColumns ?? 0);
    const strips = selected?.key === 'agents' && !ctx.preferences.foldAgentStrips
      ? agentStrips(h, e.surface, agents, trackWidth, room, openRun, now, effects) : [];
    const alignStrips = trackWidth >= MIN_STRIP_WIDTH;
    const bars = visible.map((row, index) => drawRow(h, e.surface, row, columns, index === 0 ? tail : undefined, !expanded,
      () => selectBandProgress($, ctx, row.key), layout, effects, alignStrips ? strips : []));
    if (!selected || room < 1) return h.Box({ flexDirection: 'column', gap, children: bars });
    if (selected.key === 'agents') return h.Box({ flexDirection: 'column', children: [...bars, ...(alignStrips ? [] : strips)] });
    if (selected.key === 'checklist') {
      const tasks = snapshot.checklist.tasks, more = tasks.length > room;
      const taskRows = checklistTaskRows(h, tasks.slice(0, room - Number(more)), true);
      return h.Box({ flexDirection: 'column', children: [...bars,
        h.Box({ key: 'progress-tree-checklist', flexDirection: 'column', paddingLeft: 3, children: [
          ...taskRows,
          ...(more ? [h.Button({ key: 'band-more', label: t('band.showDetails'), plain: true, onPress: openChecklist })] : []),
        ] }),
      ] });
    }
    if (selected.key === 'waits') return h.Box({ flexDirection: 'column', children: bars });
    const detail = bandDetail(h, selected.key, bandDetailModel(snapshot, selected.key), room, {
      busy, more: showDetails,
      decide: (ref, decision) => void decideInBand($, ctx, ref, decision),
      release: id => void releaseInBand($, ctx, id),
    });
    return h.Box({ flexDirection: 'column', children: [...bars, detail] });
  });

  // Beside the model in the footer: how much waits, seen even with the band closed.
  on('ui.render', { component: 'SessionMode' }, async ($, e, next) => {
    const below = await next(e);
    let ctx, snapshot;
    try { ctx = await contextOf($); snapshot = bandSnapshot(ctx); } catch { return below; }
    const count = snapshot?.active !== false && snapshot ? snapshot.detained + snapshot.pending + pendingWaits(ctx).length : 0;
    const rate = snapshot?.active !== false && ctx.preferences.outputSpeed ? outputRate(ctx) : null;
    if (!count && rate === null) return below;
    const h = $.ui.resolve(e);
    const color = snapshot?.detained ? COLORS.jail : COLORS.review;
    const Svg = svgOf(h, e.surface), kind = snapshot?.detained ? 'chain' : 'scales';
    const mark = Svg ? [Svg({ key: 'arbiter-footer-icon', source: footerIconSvg(kind, color), alt: kind === 'chain' ? '⛓' : '⚖',
      width: FOOTER_ICON_PX, height: FOOTER_ICON_PX })] : [];
    const label = Svg ? String(count) : (snapshot?.detained ? '⛓ ' : '⚖ ') + count;
    return h.Box({ flexDirection: 'row', alignItems: 'center', gap: 1, children: [
      ...(count ? [h.Button({ key: 'arbiter-footer', plain: true, label: t('menu.waiting', { count }), onPress: () => void openAtWaiting($),
        children: [h.Box({ flexDirection: 'row', alignItems: 'center', gap: 'xs', children: [...mark, h.Text({ color, children: label })] })] })] : []),
      ...(rate === null ? [] : [h.Text({ key: 'arbiter-speed', dimColor: true, children: t('progress.rate', { rate: Math.round(rate) }) })]),
      ...(below ? [below] : []),
    ] });
  });

  // The rule that stopped a call, and what came of it, under that call's row.
  on('ui.render', { component: 'ToolUse' }, async ($, e, next) => {
    const note = decisionNote(e.props.tool_use_id);
    if (!note || e.props.isRunning) return next(e);
    const row = await next(e);
    const h = $.ui.resolve(e);
    return h.Box({ flexDirection: 'column', children: [row,
      h.Text({ dimColor: true, maxLines: 1, wrap: 'truncate', children: `⚖ ${note.ruleIds.map(ruleName).join(', ')} · ${outcomeText(note.outcome)}` })] });
  });

  // Decided at once, from what is already counted: a menu may open before a slow answer.
  on('ui.render', { component: 'ContextMenu' }, ($, e) => {
    const h = $.ui.resolve(e), snapshot = lastContext ? bandSnapshot(lastContext) : null;
    const waiting = snapshot && (snapshot.detained || snapshot.pending)
      ? t('menu.waiting', { count: snapshot.detained + snapshot.pending }) : t('menu.hint');
    return h.Box({ flexDirection: 'column', children: [
      h.Button({ key: 'arbiter-open', onPress: () => void openAtWaiting($), children: ['Agent Arbiter ', h.Text({ dimColor: true, children: waiting })] }),
    ] });
  });
}
