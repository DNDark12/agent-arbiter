// Keep the native strips (including their SVGs, clocks and hit regions) over a
// single measured Client. When the list grows, that same measurement moves the
// rows and opens the viewport. A sort-only move measures an out-of-flow ruler.
const GAP = .4;
const RULER = 20;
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

export function retainBandMotion(session, kind = '') {
  for (const other of ['agents', 'checklist']) if (other !== kind) forget(keyOf(session, other));
}

function arrange(entries, previous = null) {
  let height = 0, travel = 0;
  const targets = entries.map(entry => {
    const top = height;
    height += entry.height + GAP;
    return { ...entry, top };
  });
  height = Math.max(0, height - GAP);
  const old = new Map(previous?.targets.map(row => [row.key, row]));
  const oldHeight = previous?.height ?? height;
  const rows = targets.map(row => {
    const before = old.get(row.key);
    const from = before?.top ?? (previous && row.top < oldHeight ? row.top - row.height - GAP : row.top);
    travel = Math.max(travel, Math.abs(row.top - from));
    return { ...row, from, entering: Boolean(previous && !before) };
  });
  if (previous) {
    const leaving = [...old.values()].filter(oldRow => !targets.some(row => row.key === oldRow.key));
    const first = leaving[0]?.top ?? 0;
    for (const row of leaving) {
      const top = height + row.top - first;
      travel = Math.max(travel, Math.abs(top - row.top));
      rows.push({ ...row, top, from: row.top, leaving: true });
    }
  }
  const growth = Math.abs(height - oldHeight), resized = growth > .001;
  const distance = Math.max(travel, growth);
  const ms = previous && distance > .001 ? Math.min(560, Math.round((300 + 38 * distance) / 10) * 10) : 0;
  return {
    targets, rows, height, resized: ms > 0 && resized, ms, seq: ++sequence,
    from: ms ? oldHeight : height, to: ms && !resized ? height + RULER : height,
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

export function prepareBandMotion($, session, kind, layout, entries) {
  const key = keyOf(session, kind);
  let state = lists.get(key);
  if (!state || state.layout !== layout) {
    forget(key);
    state = { layout, plan: arrange(entries), settled: true, failed: state?.failed };
    lists.set(key, state);
    if (lists.size > 40) forget(lists.keys().next().value);
  } else if (state.settled) {
    const previous = state.plan;
    const changed = !sameLayout(entries, previous.targets);
    if (changed || previous.ms) {
      state.plan = arrange(entries, changed && !state.failed ? previous : null);
      state.settled = !state.plan.ms;
      if (!state.settled) {
        const seq = state.plan.seq;
        try {
          state.timer = $.clock.after(state.plan.ms + 600, () => {
            if (state.plan.seq === seq && !state.settled) settleBandMotion($, session, kind, seq, true);
          });
        } catch { /* The next draw can settle it. */ }
      }
    }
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
  const positions = plan.rows.map(row => {
    const position = offset(plan, row.from, row.top);
    return { ...row, position, start: position.top + position.share * plan.from / 100 };
  });
  const draw = (row, position = row.position) => positionOnRuler(h, 'motion-row:' + row.key, position, row.height, [drawRow(row.value)]);
  const drawGap = (group, above, below, topEnd, bottomEnd) => {
    const key = group[0].key;
    const top = offset(plan, Math.max(0, ...above.map(row => row.start + row.height)), topEnd, 1);
    const bottom = offset(plan, Math.min(plan.from, ...below.map(row => row.start)), bottomEnd, -1);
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
    position: 'relative', overflow: 'hidden', ...(plan.resized ? {} : { height: plan.height }), children: [
      h.Box({ key: 'band-ruler:' + kind, width: '100%', flexDirection: 'column',
        ...(plan.resized ? { position: 'relative' } : { position: 'absolute', top: 0, left: 0, right: 0 }), children: [
          h.Client({ key: 'band-motion:' + kind, module: './band-motion-client.js', width: '100%',
            props: { seq: plan.seq, ms: plan.ms, from: plan.from, to: plan.to } }),
          h.Box({ position: 'absolute', top: 0, bottom: 0, left: 0, right: 0, children: rows }),
        ] }),
    ] });
}
