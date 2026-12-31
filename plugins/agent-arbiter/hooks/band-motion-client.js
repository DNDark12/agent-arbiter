const FRAME = 16;
// A late frame catches up with the clock, and ticks that arrive together count
// for the time they stand for. After a longer stall the slide goes on from about
// where it stood instead of jumping.
const LONGEST_STEP = 3 * FRAME;
const clients = new WeakMap();

// An intrinsic height is stable between frame ticks, including across a
// relayout. Sampling time on every render would cause a resize feedback loop.
export default function motion({ seq, ms, from, to, turned }, surface) {
  let state = clients.get(surface);
  if (!state) clients.set(surface, state = { seq: null, draw: 0, timer: null });
  const changed = state.seq !== seq;
  const enabled = surface.isWindowFocused && !surface.isMotionReduced;
  if (changed) {
    state.timer?.();
    Object.assign(state, { seq, timer: null, elapsed: 0, ticks: 0, last: Date.now(), active: ms > 0,
      from: turned && state.height !== undefined ? state.height : from });
    if (state.active && enabled) state.timer = surface.every(FRAME, () => {
      if (!state.active) {
        // The previous render published the final height. The hooks can now replace the animated tree.
        state.timer?.();
        state.timer = null;
        surface.post({ rest: seq });
        return;
      }
      const now = Date.now();
      state.elapsed = Math.max(++state.ticks * FRAME, state.elapsed + Math.min(LONGEST_STEP, now - state.last));
      state.last = now;
      surface.setState(++state.draw);
    });
  }
  const moving = state.active && enabled && state.elapsed < ms;
  const left = moving ? 1 - state.elapsed / ms : 0;
  if (!moving && state.active) {
    state.active = false;
    if (!enabled) {
      state.timer?.();
      state.timer = null;
      surface.post({ rest: seq });
    }
  }
  // Fast at first, so the press is answered at once, then slower to the end.
  state.height = to + (state.from - to) * left ** 3;
  return surface.elements.Box({ width: '100%', height: state.height, children: [] });
}
