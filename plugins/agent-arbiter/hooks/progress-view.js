import { t } from './i18n.js';
import { runState } from './history-view.js';
import { RUN_COLORS } from './visuals.js';
import { COLORS, MIN_STRIP_WIDTH, STATUS_GLYPHS, STRIP_LEFT_COLUMNS, agentStripSvg, stripRow, svgOf, timelineGutterSvg, timelineGutterText, wrappedRows } from './visuals.js';

const DAY_MS = 86400000;
const decisionColor = state => state === 'open' ? COLORS.review :
  ['dismissed', 'rejected'].includes(state) ? COLORS.jail : COLORS.trust;
const reviewer = review => review.citizen?.kind === 'main' || !review.agentId
  ? t('pane.agentKind.main') : review.citizen?.name || t('pane.agentKind.subagent');
const decisionLabel = state => t('settings.decision.' + state);
const ruleName = id => id.startsWith('user:') ? t('note.custom') : t('rule.' + id);
// A call without a usable answer counts in the judge's bar but leaves nothing to list.
const emptyText = kind => t(kind === 'judge' ? 'band.judgeEmpty' : 'band.detailEmpty');
export const progressTitle = kind => t(kind === 'checklist' ? 'progress.checklist' : 'band.progress.' + kind);

export function progressItems(snapshot, kind, now = Date.now()) {
  const reviews = snapshot?.recentReviews ?? [];
  if (kind === 'reviews') {
    return [...reviews].reverse().flatMap(review => {
      const findings = review.findings
        .filter(finding => ['open', 'confirmed', 'dismissed'].includes(finding.state))
        .map(finding => ({ key: finding.ref, title: finding.claim, status: decisionLabel(finding.state), color: decisionColor(finding.state), branch: true }));
      if (['approved', 'rejected'].includes(review.exemplar.state)) findings.push({
        key: review.id + ':exemplar', title: t('pane.exemplar'), status: decisionLabel(review.exemplar.state),
        color: decisionColor(review.exemplar.state), branch: true,
      });
      if (!findings.length) return [];
      return [{ key: review.id, title: reviewer(review), color: COLORS.review }, ...findings];
    });
  }
  if (kind === 'judge') return [...reviews].reverse().filter(review => now - review.at < DAY_MS).map(review => ({
    key: review.id, title: reviewer(review), color: COLORS.judge,
    status: review.quality === null ? '' : review.disputed ? t('history.qualityWithdrawn') : t('score.outOf100', { value: review.quality }),
  }));
  if (kind === 'jail') return [...(snapshot?.detainedRecords ?? [])].reverse().map(record => ({
    key: record.id, title: record.citizen?.name ?? t('pane.agentKind.subagent'), color: COLORS.jail,
    status: record.ruleIds.map(ruleName).join(' · '),
  }));
  return [];
}

export function progressGraph(h, surface, kind, items, columns, more) {
  const Svg = svgOf(h, surface);
  const lanes = kind === 'reviews' ? 2 : 1;
  const gutterWidth = Svg ? lanes + 1 : lanes * 2 + 1, cells = Math.max(12, columns - gutterWidth - (Svg ? 3 : 1));
  return h.Box({ key: 'progress-tree-' + kind, flexDirection: 'column', children: [
    ...items.map((item, index) => {
      const lane = item.branch ? 1 : 0, first = index === 0, last = index === items.length - 1;
      // Nothing is cut in a narrow panel: the status, then the title, go on below.
      const rows = wrappedRows([item.title, ...(item.status ? [item.status] : [])], cells, Boolean(Svg));
      const gutter = Svg ? (() => {
        const drawn = timelineGutterSvg({ lane, lanes, color: item.color, first, last, rows });
        return Svg({ source: drawn.source, alt: item.branch ? '↳' : '●', width: drawn.width, height: drawn.height });
      })() : h.Text({ color: item.color, children: timelineGutterText({ lane, lanes, last, rows }) });
      return h.Box({ key: 'progress:' + item.key, flexDirection: 'row', alignItems: rows > 1 ? 'flex-start' : 'center', gap: 1, children: [
        h.Box({ width: gutterWidth, flexShrink: 0, children: [gutter] }),
        h.Box({ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', columnGap: 1, flexGrow: 1, flexShrink: 1, minWidth: 0,
          ...(Svg ? { paddingX: 1, ...(item.status ? { backgroundColor: item.color + '14' } : {}) } : {}),
          children: [
            h.Text({ bold: !item.branch, children: item.title }),
            ...(item.status ? [h.Text({ color: item.color, size: 'caption', children: item.status })] : []),
          ],
        }),
      ] });
    }),
    ...(!items.length && !more ? [h.Text({ dimColor: true, children: emptyText(kind) })] : []),
    ...(more ? [h.Button({ key: 'band-more', label: t('band.showDetails'), plain: true, onPress: more })] : []),
  ] });
}

// The band's list under a bar: only what waits on the person, each with its
// action at hand; what is already settled folds into one row of dots.
const dot = (h, color, key) => h.Text({ key, color, children: '●' });
const severityColor = finding => finding.severity === 'high' ? COLORS.jail : COLORS.review;
const scoreColor = quality => quality >= 85 ? COLORS.trust : quality >= 70 ? COLORS.review : COLORS.jail;
const MAX_DOTS = 24;

function dotRow(h, key, dots, figure, more) {
  const shown = dots.slice(-MAX_DOTS);
  return h.Box({ key, flexDirection: 'row', alignItems: 'center', gap: 1, children: [
    h.Box({ flexDirection: 'row', flexShrink: 0, children: shown.map((color, index) => dot(h, color, key + ':' + index)) }),
    ...(dots.length > shown.length ? [h.Text({ dimColor: true, children: '+' + (dots.length - shown.length) })] : []),
    h.Text({ dimColor: true, maxLines: 1, wrap: 'truncate', children: figure }),
    ...(more ? [h.Box({ flexGrow: 1 }), more] : []),
  ] });
}

// strips: how wide a strip is and where it starts, or null for a surface that draws none.
function waitingRow(h, key, color, title, detail, buttons, strips, state) {
  if (strips) {
    const line = { size: 'caption', maxLines: 1, wrap: 'truncate' };
    const art = agentStripSvg({ state, ink: color, width: strips.width, left: strips.left, effects: strips.effects, key, scope: strips.scope });
    return stripRow(h, { key, artKey: key + ':art', art, alt: '', right: buttons, words: [
      h.Box({ flexShrink: 1, minWidth: 0, children: [h.Text({ ...line, children: title })] }),
      ...(detail ? [h.Box({ flexShrink: 2, minWidth: 0, children: [h.Text({ ...line, dimColor: true, children: detail })] })] : []),
    ] });
  }
  return h.Box({ key, flexDirection: 'row', alignItems: 'center', gap: 1, children: [
    state === 'detained' ? h.Text({ color, children: STATUS_GLYPHS.detained }) : dot(h, color, key + ':dot'),
    h.Box({ flexDirection: 'row', flexGrow: 1, flexShrink: 1, gap: 1, children: [
      h.Text({ maxLines: 1, wrap: 'truncate', children: title }),
      ...(detail ? [h.Text({ dimColor: true, maxLines: 1, wrap: 'truncate', children: detail })] : []),
    ] }),
    h.Box({ flexDirection: 'row', flexShrink: 0, gap: 1, children: buttons }),
  ] });
}

// What the list of one bar holds: rows that wait, and the dots of what is settled.
export function bandDetailModel(snapshot, kind, now = Date.now()) {
  const reviews = [...(snapshot?.recentReviews ?? [])].reverse();
  if (kind === 'reviews') {
    const waiting = reviews.flatMap(review => review.findings.filter(finding => finding.state === 'open')
      .map(finding => ({ ref: finding.ref, title: finding.claim, color: severityColor(finding) })));
    const settled = reviews.slice().reverse().flatMap(review => [
      ...review.findings.filter(finding => ['confirmed', 'dismissed'].includes(finding.state)).map(finding => decisionColor(finding.state)),
      ...(['approved', 'rejected'].includes(review.exemplar.state) ? [decisionColor(review.exemplar.state)] : []),
    ]);
    return { waiting, settled, figure: settled.length ? t('band.settled', { count: settled.length }) : '' };
  }
  if (kind === 'jail') return { waiting: [...(snapshot?.detainedRecords ?? [])].reverse().map(record => ({
    ref: record.id, title: record.citizen?.name ?? t('pane.agentKind.subagent'), detail: record.ruleIds.map(ruleName).join(' · '), color: COLORS.jail,
  })), settled: [], figure: '' };
  if (kind === 'judge') {
    const scored = reviews.slice().reverse().filter(review => now - review.at < DAY_MS && review.quality !== null && !review.disputed);
    const average = scored.length ? Math.round(scored.reduce((sum, review) => sum + review.quality, 0) / scored.length) : null;
    return { waiting: [], settled: scored.map(review => scoreColor(review.quality)),
      figure: average === null ? '' : t('band.scoreAverage', { value: average }) };
  }
  if (kind === 'agents') {
    const agents = snapshot?.agents ?? [], colorOf = agent => RUN_COLORS[runState(agent)] ?? RUN_COLORS.done;
    return { waiting: agents.filter(agent => agent.status === 'running').map(agent => ({ ref: agent.agentId, title: agent.name, color: colorOf(agent) })),
      settled: agents.filter(agent => agent.status !== 'running').map(colorOf), figure: '' };
  }
  return { waiting: [], settled: [], figure: '' };
}

// actions: { decide(ref, decision), release(id), busy: Set of refs, more: () => void }.
// place: { surface, left, edge, effects, scope }, the pixels between which a strip runs.
export function bandDetail(h, kind, model, room, actions, place = null) {
  const width = place ? Math.min(4096, place.edge) - place.left : 0;
  const strips = place && width >= MIN_STRIP_WIDTH && svgOf(h, place.surface) ? { ...place, width } : null;
  const button = (key, label, onPress, color) => h.Button({ key, label, plain: true, ...(color ? { color } : { dimColor: true }), onPress });
  const settledRow = model.settled.length || model.figure ? 1 : 0;
  // The button for what is left takes a row of its own where no other row has a place for it.
  const fit = Math.max(0, room - settledRow - (!settledRow && model.waiting.length > room ? 1 : 0)), shown = model.waiting.slice(0, fit), hidden = model.waiting.length - shown.length;
  const more = hidden > 0 ? button('band-more', t('band.moreWaiting', { count: hidden }), actions.more) : null;
  const rows = shown.map(item => {
    const busy = actions.busy.has(item.ref);
    const buttons = busy ? [h.Text({ key: 'busy', dimColor: true, children: '…' })] : kind === 'jail'
      ? [button('release:' + item.ref, t('band.release'), () => actions.release(item.ref), COLORS.trust)]
      : [button('confirm:' + item.ref, '✓', () => actions.decide(item.ref, 'confirmed'), COLORS.trust),
        button('dismiss:' + item.ref, '✕', () => actions.decide(item.ref, 'dismissed'), COLORS.jail)];
    return waitingRow(h, 'wait:' + item.ref, item.color, item.title, item.detail, buttons, strips, kind === 'jail' ? 'detained' : 'waiting');
  });
  if (settledRow) rows.push(dotRow(h, 'settled-' + kind, model.settled, model.figure, more));
  else if (more) rows.push(more);
  if (!rows.length) rows.push(h.Text({ key: 'empty', dimColor: true, children: emptyText(kind) }));
  if (!strips) return h.Box({ key: 'progress-tree-' + kind, flexDirection: 'column', paddingLeft: STRIP_LEFT_COLUMNS, children: rows });
  // What is not a strip starts where the strips do.
  return h.Box({ key: 'progress-tree-' + kind, flexDirection: 'column', width: '100%', ...(place.surface === 'desktop' ? { gap: 'xs' } : {}),
    children: rows.map((row, index) => index < shown.length ? row : h.Box({ paddingLeft: STRIP_LEFT_COLUMNS, children: [row] })) });
}
