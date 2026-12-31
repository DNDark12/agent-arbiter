// The surfaces beside the chat: a band above the prompt for what waits for the
// person, a note under each tool call Arbiter stopped to look at, and a row in
// the desktop app's right-click menu. None of them writes to the chat.
import { observationContext } from './context.js';
import { t } from './i18n.js';
import { roleOf } from './roles.js';
import { lockedOfKind, lockedRuns, maybeOpenPinnedPane, openRulesPane, shownError } from './rules-pane.js';
import { bandActive, bandAgents, bandSnapshot, hideBand, loadBandSnapshot, showBand, refreshStatus, revealNewChecklist, selectBandProgress, setBandExpanded, waitingCount, PULSE_MS } from './status.js';
import { backgroundCommands, currentActivity, decisionNote, outputRate, pendingWaits } from './notes.js';
import { DAILY_TRIALS, decideFinding, reduceReviews } from './judge.js';
import { cellsOf as lengthOf, clipCells, BUTTON_COLUMNS, COLORS, MIN_STRIP_WIDTH, RUN_COLORS, STATE_GLYPHS, STATUS_GLYPHS, STRIP_LEFT_COLUMNS, STRIP_WORDS_COLUMNS, agentStripSvg, fraction, pillTrackSvg, pillWidth, roleIcon, runningTime, stripRow, svgOf, textWidth } from './visuals.js';
import { durationText } from './history.js';
import { runState, TASK_STATES } from './history-view.js';
import { bandDetail, bandDetailModel, progressTitle } from './progress-view.js';
import { readProjectShared } from './events.js';
import { disciplineState, releaseViolations, runRecord } from './discipline.js';
import { withdrawShared } from './lessons.js';
import { checklistSummary } from './checklist.js';
import { drawBandMotion, hasBandMotionRows, prepareBandMotion, retainBandMotion, settleBandMotion } from './band-motion.js';

// Session id -> the context it was last drawn with, for a menu that cannot wait for a full one.
const contexts = new Map();

async function contextOf($) {
  const ctx = await observationContext($);
  contexts.delete(ctx.sessionId);
  contexts.set(ctx.sessionId, ctx);
  if (contexts.size > 40) contexts.delete(contexts.keys().next().value);
  return ctx;
}

// The context of the session a menu opens in; null when it has not been drawn there yet.
async function drawnContext($) {
  try {
    const [id, root] = await Promise.all([$.session.id(), $.session.root()]), ctx = contexts.get(id);
    return ctx?.sessionRoot === root ? ctx : null;
  } catch { return null; }
}

// Decisions taken in the band are the person's own presses, as in the panel.
const busy = new Set();
const uiSource = () => ({ kind: 'ui', origin: 'ui', id: crypto.randomUUID() });

async function act($, ctx, ref, work) {
  if (busy.has(ref)) return;
  busy.add(ref);
  try { $.ui.invalidate('ui.render'); } catch { /* Redrawn anyway. */ }
  try { await work(); }
  catch (error) { try { $.ui.toast(t('band.decideFailed', { error: shownError(error) })); } catch { /* Best effort. */ } }
  finally { busy.delete(ref); await refreshStatus($, ctx); }
}

function decideInBand($, ctx, ref, decision) {
  return act($, ctx, ref, async () => {
    const reviews = reduceReviews((await readProjectShared($, ctx)).events, ctx.projectId);
    if (!reviews.some(review => review.findings.some(finding => finding.ref === ref && (finding.state === 'open' || finding.automatic)))) throw new Error(t('pane.decideGone'));
    if (!await decideFinding($, ctx, reviews, ref, decision, uiSource())) throw new Error(t('pane.decideGone'));
    if (decision === 'dismissed') await withdrawShared($, ctx);
  });
}

const detentionKey=record=>'release:'+record.sessionId+':'+record.agentId;
// Releasing lets the agent be sent again, so the person says so once more.
function releaseInBand($, ctx, id) {
  const record = bandSnapshot(ctx)?.detainedRecords?.find(item => item.id === id);
  if (!record) return;
  return act($, ctx, detentionKey(record), async () => {
    const detentions = async () => runRecord(await disciplineState($, ctx, true), record.sessionId, record.agentId)
      .violations.filter(item => item.sanction === 'detain' && item.status === 'active').map(item => item.id);
    const ids = await detentions();
    if (!ids.includes(id)) return;
    let answer = '';
    const name = record.citizen?.name ?? t('pane.agentKind.subagent');
    // Other locked runs of this kind would go on holding it, so they can be unlocked with this one.
    const ofKind = async () => lockedOfKind((await disciplineState($, ctx, true)).violations, record.citizen?.name);
    const kind = await ofKind(), kindIds = kind.map(item => item.id), runs = lockedRuns(kind);
    const all = runs > 1 ? t('band.releaseKind', { name, count: runs }) : null;
    try { answer = await $.ui.ask(t(ids.length===1?'band.releaseAsk':'band.releaseAllAsk', { name, count: ids.length }),
      [t('band.releaseNo'), ...(all ? [all] : []), t('band.releaseYes')]); }
    catch { /* No answer releases nothing. */ }
    if (all && answer === all) return releaseViolations($, ctx, (await ofKind()).map(item => item.id).filter(item => kindIds.includes(item)), uiSource());
    if (answer !== t('band.releaseYes')) return;
    await releaseViolations($, ctx, (await detentions()).filter(item => ids.includes(item)), uiSource());
  });
}

// The inbox collects the decisions waiting in the project.
async function openAtWaiting($) {
  try {
    const ctx = await contextOf($);
    await openRulesPane($, ctx, 'inbox', { kind: 'project-inbox' });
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

const BAND_ICON_PX = 18;
// The track takes the rest of the row; this only keeps a very wide window sane.
const MAX_TRACK_COLUMNS = 160;
// What the count of commands leaves of the Agents track, at least.
const MIN_COUNTED_TRACK = 16;
const METER_KEYS = ['agents', 'reviews', 'judge', 'checklist'];
const columnsOf = text => [...text].length + 2;
// Desktop cells are wider than the terminal's.
const trackPixels = (surface, cells) => cells * (surface === 'desktop' ? 8.5 : 7.5);

function bandLabel(row, free, small) {
  const folded = !small && row.stat ? `${row.pill} · ${row.stat}` : row.pill;
  return free - columnsOf(folded) >= 8 ? folded : row.pill;
}

// A terminal row: mark, name, count and a short track, each in its own column, so the
// rows line up and nothing moves as work is done. What still waits stands after the track.
const TERMINAL_TRACK = 24, MIN_TERMINAL_TRACK = 4, GLYPH_ACTIONS = 5;
const countText = row => row.max ? `${row.value}/${row.max}` : '';
// A used-up daily limit is full, not done.
const terminalMark = row => row.detained ? STATUS_GLYPHS.detained : row.mark ?? (row.running ? '◉' : row.max && row.value >= row.max && row.key !== 'judge' ? '✓' : '●');
// A background command shows its name and how long it has run. The name gives way, never the time.
const MIN_COMMAND_COLUMNS = 24;
// How many are shown while nothing else is under way. The last one counts the others.
const MAX_COMMAND_ROWS = 3;
const moreText = row => row.more ? ' · ' + t(row.more === 1 ? 'band.moreCommand' : 'band.moreCommands', { count: row.more }) : '';
const commandTime = row => row.time + moreText(row);
function commandClock(h, row, text) {
  return runningTime(h, 'command-time:' + row.key, { startedAt: row.startedAt, after: moreText(row), text })
    ?? h.Text({ ...text, tabular: true, maxLines: 1, children: commandTime(row) });
}
// How many background commands run while the Agents bar stands for all: in words, or short where room is scarce.
const commandCount = count => t(count === 1 ? 'band.commandCount' : 'band.commandCounts', { count });
const besideTexts = row => row.commands ? [commandCount(row.commands), '>_ ' + row.commands] : [];
function terminalLayout(rows) {
  const meters = rows.filter(row => row.max);
  const title = Math.max(0, ...meters.map(row => lengthOf(progressTitle(row.key)))), count = Math.max(0, ...meters.map(row => lengthOf(countText(row))));
  const beside = Math.max(0, ...meters.map(row => row.commands ? 2 + lengthOf(besideTexts(row).at(-1)) : 0));
  return { title, count, used: Math.max(meters.length ? title + count + 3 + beside : 0, ...rows.filter(row => !row.max).map(row => 2 + (row.command ?
    Math.min(MIN_COMMAND_COLUMNS, lengthOf(row.pill)) + 1 + lengthOf(commandTime(row)) : lengthOf(row.pill)))) };
}
function terminalRow(h, row, columns, onPress, layout, actions) {
  if (row.command) {
    // Room for an hour's clock, so the name keeps its length as the time grows.
    const room = Math.max(1, columns - actions - (actions ? 1 : 0) - 3 - Math.max(7, lengthOf(row.time)) - lengthOf(moreText(row)));
    return h.Box({ flexDirection: 'row', flexShrink: 1, children: [
      h.Text({ color: row.color, children: terminalMark(row) + ' ' }),
      h.Text({ bold: true, maxLines: 1, wrap: 'truncate', children: clipCells(row.pill, room) }),
      h.Text({ children: ' ' }), h.Box({ flexShrink: 0, children: [commandClock(h, row, { dimColor: true })] }),
    ] });
  }
  const { title, count } = layout, free = columns - actions - (actions ? 1 : 0) - (title + count + 5);
  const beside = besideTexts(row).find(text => free - lengthOf(text) - 2 >= MIN_TERMINAL_TRACK) ?? '';
  const room = free - (beside ? lengthOf(beside) + 2 : 0), cells = row.max && room >= MIN_TERMINAL_TRACK ? Math.min(TERMINAL_TRACK, room) : 0, share = fraction({ value: row.value, max: row.max });
  // One decided item must show: never round a started bar back to empty, nor a part-done one to full.
  const done = share > 0 && cells ? Math.min(share < 1 ? cells - 1 : cells, Math.max(1, Math.round(share * cells))) : 0;
  const note = row.max && row.waiting && free - cells >= lengthOf(row.pill) + 2 ? row.pill : '';
  const words = [h.Text({ color: row.color, children: terminalMark(row) }), ' ',
    h.Text({ bold: true, ...(!row.max && row.waiting ? { color: row.color } : {}), maxLines: 1, wrap: 'truncate', children: row.max ? progressTitle(row.key).padEnd(title) : row.pill }),
    ...(row.max ? [' ', h.Text({ children: countText(row).padStart(count) })] : []),
    ...(cells ? ['  ', ...(done ? [h.Text({ color: row.color, children: '━'.repeat(done) })] : []),
      ...(cells - done ? [h.Text({ dimColor: true, children: '─'.repeat(cells - done) })] : [])] : []),
    ...(beside ? ['  ', h.Text({ dimColor: true, children: beside })] : []),
    ...(note ? ['  ', h.Text({ color: row.color, children: note })] : [])];
  return onPress ? h.Button({ key: 'band-toggle-' + row.key, label: row.alt, plain: true, onPress, children: words })
    : h.Box({ flexDirection: 'row', flexShrink: 1, children: words.map(word => typeof word === 'string' ? h.Text({ children: word }) : word) });
}

// One bar as drawn. columns is the row's width in cells and the track fills
// what the pill leaves; the figure goes first when room runs short, then the
// track, never the pill. small: the one-bar band, with no figure.
export function drawRow(h, surface, row, columns, tail, small = false, onPress = null, layout = null, effects = true) {
  const Svg = svgOf(h, surface);
  if (!Svg) return h.Box({ key: row.key, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 1, children: [
    terminalRow(h, row, columns, onPress, layout ?? terminalLayout([row]), layout?.actions ?? (tail ? GLYPH_ACTIONS : 0)), ...(tail ? [tail] : [])] });
  const free = columns - 4 - (tail || layout ? BUTTON_COLUMNS : 0);
  if (row.command) {
    const drawn = agentStripSvg({ width: trackPixels(surface, free), effects: effects && row.running, key: row.key, command: true, scope: layout?.svgScope }), words = { size: 'caption', maxLines: 1 };
    return h.Box({ key: row.key, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 1, children: [
      h.Box({ flexDirection: 'row', alignItems: 'center', gap: 1, flexShrink: 1, flexGrow: 1, minWidth: 0, children: [
        row.follows ? h.Box({ width: BAND_ICON_PX / trackPixels(surface, 1), flexShrink: 0 }) : roleIcon(h, surface, row.role, BAND_ICON_PX, { animate: false }, row.alt),
        h.Box({ position: 'relative', flexShrink: 1, minWidth: 0, children: [
          Svg({ key: 'command-art:' + row.key, source: drawn.source, alt: row.alt, width: drawn.width, height: drawn.height }),
          h.Box({ position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, flexDirection: 'row', alignItems: 'center',
            justifyContent: 'flex-start', gap: 1, paddingLeft: STRIP_LEFT_COLUMNS, paddingRight: 1, children: [
              h.Box({ flexGrow: 1, flexShrink: 1, minWidth: 0, children: [h.Text({ ...words, wrap: 'truncate', children: row.pill })] }),
              h.Box({ flexShrink: 0, children: [commandClock(h, row, words)] }),
            ] }),
        ] }),
      ] }),
      ...(tail ? [tail] : []),
    ] });
  }
  const labelColumns = layout?.labelColumns;
  const spaceForTrack = label => row.max ? layout?.trackColumns ?? Math.min(MAX_TRACK_COLUMNS, free - columnsOf(label) - 1) : 0;
  const meterLabel = progressTitle(row.key);
  const ratio = onPress && row.max ? `${row.value}/${row.max}` : '';
  const badge = ratio && trackPixels(surface, spaceForTrack(meterLabel)) >= pillWidth(ratio) + 24 ? ratio : '';
  const label = ratio ? (badge ? meterLabel : `${meterLabel} · ${ratio}`) : bandLabel(row, free, small);
  const trackColumns = spaceForTrack(label);
  const lead = row.mark ? h.Box({ width: BAND_ICON_PX / trackPixels(surface, 1), flexShrink: 0, alignItems: 'center',
    children: [h.Text({ color: row.color, children: row.mark })] })
    : roleIcon(h, surface, row.role, BAND_ICON_PX, row.detained ? { detained: true, pulse: effects && row.pulse } : { animate: effects && row.waiting }, row.alt);
  const inlineRatio = ratio && !badge;
  const labelText = h.Text({ bold: true, maxLines: 1, wrap: 'truncate', children: ` ${inlineRatio ? meterLabel : label} ` });
  let content = [lead];
  if (inlineRatio) content.push(h.Box({ flexShrink: 1, minWidth: 0, children: [labelText] }),
    h.Box({ flexShrink: 0, children: [h.Text({ bold: true, children: `· ${ratio}` })] }));
  else if (onPress) content.push(ratio && labelColumns ? h.Box({ key: 'label-' + row.key, width: labelColumns, flexShrink: 0, children: [labelText] }) : labelText);
  if (row.beside) content.push(h.Box({ key: 'commands-' + row.key, width: row.beside.columns, flexShrink: 0, children: [
    h.Text({ size: 'caption', dimColor: true, maxLines: 1, children: row.beside.text })] }));
  if (!onPress || trackColumns >= 4) {
    const trackLabel = onPress ? badge : label;
    const width = onPress ? trackPixels(surface, trackColumns) : Math.max(pillWidth(label) + 24, trackPixels(surface, trackColumns));
    const left = layout?.agentTrackLeft ?? 0;
    const drawn = pillTrackSvg({ label: trackLabel, color: row.color, value: row.value, max: row.max, width, left, moving: effects, check: row.key !== 'judge', key: row.key, scope: layout?.svgScope });
    const graphic = Svg({ key: 'meter-art:' + row.key, source: drawn.source, alt: row.alt, width: drawn.width, height: drawn.height,
      ...(row.value > 0 && row.max > 0 ? { isInteractive: true } : {}) });
    if (left) {
      // Both the summary and strip graphics start at the same x-coordinate.
      const heading = h.Box({ position: 'absolute', top: 0, bottom: 0, left: 0,
        flexDirection: 'row', alignItems: 'center', gap: 1, children: content });
      content = [graphic, heading];
    } else content.push(graphic);
  }
  // Desktop keeps native buttons at their content width. A Client covers
  // the artwork without drawing another label or covering the action buttons.
  if (onPress) content.push(h.Box({ key: 'band-hit-' + row.key, position: 'absolute', top: 0, right: 0, bottom: 0, left: 0,
    flexDirection: 'column', alignItems: 'stretch', justifyContent: 'center',
    children: [surface === 'desktop' && h.Client
      ? h.Client({ key: 'band-toggle-' + row.key, module: './band-hit.js', width: '100%', height: '100%' })
      : h.Button({ key: 'band-toggle-' + row.key, label: '⠀', plain: true, onPress })] }));
  const trackBesideActions = Boolean(layout?.desktopAgentHeader && trackColumns && tail);
  const bar = h.Box({ position: 'relative', flexDirection: 'row', alignItems: 'center', gap: 1, flexShrink: 1, flexGrow: trackBesideActions ? 0 : 1, children: content });
  return h.Box({ key: row.key, flexDirection: 'row', alignItems: 'center', justifyContent: trackBesideActions ? 'flex-start' : 'space-between', gap: 1,
    ...(trackBesideActions ? { position: 'relative', width: '100%' } : {}), children: [
    bar,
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
// One redraw when a timer changes which rows are shown or how they are labeled.
let closing = null;
function redrawAt($, at) {
  if ((closing?.at ?? null) === at) return;
  try { closing?.timer?.cancel?.(); } catch { /* Already fired. */ }
  closing = null;
  if (at === null) return;
  try { closing = { at, timer: $.clock.after(Math.max(0, at - Date.now()) + 50, () => { closing = null; redraw($); }) }; } catch { /* The next event redraws. */ }
}

// Locked agents lead on Desktop, then running agents, newest first within each group.
// Pressing a strip opens its run in the panel.
const MAX_STRIPS = 6;
// The least of an agent's name worth showing beside its counts, about ten letters.
const MIN_NAME_PX = 72;
const shortModel = model => typeof model === 'string' ? model.replace(/^claude-/, '').replace(/-\d{8}$/, '') : '';
function stripFigure(agent, now) {
  const running = agent.status === 'running';
  if (agent.detained) return { calls: t('history.status.detained'), activity: '', startedAt: null, time: '', after: '' };
  const label = running ? agent.activity?.label ?? '' : '';
  const characters = [...label];
  const activity = characters.length > 25 ? characters.slice(0, 24).join('') + '…' : label;
  const startedAt = running ? agent.activity?.startedAt ?? (Number.isFinite(agent.durationMs) ? null : agent.startedAt) : null;
  const time = durationText(Number.isFinite(startedAt) ? now - startedAt : agent.durationMs);
  const after = [agent.quality !== null && agent.quality !== undefined ? t('score.outOf100', { value: agent.quality }) : '',
    agent.violations?.length ? t('history.violations', { count: agent.violations.length }) : ''].filter(Boolean).map(text => ' · ' + text).join('');
  return { calls: t('band.calls', { count: agent.calls }), activity, startedAt, time, after };
}
export function agentStrips(h, surface, agents, width, room, onOpen, now = Date.now(), effects = true, { svgScope = '', commands = [], motion } = {}) {
  if (!agents?.length || room < 1) return [];
  const left = Math.round(trackPixels(surface, STRIP_LEFT_COLUMNS));
  const stripWidth = Math.min(4096, width) - left;
  const Svg = stripWidth >= MIN_STRIP_WIDTH ? svgOf(h, surface) : null;
  const desktop = Boolean(Svg && surface === 'desktop');
  const labelRoom = stripWidth - trackPixels(surface, STRIP_LEFT_COLUMNS + 1);
  const priority = agent => desktop && agent.detained ? 2 : Number(agent.status === 'running');
  const listed = [...agents].sort((left, right) =>
    priority(right) - priority(left) ||
    (right.endedAt ?? right.startedAt) - (left.endedAt ?? left.startedAt)).slice(0, MAX_STRIPS).map(agent => {
    const figure = stripFigure(agent, now), { calls, startedAt, time, after } = figure;
    // What it was asked to do says more than its type, which many share.
    const task = agent.task || agent.name, model = shortModel(agent.model);
    const name = [task, model].filter(Boolean).join(' · '), separator = time ? ' · ' : '';
    // Reserve room for a longer clock label so the count does not jump columns as it ticks.
    const clockLabel = Number.isFinite(startedAt) ? '59m 59s' : time;
    const countInside = Boolean(clockLabel) &&
      textWidth(calls + separator + clockLabel) + 12 > trackPixels(surface, BUTTON_COLUMNS);
    const figures = (desktop && agent.detained ? ' · ' + t('band.calls', { count: agent.calls }) : countInside ? ' · ' + calls : '') + after;
    const crowded = Boolean(Svg && figures) && textWidth(name + figures) > labelRoom;
    // On one line the name gives way to the counts; where too little of it would be
    // left the strip takes two lines, even if fewer strips then fit.
    return { ...figure, agent, task, model, name, separator, countInside, figures, crowded,
      lines: crowded && labelRoom - textWidth(figures) < MIN_NAME_PX ? 2 : 1 };
  });
  const allFit = listed.length === agents.length && listed.reduce((sum, words) => sum + words.lines, 0) <= room;
  const limit = allFit || room === 1 && (agents.length === 1 || priority(listed[0].agent)) ? room : room - 1;
  const shown = [];
  let used = 0;
  for (const words of listed) {
    if (!shown.length) words.lines = Math.min(words.lines, limit);
    if (!words.lines || used + words.lines > limit) break;
    used += words.lines;
    shown.push(words);
  }
  // Rows left over give the other crowded strips their whole name.
  for (const words of shown) if (words.crowded && words.lines === 1 && used < limit) { words.lines = 2; used++; }
  const hidden = agents.length - shown.length;
  // In a terminal the names share one column, so what each agent does starts at the same place.
  const nameColumns = Svg ? 0 : Math.min(Math.max(...shown.map(({ name }) => lengthOf(name))), Math.max(12, Math.floor(width / trackPixels(surface, 1) * .45)));
  const inColumn = name => { const kept = clipCells(name, nameColumns); return kept + ' '.repeat(Math.max(0, nameColumns - lengthOf(kept))); };
  const drawAgent = ({ agent, task, model, name, separator, countInside, figures, crowded, lines, calls, activity, startedAt, time, after }) => {
    const state = runState(agent);
    const onPress = () => onOpen(agent), key = 'strip:' + agent.agentId;
    const caption = { size: 'caption', maxLines: 1, wrap: 'truncate' };
    if (!Svg) {
      const before = (activity || calls) + separator, words = before + time + after, text = { dimColor: true };
      return h.Box({ key: 'strip-row:' + agent.agentId, flexDirection: 'row', gap: 2, children: [
        h.Button({ key, plain: true, label: `${name} · ${words}`, onPress, children: [
          h.Text({ color: RUN_COLORS[state] ?? RUN_COLORS.done, children: (state === 'detained' ? STATUS_GLYPHS.detained : state === 'running' ? '◉' : '●') + ' ' }), h.Text({ children: inColumn(name) })] }),
        runningTime(h, 'strip-time:' + agent.agentId, { startedAt, before, after, text })
          ?? h.Text({ ...text, tabular: true, maxLines: 1, wrap: 'truncate', children: words }),
      ] });
    }
    const drawn = agentStripSvg({ state, width: stripWidth, left, effects, key, scope: svgScope });
    const before = countInside ? '' : calls + separator;
    const wraps = lines === 2, beside = crowded && !wraps;
    const metadata = (model ? (task ? ' · ' : '') + model : '') + (!wraps && !beside ? figures : '') + (!beside && activity ? ' · ' + activity : '');
    // Use the same full-width pointer surface as the summary bar on Desktop.
    return h.Box({ key: 'strip-row:' + agent.agentId, width: '100%', flexDirection: 'column', position: 'relative', children: [
      h.Box({ width: '100%', flexDirection: 'row', alignItems: 'center', children: [
        h.Box({ key: 'strip-track:' + agent.agentId, position: 'relative', flexGrow: 1, flexShrink: 1, minWidth: 0, children: [
          Svg({ key: 'strip-art:' + agent.agentId, source: drawn.source,
            alt: state === 'unfinished' ? `${name} · ${t('history.status.unfinished')}` : name, width: drawn.width, height: drawn.height }),
          h.Box({ position: 'absolute', top: 0, right: 0, bottom: 0, left: 0,
            flexDirection: 'row', alignItems: 'center', justifyContent: 'flex-start',
            paddingLeft: STRIP_WORDS_COLUMNS, paddingRight: 1, children: [
              h.Box({ flexShrink: 1, minWidth: 0, children: [h.Text({ ...caption, children: [task, ...(metadata ? [h.Text({ dimColor: true, children: metadata })] : [])] })] }),
              ...(beside ? [h.Box({ key: 'strip-figures:' + agent.agentId, flexShrink: 0, children: [h.Text({ size: 'caption', dimColor: true, maxLines: 1, children: figures })] })] : []),
            ] }),
        ] }),
        h.Box({ key: 'strip-stats:' + agent.agentId, width: BUTTON_COLUMNS, flexShrink: 0,
          flexDirection: 'row', alignItems: 'center', justifyContent: 'flex-end', paddingLeft: 'xs', gap: 'xs', children: [
            runningTime(h, 'strip-time:' + agent.agentId, { startedAt, before, text: { size: 'caption' } })
              ?? h.Text({ ...caption, tabular: true, ...(agent.detained ? { color: COLORS.jail } : {}), children: (before + time).trim() }),
          ] }),
      ] }),
      ...(wraps ? [h.Box({ key: 'strip-figures:' + agent.agentId, paddingLeft: STRIP_WORDS_COLUMNS, children: [
        h.Text({ size: 'caption', dimColor: true, maxLines: 1, wrap: 'truncate', children: figures.replace(/^ · /, '') })] })] : []),
      h.Box({ position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, children: [
        surface === 'desktop' && h.Client
          ? h.Client({ key, module: './band-hit.js', width: '100%', height: '100%' })
          : h.Button({ key, plain: true, label: '⠀', onPress }),
      ] }),
    ] });
  };
  const entries = shown.map(value => ({ key: 'strip:' + value.agent.agentId, height: value.lines === 2 ? 2 : 1.2,
    value: { type: 'agent', words: value } }));
  if (hidden > 0 && used < room) {
    entries.push({ key: 'strip-more', height: 1, value: { type: 'more', count: hidden } });
    used++;
  }
  if (desktop) {
    const visibleCommands = commands.slice(0, room - used);
    for (const [index, row] of visibleCommands.entries()) {
      const more = index === visibleCommands.length - 1 ? commands.length - visibleCommands.length : 0;
      entries.push({ key: row.key, height: 1.2, value: { type: 'command', row, more } });
    }
  }
  const draw = value => {
    if (value.type === 'agent') return drawAgent(value.words);
    if (value.type === 'more') {
      const more = h.Button({ key: 'strip-more', plain: true, dimColor: true, label: t('band.moreAgents', { count: value.count }), onPress: () => onOpen(null) });
      return Svg ? h.Box({ paddingLeft: STRIP_LEFT_COLUMNS, children: [more] }) : more;
    }
    const { row, more } = value;
    const art = agentStripSvg({ width: stripWidth, left, effects: effects && row.running, key: row.key, command: true, scope: svgScope });
    const caption = { size: 'caption', maxLines: 1 };
    return h.Box({ key: 'background-strip:' + row.key, flexDirection: 'row', alignItems: 'center', width: '100%', children: [
      h.Box({ key: 'strip-track:' + row.key, position: 'relative', flexGrow: 1, flexShrink: 1, minWidth: 0, children: [
        Svg({ key: 'command-art:' + row.key, source: art.source, alt: row.alt, width: art.width, height: art.height }),
        h.Box({ position: 'absolute', top: 0, bottom: 0, left: 0, right: 0,
          flexDirection: 'row', alignItems: 'center', justifyContent: 'flex-start',
          paddingLeft: STRIP_WORDS_COLUMNS, paddingRight: 1, children: [
            h.Box({ flexShrink: 1, minWidth: 0, children: [
              h.Text({ ...caption, wrap: 'truncate', children: [row.pill, h.Text({ dimColor: true, children: ' · ' + t('band.background') })] })] }),
            ...(more ? [h.Box({ flexShrink: 0, children: [h.Text({ ...caption, dimColor: true, children: moreText({ more }) })] })] : []),
          ] }),
      ] }),
      h.Box({ width: BUTTON_COLUMNS, flexShrink: 0, flexDirection: 'row', alignItems: 'center', justifyContent: 'flex-end', paddingLeft: 'xs', children: [
        commandClock(h, row, caption),
      ] }),
    ] });
  };
  const animated = desktop && motion?.(entries, draw);
  return [animated || h.Box({ key: 'agent-strips', flexDirection: 'column',
    ...(Svg ? { width: '100%', ...(desktop ? { gap: 'xs' } : {}) } : { paddingLeft: STRIP_LEFT_COLUMNS }), children: entries.map(entry => draw(entry.value)) })];
}

// The session's tasks under their bar, as the agents are: a mark for each state, and the time at the right.
function taskList(h, surface, tasks, width, now, effects, svgScope, { more, onMore, motion }) {
  const left = Math.round(trackPixels(surface, STRIP_LEFT_COLUMNS)), stripWidth = Math.min(4096, width) - left;
  const Svg = stripWidth >= MIN_STRIP_WIDTH ? svgOf(h, surface) : null, desktop = surface === 'desktop';
  const draw = task => {
    if (!task) {
      const button = h.Button({ key: 'band-more', label: t('band.showDetails'), plain: true, onPress: onMore });
      return Svg ? h.Box({ key: 'task-more', paddingLeft: STRIP_LEFT_COLUMNS, children: [button] }) : button;
    }
    const state = TASK_STATES[task.status] ?? task.status, key = 'task:' + task.id, status = t('progress.task.' + task.status);
    const name = [task.stage, task.label].filter(Boolean).join(' · '), startedAt = state === 'running' ? task.startedAt : null;
    // The mark says how it stands. The two ends that are not the usual one are also named.
    const words = name + (state === 'failed' || state === 'skipped' ? ' · ' + status : ''), dimColor = state === 'pending' || state === 'skipped';
    const time = task.startedAt === null || startedAt === null && task.endedAt === null ? '' : durationText(Math.max(0, (task.endedAt ?? now) - task.startedAt));
    const line = { maxLines: 1, wrap: 'truncate' }, text = Svg ? { size: 'caption' } : { dimColor: true };
    const clock = (startedAt !== null ? runningTime(h, 'task-time:' + task.id, { startedAt, text }) : null)
      ?? h.Text({ ...text, tabular: true, maxLines: 1, children: time });
    if (!Svg) return h.Box({ key, flexDirection: 'row', gap: 1, children: [
      h.Text({ color: RUN_COLORS[state], children: STATE_GLYPHS[state] }),
      h.Box({ flexShrink: 1, minWidth: 0, children: [h.Text({ ...line, ...(dimColor ? { dimColor } : {}), children: words })] }),
      ...(time ? [h.Box({ flexShrink: 0, children: [clock] })] : []),
    ] });
    const art = agentStripSvg({ state, width: stripWidth, left, effects, key, scope: svgScope });
    return stripRow(h, { key, artKey: 'task-art:' + task.id, art, alt: `${name} · ${status}`, right: time ? [clock] : [], words: [
      h.Box({ flexShrink: 1, minWidth: 0, children: [h.Text({ ...line, size: 'caption', ...(dimColor ? { dimColor } : {}), children: words })] })] });
  };
  const entries = tasks.map(task => ({ key: 'task:' + task.id, height: 1.2, value: task }));
  if (more) entries.push({ key: 'task-more', height: 1, value: null });
  const animated = desktop && motion?.(entries, draw);
  return animated || h.Box({ key: 'progress-tree-checklist', flexDirection: 'column',
    ...(Svg ? { width: '100%', ...(desktop ? { gap: 'xs' } : {}) } : { paddingLeft: STRIP_LEFT_COLUMNS }), children: entries.map(entry => draw(entry.value)) });
}

const TASK_PRIORITY = { in_progress: 0, failed: 1, pending: 2, completed: 3, skipped: 3 };
// How much Arbiter does: all of it, half, nothing.
const FOOTER_MODE_MARK = { enforce: '●', observe: '◐', off: '○' };

const outcomeText = outcome => t('note.' + (['approved', 'session-allow', 'refused', 'unanswered', 'denied-by-rule', 'retry-after-refusal'].includes(outcome) ? outcome : 'other'));
// An agent that went on over /clear has its run in the session it began in.
const openAgentRun = ($, ctx, agent) => openRulesPane($, ctx, 'citizens',
  { kind: 'run', sessionId: agent?.sessionId ?? ctx.sessionId, agentId: agent?.agentId ?? null, earlier: Boolean(agent?.sessionId) }).catch(() => {});
const ruleName = id => id.startsWith('user:') ? t('note.custom') : t('rule.' + id);

const CHECKLIST_CLOSE_MS = 30000;
function sessionRows(snapshot, ctx, now) {
  const rows = bandRows(snapshot, now);
  if (snapshot.active === false) return rows;
  const waits = pendingWaits(ctx);
  const afterDecisions = rows.findIndex(row => !row.waiting);
  if (waits.length) {
    const label = t('progress.waitCount', { count: waits.length });
    const mark = waits.some(wait => wait.kind === 'approval') ? STATUS_GLYPHS.approval : STATUS_GLYPHS.waiting;
    rows.splice(afterDecisions < 0 ? rows.length : afterDecisions, 0, { key: 'waits', pill: label, alt: label, waiting: true, mark, color: COLORS.review });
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
  for (const { id, label, startedAt, uncertain, changesAt } of backgroundCommands(ctx,now)) {
    const name = label || t('band.background');
    const shown=uncertain?t('band.backgroundUnknown',{name}):name;
    rows.push({ key: 'background:' + id, command: true, pill: shown, alt: shown, running: !uncertain, role: 'main', color: RUN_COLORS.command,
      startedAt, changesAt, time: durationText(Math.max(0, now - startedAt)), more: 0 });
  }
  return rows;
}

// The band in words, for a host that draws none. command: what lists the row's items.
export async function waitingLines($, ctx) {
  await refreshStatus($, ctx);
  const snapshot = bandSnapshot(ctx), commands = { jail: 'docket', reviews: 'findings', judge: 'findings' };
  return !snapshot ? [] : sessionRows(snapshot, ctx, Date.now()).map(row => ({
    // The reader is markdown, and the name is free text.
    text: row.command ? `\`${row.alt.replaceAll('`', "'")}\` · ${row.time}` : row.alt, waiting: row.waiting === true, command: commands[row.key] ?? null }));
}

export function registerBand(on) {
  on('ui.fault', async ($, e, next) => {
    const kind = e.element === 'band-motion:agents' ? 'agents' : e.element === 'band-motion:checklist' ? 'checklist' : null;
    if (kind) {
      try { settleBandMotion($, await $.session.id(), kind, null, true); } catch { /* Optional display. */ }
    }
    return next(e);
  });
  on('ui.message', { component: 'AbovePrompt' }, async ($, e, next) => {
    const kind = e.element === 'band-motion:agents' ? 'agents' : e.element === 'band-motion:checklist' ? 'checklist' : null;
    if (kind && Number.isSafeInteger(e.data?.rest)) {
      try { settleBandMotion($, await $.session.id(), kind, e.data.rest); } catch { /* Optional display. */ }
      return {};
    }
    if (e.element.startsWith('strip:') && e.data === 'toggle') {
      const ctx = await contextOf($), snapshot = bandSnapshot(ctx), agentId = e.element.slice('strip:'.length), agent = snapshot?.agents?.find(item => item.agentId === agentId);
      if (agent && !snapshot.hidden && snapshot.selected === 'agents') await openAgentRun($, ctx, agent);
      return {};
    }
    if (!e.element.startsWith('band-toggle-') || e.data !== 'toggle') return next(e);
    const ctx = await contextOf($), snapshot = bandSnapshot(ctx);
    const key = e.element.slice('band-toggle-'.length);
    if (snapshot && !snapshot.hidden && sessionRows(snapshot, ctx, Date.now()).some(row => row.key === key && !row.command)) selectBandProgress($, ctx, key);
    return {};
  });
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const { bodyColumns, maxRows, hasSurvey } = e.props;
    let ctx;
    try { ctx = await contextOf($); } catch { return next(e); }
    if (e.surface === 'desktop') void maybeOpenPinnedPane($, ctx);
    if (hasSurvey || maxRows < 1) {
      if (e.surface === 'desktop') retainBandMotion(ctx.sessionId);
      tick($, false); return next(e);
    }
    const stored = loadBandSnapshot($, ctx);
    if (!stored) return next(e);
    const snapshot = e.surface === 'desktop' && maxRows > 1 ? revealNewChecklist(ctx, stored) : stored;
    const h = $.ui.resolve(e), Svg = svgOf(h, e.surface), effects = ctx.preferences.effects !== false;
    const animates = e.surface === 'desktop' && maxRows > 1 && effects && h.Client && Svg;
    const now = Date.now(), rows = sessionRows(snapshot, ctx, now);
    const closing = animates && !snapshot.selected
      ? rows.find(row => ['agents', 'checklist'].includes(row.key) && hasBandMotionRows(ctx.sessionId, row.key)) : null;
    if (snapshot.hidden && !closing) {
      if (e.surface === 'desktop') retainBandMotion(ctx.sessionId);
      tick($, false); return next(e);
    }
    // Commands by themselves stand close together under one picture, folded or open.
    const plainList = rows.every(row => row.command);
    if (plainList) rows.forEach((row, index) => { row.follows = index > 0; });
    const agents = (snapshot.agents ?? []).map(agent => ({ ...agent, activity: currentActivity(ctx, agent.agentId) }));
    const openRun = agent => void openAgentRun($, ctx, agent);
    const openChecklist = () => void openRulesPane($, ctx, 'citizens', { kind: 'checklist', sessionId: ctx.sessionId }).catch(() => {});
    // Waiting items lead, then unfinished work, then recent completions.
    const commands = rows.filter(row => row.command);
    const compact = rows.find(row => row.waiting) ?? rows.find(row => row.running && !row.command) ?? commands[0] ?? rows.find(row => row.live);
    if (!compact) {
      if (e.surface === 'desktop') retainBandMotion(ctx.sessionId);
      tick($, false); redrawAt($, null); return next(e);
    }
    tick($, !h.Client && (commands.length > 0 || agents.some(agent => agent.status === 'running')));
    const ended = ctx.preferences.autoCloseChecklist === true ? rows.find(row => row.key === 'checklist')?.endedAt ?? null : null;
    const nextChange = Math.min(ended === null ? Infinity : ended + CHECKLIST_CLOSE_MS, ...commands.map(row => row.changesAt));
    redrawAt($, Number.isFinite(nextChange) ? nextChange : null);
    const expanded = Boolean(snapshot.expanded);
    const selected = rows.find(row => row.key === snapshot.selected) ?? closing;
    // In a terminal the actions are words where the widest row leaves room, and each has a key
    // while the band has the keyboard. Letters only: a bare digit would be taken from an empty prompt.
    const listed = !compact.command ? [compact] : commands.slice(0, Math.min(MAX_COMMAND_ROWS, maxRows))
      .map((row, index, shown) => ({ ...row, follows: index > 0, more: index === shown.length - 1 ? commands.length - shown.length : 0 }));
    // The Agents bar stands for the commands too, except over the Desktop's list, which names them.
    const counted = !commands.length ? null : selected ? (selected.key === 'agents' && e.surface !== 'desktop' ? selected : null)
      : !expanded && compact.key === 'agents' ? compact : null;
    if (counted) Object.assign(counted, { commands: commands.length, alt: counted.alt + ' · ' + commandCount(commands.length) });
    const lines = Svg ? null : terminalLayout(selected ? [selected] : expanded ? rows : listed);
    const openRow = row => () => {
      if (row.command) return void openRulesPane($, ctx, 'progress', { kind: 'progress', key: 'background' }).catch(() => {});
      if (row.key === 'waits') return void openAtWaiting($);
      if (row.key === 'checklist') return openChecklist();
      if (row.key === 'agents') return openRun(null);
      // Where each one can be unlocked.
      if (row.key === 'jail') return void openRulesPane($, ctx, 'violations', { kind: 'project-jail' }).catch(() => {});
      void openRulesPane($, ctx, 'progress', { kind: 'progress', key: row.key });
    };
    const lead = !expanded ? compact : rows.find(row => row.waiting) ?? rows.find(row => !row.command) ?? compact;
    const open = selected ? openRow(selected) : lead.waiting ? () => void openAtWaiting($) : openRow(lead);
    const names = { 'band-list': [expanded && !selected ? 'band.fold' : 'band.list', 'l'], 'band-open': ['band.details', 'd'], 'band-hide': ['band.hide', 'h'] };
    const shownActions = ['band-list', 'band-open', 'band-hide'].filter(key => key !== 'band-list' || rows.length > listed.length);
    const keys = lines && e.props.isFocused === true ? 3 : 0;
    const columnsFor = (labelOf, key, gap) => shownActions.reduce((sum, name) => sum + labelOf(name) + key + gap, -gap);
    const fits = actions => lines.used + 2 + MIN_TERMINAL_TRACK + 1 + actions <= (bodyColumns ?? 80);
    const wordColumns = columnsFor(name => lengthOf(t(names[name][0])), keys, 2), glyphColumns = columnsFor(() => 1, keys, 1);
    const worded = Boolean(lines) && fits(wordColumns), keyed = keys > 0 && (worded || fits(glyphColumns));
    if (lines) lines.actions = worded ? wordColumns : keyed ? glyphColumns : columnsFor(() => 1, 0, 1);
    const icon = (key, label, onPress) => h.Button({ key, label: worded && names[key] ? t(names[key][0]) : label,
      ...(keyed && names[key] ? { hotkey: names[key][1] } : {}), plain: true, dimColor: true, onPress });
    const fit = Svg && !plainList ? Math.floor((maxRows + 1) / 2) : maxRows;
    // The last line that fits counts the rows left out and opens them. They then stand without
    // gaps, and the surface scrolls what is still too tall, as it does when no line is free to count.
    const every = snapshot.expanded === 'all' || fit < 2, cut = expanded && !every && rows.length > fit;
    const gap = !Svg || expanded && every && rows.length > fit ? 0 : plainList || !expanded ? (e.surface === 'desktop' ? 'xs' : 0) : 1;
    const columns = bodyColumns ?? 80, visible = selected ? [selected] : !expanded ? listed : cut ? rows.slice(0, fit - 1) : rows;
    const desktopAgentHeader = Boolean(Svg && e.surface === 'desktop' && visible.length === 1 && visible[0].max && ['agents', 'checklist', 'reviews'].includes(visible[0].key));
    // On the Desktop the bar over a list of strips ends where its column of actions and stats begins: beside the title
    // and the track, the row holds only the icon and two gaps, one of them counted below.
    const free = columns - BUTTON_COLUMNS - (desktopAgentHeader ? 1 + BAND_ICON_PX / trackPixels(e.surface, 1) : 4);
    // Fixed meter titles set the shared gutter. Approval messages and other
    // changing text use their own row and cannot move the meters or strips.
    // If the common track cannot fit every badge, show counts beside the titles.
    const widestLabel = Math.max(...METER_KEYS.map(key => columnsOf(progressTitle(key))));
    const widestBadge = Math.max(0, ...(selected ? [selected] : rows)
      .filter(row => row.max).map(row => pillWidth(`${row.value}/${row.max}`)));
    const trackColumns = Math.min(MAX_TRACK_COLUMNS, free - widestLabel - 1);
    const layout = Svg ? (trackColumns >= 4 && trackPixels(e.surface, trackColumns) >= widestBadge + 24
      ? { labelColumns: widestLabel, trackColumns } : { trackColumns: 0 }) : lines;
    if (Svg) layout.svgScope = `${e.surface}:${ctx.sessionId}`;
    // A bar shown by itself lines up with no other: its dots run up to its own title, and it still
    // ends at the same place. Desktop cells are wide enough to spare one.
    if (layout?.trackColumns && visible.length === 1 && visible[0].max) {
      const own = Math.min(widestLabel, columnsOf(progressTitle(visible[0].key)) - (e.surface === 'desktop' ? 1 : 0));
      layout.trackColumns += widestLabel - own;
      layout.labelColumns = own;
    }
    for (const text of counted && Svg && layout.trackColumns ? besideTexts(counted) : []) {
      const width = Math.ceil(textWidth(text) / trackPixels(e.surface, 1));
      if (layout.trackColumns - width - 1 < MIN_COUNTED_TRACK) continue;
      counted.beside = { text, columns: width };
      layout.trackColumns -= width + 1;
      break;
    }
    if (desktopAgentHeader && layout.trackColumns) {
      layout.desktopAgentHeader = true;
      if (selected || visible[0].key === 'checklist') layout.agentTrackLeft = BAND_ICON_PX + Math.round(trackPixels(e.surface, layout.labelColumns + 2));
    }
    const tail = h.Box({ key: 'actions', flexDirection: 'row', gap: worded ? 2 : 1, flexShrink: 0,
      ...(layout?.desktopAgentHeader ? { position: 'absolute', top: 0, right: 0, bottom: 0,
        width: BUTTON_COLUMNS, alignItems: 'center', justifyContent: 'flex-end' } : {}), children: [
      ...(shownActions.includes('band-list') ? [icon('band-list', '≡', () => setBandExpanded($, ctx, selected ? snapshot.expanded || true : !expanded))] : []),
      icon('band-open', '↗', open),
      icon('band-hide', '×', () => hideBand($, ctx)),
    ] });
    const room = maxRows - 1;
    const stripEdge = layout?.agentTrackLeft ? layout.agentTrackLeft + Math.round(trackPixels(e.surface, layout.trackColumns))
      : trackPixels(e.surface, columns - BUTTON_COLUMNS);
    const kind = animates && ['agents', 'checklist'].includes(selected?.key) ? selected.key : null;
    const replaces = e.surface === 'desktop' && retainBandMotion(ctx.sessionId, kind);
    let sliding = false;
    const motion = kind ? (entries, draw) => {
      const state = prepareBandMotion($, ctx.sessionId, kind, stripEdge + ':' + room, entries, !replaces);
      sliding = !state.failed;
      return sliding && drawBandMotion(h, kind, state, draw);
    } : undefined;
    // A sliding list brings the space under the bar with it.
    const under = list => h.Box({ flexDirection: 'column', ...(e.surface === 'desktop' && !sliding ? { gap: 'xs' } : {}), children: [
      ...(sliding ? [h.Box({ key: 'band-bars', flexDirection: 'column', gap: 'xs', children: bars })] : bars), ...list] });
    const strips = closing?.key === 'agents' ? [motion([], () => null)].filter(Boolean) : selected?.key === 'agents'
      ? agentStrips(h, e.surface, agents, stripEdge, room, openRun, now, effects, { svgScope: layout?.svgScope, commands, motion }) : [];
    const bars = visible.map((row, index) => drawRow(h, e.surface, row, columns, index === 0 ? tail : undefined, !expanded,
      row.command ? null : () => selectBandProgress($, ctx, row.key), layout, effects));
    if (cut && !selected) bars.push(h.Box({ key: 'band-rest', paddingLeft: STRIP_LEFT_COLUMNS, children: [
      icon('band-more-rows', t('band.moreRows', { count: rows.length - visible.length }), () => setBandExpanded($, ctx, 'all'))] }));
    if (!selected || room < 1) return h.Box({ flexDirection: 'column', gap, children: bars });
    if (selected.key === 'agents') return under(strips);
    if (selected.key === 'checklist') {
      const tasks = closing ? [] : snapshot.checklist.tasks, more = tasks.length > room, shown = room - Number(more);
      // Desktop groups by state, keeping plan order within each group. The
      // other surfaces keep the plan in order and show the currently active part.
      const current = tasks.findIndex(task => task.status === 'in_progress');
      const first = Math.max(0, Math.min(tasks.length - shown, current, current + 2 - shown));
      const visibleTasks = e.surface === 'desktop'
        ? [...tasks].sort((a, b) => TASK_PRIORITY[a.status] - TASK_PRIORITY[b.status]).slice(0, shown)
        : tasks.slice(first, first + shown);
      return under([taskList(h, e.surface, visibleTasks, stripEdge, now, effects, layout?.svgScope, { more, onMore: openChecklist, motion })]);
    }
    if (selected.key === 'waits') return h.Box({ flexDirection: 'column', children: bars });
    const detail = bandDetail(h, selected.key, bandDetailModel(snapshot, selected.key), room, {
      busy: selected.key==='jail'?new Set((snapshot.detainedRecords ?? []).filter(record=>busy.has(detentionKey(record))).map(record=>record.id)):busy,
      more: open,
      decide: (ref, decision) => void decideInBand($, ctx, ref, decision),
      release: id => void releaseInBand($, ctx, id),
    }, { surface: e.surface, left: Math.round(trackPixels(e.surface, STRIP_LEFT_COLUMNS)), edge: stripEdge, effects, scope: layout?.svgScope });
    return h.Box({ flexDirection: 'column', ...(e.surface === 'desktop' ? { gap: 'xs' } : {}), children: [...bars, detail] });
  });

  // Beside the model in the footer: how much waits, seen even with the band closed.
  on('ui.render', { component: 'SessionMode' }, async ($, e, next) => {
    const below = await next(e);
    const desktop = e.surface === 'desktop';
    let ctx, snapshot;
    try {
      ctx = await contextOf($);
      snapshot = desktop ? loadBandSnapshot($, ctx) : bandSnapshot(ctx);
    } catch { return below; }
    const active = bandActive(ctx, snapshot);
    const rate = active && ctx.preferences.outputSpeed ? outputRate(ctx) : null;
    const waits = active ? pendingWaits(ctx) : [];
    const approvals = waits.filter(wait => wait.kind === 'approval').length;
    const questions = waits.length - approvals;
    const detained = active ? snapshot?.detained ?? 0 : 0;
    const reviews = active ? snapshot?.pending ?? 0 : 0;
    if (!waits.length && !detained && !reviews && rate === null && !desktop) return below;
    const h = $.ui.resolve(e);
    const mode = active ? ctx.preferences.mode : 'off';
    const openInbox = () => openAtWaiting($);
    const openSettings = section => () => openRulesPane($, ctx, 'settings', { kind: 'settings', section }).catch(() => {});
    // Desktop's SessionMode only keeps native text. One text run gives its glyph and label the same font size.
    const metric = (key, mark, label, color, onPress) => {
      const caption = `${mark} ${label}`;
      return h.Button({ key, plain: true, label: caption, onPress,
        children: [h.Text({ color, tabular: true, children: caption })] });
    };
    const pending = [['question', questions], ['review', reviews]].filter(([, value]) => value);
    const waiting = questions + reviews, [kind, value] = pending[0] ?? [];
    const pendingLabel = approvals || detained || pending.length > 1 ? waiting
      : kind ? t('footer.' + kind + (value === 1 ? '' : 's'), { count: value }) : null;
    // Desktop clips the tail of this slot, so keep pending decisions and mode ahead of token rate.
    return h.Box({ flexDirection: 'row', alignItems: 'center', gap: 1, children: [
      ...(approvals ? [metric('arbiter-footer-approval', STATUS_GLYPHS.approval, approvals, COLORS.review, openInbox)] : []),
      ...(detained ? [metric('arbiter-footer-jail', STATUS_GLYPHS.detained, detained, COLORS.jail,
        () => openRulesPane($, ctx, 'violations', { kind: 'project-jail' }).catch(() => {}))] : []),
      ...(waiting ? [metric('arbiter-footer-' + (pending.length > 1 ? 'waiting' : kind), STATUS_GLYPHS.waiting,
        pendingLabel, COLORS.review, openInbox)] : []),
      ...(desktop ? [metric('arbiter-footer-mode', FOOTER_MODE_MARK[mode], t('pane.modeLabel.' + mode),
        mode === 'off' ? RUN_COLORS.unfinished : COLORS.clean, openSettings('project'))] : []),
      ...(rate !== null ? [metric('arbiter-speed', STATUS_GLYPHS.speed, t('progress.rate', { rate: Math.round(rate) }), COLORS.quality, openSettings('global'))] : []),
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
      h.Text({ color: COLORS.review, maxLines: 1, wrap: 'truncate', children: `${STATUS_GLYPHS.rule} ${note.ruleIds.map(ruleName).join(', ')} · ${outcomeText(note.outcome)}` })] });
  });

  // Decided at once, from what is already counted: a menu may open before a slow answer.
  on('ui.render', { component: 'ContextMenu' }, async ($, e) => {
    const h = $.ui.resolve(e), ctx = await drawnContext($), count = ctx ? waitingCount(ctx) : 0;
    const waiting = count ? t('menu.waiting', { count }) : t('menu.hint');
    return h.Box({ flexDirection: 'column', children: [
      h.Button({ key: 'arbiter-open', onPress: () => void openAtWaiting($), children: ['Agent Arbiter ', h.Text({ dimColor: true, children: waiting })] }),
      ...(ctx && bandSnapshot(ctx)?.hidden?[h.Button({key:'arbiter-show-band',onPress:()=>showBand($,ctx),children:h.Text({children:t('band.restore')})})]:[]),
    ] });
  });
}
