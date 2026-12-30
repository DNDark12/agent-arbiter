// Recognize ordinary unified patches without running Git or patch on the hook host.
// Anything outside this format is left to the gate's normal uncertain-target check.
const LIMIT = 256 * 1024;
// Control and invisible characters, backslashes and wildcards are left to that check too.
const safeName = name => typeof name === 'string' && name !== '' && !/[\p{Cc}\p{Cf}\\*?{}]/u.test(name) &&
  name.split('/').every(part => part && part !== '.' && part !== '..');

const MODE = /^(?:old mode|new mode|new file mode|deleted file mode) 100(?:644|755)$/;
const EXTENDED = /^(?:(?:dis)?similarity index \d+%|index [a-f0-9]+\.\.[a-f0-9]+(?: 100(?:644|755))?)$/;
const MOVED = /^(?:rename|copy) (from|to) (.+)$/;
// Git writes a name in quotes when it holds other than plain letters: "b/t\303\252n.md".
const ESCAPES = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 };
function unquoted(name) {
  if (!name.startsWith('"')) return name;
  if (!/^"(?:[^"\\]|\\(?:[abtnvfr"\\]|[0-3][0-7]{2}))*"$/.test(name)) return null;
  const bytes = [];
  for (const [part, code, letter] of name.slice(1, -1).matchAll(/\\([0-3][0-7]{2})|\\(.)|[^\\]+/g))
    bytes.push(...(code ? [parseInt(code, 8)] : letter ? [ESCAPES[letter]] : new TextEncoder().encode(part)));
  try { return new TextDecoder('utf-8', { fatal: true }).decode(new Uint8Array(bytes)); } catch { return null; }
}
// The two names of a "diff --git" line. Without quotes a name with spaces shows where it ends only by being there twice.
function headerNames(text) {
  const quoted = /^("(?:[^"\\]|\\.)*") (.+)$/.exec(text) ?? /^(.+) ("(?:[^"\\]|\\.)*")$/.exec(text);
  if (quoted) return [quoted[1], quoted[2]].map(unquoted);
  const plain = text.split(' ');
  if (plain.length === 2) return plain;
  const middle = (text.length - 1) / 2, names = [text.slice(0, middle), text.slice(middle + 1)];
  const rest = name => name.slice(name.indexOf('/') + 1);
  return Number.isInteger(middle) && text[middle] === ' ' && rest(names[0]) === rest(names[1]) ? names : null;
}
// Git goes through --include and --exclude in their order and the first that fits decides. Its * passes over
// a slash. null: a pattern of another kind.
export function patchFilter(filters = []) {
  if (filters.some(({ pattern }) => /[\p{Cc}[\]\\{}]/u.test(pattern))) return null;
  const tests = filters.map(({ take, pattern }) => ({ take, test: new RegExp(`^${pattern.replace(/[.+^$()|]/g, '\\$&').replace(/\*+/g, '.*').replace(/\?/g, '.')}$`, 'su') }));
  const all = !filters.some(({ take }) => take);
  return path => tests.find(({ test }) => test.test(path))?.take ?? all;
}

// Where a patch that cannot be read may write at most, counted from the top of the repository: { folder } for each
// place, or null when its options say nothing about that. --include is no such limit: a file may be moved from
// elsewhere to a place it lets through. below: the folder Git starts in lies below that top, from where an
// ordinary patch counts.
export function patchLimits({ git, directory }, below) {
  return git && directory && safeName(directory) ? [{ folder: directory }, ...(below ? [{ folder: directory, below: true }] : [])] : null;
}

// A line of a mail that says how its text is sent, other than plainly. Git also reads such a line where it goes
// on below or is itself in code (=?utf-8?q?…?=), so whatever is not one of the plain ones counts.
const CODED = /^content-(?:type|transfer-encoding)(?<!type(?=:[ \t]*text\/plain(?:;[ \t]*charset="?(?:utf-8|us-ascii|iso-8859-1)"?)?[ \t]*\r?\n(?![ \t])))(?<!encoding(?=:[ \t]*(?:7bit|8bit|binary)[ \t]*\r?\n(?![ \t])))/im;

// below: as above. A patch without Git's own header then counts from there, and Git guesses how much of its
// names to leave out: such a patch is not read.
// mail: git am decodes what is in it first, and joins lines that were sent as flowed text.
export function patchPaths(text, { git = false, mail = false, strip, directory = '', filters = [], reverse = false, below = false }) {
  if (typeof text !== 'string' || !text.length || text.length > LIMIT ||
      !Number.isInteger(strip) || strip < 0 || strip > 32 || directory && !safeName(directory)) return null;
  // Git passes over the space before the first line of a mail.
  if (mail && CODED.test(text.trimStart())) return null;
  const lines = text.split(/\r?\n/), targets = new Set();
  // Git holds the new name, which is the old one where it takes the patch back, against its filters, and a file that is moved then leaves its old place too.
  const taken = patchFilter(filters);
  if (!taken) return null;
  let read = false;
  let at = 0;
  while (at < lines.length) {
    if (!lines[at]) { at++; continue; }
    const header = lines[at].startsWith('diff --git ') ? headerNames(moveHeader(lines, at) ?? lines[at].slice(11)) : null;
    // Git passes over the text of a mail around its patches. patch may read it as another kind of patch.
    if (!header && lines[at].startsWith('diff --git ')) return null;
    if (!header && !/^(?:---|\+\+\+) /.test(lines[at])) {
      if (!git || /^(?:@@ |diff |GIT )/.test(lines[at])) return null;
      at++;
      continue;
    }
    const files = new Set(), moves = {};
    let extended = 0;
    if (header) {
      if (header.some(name => !safeName(name))) return null;
      for (at++; at < lines.length; at++, extended++) {
        const moved = MOVED.exec(lines[at]);
        if (moved) moves[moved[1]] = unquoted(moved[2]);
        else if (!MODE.test(lines[at]) && !EXTENDED.test(lines[at])) break;
      }
      const plain = header.map(name => name.slice(name.indexOf('/') + 1));
      if (moves.from !== undefined || moves.to !== undefined ? moves.from !== plain[0] || moves.to !== plain[1] || strip < 1 : plain[0] !== plain[1]) return null;
    } else if (below) return null;
    const add = name => {
      const path = name.split('/').slice(strip).join('/');
      if (path) files.add(directory ? directory + '/' + path : path);
      return Boolean(path);
    };
    if (lines[at]?.startsWith('--- ')) {
      const before = sideName(lines[at++], '--- ', git && header);
      const after = sideName(lines[at++] ?? '', '+++ ', git && header);
      if (!before || !after || before === '/dev/null' && after === '/dev/null') return null;
      for (const [index, name] of [before, after].entries())
        if (name !== '/dev/null' && (!safeName(name) || header && name !== header[index] || !add(name))) return null;
      let hunks = 0;
      for (let hunk; (hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@(?:.*)$/.exec(lines[at] ?? ''));) {
        hunks++;
        at++;
        let old = Number(hunk[1] ?? 1), current = Number(hunk[2] ?? 1);
        while (old || current) {
          if (lines[at] === '\\ No newline at end of file') { at++; continue; }
          const lead = lines[at++]?.[0];
          if (![' ', '+', '-'].includes(lead)) return null;
          if (lead !== '+') old--;
          if (lead !== '-') current--;
          if (old < 0 || current < 0) return null;
        }
        if (lines[at] === '\\ No newline at end of file') at++;
      }
      if (!hunks) return null;
    // An image: one or two blocks of coded lines, each ended by an empty one.
    } else if (header && extended && lines[at] === 'GIT binary patch') {
      let blocks = 0;
      for (at++; blocks < 2 && /^(?:literal|delta) \d+$/.test(lines[at] ?? ''); blocks++) {
        for (at++; lines[at]; at++) if (!/^[A-Za-z][0-9A-Za-z!#$%&()*+;<=>?@^_`{|}~-]+$/.test(lines[at])) return null;
        at++;
      }
      if (!blocks) return null;
    // A new mode, a new name or an empty file has no more than a header.
    } else if (!header || !extended || lines[at] && !lines[at].startsWith('diff --git ') && !/^(?:-- ?$|From )/.test(lines[at])) return null;
    if (header && !header.every(add)) return null;
    if (files.size !== (moves.to === undefined ? 1 : 2)) return null;
    read = true;
    if (taken([...files].at(reverse ? 0 : -1))) for (const path of files) targets.add(path);
    if (targets.size > 256) return null;
  }
  return read ? [...targets] : null;
}

// A header that a rename or copy follows is read by its lines: only they tell two different names with spaces apart.
function moveHeader(lines, at) {
  const text = lines[at].slice(11), names = {};
  if (text.split(' ').length === 2 || text.includes('"')) return null;
  for (let next = at + 1; next < lines.length && next < at + 8 && !lines[next].startsWith('diff '); next++) {
    const moved = MOVED.exec(lines[next]);
    if (moved) names[moved[1]] = moved[2];
  }
  if (!names.from || !names.to) return null;
  const [before, after] = [names.from, names.to].map(name => `/${name}`), cut = text.indexOf(before) + before.length;
  const first = text.slice(0, cut), second = text.slice(cut + 1);
  const quote = name => `"${name}"`;
  return cut >= before.length && text[cut] === ' ' && second.endsWith(after) && !first.slice(0, -before.length).includes(' ') && !second.slice(0, -after.length).includes(' ') &&
    ![first, second].some(name => /["\\]/.test(name)) ? `${quote(first)} ${quote(second)}` : null;
}
// The name on a --- or +++ line. After one with a space Git puts a tab. sure: Git compares it with its own header.
// Without one Git takes a time at the end for no part of the name, and patch ends the name at its first space.
function sideName(line, start, sure) {
  if (!line.startsWith(start)) return null;
  const [name, ...more] = line.slice(start.length).split('\t');
  if (!sure && (/\s/.test(name) || more.length > 1 || !/^(?:\d{4}-\d\d-\d\d[ \d:.+-]*|\([\w ]+\))?\s*$/.test(more[0] ?? ''))) return null;
  return name ? unquoted(name) : null;
}

// The files a patch changes, as { paths }. Where it cannot be followed, { stays }: whether at least none of its
// lines moves a file, so that what the filters leave out stays as it is.
export async function readPatchPaths($, patch) {
  const moves = text => /^(?:rename|copy) (?:from|old) /m.test(text);
  let stays = true, unread = false;
  try {
    const found = new Set();
    for (const source of patch.sources) {
      let text = source.text;
      if (source.file) {
        const info = await $.fs.stat(source.file);
        if (info.kind !== 'file' || info.isLink || !Number.isFinite(info.size) || info.size > LIMIT) return { stays: false };
        text = await $.fs.read(source.file);
      }
      const targets = patchPaths(text, patch);
      if (moves(text)) stays = false;
      if (!targets) { unread = true; continue; }
      for (const path of targets) found.add(path);
    }
    return unread ? { stays } : { paths: [...found] };
  } catch { return { stays: false }; }
}
