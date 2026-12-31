// Keep the native strips (including their SVGs, clocks and hit regions) over a
// single measured Client. When the list grows, that same measurement moves the
// rows and opens the viewport. A sort-only move measures an out-of-flow ruler.
const GAP = .4;
const RULER = 20;
// Desktop draws no Client shorter than one row. The ruler is always this much
// taller than what it measures, and a margin takes that row back while it moves,
// so a list can open from nothing and close to nothing. Desktop's unit of
// vertical spacing is half a row.
const FLOOR = 1;
const FLOOR_MARGIN = -2;
const lists = new Map();
let sequence = 0;

function keyOf(session, kind) { return session + '\0' + kind; }
function cancel(state) {
  try { state?.timer?.cancel?.(); } catch { /* The timer may have fired already. */ }
}
function forget(key) {
  cancel(lists.get(key));
  lists.delete(key);
}

// True when the list drawn now takes the place of another one.
export function retainBandMotion(session, kind = '') {
  let replaces = false;
  for (const other of ['agents', 'checklist']) if (other !== kind) {
    replaces ||= Boolean(kind) && hasBandMotionRows(session, other);
    forget(keyOf(session, other));
  }
  return replaces;
}

export function hasBandMotionRows(session, kind) {
  const state = lists.get(keyOf(session, kind));
  return Boolean(state && !state.failed && (!state.settled || state.plan.targets.length));
}

function arrange(entries, previous = null) {
  // The space under the bar belongs to the list, or it would appear and go at once.
  let height = entries.length ? GAP : 0, travel = 0;
  const targets = entries.map(entry => {
    const top = height;
    height += entry.height + GAP;
    return { ...entry, top };
  });
  height = Math.max(0, height - GAP);
  const old = new Map(previous?.targets.map(row => [row.key, row]));
  const oldHeight = previous?.height ?? height;
  const opening = previous && !old.size && height > 0;
  const closing = old.size > 0 && !height;
  const rows = targets.map(row => {
    const before = old.get(row.key);
    const from = opening ? row.top
      : before?.top ?? (previous && row.top < oldHeight ? row.top - row.height - GAP : row.top);
    travel = Math.max(travel, Math.abs(row.top - from));
    return { ...row, from, entering: Boolean(previous && !before) };
  });
  if (previous) {
    const leaving = [...old.values()].filter(oldRow => !targets.some(row => row.key === oldRow.key));
    const first = leaving[0]?.top ?? 0;
    for (const row of leaving) {
      const top = closing ? row.top : height + row.top - first;
      travel = Math.max(travel, Math.abs(top - row.top));
      rows.push({ ...row, top, from: row.top, leaving: true });
    }
  }
  const growth = Math.abs(height - oldHeight), resized = growth > .001;
  const distance = Math.max(travel, growth);
  const ms = previous && distance > .001 ? Math.min(320, Math.round((220 + 14 * distance) / 10) * 10) : 0;
  return {
    targets, rows, height, opening, closing, resized: ms > 0 && resized, ms, seq: ++sequence,
    from: FLOOR + (ms ? oldHeight : height), to: FLOOR + (ms && !resized ? height + RULER : height),
  };
}

function sameLayout(entries, targets) {
  return entries.length === targets.length && entries.every((row, index) =>
    row.key === targets[index].key && row.height === targets[index].height);
}

function invalidate($) {
  try { $.ui.invalidate('ui.render'); } catch { /* The next draw can settle it. */ }
}

export function settleBandMotion($, session, kind, seq, failed = false) {
  const state = lists.get(keyOf(session, kind));
  if (!state || (!failed && (state.settled || state.plan.seq !== seq))) return;
  cancel(state);
  state.timer = null;
  state.failed ||= failed;
  state.settled = true;
  invalidate($);
}

export function prepareBandMotion($, session, kind, layout, entries, opening = false) {
  const key = keyOf(session, kind);
  let state = lists.get(key);
  let started = false;
  if (!state || state.layout !== layout) {
    forget(key);
    const plan = arrange(entries, opening && !state ? { targets: [], height: 0 } : null);
    state = { layout, plan, settled: !plan.ms, failed: state?.failed };
    started = !state.settled;
    lists.set(key, state);
    if (lists.size > 40) forget(lists.keys().next().value);
  } else if (!state.settled && (state.plan.opening && !entries.length || state.plan.closing && entries.length)) {
    // Pressed again on the way: turn back from the height it has reached.
    cancel(state);
    const previous = state.plan;
    state.plan = arrange(entries, entries.length ? { targets: [], height: 0 } : previous);
    state.plan.turned = true;
    started = true;
  } else if (state.settled) {
    const previous = state.plan;
    const changed = !sameLayout(entries, previous.targets);
    if (changed || previous.ms) {
      state.plan = arrange(entries, changed && !state.failed ? previous : null);
      state.settled = !state.plan.ms;
      started = !state.settled;
    }
  }
  if (started) {
    const seq = state.plan.seq;
    try {
      state.timer = $.clock.after(state.plan.ms + 1000, () => {
        if (state.plan.seq === seq && !state.settled) settleBandMotion($, session, kind, seq, true);
      });
    } catch { /* The next draw can settle it. */ }
  }
  const latest = new Map(entries.map(row => [row.key, row]));
  // Status and time can update while the current layout finishes. Keep the last
  // data for a row that is sliding out, and pick up the latest order at rest.
  const plan = state.plan;
  for (const row of [...plan.targets, ...plan.rows]) {
    const entry = latest.get(row.key);
    if (entry?.height === row.height) row.value = entry.value;
  }
  return state;
}

// An offset is a whole percentage of the measured ruler, plus a constant in
// cells. Keep the end exact. For clip edges round the start into the gap.
function offset(plan, from, to, edge = 0) {
  const distance = plan.to - plan.from;
  const ratio = plan.ms ? 100 * (to - from) / distance : 0;
  const direction = edge * Math.sign(distance);
  const share = direction > 0 ? Math.floor(ratio) : direction < 0 ? Math.ceil(ratio) : Math.round(ratio);
  return { share, top: to - share * plan.to / 100 };
}

function relativeOffset(position, origin) {
  return { share: position.share - origin.share, top: position.top - origin.top };
}

function positionOnRuler(h, key, { share, top }, height, children, clip = false) {
  return h.Box({ key, position: 'absolute', top: 0, bottom: 0, left: 0, right: 0,
    flexDirection: share < 0 ? 'column-reverse' : 'column', children: [
      h.Box({ height: Math.abs(share) + '%', flexShrink: 0, children: [] }),
      h.Box({ position: 'relative', height: '100%', flexShrink: 0, children: [
        h.Box({ position: 'absolute', top, left: 0, right: 0, height, ...(clip ? { overflow: 'hidden' } : {}), children }),
      ] }),
    ] });
}

function drawMotionRows(h, plan, drawRow) {
  // At rest, and while a list opens or closes, the rows stay fixed to the bar and
  // only the edge moves. Rows placed one by one on the ruler would each round to
  // a pixel of their own and shake.
  if (plan.opening || plan.closing || !plan.ms) return plan.rows.map(row => h.Box({ key: 'motion-stack-row:' + row.key,
    position: 'absolute', left: 0, right: 0, top: row.top, height: row.height, children: [drawRow(row.value)] }));
  const positions = plan.rows.map(row => {
    const position = offset(plan, row.from, row.top);
    return { ...row, position, start: position.top + position.share * plan.from / 100 };
  });
  const draw = (row, position = row.position) => positionOnRuler(h, 'motion-row:' + row.key, position, row.height, [drawRow(row.value)]);
  const drawGap = (group, above, below, topEnd, bottomEnd) => {
    const key = group[0].key;
    const top = offset(plan, Math.max(0, ...above.map(row => row.start + row.height)), topEnd, 1);
    const bottom = offset(plan, Math.min(plan.from - FLOOR, ...below.map(row => row.start)), bottomEnd, -1);
    // Intersect two ruler-high clips. The first starts at the top edge of
    // the gap, and the second ends at its bottom edge. Both clips keep the
    // same ruler scale for the native strips they contain.
    const bottomOrigin = { ...bottom, share: bottom.share - 100 };
    const strips = group.map(row => draw(row, relativeOffset(row.position, bottomOrigin)));
    const lowerClip = positionOnRuler(h, 'motion-close:' + key, relativeOffset(bottomOrigin, top), '100%', strips, true);
    return positionOnRuler(h, 'motion-open:' + key, top, '100%', [lowerClip], true);
  };
  const retained = positions.filter(row => !row.entering && !row.leaving);
  const rows = [];
  for (let i = 0; i < positions.length;) {
    const first = positions[i];
    if (plan.ms && first.leaving) {
      // A departing row can cross a retained one on the way out. Show it
      // only between the rows that originally surrounded it.
      const above = retained.filter(row => row.from < first.from);
      const below = retained.filter(row => row.from > first.from);
      const top = Math.max(0, ...above.map(row => row.top + row.height));
      const bottom = Math.min(plan.height, ...below.map(row => row.top));
      rows.push(drawGap([first], above, below, top, bottom));
      i++;
      continue;
    }
    if (!plan.ms || !first.entering) { rows.push(draw(first)); i++; continue; }
    let end = i + 1;
    while (positions[end]?.entering) end++;
    const group = positions.slice(i, end), last = group.at(-1);
    // Bound the gap by the old rows on either side, including rows moving
    // out below it. Using their actual rounded start positions keeps both
    // edges clear even when existing rows cross while the list reorders.
    const above = positions.slice(0, i).filter(row => !row.entering);
    const below = positions.slice(end).filter(row => !row.entering);
    rows.push(drawGap(group, above, below, first.top, last.top + last.height));
    i = end;
  }
  return rows;
}

export function drawBandMotion(h, kind, state, drawRow) {
  const { plan } = state;
  const rows = drawMotionRows(h, plan, drawRow);
  return h.Box({ key: kind === 'agents' ? 'agent-strips' : 'progress-tree-checklist', width: '100%',
    position: 'relative', overflow: 'hidden', flexDirection: 'column', ...(plan.resized ? {} : { height: plan.height }), children: [
      h.Box({ key: 'band-ruler:' + kind, width: '100%', flexDirection: 'column',
        ...(plan.resized ? { position: 'relative', flexShrink: 0, marginBottom: FLOOR_MARGIN } : { position: 'absolute', top: 0, left: 0, right: 0 }), children: [
          h.Client({ key: 'band-motion:' + kind, module: './band-motion-client.js', width: '100%',
            props: { seq: plan.seq, ms: plan.ms, from: plan.from, to: plan.to, ...(plan.turned ? { turned: true } : {}) } }),
          h.Box({ position: 'absolute', top: 0, bottom: 0, left: 0, right: 0, children: rows }),
        ] }),
    ] });
}
