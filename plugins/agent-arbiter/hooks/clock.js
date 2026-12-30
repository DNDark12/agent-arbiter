// A running time that counts by itself. It is drawn where the person looks, so
// a second passing needs no hook, no redraw of the band and no new picture.
export function durationText(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '';
  const seconds = Math.round(ms / 1000);
  const part = String(seconds % 60).padStart(2, '0');
  return seconds < 60 ? `${part}s` : seconds < 3600 ? `${Math.floor(seconds / 60)}m ${part}s` : `${Math.floor(seconds / 3600)}h ${Math.floor(seconds % 3600 / 60)}m`;
}

// props: { startedAt, before, after, text }, text being how the words are drawn.
export default function runningClock(props, surface) {
  if (surface.state === undefined) {
    surface.setState(0);
    surface.every(1000, () => surface.setState((surface.state ?? 0) + 1));
  }
  return surface.elements.Text({ ...props.text, tabular: true, maxLines: 1,
    children: (props.before ?? '') + durationText(Math.max(0, Date.now() - props.startedAt)) + (props.after ?? '') });
}
