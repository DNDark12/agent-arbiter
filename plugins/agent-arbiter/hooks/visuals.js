// Shared drawing for the band and the panel: role icons and level bars.
// Remote surfaces (desktop, mobile, editor) draw SVG; the terminal draws
// block characters and emoji. A bar is drawn only against a known total.
import { sprite, ROLE_EMOJI, SPRITE_RATIO } from './sprites.js';

export const COLORS = Object.freeze({
  review: '#F7B74E', judge: '#9A86FF', jail: '#F76E72',
  trust: '#53C891', quality: '#5C9BFF', clean: '#39BFBB',
});

// Every element table may list Svg; only the remote surfaces draw it.
export const svgOf = (h, surface) => surface !== 'terminal' && h.Svg ? h.Svg : null;

// The footer's mark beside its count, drawn as tall as the text: a font draws ⚖
// and ⛓ well below the height of the digits. kind: 'scales' or 'chain'.
export const FOOTER_ICON_PX = 14;
export function footerIconSvg(kind, color) {
  const body = kind === 'chain'
    ? `<g fill="none" stroke="${color}" stroke-width="1.7"><rect x="0.9" y="5.2" width="8.4" height="5" rx="2.5" transform="rotate(-35 5.1 7.7)"/>` +
      `<rect x="6.7" y="5.8" width="8.4" height="5" rx="2.5" transform="rotate(-35 10.9 8.3)"/></g>`
    : `<g fill="${color}"><circle cx="8" cy="2" r="1.3"/><rect x="7.3" y="2.5" width="1.4" height="10.5"/><rect x="4" y="13" width="8" height="1.6" rx="0.6"/>` +
      `<rect x="1.6" y="3.6" width="12.8" height="1.3" rx="0.6"/><path d="M0.6 9.2h5a2.5 2.5 0 0 1-5 0zM10.4 9.2h5a2.5 2.5 0 0 1-5 0z"/></g>` +
      `<path d="M3.1 4.6L1 9.2M3.1 4.6L5.2 9.2M12.9 4.6L10.8 9.2M12.9 4.6L15 9.2" stroke="${color}" stroke-width="0.8" fill="none"/>`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16">${body}</svg>`;
}

const hasRange = bar => Number.isFinite(bar.value) && Number.isFinite(bar.max) && bar.max > 0;
export const fraction = bar => hasRange(bar) ? Math.min(1, Math.max(0, bar.value / bar.max)) : 0;
const paint = color => String(color).replace(/[&"<>]/g, '');

// A flat pixel track with tick marks and a lit fill.
export function barSvg(bar, width, ticks = 4) {
  const track = Number.isFinite(width) ? Math.max(1, Math.round(width)) : 1;
  const end = fraction(bar) * track, color = paint(bar.color);
  const divisions = Math.max(0, Math.min(20, Math.floor(track / 6), Math.floor(ticks)));
  const parts = [`<rect y="4" width="${track}" height="12" fill="#647084"/>`, `<rect y="5" width="${track}" height="10" fill="#30394A"/>`];
  for (let i = 1; i < divisions; i++) parts.push(`<rect x="${Math.round((i * track) / divisions)}" y="8" width="1" height="4" fill="#8F9BB1"/>`);
  if (end > 0) {
    parts.push(`<rect y="5" width="${end}" height="10" fill="${color}"/>`,
      `<rect y="5" width="${end}" height="2" fill="#FFFFFF" opacity="0.34"/>`,
      `<rect y="13" width="${end}" height="2" fill="#20263C" opacity="0.33"/>`);
    if (end >= 8) parts.push(`<rect x="${end - 4}" y="7" width="3" height="2" fill="#FFFFFF" opacity="0.5"/>`);
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${track}" height="20" viewBox="0 0 ${track} 20">${parts.join('')}</svg>`;
}

// Eighth blocks, so a terminal bar moves by less than a cell.
export function barText(bar, cells) {
  const count = Number.isFinite(cells) ? Math.max(0, Math.floor(cells)) : 0, progress = fraction(bar);
  if (progress === 0 || count === 0) return '░'.repeat(count);
  if (progress === 1) return '█'.repeat(count);
  const eighths = Math.min(8 * count - 1, Math.max(1, Math.round(8 * count * progress)));
  const filled = Math.floor(eighths / 8), partial = '▏▎▍▌▋▊▉'.charAt((eighths % 8) - 1);
  return '█'.repeat(filled) + partial + '░'.repeat(count - filled - partial.length);
}

// Square particles drift as a tiled field. Each layer comes into view
// farther along the fill, so more dots are present near the badge.
const PILL_HEIGHT = 20;
const DOT = 2, PITCH = 3, PULSE_GROUPS = 14, STREAM_COLUMNS = 127, TICK = 60;
const escapeText = text => String(text).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
export const textWidth = text => [...String(text)].reduce((sum, char) => sum + (/[0-9]/.test(char) ? 6.9 : char === ' ' ? 3.3 : /[A-ZĐ]/.test(char) ? 7.6 : 6.4), 0);
// The columns a text takes in a terminal: two for each wide character, none for a mark on the one before.
const charCells = char => /[\p{M}\u200b-\u200f\ufe0f]/u.test(char) ? 0 : /[\u1100-\u115f\u2e80-\u303e\u3041-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6\u{20000}-\u{3fffd}]|\p{Emoji_Presentation}/u.test(char) ? 2 : 1;
export const cellsOf = text => [...text].reduce((sum, char) => sum + charCells(char), 0);
export function clipCells(text, cells) {
  if (cellsOf(text) <= cells) return text;
  let kept = '', used = 1;
  for (const char of text) { if ((used += charCells(char)) > cells) break; kept += char; }
  return kept + '…';
}
export const pillWidth = label => Math.round(textWidth(label) + 22);

const hash = n => { const x = Math.sin(n * 12.9898 + 78.233) * 43758.5453; return x - Math.floor(x); };
const glintTracks = Array.from({ length: PULSE_GROUPS }, (_, index) => {
  const ticks = 38 + Math.floor(hash(index * 193 + 19) * 29);
  const duration = ticks * TICK;
  const phase = Math.floor(hash(index * 127 + 11) * ticks) * TICK;
  const levels = [0, .17, .38, .72];
  const frames = [];
  let level = 0;
  for (let tick = 0; tick < ticks; ) {
    frames.push(`${(tick * 100 / ticks).toFixed(2)}%{opacity:${levels[level]}}`);
    const random = hash(index * 311 + tick * 73);
    tick += 1 + Math.floor(hash(index * 719 + tick * 83) * 4);
    level = random < .34 ? 0 : random < .68 ? Math.min(3, level + 1) : Math.max(0, level - 1);
  }
  return { name: 'flicker-' + index, duration, phase, frames: frames.join('') };
});

function highlight(fill) {
  if (!/^#[0-9a-f]{6}$/i.test(fill)) return fill;
  const channels = fill.slice(1).match(/../g).map(value => {
    const channel = Number.parseInt(value, 16);
    return Math.round(channel + (255 - channel) * .28);
  });
  return `rgb(${channels.join(',')})`;
}

const DENSITY = [[0,.21],[.15,.43],[.35,.67],[.56,.91]];
const DISTANCE = STREAM_COLUMNS * PITCH;
const DRIFT = [[0,0],[22,21],[45,60],[70,88],[100,STREAM_COLUMNS]];
const driftKeys = DRIFT.map(([percent, column], index) => {
  const next = DRIFT[index + 1];
  const timing = next ? `animation-timing-function:steps(${next[1]-column});` : '';
  return `${percent}%{transform:translateX(${-column*PITCH}px);${timing}}`;
}).join('');

const particleTiles = (() => {
  const layers = DENSITY.map(() => ({
    grains: [[], []], glints: Array.from({ length: PULSE_GROUPS }, () => []),
  }));
  for (let column = 0; column < STREAM_COLUMNS; column++) {
    // Neighbouring columns share some noise, producing groups and gaps.
    const band = (hash(column + 97) + hash((column + 1) % STREAM_COLUMNS + 97) +
      hash((column + 2) % STREAM_COLUMNS + 97)) / 3;
    for (let y = 0; y + DOT <= PILL_HEIGHT; y += PITCH) {
      const position = column * 41 + y * 79;
      if (hash(position + 9) > .46 + band * .50) continue;
      const layer = layers[Math.floor(hash(position + 2731) * layers.length)];
      const square = `M${column*PITCH} ${y}h${DOT}v${DOT}h-${DOT}z`;
      layer.grains[hash(position + 137) > .62 ? 1 : 0].push(square);
      if (hash(position + 1327) < .27) {
        layer.glints[Math.floor(hash(position + 7223) * PULSE_GROUPS)].push(square);
      }
    }
  }
  return layers.map(({ grains, glints }) => ({
    base: grains.map((group, index) => `<path opacity="${index ? .57 : .32}" d="${group.join('')}"/>`).join(''),
    glints: glints.map((group, index) => group.length ?
      `<path class="glint flicker-${index}" opacity="0" d="${group.join('')}"/>` : '').join(''),
  }));
})();

function pixelMask(id, end, stops) {
  const gradient = stops.map(([at, opacity]) => `<stop offset="${at}" stop-color="#fff" stop-opacity="${opacity}"/>`).join('');
  return `<linearGradient id="${id}">${gradient}</linearGradient><mask id="${id}-mask"><rect width="${end}" height="${PILL_HEIGHT}" fill="url(#${id})"/></mask>`;
}

function pixelStream(fill, start, end, moving, now) {
  if (end < DOT + 2) return '';
  const ink = highlight(fill), shoulder = start / end, tail = start < end ? 0 : 1;
  const definitions = [`<clipPath id="filled"><rect width="${end}" height="${PILL_HEIGHT}"/></clipPath>`];
  const layers = particleTiles.map(({ base, glints }, index) => {
    const [from, full] = DENSITY[index];
    const id = 'particles-' + index, mask = 'density-' + index;
    definitions.push(pixelMask(mask, end, [[from * shoulder,0],[full * shoulder,1],[shoulder,1],[1,tail]]),
      `<pattern id="${id}" width="${DISTANCE}" height="${PILL_HEIGHT}" patternUnits="userSpaceOnUse" fill="${ink}">${base}${moving ? glints : ''}</pattern>`);
    return `<g mask="url(#${mask}-mask)"><rect class="stream" width="${end+DISTANCE}" height="${PILL_HEIGHT}" fill="url(#${id})"/></g>`;
  }).join('');
  let style = '';
  if (moving) {
    const cycle = STREAM_COLUMNS * TICK;
    const drift = `.stream{animation:stream ${cycle/1000}s infinite;animation-delay:-${(now%cycle)/1000}s}@keyframes stream{${driftKeys}}`;
    const pulses = glintTracks.map(({ name, duration, phase, frames }) =>
      `.${name}{opacity:0;animation:${name} ${duration/1000}s step-end infinite;animation-delay:-${((now+phase)%duration)/1000}s}@keyframes ${name}{${frames}}`).join('');
    style = `<style>${drift}${pulses}@media (prefers-reduced-motion: reduce){.stream{animation:none}.glint{display:none}}</style>`;
  }
  return `<defs>${definitions.join('')}</defs>${style}<g clip-path="url(#filled)">${layers}</g>`;
}

export function pillTrackSvg({ label, color, value = 0, max = null, width = 240, left = 0, moving = true }) {
  const fill = paint(color), pill = label ? pillWidth(label) : 0, mid = PILL_HEIGHT / 2;
  const pillShape = `<rect width="${pill}" height="${PILL_HEIGHT}" rx="${mid}" fill="${fill}"/>`;
  const pillText = x => `<text x="${x + pill / 2}" y="${mid + 4}" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, system-ui, sans-serif" font-size="11.5" font-weight="650" fill="#1B1B1B" style="font-variant-numeric: tabular-nums">${escapeText(label)}</text>`;
  const svg = (w, body) => {
    const width = left + w;
    const artwork = left ? `<g transform="translate(${left} 0)">${body}</g>` : body;
    return { width, height: PILL_HEIGHT, source: `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${PILL_HEIGHT}" viewBox="0 0 ${width} ${PILL_HEIGHT}"><style>:root{color-scheme:light dark}.track-tick{fill:#CED7E5}@media(prefers-color-scheme:light){.track-tick{fill:#384152}}</style>${artwork}</svg>` };
  };
  if (!Number.isFinite(max) || max <= 0) return svg(pill, pillShape + pillText(0));
  const track = Math.max(pill + 24, Math.round(width));
  const free = track - pill, share = fraction({ value, max });
  const complete = share === 1;
  // One decided item moves the pill even on a short track.
  const margin = Math.min(10, free / 2);
  const start = complete ? free : share > 0 ? Math.min(free - margin, Math.max(margin, Math.round(share * free))) : 0;
  const end = start + pill;
  const parts = [
    `<defs><linearGradient id="track-tint"><stop offset="0" stop-color="${fill}" stop-opacity="0"/><stop offset=".14" stop-color="${fill}" stop-opacity=".01"/><stop offset="1" stop-color="${fill}" stop-opacity=".22"/></linearGradient></defs>`,
    `<rect width="${track}" height="${PILL_HEIGHT}" fill="url(#track-tint)"/>`,
  ];
  if (start > 0) {
    // The dots fade into a solid colour before reaching the first digit.
    const shoulder = complete && !pill ? end - mid : start + Math.min(mid, pill / 4);
    if (pill || complete) parts.push(
      `<defs><linearGradient id="pill-blend" gradientUnits="userSpaceOnUse" x1="${Math.max(0,start-24)}" x2="${shoulder}"><stop stop-color="${fill}" stop-opacity="0"/><stop offset=".62" stop-color="${fill}" stop-opacity=".31"/><stop offset="1" stop-color="${fill}"/></linearGradient></defs>`,
      complete ? `<rect width="${track}" height="${PILL_HEIGHT}" fill="url(#pill-blend)"/>`
        : `<path d="M0 0H${end-mid}a${mid} ${mid} 0 0 1 0 ${PILL_HEIGHT}H0Z" fill="url(#pill-blend)"/>`);
    parts.push(pixelStream(fill, Math.min(start, shoulder), shoulder, moving && start > 12, Date.now()));
  }
  for (let i = 1; i < 4; i++) {
    const x = Math.round((i * track) / 4);
    if (x > end + 6 && x < track - 6) parts.push(`<rect x="${x}" y="6" width="1.5" height="8" rx="0.75" class="track-tick" opacity="0.55"/>`);
  }
  if (pill) parts.push(start===0 ? pillShape + pillText(start) : pillText(start));
  return svg(track, parts.join(''));
}

// A role's citizen: an animated sprite where SVG draws, its emoji elsewhere.
export function roleIcon(h, surface, role, size, options = { animate: true }, alt = role) {
  const Svg = svgOf(h, surface);
  if (!Svg) return h.Text({ children: options.detained ? '⛓' : ROLE_EMOJI[role] ?? '•' });
  return Svg({ source: sprite(role, options), alt, width: size, height: Math.round(size * SPRITE_RATIO),
    ...(options.pulse ? { isInteractive: true } : {}) });
}

// One labelled level: label, bar, figure. The figure is native text so it
// stays readable when the bar has no room; a narrow row drops the bar first.
// metric: { key, label, figure, shortFigure?, minimalFigure?, bar: {value,max,color}|null, lead? }
export function levelRow(h, surface, metric, columns, tail) {
  const Svg = svgOf(h, surface);
  const available = columns - (tail ? 10 : 0);
  const normal = available < 27 ? metric.shortFigure ?? metric.figure : metric.figure;
  const minimal = metric.label.length + normal.length + 1 > available ? metric.minimalFigure : undefined;
  const figure = minimal ?? normal;
  const labelColumns = Math.max(12, metric.label.length);
  const trackColumns = available - labelColumns - figure.length - 3 - (metric.lead ? 3 : 0);
  const hasTrack = metric.bar !== null && minimal === undefined && trackColumns >= 4;
  const width = Math.min(420, trackColumns * 8);
  return h.Box({ key: metric.key, flexDirection: 'row', alignItems: 'center', justifyContent: tail ? 'space-between' : 'flex-start', gap: 1, children: [
    h.Box({ flexDirection: 'row', alignItems: 'center', gap: 1, flexShrink: 1, children: [
      ...(metric.lead ? [metric.lead] : []),
      h.Box({ ...(hasTrack ? { width: labelColumns } : {}), flexShrink: 1, children: [h.Text({ maxLines: 1, wrap: 'truncate', children: metric.label })] }),
      ...(hasTrack ? [Svg
        ? Svg({ source: barSvg(metric.bar, width), alt: `${metric.label} · ${figure}`, width, height: 20 })
        : h.Text({ color: metric.bar.color, maxLines: 1, children: barText(metric.bar, Math.min(36, trackColumns)) })] : []),
      h.Box({ flexShrink: 0, children: [h.Text({ dimColor: metric.bar === null && !metric.strong, tabular: true, maxLines: 1, wrap: 'truncate', children: figure })] }),
    ] }),
    ...(tail ? [tail] : []),
  ] });
}

// The timeline's colours by how a run ended.
export const RUN_COLORS = Object.freeze({ running: '#9A86FF', done: '#39BFBB', stopped: '#F7B74E', unfinished: '#8F9BB1', detained: '#F76E72' });
const LANE = 10, GUTTER_HEIGHT = 22, SHOWN_LANES = 4;

// The left edge of one timeline row: the main thread as a line at the left, and
// this run as a dot on its lane, joined to the thread when it ran beside others.
// first/last: the thread starts or ends at this row. Lanes past the fourth share it.
// rows: how many lines of text stand beside the edge.
const ROW_HEIGHT = 20;
const gutterHeight = rows => GUTTER_HEIGHT + (rows - 1) * ROW_HEIGHT;
export function timelineGutterSvg({ lane = 0, lanes = 1, color, first = false, last = false, main = false, rows = 1 }) {
  const shown = Math.min(SHOWN_LANES, Math.max(1, lanes)), at = Math.min(lane, shown - 1);
  const width = shown * LANE + 4, x0 = 6, x = x0 + at * LANE, mid = GUTTER_HEIGHT / 2, fill = paint(color), height = gutterHeight(rows);
  const parts = [`<rect x="${x0 - 0.75}" y="${first ? mid : 0}" width="1.5" height="${first && last ? 0 : last ? mid : first ? height - mid : height}" fill="#8F9BB1" opacity="0.55"/>`];
  if (at > 0) parts.push(`<path d="M${x0} ${mid - 6} Q${x0} ${mid} ${x0 + 6} ${mid} L${x} ${mid}" stroke="${fill}" stroke-width="1.5" fill="none" opacity="0.8"/>`);
  parts.push(main ? `<rect x="${x - 4}" y="${mid - 4}" width="8" height="8" rx="2" fill="${fill}"/>` : `<circle cx="${x}" cy="${mid}" r="3.5" fill="${fill}"/>`);
  return { width, height, source: `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${parts.join('')}</svg>` };
}

// The same edge in a terminal: the thread, and a branch per lane past the first.
export function timelineGutterText({ lane = 0, lanes = 1, last = false, rows = 1 }) {
  const shown = Math.min(SHOWN_LANES, Math.max(1, lanes)), at = Math.min(lane, shown - 1);
  return (last && at === 0 ? '└' : '├') + '─'.repeat(1 + 2 * at) + ' ' + (last ? '' : '\n│').repeat(rows - 1);
}

export function agentTreeGutterSvg({ parents = [], nextSibling = false, hasChildren = false, color, root = false, rows = 1 }) {
  const depth = root ? 0 : parents.length + 1;
  const xAt = index => 6 + index * LANE;
  const x = xAt(depth), mid = GUTTER_HEIGHT / 2, width = x + 8, fill = paint(color), height = gutterHeight(rows);
  const segments = parents.flatMap((continues, index) => continues ? [`M${xAt(index)} 0V${height}`] : []);
  if (depth) {
    const parent = xAt(depth - 1);
    segments.push(`M${parent} 0V${nextSibling ? height : mid}`, `M${parent} ${mid}H${x}`);
  }
  if (hasChildren) segments.push(`M${x} ${mid}V${height}`);
  const edge = `<path d="${segments.join(' ')}" stroke="#8F9BB1" stroke-width="1.5" opacity="0.75" fill="none"/>`;
  const node = root ? `<rect x="${x - 4}" y="${mid - 4}" width="8" height="8" rx="2" fill="${fill}"/>`
    : `<circle cx="${x}" cy="${mid}" r="3.5" fill="${fill}"/>`;
  return { width, height, source: `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${edge}${node}</svg>` };
}

// One subagent as a thin strip under the band's bar: tinted by how its run
// stands, a twinkle while it works. Its words are native text over the picture,
// so the picture, and its animation, stays the same until the run's state changes.
export const STRIP_HEIGHT = 20;
export const MIN_STRIP_WIDTH = 80;
// Room around a strip inside its picture, so strips stand apart from each other.
const STRIP_PAD = 2;
export function agentStripSvg({ state = 'running', width = 300, left = 0, effects = true }) {
  const color = paint(RUN_COLORS[state] ?? RUN_COLORS.done), w = Math.max(MIN_STRIP_WIDTH, Math.round(width)), r = STRIP_HEIGHT / 2;
  const height = STRIP_HEIGHT + STRIP_PAD * 2, mid = height / 2, moving = effects && state === 'running';
  // The twinkle stays clear of the time at the right.
  const twinkle = [];
  if (moving) for (let x = 22; x < w - (w > 240 ? 150 : 10); x += 6) {
    const y = STRIP_PAD + 4 + Math.floor(hash(x * 31) * 3) * 3;
    if (hash(x * 17) > .45) continue;
    twinkle.push(`<rect x="${left + x}" y="${y}" width="2" height="2" fill="${color}" opacity=".35" class="tw" style="animation-delay:-${(hash(x * 7) * 2.4).toFixed(2)}s"/>`);
  }
  const style = moving ? '<style>@media (prefers-reduced-motion: no-preference) { .tw { animation: tw 2.4s ease-in-out infinite } .dot { animation: tw 1.6s ease-in-out infinite } } @keyframes tw { 50% { opacity: .9 } }</style>' : '';
  const total = left + w;
  return { width: total, height, source: `<svg xmlns="http://www.w3.org/2000/svg" width="${total}" height="${height}" viewBox="0 0 ${total} ${height}">${style}` +
    `<rect y="${STRIP_PAD}" width="${w}" height="${STRIP_HEIGHT}" x="${left}" rx="${r}" fill="${color}" fill-opacity=".15"/>${twinkle.join('')}` +
    `<circle cx="${left + r + 2}" cy="${mid}" r="3" fill="${color}"${moving ? ' class="dot"' : ''}/></svg>` };
}

// A time that counts by itself where the surface can run one, else null.
export function runningTime(h, key, { startedAt, before = '', after = '', text = {} }) {
  return h.Client && Number.isFinite(startedAt) ? h.Client({ key, module: './clock.js', props: { startedAt, before, after, text } }) : null;
}

// How many rows words take side by side in a number of cells, each kept whole
// while it fits. drawn: proportional app text, whose letters are narrower than a cell.
const CELL_PX = 8, BODY_SCALE = 13 / 11;
export function wrappedRows(words, cells, drawn = false) {
  let rows = 1, used = 0;
  for (const word of words) {
    const length = drawn ? textWidth(word) * BODY_SCALE / CELL_PX : cellsOf(word);
    if (used && used + 1 + length > cells) { rows++; used = 0; }
    rows += Math.max(0, Math.ceil(length / cells) - 1);
    used = Math.min(cells, used + (used ? 1 : 0) + length);
  }
  return rows;
}
