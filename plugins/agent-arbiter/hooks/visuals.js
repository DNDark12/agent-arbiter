// Shared drawing for the band and the panel: role icons and level bars.
// Remote surfaces (desktop, mobile, editor) draw SVG; the terminal draws
// block characters and emoji. A bar is drawn only against a known total.
import { sprite, ROLE_EMOJI, SPRITE_RATIO } from './sprites.js';

export const COLORS = Object.freeze({
  review: '#F7B74E', judge: '#9A86FF', jail: '#F76E72',
  trust: '#53C891', quality: '#5C9BFF', clean: '#39BFBB',
});

// How a run or a task stands, and a background command beside the agents. A colour and, on a strip, a mark of its own.
export const RUN_COLORS = Object.freeze({ running: '#9A86FF', done: '#39BFBB', stopped: '#F7B74E', unfinished: '#8F9BB1', detained: '#F76E72', command: '#5DA8C4', failed: '#F76E72', pending: '#8F9BB1', skipped: '#8F9BB1', unknown: '#8F9BB1' });
// The same colours as ink on a light window, where the ones above are too pale for dots and marks.
const LIGHT_INK = Object.freeze({ '#9A86FF': '#5B3FD9', '#39BFBB': '#0F766E', '#F7B74E': '#B45309', '#8F9BB1': '#52525B', '#F76E72': '#B91C1C', '#5DA8C4': '#0369A1' });
const lightInk = color => LIGHT_INK[color.toUpperCase()] ?? color;
const onLight = rules => `@media(prefers-color-scheme:light){${rules}}`;
// Use a stable instance key when mounting graphics together, even when their artwork matches.
function scopedId(seed, key = '', scope = '') {
  let value = 2166136261;
  for (const char of seed) value = Math.imul(value ^ char.codePointAt(0), 16777619) >>> 0;
  const identity = key || scope ? JSON.stringify([scope, key]).replace(/[^a-z0-9]/giu, char => `_${char.codePointAt(0).toString(16)}_`) : '';
  return value.toString(36) + identity;
}

// Every element table may list Svg; only the remote surfaces draw it.
export const svgOf = (h, surface) => surface !== 'terminal' && h.Svg ? h.Svg : null;

// The footer's marks, drawn as tall as the text beside them.
export const FOOTER_ICON_PX = 14;
const SHIELD = '<path d="M8 1.9l5 1.8v4c0 3.1-2.1 5.3-5 6.4-2.9-1.1-5-3.3-5-6.4v-4z"/>';
const FOOTER_ICONS = {
  locked: '<rect x="3.2" y="7" width="9.6" height="6.8" rx="1.8"/><path d="M5.3 7V5a2.7 2.7 0 0 1 5.4 0v2"/>',
  waiting: '<path d="M2.2 9.2h3.3l1 1.8h3l1-1.8h3.3M2.2 9.2l1.9-5.4a1 1 0 0 1 .9-.6h6a1 1 0 0 1 .9.6l1.9 5.4v2.6a1.2 1.2 0 0 1-1.2 1.2H3.4a1.2 1.2 0 0 1-1.2-1.2z"/>',
  enforce: SHIELD + '<path d="M5.8 7.9l1.6 1.6 2.9-3.1"/>',
  observe: '<path d="M1.6 8S4 3.7 8 3.7 14.4 8 14.4 8 12 12.3 8 12.3 1.6 8 1.6 8z"/><circle cx="8" cy="8" r="1.9"/>',
  off: SHIELD + '<path d="M2.6 2.6l10.8 10.8"/>',
};
export const footerIconSvg = (kind, color) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="none" stroke="${color}" ` +
  `stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">${FOOTER_ICONS[kind]}</svg>`;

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

// A tiled field of square particles fades in toward the badge.
const PILL_HEIGHT = 20;
const DOT = 2, PITCH = 3, STREAM_COLUMNS = 127, STREAM_DISTANCE = STREAM_COLUMNS * PITCH;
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

function highlight(fill, share = .28) {
  if (!/^#[0-9a-f]{6}$/i.test(fill)) return fill;
  const channels = fill.slice(1).match(/../g).map(value => {
    const channel = Number.parseInt(value, 16);
    return Math.round(channel + (255 - channel) * share);
  });
  return `rgb(${channels.join(',')})`;
}

const particleTile = (() => {
  const grains = [[], [], []];
  for (let column = 0; column < STREAM_COLUMNS; column++) {
    // Neighbouring columns share some noise, producing groups and gaps.
    const band = (hash(column + 97) + hash((column + 1) % STREAM_COLUMNS + 97) +
      hash((column + 2) % STREAM_COLUMNS + 97)) / 3;
    for (let y = 0; y + DOT <= PILL_HEIGHT; y += PITCH) {
      const position = column * 41 + y * 79;
      if (hash(position + 9) > .46 + band * .50) continue;
      const square = `M${column*PITCH} ${y}h${DOT}v${DOT}h-${DOT}z`;
      const brightness = hash(position + 137);
      grains[brightness < .62 ? 0 : brightness < .9 ? 1 : 2].push(square);
    }
  }
  return grains.map((group, index) => `<path opacity="${[.32, .57, .78][index]}" d="${group.join('')}"/>`).join('');
})();

// The whole track once it is full: the same squares, closer together. Each square belongs to one of a few
// layers, so that they can brighten and dim out of step with their neighbours. A layer is given by how long
// it takes from bright to dim, and how far along it starts. In each pair one brightens while the other dims,
// so the bar as a whole stays as bright.
const TWINKLES = [[.95, .2], [.95, 1.15], [1.35, .5], [1.35, 1.85], [1.85, 1.1], [1.85, 2.95]];
const denseTiles = (() => {
  const layers = TWINKLES.map(() => [[], [], []]);
  for (let column = 0; column < STREAM_COLUMNS; column++) for (let y = 0; y + DOT <= PILL_HEIGHT; y += PITCH) {
    const roll = hash(column * 73 + y * 131 + 17);
    if (roll <= .7) layers[Math.floor(hash(column * 59 + y * 83 + 5) * layers.length)][roll < .32 ? 0 : roll < .52 ? 1 : 2].push(`M${column*PITCH} ${y}h${DOT}v${DOT}h-${DOT}z`);
  }
  return layers.map(grains => grains.map((group, index) => `<path opacity="${[.52, .82, 1][index]}" d="${group.join('')}"/>`).join(''));
})();

// The stops of a fade: [at, opacity, on a light theme]. A pale tail is lost on white, and the bar would
// look shorter than it is, so there it may grow faster.
const fadeStops = (name, color, stops) => stops.map(([at, opacity, light], index) =>
  `<stop offset="${at}"${light === undefined ? '' : ` class="${name}-${index}"`} stop-color="${color}" stop-opacity="${opacity}"/>`).join('');
const lightStops = (name, stops) => stops.map(([, , light], index) => light === undefined ? '' : `.${name}-${index}{stop-opacity:${light}}`).join('');

// Squares up to end, shown as far as the stops of the fade let them. tiles: one pattern for each layer.
function pixelField(id, tiles, fill, ink, end, stops, motion, distance = 0) {
  const name = index => index ? `${id}-${index}` : id;
  return `<defs><linearGradient id="particle-fade-${id}">${fadeStops('squares-' + id, '#fff', stops)}</linearGradient>` +
    `<mask id="particle-mask-${id}" maskUnits="userSpaceOnUse" x="0" y="0" width="${end}" height="${PILL_HEIGHT}">` +
    `<rect width="${end}" height="${PILL_HEIGHT}" fill="url(#particle-fade-${id})"/></mask>` +
    tiles.map((tile, index) => `<pattern id="particles-${name(index)}" class="grains-${id}" width="${STREAM_DISTANCE}" height="${PILL_HEIGHT}" patternUnits="userSpaceOnUse" fill="${fill}">${tile}</pattern>`).join('') + '</defs>' +
    `<style>${onLight(`.grains-${id}{fill:${ink}}${lightStops('squares-' + id, stops)}`)}${motion}</style>` +
    `<g mask="url(#particle-mask-${id})">${tiles.map((_, index) => `<rect class="stream-${name(index)}" width="${end + distance}" height="${PILL_HEIGHT}" fill="url(#particles-${name(index)})"/>`).join('')}</g>`;
}
// The squares of a bar at work run to the left; those of a finished one stay and twinkle.
const streaming = id => `.stream-${id}{animation:stream-${id} 6.8s linear infinite}` +
  `@keyframes stream-${id}{from{transform:translateX(0)}to{transform:translateX(-${STREAM_DISTANCE}px)}}` +
  `@media (prefers-reduced-motion: reduce){.stream-${id}{animation:none}}`;
const twinkling = id => `@keyframes twinkle-${id}{from{opacity:1}to{opacity:.12}}@media (prefers-reduced-motion: no-preference){` +
  TWINKLES.map(([seconds, ahead], index) => `.stream-${index ? `${id}-${index}` : id}{animation:twinkle-${id} ${seconds}s ease-in-out -${ahead}s infinite alternate}`).join('') + '}';

function pixelStream(id, fill, start, end, moving) {
  if (end < DOT + 2) return '';
  const shoulder = start / end;
  return pixelField(id, [particleTile], highlight(fill), lightInk(fill), end,
    [[0,0],[.04*shoulder,.044,.32],[.21*shoulder,.23,.48],[.43*shoulder,.48,.66],[.67*shoulder,.72,.84],[shoulder,1],[1,start < end ? 0 : 1]], moving ? streaming(id) : '', moving ? STREAM_DISTANCE : 0);
}

// A light that passes once and does not come back: what is done asks for no more attention.
const ONE_PASS = '1.35s cubic-bezier(.22,.61,.36,1) 1 forwards';

const ON_FILL = '#1B1B1B';
const countText = (label, x) => `<text x="${x}" y="${PILL_HEIGHT / 2 + 4}" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, system-ui, sans-serif" font-size="11.5" font-weight="650" fill="${ON_FILL}" style="font-variant-numeric: tabular-nums">${escapeText(label)}</text>`;

// All done, in the track's own colour: the squares come out of nothing at the left, brighten to the right
// and sink into a solid end that holds a check and the count. Only that end has a shape of its own.
const CHECK_ROOM = 14, RAMP = 96;
// check: false where a full track means used up, not finished.
function completeTrack(id, fill, track, label, moving, check) {
  const mid = PILL_HEIGHT / 2, room = check && label ? CHECK_ROOM : 0;
  const left = track - (label ? pillWidth(label) + room : PILL_HEIGHT), solid = left + 4, ramp = Math.max(solid * .3, solid - RAMP);
  const mark = left + (label ? 14 : mid), band = Math.max(36, Math.round(track * .22));
  const along = share => ((ramp + (solid - ramp) * share) / track).toFixed(4);
  const tint = [[0,0],[(ramp / track * .08).toFixed(4),.02,.1],[along(0),.14,.24],[along(.35),.28,.38],[along(.65),.6,.66],[along(.86),.9],[along(1),1]];
  return `<defs><clipPath id="track-edge-${id}"><path d="M0 0H${track - mid}a${mid} ${mid} 0 0 1 0 ${PILL_HEIGHT}H0Z"/></clipPath>` +
    `<linearGradient id="track-fill-${id}">${fadeStops('tint-' + id, fill, tint)}</linearGradient>` +
    `<linearGradient id="track-light-${id}"><stop stop-color="#fff" stop-opacity="0"/><stop offset=".5" stop-color="#fff" stop-opacity=".14"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></linearGradient></defs><style>${onLight(lightStops('tint-' + id, tint))}</style>` +
    `<g clip-path="url(#track-edge-${id})"><rect width="${track}" height="${PILL_HEIGHT}" fill="url(#track-fill-${id})"/>` +
    pixelField(id, denseTiles, highlight(fill, .5), lightInk(fill), solid, [[0,0],[(ramp / solid * .08).toFixed(4),.08,.5],[(ramp / solid * .5).toFixed(4),.5,.74],[(ramp / solid).toFixed(4),.85,.94],[((ramp + (solid - ramp) * .6) / solid).toFixed(4),1],[1,0]], moving && check ? twinkling(id) : '') +
    (moving ? `<style>@media (prefers-reduced-motion: no-preference){.track-sweep-${id}{opacity:1;animation:track-sweep-${id} 2s ease-in-out 1 forwards}` +
      `@keyframes track-sweep-${id}{from{transform:translateX(0)}to{transform:translateX(${track + band}px)}}}</style>` +
      `<rect class="track-sweep-${id}" x="${-band}" width="${band}" height="${PILL_HEIGHT}" fill="url(#track-light-${id})" opacity="0"/>` : '') +
    '</g>' +
    (check ? `<path d="M${mark - 3.5} ${mid + .2}l2.4 2.4 4.6-5" fill="none" stroke="${ON_FILL}" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>` : '') +
    (label ? countText(label, left + room + (track - left - room) / 2) : '');
}

// A mark for each part of a small total, else for each quarter.
const MAX_PARTS = 10, MIN_PART = 16;
const trackParts = (max, track) => Number.isInteger(max) && max >= 2 && max <= MAX_PARTS && track / max >= MIN_PART ? max : 4;

export function pillTrackSvg({ label, color, value = 0, max = null, width = 240, left = 0, moving = true, check = true, key = '', scope = '' }) {
  const fill = paint(color), pill = label ? pillWidth(label) : 0, mid = PILL_HEIGHT / 2;
  const id = scopedId([label, fill, value, max, Math.round(width), left, moving, check].join('|'), key, scope);
  const pillShape = x => `<rect${x ? ` x="${x}"` : ''} width="${pill}" height="${PILL_HEIGHT}" rx="${mid}" fill="${fill}"/>`;
  const pillText = x => countText(label, x + pill / 2);
  const svg = (w, body) => {
    const width = left + w;
    const artwork = left ? `<g transform="translate(${left} 0)">${body}</g>` : body;
    return { width, height: PILL_HEIGHT, source: `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${PILL_HEIGHT}" viewBox="0 0 ${width} ${PILL_HEIGHT}"><style>:root{color-scheme:light dark}.track-tick{fill:#CED7E5}@media(prefers-color-scheme:light){.track-tick{fill:#384152}}</style>${artwork}</svg>` };
  };
  if (!Number.isFinite(max) || max <= 0) return svg(pill, pillShape(0) + pillText(0));
  const track = Math.max(pill + 24, Math.round(width));
  const free = track - pill, share = fraction({ value, max });
  if (share === 1) return svg(track, completeTrack(id, fill, track, label, moving, check));
  // One decided item moves the pill even on a short track.
  const margin = Math.min(10, free / 2);
  const start = share > 0 ? Math.min(free - margin, Math.max(margin, Math.round(share * free))) : 0;
  const end = start + pill;
  const tailOpacity = key === 'agents' ? '.16' : '.22';
  const parts = [
    `<defs><linearGradient id="track-tint-${id}"><stop offset="0" stop-color="${fill}" stop-opacity="0"/><stop offset=".14" stop-color="${fill}" stop-opacity=".01"/><stop offset="1" stop-color="${fill}" stop-opacity="${tailOpacity}"/></linearGradient></defs>`,
    `<rect width="${track}" height="${PILL_HEIGHT}" fill="url(#track-tint-${id})"/>`,
  ];
  if (start > 0) {
    // The dots fade into a solid colour before reaching the first digit.
    const shoulder = start + Math.min(mid, pill / 4);
    if (pill) parts.push(
      `<defs><linearGradient id="pill-blend-${id}" gradientUnits="userSpaceOnUse" x1="${Math.max(0,start-24)}" x2="${shoulder}"><stop stop-color="${fill}" stop-opacity="0"/><stop offset=".62" stop-color="${fill}" stop-opacity=".31"/><stop offset="1" stop-color="${fill}"/></linearGradient></defs>`,
      `<path d="M0 0H${end-mid}a${mid} ${mid} 0 0 1 0 ${PILL_HEIGHT}H0Z" fill="url(#pill-blend-${id})"/>`);
    parts.push(pixelStream(id, fill, Math.min(start, shoulder), shoulder, moving && start > 12));
  }
  const count = trackParts(max, track), ticks = [];
  for (let i = 1; i < count; i++) {
    const x = Math.round((i * track) / count);
    if (x > end + 6 && x < track - 6) ticks.push(`<rect x="${x}" y="6" width="1.5" height="8" rx="0.75" class="track-tick" opacity="0.55"/>`);
  }
  if (ticks.length > 1 || count === 2 || !share) parts.push(...ticks);
  if (pill) parts.push(start===0 ? pillShape(0) + pillText(start) : pillText(start));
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
// stands, with a mark for each state, glints while running and one sweep once done. Its words are native text over the picture,
// so the picture, and its animation, stays the same until the run's state changes.
export const STRIP_HEIGHT = 20;
export const MIN_STRIP_WIDTH = 80;
// Room around a strip inside its picture, so strips stand apart from each other.
const STRIP_PAD = 2;
function stripGlints(id, key, left, width, color, command) {
  // Seed each row once by identity so redraws keep the same animation. A glint
  // moves to its next position while invisible and fades in only after it arrives.
  let seed = 0;
  for (const char of key) seed = (Math.imul(seed, 31) + char.codePointAt(0)) >>> 0;
  const styles = [], dots = [], slots = 8;
  const count = Math.min(command ? 14 : 22, Math.max(4, Math.round(width / (command ? 36 : 26))));
  for (let index = 0; index < count; index++) {
    const name = `twinkle-${id}-${index}`, offset = seed + index * 5171;
    const pulse = 1900 + Math.floor(hash(offset + 5) * 700);
    const duration = pulse * slots;
    const delay = -Math.floor(hash(offset + 19) * duration);
    const frames = [];
    for (let slot = 0; slot < slots; slot++) {
      const sample = offset + slot * 101;
      // Anywhere along the strip, under the words too.
      const x = left + Math.floor(hash(sample + 37) * (width - DOT));
      const y = STRIP_PAD + 2 + Math.floor(hash(sample + 59) * (STRIP_HEIGHT - DOT - 3));
      frames.push(`${slot * 100 / slots}%{transform:translate(${x}px,${y}px)}`);
    }
    styles.push(`.${name}{animation:${name} ${duration}ms steps(1,end) ${delay}ms infinite,` +
      `arbiter-glint ${pulse}ms ease-in-out ${delay % pulse}ms infinite}@keyframes ${name}{${frames.join('')}}`);
    dots.push(`<rect class="${name}" width="${DOT}" height="${DOT}" opacity="0"/>`);
  }
  const box = `x="${left}" y="${STRIP_PAD}" width="${width}" height="${STRIP_HEIGHT}"`;
  return `<defs><clipPath id="strip-edge-${id}"><rect ${box} rx="${STRIP_HEIGHT / 2}"/></clipPath></defs>` +
    `<style>${onLight(`.strip-glints-${id}{fill:${lightInk(color)}}`)}@media (prefers-reduced-motion: no-preference){${styles.join('')}` +
    '@keyframes arbiter-glint{0%,86%,100%{opacity:0}42%{opacity:.65}}}</style>' +
    `<g clip-path="url(#strip-edge-${id})"><g class="strip-glints-${id}" fill="${highlight(color)}"${command ? ' opacity=".65"' : ''}>${dots.join('')}</g></g>`;
}

function doneSweep(id, left, width, radius) {
  const band = Math.round(width / 3);
  // From just outside the left edge to just outside the right, once.
  return `<defs><clipPath id="arbiter-done-edge-${id}"><rect x="${left + 1}" y="${STRIP_PAD + 1}" width="${width - 2}" height="${STRIP_HEIGHT - 2}" rx="${radius - 1}"/></clipPath>` +
    `<linearGradient id="arbiter-done-light-${id}"><stop stop-color="#70BCEB" stop-opacity="0"/>` +
    '<stop offset=".31" stop-color="#81BBFF" stop-opacity=".20"/><stop offset=".54" stop-color="#B5F5E0" stop-opacity=".29"/>' +
    '<stop offset=".78" stop-color="#88E9BF" stop-opacity=".16"/><stop offset="1" stop-color="#88E9BF" stop-opacity="0"/></linearGradient></defs>' +
    `<style>@media(prefers-reduced-motion:no-preference){.arbiter-done-sweep-${id}{opacity:1;animation:arbiter-done-sweep-${id} ${ONE_PASS}}` +
    `@keyframes arbiter-done-sweep-${id}{from{transform:translateX(0)}to{transform:translateX(${width + band}px)}}}</style>` +
    `<g clip-path="url(#arbiter-done-edge-${id})"><rect class="arbiter-done-sweep-${id}" x="${left - band}" y="${STRIP_PAD}" width="${band}" height="${STRIP_HEIGHT}" fill="url(#arbiter-done-light-${id})" opacity="0"/></g>`;
}

// The state without its colour: a prompt, a lock, an exclamation mark, a square, a clock or a dot.
function stripMark(state, command, x, y, moving) {
  const line = 'fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round"';
  if (state === 'detained') return `<rect x="${x - 3.2}" y="${y - .6}" width="6.4" height="4.6" rx="1" fill="currentColor"/><path d="M${x - 1.9} ${y - .6}v-1.4a1.9 1.9 0 0 1 3.8 0v1.4" ${line} stroke-width="1.3"/>`;
  if (state === 'waiting') return `<path d="M${x} ${y - 3.4}v3.8" ${line} stroke-width="1.7"/><circle cx="${x}" cy="${y + 3.2}" r="1" fill="currentColor"/>`;
  if (state === 'pending') return `<circle cx="${x}" cy="${y}" r="3.2" ${line} stroke-width="1.2"/>`;
  if (state === 'unknown') return `<path d="M${x - 2} ${y - 1.7}a2 2 0 1 1 2.9 1.8c-.6.3-.9.7-.9 1.4" ${line} stroke-width="1.4"/><circle cx="${x}" cy="${y + 3.6}" r=".9" fill="currentColor"/>`;
  if (state === 'skipped') return `<path d="M${x - 3} ${y}h6" ${line} stroke-width="1.4"/>`;
  if (state === 'failed') return `<path d="M${x - 2.6} ${y - 2.6}l5.2 5.2m0-5.2l-5.2 5.2" ${line} stroke-width="1.5"/>`;
  if (state === 'stopped') return `<rect x="${x - 2.8}" y="${y - 2.8}" width="5.6" height="5.6" rx="1.2" fill="currentColor"/>`;
  if (state === 'unfinished') return `<circle cx="${x}" cy="${y}" r="3.6" ${line} stroke-width="1.15"/>` +
    `<path d="M${x} ${y - 1.7}v1.9h1.5" ${line} stroke-width="1.15"/>`;
  if (command) return `<path d="M${x - 3.4} ${y - 2.6}l2.6 2.6-2.6 2.6" ${line} stroke-width="1.4"/>` +
    `<path${moving ? ' class="arbiter-strip-cursor"' : ''} d="M${x + .6} ${y + 2.6}h3" ${line} stroke-width="1.4"/>`;
  return `<circle${moving ? ' class="arbiter-strip-still"' : ''} cx="${x}" cy="${y}" r="3" fill="currentColor"/>` +
    (moving ? `<circle class="arbiter-strip-spinner" cx="${x}" cy="${y}" r="3.4" pathLength="100" ${line} stroke-width="1.5" stroke-dasharray="68 32" display="none"/>` : '');
}

const stateColor = (state, command) => RUN_COLORS[command && state === 'running' ? 'command' : state] ?? RUN_COLORS.done;
const markMotion = command => command
  ? '.arbiter-strip-cursor{animation:arbiter-strip-cursor 1.2s ease-in-out infinite}@keyframes arbiter-strip-cursor{50%{opacity:.25}}'
  : '.arbiter-strip-still{display:none}.arbiter-strip-spinner{display:inline;transform-box:fill-box;transform-origin:center;animation:arbiter-strip-spinner 1s linear infinite}@keyframes arbiter-strip-spinner{to{transform:rotate(360deg)}}';
const markStyle = (id, color, moving, command) => `<style>.strip-mark-${id}{color:${color}}${onLight(`.strip-mark-${id}{color:${lightInk(color)}}`)}` +
  `${moving ? `@media (prefers-reduced-motion: no-preference){${markMotion(command)}}` : ''}</style>`;

// ink: the strip's own colour, where its state alone does not give one.
export function agentStripSvg({ state = 'running', width = 300, left = 0, effects = true, key = '', command = false, scope = '', ink = null }) {
  const color = ink ?? stateColor(state, command), w = Math.max(MIN_STRIP_WIDTH, Math.round(width)), r = STRIP_HEIGHT / 2;
  const height = STRIP_HEIGHT + STRIP_PAD * 2, mid = height / 2, moving = effects && state === 'running';
  const total = left + w, marker = left + r + 2, edge = state === 'detained' ? .5 : 0, id = scopedId([state, command, w, left, effects, ...(ink ? [ink] : [])].join('|'), key, scope);
  if (state === 'done') {
    return { width: total, height, source: `<svg xmlns="http://www.w3.org/2000/svg" width="${total}" height="${height}" viewBox="0 0 ${total} ${height}">` +
      `<style>${onLight(`.arbiter-done-check{stroke:${lightInk(color)}}`)}</style>` +
      `<rect x="${left + .5}" y="${STRIP_PAD + .5}" width="${w - 1}" height="${STRIP_HEIGHT - 1}" rx="${r - .5}" fill="#45B899" fill-opacity=".12" stroke="#70BBA7" stroke-opacity=".22"/>` +
      (effects ? doneSweep(id, left, w, r) : '') +
      `<path class="arbiter-done-check" d="M${marker - 3.5} ${mid}l2.3 2.3 4.8-5" fill="none" stroke="#8BE0C0" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>` };
  }
  return { width: total, height, source: `<svg xmlns="http://www.w3.org/2000/svg" width="${total}" height="${height}" viewBox="0 0 ${total} ${height}">` +
    markStyle(id, color, moving, command) +
    // What has not begun, or never will, has its mark alone.
    (state === 'pending' || state === 'skipped' ? '' : `<rect y="${STRIP_PAD + edge}" width="${w - 2 * edge}" height="${STRIP_HEIGHT - 2 * edge}" x="${left + edge}" rx="${r - edge}" fill="${color}" fill-opacity=".15"${edge ? ` stroke="${color}" stroke-opacity=".28"` : ''}/>`) +
    (moving ? stripGlints(id, key, left, w, color, command) : '') +
    `<g class="strip-mark-${id}">${stripMark(state, command, marker, mid, moving)}</g></svg>` };
}

// How a list of strips stands in the band: how far in a strip and its words start, and the room kept at the right of every
// row for its actions.
export const BUTTON_COLUMNS = 12;
export const STRIP_LEFT_COLUMNS = 3;
// A strip starts that far in, and its words as far again: the same room for the mark as on a command.
export const STRIP_WORDS_COLUMNS = STRIP_LEFT_COLUMNS * 2;
// art: what agentStripSvg drew. words lie on it; right fills the column beside it.
export function stripRow(h, { key, artKey, art, alt, words, right = [] }) {
  return h.Box({ key, flexDirection: 'row', alignItems: 'center', width: '100%', children: [
    h.Box({ position: 'relative', flexGrow: 1, flexShrink: 1, minWidth: 0, children: [
      h.Svg({ key: artKey, source: art.source, alt, width: art.width, height: art.height }),
      h.Box({ position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, flexDirection: 'row', alignItems: 'center', justifyContent: 'flex-start',
        gap: 1, paddingLeft: STRIP_WORDS_COLUMNS, paddingRight: 1, children: words }),
    ] }),
    h.Box({ width: BUTTON_COLUMNS, flexShrink: 0, flexDirection: 'row', alignItems: 'center', justifyContent: 'flex-end', gap: 1, paddingLeft: 'xs', children: right }),
  ] });
}

// The same marks where a row is plain words, as in the panel.
const MARK_PX = 18;
export const STATE_GLYPHS = Object.freeze({ running: '◉', done: '✓', pending: '○', skipped: '–', failed: '✗', unknown: '?' });
export function stateMark(h, surface, state, { key = '', command = false, effects = true } = {}) {
  const Svg = svgOf(h, surface), color = stateColor(state, command);
  if (!Svg) return h.Text({ color, children: STATE_GLYPHS[state] ?? '●' });
  const moving = effects && state === 'running', mid = MARK_PX / 2, id = scopedId(['mark', state, command, effects].join('|'), key);
  const mark = state === 'done' ? `<path d="M${mid - 3.5} ${mid}l2.3 2.3 4.8-5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>`
    : stripMark(state, command, mid, mid, moving);
  return Svg({ source: `<svg xmlns="http://www.w3.org/2000/svg" width="${MARK_PX}" height="${MARK_PX}" viewBox="0 0 ${MARK_PX} ${MARK_PX}">` +
    `${markStyle(id, color, moving, command)}<g class="strip-mark-${id}"><circle cx="${mid}" cy="${mid}" r="8.5" fill="currentColor" opacity=".14"/>${mark}</g></svg>`,
    alt: '', width: MARK_PX, height: MARK_PX });
}
// A row of plain words led by its mark; the words go on below in a narrow panel, right stays beside them.
export const markedRow = (h, key, mark, words, right) => h.Box({ key, flexDirection: 'row', alignItems: 'flex-start', gap: 1, children: [
  h.Box({ flexShrink: 0, children: [mark] }), h.Box({ flexDirection: 'column', flexGrow: 1, flexShrink: 1, minWidth: 0, children: words }),
  ...(right ? [h.Box({ flexShrink: 0, children: [right] })] : [])] });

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
