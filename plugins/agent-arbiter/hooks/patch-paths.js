// Recognize ordinary unified patches without running Git or patch on the hook host.
// Anything outside this format is left to the gate's normal uncertain-target check.
const LIMIT = 256 * 1024;
const NAME = /^[\w./@+-]+$/;
const safeName = name => NAME.test(name) && !name.startsWith('/') &&
  name.split('/').every(part => part && part !== '.' && part !== '..');

const MODE = /^(?:old mode|new mode|new file mode|deleted file mode) 100(?:644|755)$/;
const EXTENDED = /^(?:(?:dis)?similarity index \d+%|index [a-f0-9]+\.\.[a-f0-9]+(?: 100(?:644|755))?)$/;
const MOVED = /^(?:rename|copy) (from|to) (.+)$/;
const inFolder = pattern => pattern.endsWith('/*') && safeName(pattern.slice(0, -2));

// Where a patch that cannot be read may write at most, counted from the top of the repository: { folder } or
// { file } for each place, or null when its options say nothing about that. below: the folder Git starts in
// lies below that top, from where an ordinary patch counts.
export function patchLimits({ git, directory, includes = [] }, below) {
  if (!git) return null;
  if (includes.length && includes.every(pattern => safeName(pattern) || inFolder(pattern)))
    return includes.map(pattern => inFolder(pattern) ? { folder: pattern.slice(0, -2) } : { file: pattern });
  return directory && safeName(directory) ? [{ folder: directory }, ...(below ? [{ folder: directory, below: true }] : [])] : null;
}

// below: as above. A patch without Git's own header then counts from there, and Git guesses how much of its
// names to leave out: such a patch is not read.
export function patchPaths(text, { git = false, strip, directory = '', includes = [], below = false }) {
  if (typeof text !== 'string' || !text.length || text.length > LIMIT ||
      !Number.isInteger(strip) || strip < 0 || strip > 32 || directory && !safeName(directory)) return null;
  const lines = text.split(/\r?\n/), targets = new Set();
  let at = 0;
  while (at < lines.length) {
    if (!lines[at]) { at++; continue; }
    const header = lines[at].startsWith('diff --git ') ? lines[at].slice(11).split(' ') : null;
    // Git passes over the text of a mail around its patches. patch may read it as another kind of patch.
    if (!header && !/^(?:---|\+\+\+) /.test(lines[at])) {
      if (!git || /^(?:@@ |diff |GIT )/.test(lines[at])) return null;
      at++;
      continue;
    }
    const files = new Set(), moves = {};
    let extended = 0;
    if (header) {
      if (header.length !== 2 || header.some(name => !safeName(name))) return null;
      for (at++; at < lines.length; at++, extended++) {
        const moved = MOVED.exec(lines[at]);
        if (moved) moves[moved[1]] = moved[2];
        else if (!MODE.test(lines[at]) && !EXTENDED.test(lines[at])) break;
      }
      const plain = header.map(name => name.slice(name.indexOf('/') + 1));
      if (moves.from !== undefined || moves.to !== undefined ? moves.from !== plain[0] || moves.to !== plain[1] : plain[0] !== plain[1]) return null;
    } else if (below) return null;
    const add = name => {
      const path = name.split('/').slice(strip).join('/');
      if (path) files.add(directory ? directory + '/' + path : path);
      return Boolean(path);
    };
    if (lines[at]?.startsWith('--- ')) {
      const before = /^--- (\S+)(?:\t.*)?$/.exec(lines[at++])?.[1];
      const after = /^\+\+\+ (\S+)(?:\t.*)?$/.exec(lines[at++] ?? '')?.[1];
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
    // A new mode, a new name or an empty file has no more than a header.
    } else if (!header || !extended || lines[at] && !lines[at].startsWith('diff --git ') && !/^(?:-- ?$|From )/.test(lines[at])) return null;
    if (header && !header.every(add)) return null;
    if (files.size !== (moves.to === undefined ? 1 : 2)) return null;
    for (const path of files) targets.add(path);
    if (targets.size > 256) return null;
  }
  if (!targets.size) return null;
  // Only these simple positive Git filters can narrow the set here.
  const simple = includes.every(pattern => safeName(pattern) || inFolder(pattern));
  return [...targets].filter(path => !simple || !includes.length || includes.some(pattern =>
    pattern.endsWith('/*') ? path.startsWith(pattern.slice(0,-1)) : path === pattern));
}

export async function readPatchPaths($, patch) {
  try {
    const found = new Set();
    for (const source of patch.sources) {
      let text = source.text;
      if (source.file) {
        const info = await $.fs.stat(source.file);
        if (info.kind !== 'file' || info.isLink || !Number.isFinite(info.size) || info.size > LIMIT) return null;
        text = await $.fs.read(source.file);
      }
      const targets = patchPaths(text, patch);
      if (!targets) return null;
      for (const path of targets) found.add(path);
    }
    return [...found];
  } catch { return null; }
}
