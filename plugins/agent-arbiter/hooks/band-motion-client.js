const FRAME = 16;
const clients = new WeakMap();

// An intrinsic height is stable between frame ticks, including across a
// relayout. Sampling time on every render would cause a resize feedback loop.
export default function motion({ seq, ms, from, to }, surface) {
  let state = clients.get(surface);
  if (!state) clients.set(surface, state = { seq: null, draw: 0, timer: null });
  const changed = state.seq !== seq;
  const enabled = surface.isWindowFocused && !surface.isMotionReduced;
  if (changed) {
    state.timer?.();
    Object.assign(state, { seq, timer: null, elapsed: 0, last: Date.now(), active: ms > 0 });
    if (state.active && enabled) state.timer = surface.every(FRAME, () => {
      const now = Date.now();
      state.elapsed += Math.min(FRAME * 1.5, Math.max(FRAME, now - state.last));
      state.last = now;
      surface.setState(++state.draw);
    });
  }
  const moving = state.active && enabled && state.elapsed < ms;
  const t = moving ? state.elapsed / ms : 1;
  if (!moving && state.active) {
    state.active = false;
    state.timer?.();
    state.timer = null;
    surface.post({ rest: seq });
  }
  return surface.elements.Box({ width: '100%', height: from + (to - from) * t * t * (3 - 2 * t), children: [] });
}
