import { digest, canonical, isMissing } from './ledger.js';
import { withProjectLock, projectInstructionFile } from './project-rules.js';
import { redact } from './privacy.js';
import { t } from './i18n.js';

export const RULE_FILE = 'ARBITER.md';
const HEADING = '# Agent Arbiter rules';
const CONTEXT_LIMIT = 1200;
const MAX_FILE = 512 * 1024;
const LSOF_TIMEOUT = 5000;
const size = text => new TextEncoder().encode(text).length;
const scopePath = (ctx, scope) => scope === 'global'
  ? `${ctx.archiveRoot}/global-rules.json` : `${ctx.archiveRoot}/projects/${ctx.projectId}/rules.json`;
const repoFile = ctx => `${ctx.projectRoot}/${RULE_FILE}`;
const memoryIndex = ctx => `${ctx.archiveRoot}/rule-memory.json`;
// Claude opened in its own settings folder: the file there is the Global one, so the project has none.
async function inspectRepo($, ctx) {
  return repoFile(ctx) === globalFile(ctx) ? { path: repoFile(ctx), text: '', version: 0, exists: false } : inspectFile($, repoFile(ctx));
}
const globalFile = ctx => `${ctx.configRoot}/${RULE_FILE}`;
// references tells a new catalog from one that version 1.7.13 or earlier saved without it.
const emptyCatalog = () => ({ rules: [], references: {} });
export const RULE_LOCK_PROJECT = 'arbiter-global-rules';
export function withRuleLock($, ctx, apply) {
  return withProjectLock($, { ...ctx, projectId: RULE_LOCK_PROJECT }, ({ held }) => apply({ ...ctx, held }));
}

async function inspectFile($, path) {
  const missing = { path, text: '', version: 0, exists: false };
  if (!await $.fs.exists(path)) return missing;
  let info;
  try { info = await $.fs.stat(path, { resolve: true }); }
  catch (error) { if (await $.fs.exists(path)) throw error; return missing; } // Deleted since.
  if (info.kind !== 'file' || info.isLink || (info.realPath && info.realPath !== path)) {
    throw new Error(`Choose a regular file at ${path}.`);
  }
  if (info.size > MAX_FILE) throw new Error(`Cannot read ${path} safely.`);
  const text = await $.fs.read(path);
  if (typeof text !== 'string' || size(text) > MAX_FILE) throw new Error(`Cannot read ${path} safely.`);
  return { path, text, version: info.version, exists: true };
}

function prepare(file, text) {
  if (text === file.text && file.exists) return null;
  if (!Number.isInteger(file.version)) throw new Error(`Update Claude Code to 2.1.333 or later before changing ${file.path}.`);
  return { ...file, next: text };
}

async function writeFile($, update, recheck = async () => {}) {
  if (!update) return;
  const { path, text, next, version } = update;
  await update.recheck?.();
  await recheck();
  let result = await $.fs.write(path, next, { ifVersion: version });
  if (result?.isSet === false && version > 0 && Number.isInteger(result.version) && result.version > 0 &&
      result.version !== version && await $.fs.read(path) === text) {
    await update.recheck?.();
    await recheck();
    result = await $.fs.write(path, next, { ifVersion: result.version });
  }
  if (result?.isSet === false) throw new Error(`${path} changed in the editor. Review it before retrying.`);
  if (await $.fs.read(path) !== next) throw new Error(`${path} also changed during writing. Check its current contents.`);
}

// Whether a program has the file open so that it could save through it: false only when lsof is
// certain that none has, null when no lsof can tell. It is macOS's place first, then where Linux
// systems keep it. lsof is asked while the rule locks are held, which count as abandoned after 10 s:
// all questions of one operation get LSOF_TIMEOUT together, counted in asked, and none after that.
async function openElsewhere($, path, asked) {
  for (const lsof of ['/usr/sbin/lsof', '/usr/bin/lsof', '/bin/lsof']) {
    const timeoutMs = LSOF_TIMEOUT - asked.ms, began = Date.now();
    if (timeoutMs <= 0) break;
    try {
      const { exitCode, stdout, stderr } = await $.process.run([lsof, '-F', 'fa', '--', path], { timeoutMs });
      // Each process (p), its descriptors (f) and how each was opened (a). BusyBox's lsof ignores
      // the arguments and lists every open file instead, which says nothing about this one.
      const lines = (stdout ?? '').split('\n').filter(Boolean), listed = lines.every(line => /^(p\d+|f\w+|a[ rwu]?)$/.test(line));
      const opens = lines.filter(line => line[0] === 'f').length, readers = opens && lines.filter(line => line === 'ar').length === opens;
      if (listed && lines.length && !readers) return true;
      // A program that only reads cannot save. Believed only of an answer without a complaint.
      if (!stderr && (exitCode === 0 ? listed && readers : exitCode === 1 && !stdout)) return false;
    } catch { /* Not there, or too slow. */ }
    finally { asked.ms += Date.now() - began; }
  }
  return null;
}
// An indexer or an editor that is just saving lets go in a moment.
async function inUse($, path, asked) {
  let open = await openElsewhere($, path, asked);
  for (let left = 2; left && open; left -= 1) {
    try { await $.clock.sleep(200); } catch { /* Without a clock it asks at once. */ }
    open = await openElsewhere($, path, asked);
  }
  return open;
}

// Deletes a file that holds nothing of the person's. It is moved aside, so that nobody can open it by
// its name any more; a program that opened it before can still save through it, so it is deleted only
// when none has it open for writing, and read after that answer: what was saved meanwhile is put back. Where no
// lsof can tell, the file is put back and emptied instead: a file that stays loses nothing. After the
// move, whatever goes wrong, the contents go back to their place; where they cannot, the error says
// where they are, also as its aside.
async function removeFile($, file, asked) {
  const { path, text } = file, aside = `${path}.${crypto.randomUUID()}.part`, run = async args => {
    try { return (await $.process.run(args)).exitCode === 0; } catch { return false; } // Judged by what is there.
  };
  // One failed check is asked again, so that nothing is named that is not there.
  const there = async () => {
    for (let left = 3; left; left -= 1) try { return await $.fs.exists(aside); } catch { /* Ask again. */ }
    return true;
  };
  const moved = await run(['/bin/mv', '-n', path, aside]);
  if (!await there()) throw new Error(`Could not remove ${path}.`);
  // A second name for contents that are safe is asked away once more.
  const drop = async () => {
    for (let left = 2; left && await there(); left -= 1) await run(['/bin/rm', '-f', aside]);
    return !await there();
  };
  const open = moved ? await inUse($, aside, asked) : true;
  let same;
  if (open === false) try { same = await $.fs.read(aside) === text; } catch { /* Unread: it goes back. */ }
  if (same && await drop()) return;
  const linked = await run(['/bin/ln', aside, path]);
  let back = linked;
  // It may have linked although the call failed.
  if (!back) try { back = await $.fs.read(path) === await $.fs.read(aside); } catch { /* Not there. */ }
  // Equal contents alone may be another file: the one aside goes only when no program can write to it.
  const spare = back && !linked && await there() && await inUse($, aside, asked) !== false;
  // Without hard links it is moved back, unless a new file stands there.
  if (!back && !await $.fs.exists(path).catch(() => true)) back = await run(['/bin/mv', '-n', aside, path]) && !await there();
  if (!back || spare || !await drop()) throw Object.assign(new Error(`${path} changed. Its last contents are in ${aside}.`), { aside });
  const changed = () => new Error(`${path} changed in the editor. Review it before retrying.`);
  if (same === false) throw changed();
  if (open !== null) throw new Error(`Could not remove ${path}.`);
  const now = await inspectFile($, path);
  if (now.text !== text) throw changed();
  await writeFile($, prepare(now, ''));
}

async function readJson($, path, fallback) {
  const file = await inspectFile($, path);
  return file.exists ? JSON.parse(file.text) : fallback;
}

async function saveJson($, ctx, path, value) {
  const temporary = `${path}.${crypto.randomUUID()}.part`;
  try {
    await $.fs.write(temporary, canonical(value) + '\n');
    await ctx.held?.();
    if ((await $.process.run(['/bin/mv', '-f', temporary, path])).exitCode !== 0) {
      throw new Error(`Could not publish ${path}.`);
    }
  } finally {
    // Remove any temporary file left by an interrupted publication.
    try { await $.process.run(['/bin/rm', '-f', temporary]); } catch { /* Keep the original failure. */ }
  }
}

async function getCatalog($, ctx, scope) {
  const value = await readJson($, scopePath(ctx, scope), emptyCatalog());
  if (!Array.isArray(value?.rules)) throw new Error('Invalid Arbiter rule catalog.');
  return value;
}

// For a prompt: a catalog that cannot be read supplies nothing, and says so for the project's.
export async function promptCatalogs($, ctx) {
  let unreadable = false;
  const [project, global] = await Promise.all([getCatalog($, ctx, 'project').catch(() => { unreadable = true; return emptyCatalog(); }), getCatalog($, ctx, 'global').catch(emptyCatalog)]);
  return { project, global, unreadable };
}

export async function ruleCatalogs($, ctx) {
  const [global, project] = await Promise.all([getCatalog($, ctx, 'global'), getCatalog($, ctx, 'project')]);
  return { global, project };
}

const within = (base, path) => path === base || path.startsWith(base + '/');
async function verifyMemoryPath($, ctx, directory, allowMissing = false) {
  const path = typeof directory === 'string' ? directory.trim().replace(/\/+$/, '') : '';
  if (!path.startsWith('/') || /[\x00-\x1f]/.test(path) || path.split('/').some(part => part === '..' || part === '.') ||
      // A project can contain the Claude folder itself, such as a home folder kept in Git.
      within(ctx.projectRoot, path) && !within(`${ctx.configRoot}/projects`, path) ||
      within(path, ctx.projectRoot) || within(path, ctx.configRoot) || within(ctx.archiveRoot, path)) {
    throw new Error('The project memory folder must be outside the repository.');
  }
  let checked = path;
  while (allowMissing && checked.lastIndexOf('/') > 0 && !await $.fs.exists(checked)) checked = checked.slice(0, checked.lastIndexOf('/'));
  const info = await $.fs.stat(checked, { resolve: true });
  if (info.kind !== 'dir' || info.isLink || (info.realPath && info.realPath !== checked)) {
    throw new Error('The project memory folder must not be a link.');
  }
  return path;
}

async function declaredMemory($, ctx) {
  const claims = await readJson($, memoryIndex(ctx), {});
  return Object.keys(claims).find(path => claims[path] === ctx.projectId) ?? null;
}

async function claimMemory($, ctx, directory, allowMissing = false) {
  const path = await verifyMemoryPath($, ctx, directory, allowMissing);
  const claims = await readJson($, memoryIndex(ctx), {});
  if (Object.entries(claims).some(([other, project]) => project !== ctx.projectId && (within(other, path) || within(path, other)))) {
    throw new Error('That memory folder already belongs to another Arbiter project.');
  }
  const current = Object.keys(claims).find(key => claims[key] === ctx.projectId);
  if (current && current !== path) {
    if ((await getCatalog($, ctx, 'project')).rules.length) throw new Error('The project already has rules in a different memory folder.');
    delete claims[current];
  }
  if (current !== path) await saveJson($, ctx, memoryIndex(ctx), { ...claims, [path]: ctx.projectId });
  return path;
}

export function rememberRuleMemory($, ctx, directory) {
  return withRuleLock($, ctx, ctx => claimMemory($, ctx, directory));
}

// Where Claude keeps this session's own files, when that shows one folder.
async function sessionMemory($, ctx) {
  // An explicit host override might be shared by several projects.
  if ((await $.settings.read()).autoMemoryDirectory || ctx.root !== ctx.projectRoot ||
      !/^[A-Za-z0-9_-]+$/.test(ctx.sessionId)) return null;
  const projects = `${ctx.configRoot}/projects`;
  if (!await $.fs.exists(projects)) return null;
  const matches = [];
  for (const dir of (await $.fs.list(projects)).filter(entry => entry.kind === 'dir' && !entry.isLink &&
    entry.name && !entry.name.includes('/') && !['.','..'].includes(entry.name))) {
    const parent = `${projects}/${dir.name}`;
    if (await $.fs.exists(`${parent}/${ctx.sessionId}.jsonl`)) matches.push(`${parent}/memory`);
    if (matches.length > 1) return null;
  }
  return matches[0] ?? null;
}

// The person never picks this folder. Claude names a project's folder after its
// path; two paths can share that name, so the last choice adds the project's id.
async function resolveMemory($, ctx) {
  const confirmed = await declaredMemory($, ctx);
  if (confirmed) return verifyMemoryPath($, ctx, confirmed, true);
  const name = ctx.projectRoot.replace(/[^A-Za-z0-9]/g, '-');
  const folder = value => `${ctx.configRoot}/projects/${value}/memory`;
  const choices = [await sessionMemory($, ctx), name.length <= 200 ? folder(name) : null].filter(Boolean);
  for (const path of new Set(choices)) {
    try { return await claimMemory($, ctx, path, true); }
    catch { /* Another project or a link holds it: use the next choice. */ }
  }
  return claimMemory($, ctx, folder(`${name.slice(0, 200)}-${ctx.projectId.slice(0, 12)}`), true);
}

export async function ruleLocations($, ctx) {
  const memory = await declaredMemory($, ctx);
  return { memory, repo: repoFile(ctx) !== globalFile(ctx) && await $.fs.exists(repoFile(ctx)), global: globalFile(ctx) };
}

// Code in a rule, such as Promise<void> or @types/node, stands in backticks: there it is no tag, and Claude
// imports no file for the @. Backticks that do not pair up are left out.
function quoteCode(value) {
  const parts = ((value.match(/`/g) ?? []).length % 2 || /``/.test(value) ? value.replaceAll('`', '') : value).split('`');
  return parts.map((part, index) => index % 2 ? '`' + part + '`' : part.replace(CODE, '`$&`')).join('');
}
// A call that follows stays with its name, empty or with arguments: @Injectable(), @Get(":id").
const CALL = String.raw`(?:\((?:[^()\x60]|\((?:[^()\x60]|\([^()\x60]*\))*\))*\))?`;
const CODE = new RegExp(String.raw`[\w.$]+<(?:[^<>\x60]|<(?:[^<>\x60]|<[^<>\x60]*>)*>)*>[\w[\]?]*${CALL}|(?<=^|[\s("'])(?!\()[^\s"'\x60]*(?:@|<\S)[^\s"'\x60]*?${CALL}(?=[.,;:)]*(?:[\s"']|$))`, 'g');
// The word after an option of a secret's name reads as its value. These words are no one's password,
// so the option before them is named, not given: it stands in backticks.
const NAMING = new Set('on in as to the a an or and of for with from is are when at by if it this that option flag argument but because instead unless'.split(' '));
// After one of these the secret itself may follow, unless a word of the sentence does.
const GIVING = new Set('as to of with from is are'.split(' ')), PLAIN = new Set([...NAMING, 'not', 'never', 'only', 'avoid', 'required', 'optional']);
// Letters with a digit, or a sign no sentence has, as in hunter2 and a&b.
const LIKE_SECRET = /\p{L}\S*\d|\d\S*\p{L}|[&$#%^*!?=+@~|\\]/u;
const names = rest => {
  const words = rest.slice(0, 200).trim().split(/\s+/, 5), ends = words.map(word => /[.,;)]$/.test(word)), bare = words.map(word => word.replace(/[.,;:)]+$/, ''));
  return NAMING.has(bare[0]) && !words.slice(1).some(word => LIKE_SECRET.test(word)) &&
    (words.length === 1 || ends[0] || !words[0].endsWith(':') && (!GIVING.has(bare[0]) || PLAIN.has(bare[1])));
};
const namedOptions = value => value.split('`').map((part, index) => index % 2 ? part :
  part.replace(/(?<![\w-])--[\w-]+(?=\s)/g, (option, at) => names(part.slice(at + option.length, at + option.length + 201)) && redact(option + ' on') !== option + ' on' ? '`' + option + '`' : option)).join('`');
// The text a rule gets in a file, or '' when it cannot stand there.
export function safeRuleText(given, scope) {
  if (typeof given !== 'string' || given.trim() !== given) return '';
  const value = namedOptions(quoteCode(given));
  if (value.length < 12 || size(value) > 320 || /[\x00-\x1f\x7f\u2028\u2029]|<!--|-->|<\/?(?:system|antml|function|assistant|human|user)\b/i.test(value) || redact(value) !== value ||
      /^[#>*!]|\]\(|\[REDACTED/i.test(value)) return '';
  // Global guidance must be generic. The reviewer still sees and approves the text.
  if (scope === 'global' && /[/\\]|\b(?:https?|localhost)\b|\b[A-Fa-f0-9]{12,}\b|\w+\.(?:js|ts|php|md|json|yml|yaml)\b/i.test(value)) return '';
  return value;
}

const sameText = (a, b) => a.trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ') === b.trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ');
// A line Arbiter adds carries its rule's key, so the same words written by hand are never mistaken
// for it, wherever they stand: a file can be renamed and another take its name. Up to version 1.7.14
// only the lines added without a press did. Agents are not sent the marker.
const plainLine = rule => '- ' + rule.text;
const ruleLine = rule => plainLine(rule) + (rule.marked ? ` <!-- arbiter:${rule.id} -->` : '');
// A run of markers is read only from where it starts, so a long line takes time by its length.
const RUN = String.raw`(?<!<!-- arbiter:[a-z0-9-]+ -->)(?: <!-- arbiter:[a-z0-9-]+ -->)+`;
const MARKER = new RegExp(RUN + String.raw`(?=\r?$)`, 'gm'), LAST_RUN = new RegExp(RUN + '$');
// A line that carries the same marker twice or more is read as carrying it once.
const oneMarker = line => {
  const text = line.trimEnd();
  return text.replace(LAST_RUN, run => run.match(/ <!-- arbiter:[a-z0-9-]+ -->/g).filter((marker, at, all) => marker !== all[at - 1]).join('')) + line.slice(text.length);
};
export const withoutMarker = text => text.replace(MARKER, '');
const carriesMarker = line => withoutMarker(line) !== line;
// The lines that stand for a rule. The person approved the words of one that was not added
// automatically, so these count without the marker too.
const linesOf = rule => rule.marked && !rule.auto ? [ruleLine(rule), plainLine(rule)] : [ruleLine(rule)];
const standsIn = (rule, lines) => linesOf(rule).some(line => lines.has(line));
const fullDocument = rules => HEADING + '\n\n' + rules.map(ruleLine).join('\n') + '\n';
const INDEX_LINE = '- [Agent Arbiter project rules](ARBITER.md)';
const linkText = 'Read and follow the [Agent Arbiter rules]';
// The line that has a rule file read carries a marker too: a file can be renamed and another take its
// name, so only the line itself shows that Arbiter wrote it. Versions up to 1.7.14 wrote it without.
const REFERENCE_MARK = ' <!-- arbiter:import -->';
const isMarked = line => typeof line === 'string' && line.endsWith(REFERENCE_MARK);
const bareLine = line => line.trimEnd().endsWith(REFERENCE_MARK) ? line.trimEnd().slice(0, -REFERENCE_MARK.length) : line;
// The lines of these forms in the text that carry the marker, as they stand there.
const markedIn = (text, forms) => {
  const marked = new Set(forms.map(form => form + REFERENCE_MARK));
  return [...new Set(markdownLines(text).map(line => line.trimEnd()).filter(line => marked.has(line.trim())))];
};
const importForms = ctx => ['@ARBITER.md', '@' + globalFile(ctx)];
const hasGlobalImport = (text, ctx) => markdownLines(text).map(bareLine).some(line =>
  /^\s*@(?:\.\/)?ARBITER\.md\s*$/.test(line) || line.trim() === '@' + globalFile(ctx));

// A file Arbiter may write the global import in: CLAUDE.md, or what that links to.
const mayImport = (ctx, path) => /\.md$/i.test(path) && [ctx.home, ctx.configRoot].some(root => root && path.startsWith(root + '/')) &&
  !within(ctx.archiveRoot, path) && path !== globalFile(ctx);
async function globalEntry($, ctx) {
  const path = `${ctx.configRoot}/CLAUDE.md`;
  if (!await $.fs.exists(path)) return inspectFile($, path);
  const info = await $.fs.stat(path, { resolve: true });
  if (!info.isLink) return inspectFile($, path);
  const target = info.realPath;
  if (!target || info.kind !== 'file' || !mayImport(ctx, target)) throw new Error('Global CLAUDE.md must link to a regular file in your home folder.');
  const recheck = async () => {
    if ((await $.fs.stat(path, { resolve: true })).realPath !== target) throw new Error('Global CLAUDE.md symlink changed.');
  };
  return { ...await inspectFile($, target), recheck, linked: true };
}
const UNCLOSED_MARKDOWN='ARBITER_UNCLOSED_MARKDOWN';
function markdownLines(text, select = line => line, skipped = null) {
  const ordinary = [];
  let fence = '', comment = false;
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    const boundary = /^ {0,3}(```+|~~~+)(.*)$/.exec(line);
    if (fence) {
      if (boundary && boundary[1].startsWith(fence) && !boundary[2].trim()) fence = '';
      else if(line.trim())skipped?.(line);
    } else if (comment || /^ {0,3}<!--/.test(line)) comment = !line.includes('-->');
    else if (boundary) fence = boundary[1];
    else ordinary.push(select(oneMarker(line), index, line));
  }
  if (fence || comment) throw Object.assign(new Error('Close the unclosed Markdown block before adding rules.'),{code:UNCLOSED_MARKDOWN});
  return ordinary;
}
function appendLines(text, lines, heading = '') {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  if (!lines.length) return text;
  const existing = new Set(markdownLines(text));
  const missing = lines.filter(line => !existing.has(line));
  if (!missing.length) return text;
  const gap = !text ? '' : text.endsWith(eol + eol) ? '' : text.endsWith(eol) ? eol : eol + eol;
  return text + gap + (!text && heading ? heading + eol + eol : '') + missing.join(eol) + eol;
}
// What Arbiter wrote around its lines, kept in the catalog so that a purge can take that back too: a
// file it made itself or that was still empty, and the empty line it put before one of its lines.
// Where nothing is noted, as for files from before version 1.7.13, the file and the empty line stay.
// after: the digest of all that stood before that empty line, so that one the person wrote is not taken for it.
async function traced(traces, updates, lines) {
  for (const { path, exists, text, next } of updates.filter(Boolean)) {
    // Without a line of Arbiter's in it, this may be another file than the one Arbiter made.
    if (!exists || text.trim() !== HEADING && !lines.some(line => text.includes(line))) traces = traces.filter(trace => trace.path !== path);
    if (!text) traces = [...traces, { path, created: !exists }];
    else {
      const added = next.startsWith(text) ? next.slice(text.length) : next, [, gap, line] = /^((?:\r?\n)*)(.*)/.exec(added);
      // What was noted about a line that is written again holds for its earlier place only.
      const again = new Set(added.split(/\r?\n/));
      traces = traces.filter(trace => trace.path !== path || !again.has(trace.line));
      if (gap && added !== next) traces = [...traces, { path, line, gap, after: await digest(text) }];
    }
  }
  return traces;
}
const tracesOf = (catalog, path) => (Array.isArray(catalog.traces) ? catalog.traces : []).filter(trace => trace && (!path || trace.path === path));
// Who wrote the line that has a rule file read, by the file it is really in, whatever links to it: the
// line Arbiter wrote, or false for the person's, so that a purge takes back the first only. A line with
// Arbiter's marker (ours) is Arbiter's. Another one that already stands, in a file with no note, is the
// person's. Nothing is noted where that cannot be told: in a catalog saved by version 1.7.13 or
// earlier, in a file its traces name, and where a file noted before without a marker is gone, so that
// this one may be it under another name.
function references(catalog, path, line, { stands, ours, unknown = false }) {
  const noted = catalog.references?.[path];
  // Beside a marked line, a session of version 1.7.14 has written its own and noted that: both are to go.
  if (ours.length && typeof noted === 'string' && (!isMarked(noted) || ours.includes(noted))) return catalog.references;
  const owner = ours[0] ?? (!stands ? line : noted ?? (!catalog.references || unknown || tracesOf(catalog, path).length ? undefined : false));
  return owner === undefined ? catalog.references : { ...catalog.references, [path]: owner };
}
// Marked lines that are not in the file they were written in any more, once that name has another
// note: the person deleted the line, or moved the file. The line itself is kept, as it moves with the text.
const movedOf = catalog => (Array.isArray(catalog.moved) ? catalog.moved : []).filter(item => typeof item?.path === 'string' && isMarked(item.line));
// The marked line that was written in this file: the one noted, or the one traced where a session of
// version 1.7.14 has put its own line in the note since.
const markFor = (catalog, path) => [catalog.references?.[path], ...tracesOf(catalog, path).map(trace => trace.line)].find(isMarked);
// Files that a line is being written in, or taken out of: after a crash it may be there or not.
const placingOf = catalog => (Array.isArray(catalog.placing) ? catalog.placing : []).filter(path => typeof path === 'string');
// What is noted once lines were found in this file: a marked line that came there with its text is not
// looked for any more in the file that has it no more.
async function followed($, catalog, notes, { path, ours, written }) {
  const noted = catalog.references?.[path], next = { ...notes, moved: movedOf(catalog) };
  if (isMarked(noted) && !ours.includes(noted) && (written || next.references[path] !== noted) && !placingOf(catalog).includes(path)) next.moved.push({ path, line: noted });
  for (const line of ours.filter(line => line !== noted)) {
    const at = next.moved.findIndex(item => item.line === line);
    if (at >= 0) { next.moved.splice(at, 1); continue; }
    for (const [from, other] of Object.entries(catalog.references ?? {})) {
      if (from === path || other !== line) continue;
      // A name that links to this file now has no text of its own; one that cannot be read may have it.
      const has = async () => !(await $.fs.exists(from) && (await $.fs.stat(from, { resolve: true })).realPath === path) &&
        markedIn((await inspectFile($, from)).text, [bareLine(line)]).length > 0;
      if (await has().catch(() => true)) continue;
      next.references = { ...next.references, [from]: false };
      break;
    }
  }
  if (!next.moved.length && !catalog.moved) delete next.moved;
  return next;
}
// Whether a file noted for an import without a marker is not there any more. Under the name of
// CLAUDE.md that is also so once that is a link: the plain file is gone, or the note is from version
// 1.7.14, which did not say what the link led to.
async function lostImport($, ctx, catalog, entry) {
  const claude = `${ctx.configRoot}/CLAUDE.md`;
  for (const [path, line] of Object.entries(catalog.references ?? {})) {
    if (typeof line === 'string' && !isMarked(line) && (path === claude ? entry.path !== claude : !await $.fs.exists(path))) return true;
  }
  return false;
}
// Version 1.7.14 noted an import under the name of CLAUDE.md also when that was a link, so such a note,
// the only one with the full path under that name, does not tell the file.
const unplaced = (catalog, ctx) => catalog.references?.[`${ctx.configRoot}/CLAUDE.md`] === '@' + globalFile(ctx);
// The catalog goes on saying so once something else is noted under that name.
const stillUnplaced = (catalog, references, ctx) =>
  unplaced(catalog, ctx) && !unplaced({ references }, ctx) && { unplaced: true };
function publishDocument(text, current, retained, additions) {
  if (!text) return fullDocument(additions);
  // Without a rule in it the document is not one Arbiter wrote: the person added an empty line.
  // Nor may writing it anew drop a line the person wrote.
  const written = new Set([...retained, ...additions].map(plainLine));
  const kept = current.every(rule => !theirs(rule) || written.has(plainLine(rule)));
  if ([kept ? current : [], retained].some(rules => rules.length && text === fullDocument(rules))) return fullDocument([...retained, ...additions]);
  const standing = new Set(markdownLines(text));
  return appendLines(text, additions.filter(rule => !standsIn(rule, standing)).map(ruleLine), HEADING);
}
// Rules whose lines went with their file: a save found none of the marked lines, so another file has
// the name now. at: when that was seen. Where only some are gone, the person took those out.
const bearsMark = (rule, lines) => lines.some(line => line.trimEnd().endsWith(` <!-- arbiter:${rule.id} -->`));
const withMark = catalog => catalog.rules.filter(rule => rule.marked && !rule.standing && !rule.leaving);
const strayedOf = catalog => (Array.isArray(catalog.strayed) ? catalog.strayed : []).filter(item => typeof item?.line === 'string');
// One that stands again under the old name came back with its file, unless it was approved anew.
const cameBack = (catalog, lines) => ({ line, at }) => lines.includes(line) && !catalog.rules.some(rule => ruleLine(rule) === line && rule.activeAt >= at);
function strayedAt(catalog, text, at) {
  const lines = markdownLines(text).map(line => line.trimEnd()), rules = withMark(catalog);
  const strayed = strayedOf(catalog).filter(item => !cameBack(catalog, lines)(item));
  if (rules.some(rule => bearsMark(rule, lines))) return strayed;
  return [...strayed, ...rules.map(ruleLine).filter(line => !strayed.some(item => item.line === line)).map(line => ({ line, at }))];
}

// What a person wrote and a rule then used: a purge leaves it, and no rewrite drops it.
const theirs = rule => rule.standing || rule.auto && !rule.marked;
// The lines a publication that has not finished was writing. They are Arbiter's wherever they stand.
const writingOf = catalog => Array.isArray(catalog.writing) ? catalog.writing : [];

// Preflight each file before committing a batch intent. Keep the catalog last
// so an interrupted write can resume without duplicate lines.
async function prepareScope($, ctx, scope, additions, catalog) {
  if (!additions.length) return null;
  const date = Date.now();
  const retained = catalog.rules.filter(rule => !additions.some(item => item.id === rule.id || sameText(item.text, rule.text)));
  const publish = text => publishDocument(text, catalog.rules, retained, additions);
  let updates, noted, reached, strayed;
  // A rule whose line already stands uses the person's words, unless Arbiter wrote them for this rule
  // before. It is noted on the rule, and a purge leaves that line. Such a rule stays unmarked.
  function owned(text) {
    const started = new Set(writingOf(catalog)), all = new Set(markdownLines(text));
    additions = additions.map(rule => {
      const line = plainLine(rule), stands = all.has(line) && !started.has(line);
      if (!(rule.auto ? stands : all.has(line))) return { ...rule, marked: true };
      if (rule.auto) return rule;
      const before = catalog.rules.find(item => !item.marked && plainLine(item) === line);
      return stands && (!before || before.standing || before.auto) ? { ...rule, standing: true } : rule;
    });
  }
  if (scope === 'global') {
    const file = await inspectFile($, globalFile(ctx));
    const entry = await globalEntry($, ctx);
    owned(file.text);
    strayed = strayedAt(catalog, file.text, date);
    const text = publish(file.text);
    if (size(withoutMarker(text)) > CONTEXT_LIMIT) throw new Error('Global ARBITER.md exceeds the context budget.');
    const reference = hasGlobalImport(entry.text, ctx), ours = markedIn(entry.text, importForms(ctx)).map(line => line.trim());
    const link = (entry.linked ? '@' + globalFile(ctx) : '@ARBITER.md') + REFERENCE_MARK;
    noted = references(catalog, entry.path, link, { stands: reference, ours, unknown: await lostImport($, ctx, catalog, entry) });
    reached = { path: entry.path, ours, written: !reference };
    updates = [prepare(file, text), reference ? null : prepare(entry, appendLines(entry.text, [link]))];
  } else {
    const memory = await resolveMemory($, ctx);
    const file = await inspectFile($, `${memory}/${RULE_FILE}`);
    owned(file.text);
    strayed = strayedAt(catalog, file.text, date);
    const entry = await inspectFile($, `${memory}/MEMORY.md`);
    const local = prepare(file, publish(file.text));
    const stands = markdownLines(entry.text).some(line => bareLine(line) === INDEX_LINE), ours = markedIn(entry.text, [INDEX_LINE]).map(line => line.trim());
    const index = stands ? prepare(entry, entry.text) : prepare(entry, appendLines(entry.text, [INDEX_LINE + REFERENCE_MARK]));
    noted = references(catalog, entry.path, INDEX_LINE + REFERENCE_MARK, { stands, ours });
    reached = { path: entry.path, ours, written: !stands };
    updates = [local, index];
    // Only manual approval can update the repository, even if a copy appears during preparation.
    if (additions.every(rule => !rule.auto)) {
      const repo = await inspectRepo($, ctx);
      if (repo.exists) updates.push(prepare(repo, publish(repo.text)));
    }
  }
  const removed = (catalog.removed ?? []).filter(entry => !additions.some(rule => rule.id === entry.id));
  // Saved before the files are written: a publication that stops halfway is then not mistaken for
  // the person's own lines when it is saved again, and a purge can take it back.
  const lines = additions.filter(rule => !theirs(rule)).map(ruleLine);
  const notes = noted && await followed($, catalog, { references: noted, ...stillUnplaced(catalog, noted, ctx), ...((strayed.length || catalog.strayed) && { strayed }) }, reached);
  const elsewhere = placingOf(catalog).filter(path => path !== reached.path), placing = reached.written ? [...elsewhere, reached.path] : elsewhere;
  const begun = { ...catalog, ...((placing.length || catalog.placing) && { placing }), writing: [...new Set([...writingOf(catalog), ...lines])], ...notes };
  const { writing: _, placing: __, ...settled } = catalog, others = writingOf(catalog).filter(line => !lines.includes(line));
  return { updates, begun, found: { path: reached.path, lines: reached.ours }, value: { ...settled, ...(elsewhere.length && { placing: elsewhere }), ...(others.length && { writing: others }), rules: [...retained, ...additions.map(rule => ({ ...rule, activeAt: date }))],
    // The repository's copy is the person's own.
    ...(catalog.removed && { removed }), ...notes, traces: await traced(tracesOf(catalog), updates.slice(0, 2), catalog.rules.map(ruleLine)) } };
}

export async function publishRuleSelections($, ctx, items, beforeWrite) {
  const catalogs = await ruleCatalogs($, ctx);
  const active = await activeRuleCatalogs($, ctx, catalogs);
  const next = { global: [], project: [] };
  for (const item of items) {
    const known = [...active.global.rules, ...active.project.rules, ...next.global, ...next.project];
    if (known.some(rule => (rule.id === item.id || sameText(rule.text, item.text)) &&
        !(item.upgrade && item.scope === 'global' && rule.id === item.id && rule.scope === 'project'))) continue;
    const text = safeRuleText(item.text, item.scope);
    if (!text || !['global', 'project'].includes(item.scope)) throw new Error('Review the rule text for the selected scope.');
    next[item.scope].push({ id: item.id, scope: item.scope, text, role: item.role,
      revision: (await digest(canonical([item.scope, text]))).slice(0, 16), ...(item.auto && { auto: true, ...(item.knownLost && { knownLost: item.knownLost }) }) });
  }
  const scopes = ['project','global'];
  const prepared = [];
  for (const scope of scopes) prepared.push(await prepareScope($,ctx,scope,next[scope],catalogs[scope]));
  if (await beforeWrite() === false) return 0;
  for (const [index, changes] of prepared.entries()) {
    if (!changes) continue;
    const path = scopePath(ctx,scopes[index]);
    try {
      if (changes.updates.some(Boolean)) await saveJson($,ctx,path,changes.begun);
      for (const update of changes.updates) await writeFile($,update);
      await saveJson($,ctx,path,changes.value);
    } catch (failed) {
      let error = failed;
      const standing = new Set(); // The lines of this publication that may be left.
      const asked = { ms: 0 };
      // Without its catalog entry nobody manages a line: take it out where the file is still as written.
      for (const update of changes.updates.filter(Boolean).reverse()) {
        let done = false;
        for (let left = 3; left && !done; left -= 1) {
          try {
            const file = await inspectFile($,update.path);
            if (file.text === update.next) await (update.exists ? writeFile($,prepare(file,update.text)) : removeFile($,file,asked));
            done = file.text === update.next || (update.exists ? file.text === update.text : !file.exists);
            if (!done) break; // Saved by the person since: it stays.
          } catch (failure) { // The failure to report is the first one, with where contents went aside.
            if (failure.aside) error = new Error(`${error.message} ${failure.message}`);
          }
        }
        if (done || update === changes.updates[2]) continue; // The repository's copy is the person's own.
        const before = new Set(update.text.split(/\r?\n/)), added = update.next.split(/\r?\n/).filter(line => line && !before.has(line));
        let found = added;
        try { const now = new Set((await inspectFile($,update.path)).text.split(/\r?\n/)); found = added.filter(line => now.has(line)); }
        catch { /* Unread: all of them may be there. */ }
        for (const line of found) standing.add(line);
      }
      // Of what was begun, the catalog keeps the notes on lines that may be left, and on the person's.
      const catalog = catalogs[scopes[index]], earlier = new Set(writingOf(catalog));
      const writing = writingOf(changes.begun).filter(line => earlier.has(line) || standing.has(line));
      const references = { ...catalog.references, ...Object.fromEntries(Object.entries(changes.begun.references ?? {})
        .filter(([at, line]) => line === false || standing.has(line) || at === changes.found.path && changes.found.lines.includes(line))) };
      try { await saveJson($,ctx,path,{ ...catalog, ...(changes.begun.moved && { moved: changes.begun.moved }), ...(writing.length && { writing }), ...(Object.keys(references).length && { references }), ...stillUnplaced(catalog, references, ctx) }); }
      catch { /* Keep the first failure. */ }
      throw error;
    }
  }
  return next.global.length + next.project.length;
}

export async function exportRulesPreview($, ctx) {
  const [catalog, memory] = await Promise.all([getCatalog($, ctx, 'project'), declaredMemory($, ctx)]);
  if (!memory || !catalog.rules.length) throw new Error('Save a project rule before exporting.');
  const [source, repo, entry] = await Promise.all([inspectFile($, `${memory}/${RULE_FILE}`),
    inspectRepo($, ctx), projectInstructionFile($, ctx)]);
  if (repo.path === globalFile(ctx)) throw new Error('This folder holds the Global rules. Export from a project folder.');
  if (!source.exists || !source.text.trim()) throw new Error('The project memory rule file is empty.');
  return { source, repo, entry: entry.target, instruction: await inspectFile($, entry.target) };
}

export function exportProjectRules($, ctx, preview) {
  return withRuleLock($, ctx, async ctx => {
    const current = await exportRulesPreview($, ctx), { source, repo, entry, instruction } = current;
    if (preview.source.path !== source.path || preview.source.text !== source.text || entry !== preview.entry ||
        repo.text !== preview.repo.text || repo.exists !== preview.repo.exists || instruction.text !== preview.instruction.text ||
        instruction.exists !== preview.instruction.exists) throw new Error('A file changed after preview. Open a new preview.');
    if (repo.exists && repo.text !== source.text) throw new Error('The repository ARBITER.md was edited. Its contents take priority.');
    const root = ctx.projectRoot.replace(/\/+$/, '');
    if (entry === repo.path) throw new Error('The instruction file must be separate from ARBITER.md.');
    const relative = '../'.repeat(entry.slice(root.length + 1).split('/').length - 1) || './';
    const notes = prepare(instruction, appendLines(instruction.text, [`${linkText}(${relative}${RULE_FILE}) when working in this project.`]));
    const checkEntry = async () => {
      if ((await projectInstructionFile($, ctx)).target !== entry) throw new Error('The project instruction file changed.');
    };
    await writeFile($, prepare(repo, source.text), checkEntry);
    try { await writeFile($, notes, checkEntry); }
    catch (error) { throw new Error(`ARBITER.md was copied. Its reference needs attention. ${error.message}`); }
    const catalog = await getCatalog($, ctx, 'project');
    if (!catalog.exported) await saveJson($, ctx, scopePath(ctx, 'project'), { ...catalog, exported: true });
  });
}

const isEmpty = line => /^\r?\n$/.test(line);
// Whether the line at this index stands where the trace says that Arbiter wrote it.
async function standsAt(lines, at, trace) {
  if (at < 2 || !isEmpty(lines[at - 1])) return false;
  const before = lines.slice(0, at - 1).join(''), open = String(trace.gap).split('\n').length > 2;
  return await digest(open ? before.replace(/\r?\n$/, '') : before) === trace.after;
}
// traces: the empty lines Arbiter put in this file. One goes with the line it stands before, unless
// it now keeps two texts of the person apart, or anything before it was changed since: the person may
// have written the line breaks there, and they stay.
// Every copy of a line with a marker goes. Another line Arbiter writes once: where it
// stands several times, the copy its trace points at goes, else the last one. An indented copy is the
// person's.
async function withoutLines(text, remove, traces = []) {
  const lines = text.split(/(?<=\n)/), places = new Map(), traced = new Map();
  markdownLines(text, (line, index) => { const key = line.trimEnd(); if (remove.has(key)) places.set(key, [...places.get(key) ?? [], index]); });
  for (const [line, found] of places) {
    let chosen = found.at(-1);
    for (const trace of traces.filter(trace => trace.line === line)) for (const at of found)
      if (await standsAt(lines, at, trace)) { chosen = at; traced.set(trace, at); }
    places.set(line, carriesMarker(line) ? found : [chosen]);
  }
  const removed = new Set([...places.values()].flat());
  let unfinished = false;
  for (const trace of traces.toReversed()) { // From the end, where the last one was added.
    const at = traced.get(trace), next = lines.findIndex((_, index) => index > at && !removed.has(index));
    if (at === undefined || !removed.has(at) || next >= 0 && !isEmpty(lines[next])) continue;
    // The person's last line had no line break before Arbiter added its own.
    const open = String(trace.gap).split('\n').length > 2;
    removed.add(at - 1);
    unfinished ||= open && next < 0 && !removed.has(at - 2);
  }
  const kept = lines.filter((_, index) => !removed.has(index)).join('');
  return unfinished ? kept.replace(/\r?\n$/, '') : kept;
}

// Take back a rule that was saved automatically. Only the marked line goes. Without a marker,
// or with several copies of the marked line, nothing shows which text is Arbiter's: all of it
// stays, unapproved. The catalog remembers the rule, so only the person can approve it again.
export function removeAutoRule($, ctx, id) {
  return withRuleLock($, ctx, async ctx => {
    const catalog = await getCatalog($, ctx, 'project'), rule = catalog.rules.find(item => item.id === id && item.auto);
    if (!rule) return false;
    const files = [await inspectRepo($, ctx), ...await memoryRuleFile($, ctx)];
    await takeBackRule($, ctx, catalog, rule, files, true);
    return true;
  });
}

// Take back automatic rules without a press, under the rule lock. Nobody turned these down, so
// they may be saved again, except one the person had already edited out of its file. Only a
// press edits the repository: a copy exported there stays, as text nobody approved, which no
// agent receives. A line the person accepted stays as well.
export async function dropAutoRules($, ctx, ids) {
  const live = new Set((await activeRuleCatalogs($, ctx)).project.rules.map(rule => rule.id));
  let catalog = await getCatalog($, ctx, 'project');
  const leaves = rule => rule.auto && ids.includes(rule.id);
  // Written before the file is: when this stops halfway, the next attempt finds the line gone
  // and has to know that Arbiter took it out, not the person.
  if (catalog.rules.some(rule => leaves(rule) && live.has(rule.id) && !rule.leaving)) {
    catalog = { ...catalog, rules: catalog.rules.map(rule => leaves(rule) && live.has(rule.id) ? { ...rule, leaving: true } : rule) };
    await saveJson($, ctx, scopePath(ctx, 'project'), catalog);
  }
  for (const rule of catalog.rules.filter(leaves)) {
    const accepted = (catalog.accepted ?? []).includes(await digest(ruleLine(rule)));
    catalog = await takeBackRule($, ctx, catalog, rule, accepted ? [] : await memoryRuleFile($, ctx), !rule.leaving);
  }
}

async function memoryRuleFile($, ctx) {
  const memory = await declaredMemory($, ctx);
  return memory ? [await inspectFile($, `${await verifyMemoryPath($, ctx, memory, true)}/${RULE_FILE}`)] : [];
}

async function takeBackRule($, ctx, catalog, rule, files, declined) {
  const updates = [];
  if (rule.marked) for (const file of files.filter(file => file.exists)) {
    const copies = markdownLines(file.text, (line, index) => line === ruleLine(rule) ? index : -1).filter(index => index >= 0);
    if (copies.length === 1) updates.push(prepare(file, file.text.split(/(?<=\n)/).toSpliced(copies[0], 1).join('')));
  }
  for (const update of updates) await writeFile($, update);
  const next = { ...catalog, rules: catalog.rules.filter(item => item !== rule),
    ...(declined && { removed: [...(catalog.removed ?? []).filter(item => item.id !== rule.id), { id: rule.id, at: Date.now(), scope: rule.scope, text: rule.text, role: rule.role }] }) };
  await saveJson($, ctx, scopePath(ctx, 'project'), next);
  return next;
}

// Whether Arbiter may still have lines in a file. A reference it wrote can outlive the rules and the
// traces, so it alone is reason to look.
const leftSomething = (catalog, path) => Boolean(catalog.rules.length || writingOf(catalog).length || tracesOf(catalog, path).length || movedOf(catalog).length || Object.values(catalog.references ?? {}).some(Boolean));

// A purge finds the rule files through the index. Where that cannot say where a project's lines are,
// nothing may be deleted: they would stay with no catalog to tell them from the person's.
export async function checkRuleIndex($, ctx, projectIds) {
  let claims = null;
  try { claims = await readJson($, memoryIndex(ctx), {}); } catch { /* Damaged. */ }
  if (!claims || typeof claims !== 'object' || Array.isArray(claims)) throw new Error(t('cmd.purgeIndex', { path: memoryIndex(ctx) }));
  const placed = new Set(Object.values(claims));
  for (const projectId of projectIds) {
    if (placed.has(projectId)) continue;
    const path = scopePath({ ...ctx, projectId }, 'project');
    let had = true; // A catalog that cannot be read may hold rules.
    try { had = leftSomething(await readJson($, path, emptyCatalog())); } catch { /* As said. */ }
    if (had) throw new Error(t('cmd.purgeNoFolder', { index: memoryIndex(ctx), path }));
  }
}

// The user's exported repo copy is independent. Only remove exact managed
// guidance from memory and the Global file, preserving handwritten text. Call it under the rule
// lock and delete the catalogs under the same one: a rule saved in between would leave a line
// nobody manages.
export async function purgeManagedRuleFiles($, ctx, all) {
  const failed = [], unsure = [], moved = [], unsureRules = [], movedRules = [], asides = [], asked = { ms: 0 };
  const there = path => $.fs.exists(path).catch(() => true);
  // The catalog is deleted after this, so what failed is read and tried again before it is left.
  async function attempt(path, work) {
    for (let left = 3; left; left -= 1) {
      try { return await work(); }
      catch (error) {
        if (error?.aside) asides.push(error.aside);
        if (left === 1) failed.push(path);
      }
    }
    return null;
  }
  // Notes what was taken back: the catalog stays when a later step fails, and a second purge must
  // not take the person's copy for Arbiter's. Saved even when the lock was taken over meanwhile, but
  // not over what another session wrote or deleted since it was read.
  async function note(projectId, scope, change) {
    try {
      const path = scopePath({ ...ctx, projectId }, scope), read = await inspectFile($, path);
      const held = async () => { if ((await inspectFile($, path)).text !== read.text) throw new Error('The catalog changed.'); };
      if (read.exists) await saveJson($, { held }, path, change(JSON.parse(read.text)));
    } catch { /* The catalog is about to be deleted anyway. */ }
  }
  const unreferenced = path => catalog => {
    const references = { ...catalog.references, [path]: false };
    return { ...catalog, references, ...(catalog.placing && { placing: placingOf(catalog).filter(other => other !== path) }), ...stillUnplaced(catalog, references, ctx) };
  };
  // Marked lines found under another name are not missed any more: one of the same words for each.
  async function settle(found, lost, projectId, scope) {
    for (const line of found.splice(0)) {
      const at = lost.findIndex(item => item.line === line);
      if (at < 0) continue;
      const [{ path }] = lost.splice(at, 1);
      await note(projectId, scope, now => {
        const moved = movedOf(now), index = moved.findIndex(item => item.path === path && item.line === line);
        return index < 0 ? unreferenced(path)(now) : { ...now, moved: moved.filter((_, other) => other !== index) };
      });
    }
  }
  const claims = await attempt(memoryIndex(ctx), async () => {
    const index = await readJson($, memoryIndex(ctx), {});
    if (!index || typeof index !== 'object' || Array.isArray(index)) throw new Error('Invalid rule memory index.');
    return index;
  });
  // How often each line stood when its file was first read: a later try takes no second copy.
  const counted = new Map(), firstRead = new Map();
  // Takes the lines and what stood around them out of a file; a file Arbiter made goes when nothing else is left.
  async function takeOut(file, lines, catalog) {
    const found = markdownLines(file.text).map(line => line.trimEnd()), count = line => found.filter(item => item === line).length;
    const had = counted.get(file.path) ?? new Map();
    counted.set(file.path, had);
    for (const line of lines) if (!had.has(line)) had.set(line, count(line)); // A rule saved since counts from now.
    const left = lines.filter(line => count(line) && (carriesMarker(line) || count(line) >= had.get(line)));
    // What was noted about the place of a line holds under whatever name its file has now.
    const traces = tracesOf(catalog, file.path), next = await withoutLines(file.text, new Set(left), tracesOf(catalog).filter(trace => typeof trace.line === 'string'));
    // Arbiter's heading and the empty line below it, still where it put them.
    const head = fullDocument([]).slice(0, -1), bare = !next || next === head && file.text.startsWith(head), begun = traces.find(trace => typeof trace.created === 'boolean');
    if (file.exists && bare && begun?.created) await removeFile($, file, asked);
    else if (file.exists) await writeFile($, prepare(file, bare && begun ? '' : next));
    return next;
  }
  // Legacy lines need Arbiter's heading or a trace that places the line itself.
  // The trace for a neighboring line cannot establish who wrote this one.
  async function proven(file, catalog) {
    const lines = file.text.split(/(?<=\n)/), found = new Set();
    if (markdownLines(file.text).some(line => line.trimEnd() === HEADING)) return () => true;
    for (const trace of tracesOf(catalog, file.path)) for (let at = 0; at < lines.length; at += 1) {
      if (typeof trace.line !== 'string' || lines[at].trimEnd() !== trace.line || !await standsAt(lines, at, trace)) continue;
      found.add(trace.line);
    }
    return line => found.has(line);
  }
  // Returns the catalog when the file has no text of the person's, so that nothing needs its import.
  // earlier: a memory folder the project used before; the rules it has now were never written there.
  async function clean(filePath, projectId, global = false, earlier = false) {
    return attempt(filePath, async () => {
      const catalog = await getCatalog($, { ...ctx, projectId }, global ? 'global' : 'project');
      if (!leftSomething(catalog, global ? undefined : filePath)) return null;
      if (!global) {
        const directory = filePath.slice(0, -(RULE_FILE.length + 1));
        if (!await $.fs.exists(directory)) return null;
        await verifyMemoryPath($, ctx, directory);
      }
      // A line the person wrote stays. So do the words of a rule without its marker, unless the file
      // still shows that it is the one Arbiter wrote in.
      const managed = (earlier ? [] : catalog.rules).filter(rule => !theirs(rule)), file = await inspectFile($, filePath);
      // With its marker a line is Arbiter's, whatever the catalog says: a session of version 1.7.14 can have
      // saved the rule again without.
      const marked = (earlier ? [] : catalog.rules).map(rule => ruleLine({ ...rule, marked: true }));
      const written = [...new Set([...managed.map(ruleLine), ...marked, ...writingOf(catalog)])], standing = new Set(markdownLines(file.text).map(line => line.trimEnd()));
      const ours = await proven(file, catalog), bare = managed.filter(rule => !rule.marked || !standing.has(ruleLine(rule))).map(plainLine);
      const loose = [...new Set([...writingOf(catalog), ...bare])].filter(line => !carriesMarker(line) && standing.has(line));
      if (!firstRead.has(filePath)) firstRead.set(filePath, [...standing]);
      const lines = firstRead.get(filePath), taken = written.filter(line => carriesMarker(line) || ours(line)), left = loose.filter(line => !taken.includes(line));
      const next = await takeOut(file, taken, catalog);
      // None of the lines that carry a marker is there: the file was replaced, or the person took them out.
      const expected = earlier ? [] : withMark(catalog);
      const gone = expected.length > 0 && !expected.some(rule => bearsMark(rule, lines));
      if (gone || strayedOf(catalog).some(item => !cameBack(catalog, lines)(item))) movedRules.push(filePath);
      // A copy in a code block, a comment or a quote, or an indented one, is left as it is, and told.
      // So is a line that was edited and still carries the marker of a rule Arbiter knows.
      const known = [...catalog.rules, ...(catalog.removed ?? [])].some(rule => next.includes(`<!-- arbiter:${rule.id} -->`));
      if (left.length || !gone && known) unsureRules.push(filePath);
      // Only what this purge read is noted: another session may have saved a rule since.
      if (written.length) await note(projectId, global ? 'global' : 'project', now => ({ ...now,
        writing: writingOf(now).filter(line => !written.includes(line)),
        rules: now.rules.map(rule => written.includes(ruleLine(rule)) && !(gone && rule.marked) ? { ...rule, standing: true } : rule) }));
      return markdownLines(next).some(line => line.trim() && line.trim() !== HEADING) ? null : catalog;
    });
  }
  // The files a catalog shows Arbiter wrote a reference in: each one noted, and each one traced that
  // has no note. unknown: some note does not tell its file.
  function referenced(catalog, isEntry) {
    const notes = catalog.references ?? {}, claude = `${ctx.configRoot}/CLAUDE.md`, unknown = unplaced(catalog, ctx);
    const traced = tracesOf(catalog).map(trace => trace.path).filter(path => typeof path === 'string' && isEntry(path));
    const files = new Set([...Object.keys(notes).filter(path => isEntry(path) && typeof notes[path] === 'string' && !(unknown && path === claude)),
      ...traced.filter(path => notes[path] === undefined || unknown && path === claude)]);
    return { files, traced, unknown };
  }
  // Where the rule file could not be cleaned, or is gone with its folder, no line is looked for: what
  // the catalog knows to be elsewhere is told all the same.
  async function untold(catalog, files) {
    moved.push(...movedOf(catalog));
    for (const path of files) {
      const line = markFor(catalog, path);
      if (line && !await there(path)) moved.push({ path, line });
    }
  }
  const catalogOf = async (projectId, scope) => {
    for (let left = 3; left; left -= 1) try { return await getCatalog($, { ...ctx, projectId }, scope); } catch { /* Read again. */ }
    return emptyCatalog();
  };
  // The marked lines each file had when this purge first read it: a later try finds them gone.
  const had = new Map(), credited = new Set();
  // What Arbiter wrote in this file to have a rule file read: each line with the marker and, beside one, a
  // line without it that stands where a trace shows that version 1.7.14 wrote it. doubt: those that such
  // a trace speaks of, standing elsewhere.
  async function written(file, forms, catalog) {
    const marked = markedIn(file.text, forms), lines = file.text.split(/(?<=\n)/), bare = [];
    had.set(file.path, new Set([...had.get(file.path) ?? [], ...marked.map(line => line.trim())]));
    const doubt = [];
    if (marked.length) for (const form of forms) {
      const places = [], traces = tracesOf(catalog).filter(trace => trace.line === form);
      markdownLines(file.text, (text, index) => { if (text.trimEnd() === form) places.push(index); });
      let sure = false;
      for (const trace of traces) for (const at of places) sure ||= await standsAt(lines, at, trace);
      if (sure) bare.push(form);
      else if (places.length && traces.some(trace => trace.path === file.path)) doubt.push(form);
    }
    return { marked, bare, doubt };
  }
  // Takes a reference back from a file it was written in. One that is not there needs nothing: false.
  // A line written with a marker that is not in the file goes to lost: the person deleted it, or the
  // file has another name now and this is another one. Whatever stands there without it is the person's.
  // found: marked lines that were written under another name.
  async function unreference(path, line, forms, catalog, projectId, scope, { lost, found }) {
    const noted = catalog.references?.[path], mark = markFor(catalog, path), missed = mark && !placingOf(catalog).includes(path);
    return attempt(path, async () => {
      const info = await $.fs.exists(path) ? await $.fs.stat(path, { resolve: true }) : null;
      // A note is by the real file, so a link that has its name now leads to another one.
      const linked = Boolean(info) && (info.isLink || Boolean(info.realPath) && info.realPath !== path);
      if (!isMarked(noted) ? !info || path === `${ctx.configRoot}/CLAUDE.md` && info.isLink : !info || linked) {
        if (missed) lost.push({ path, line: mark });
        return isMarked(noted);
      }
      const file = await inspectFile($, path), { marked, bare, doubt } = await written(file, forms, catalog), seen = [...had.get(path)];
      const taken = [...marked, ...bare, ...(isMarked(noted) ? [] : [line])];
      if (taken.length) {
        if (scope === 'global' && !mayImport(ctx, path)) throw new Error(`Cannot change ${path}.`);
        if (isMarked(noted) && marked.length) await note(projectId, scope, now => ({ ...now, placing: [...new Set([...placingOf(now), path])] }));
        await takeOut(file, [...new Set(taken)], catalog);
        await note(projectId, scope, unreferenced(path));
      }
      if (doubt.some(form => !taken.includes(form))) unsure.push(path);
      // In a code block or a comment it has nothing read, and stays.
      if (mark && !seen.includes(mark) && file.text.includes(mark)) unsure.push(path);
      else if (missed && !seen.includes(mark)) lost.push({ path, line: mark });
      found.push(...seen.filter(other => other !== mark));
      return true;
    });
  }
  // The file that is read now, where it is not one of those. A marked line in it is Arbiter's, under
  // whatever name it was written, and then it is not missed. As for a line without a marker: a catalog
  // that says nothing of any file, saved by 1.7.13 or earlier, keeps to this one. Otherwise the line
  // stays, and the file is named where the one Arbiter wrote in cannot be told: a note without a file,
  // or a file that is gone or was only traced. Beside a note without a file, a session of 1.7.14 may
  // have written again where this one had noted the line as done, so that note does not settle it either.
  async function present(name, read, forms, catalog, { files, traced, unknown }, gone, projectId, scope, { lost, found }) {
    const silent = !catalog.references && !traced.length;
    const settled = !silent && !unknown && !gone && (!traced.length || Object.values(catalog.references ?? {}).some(Boolean));
    await attempt(name, async () => {
      const entry = await read().catch(error => { if (settled && !lost.length) return null; throw error; });
      if (!entry || files.has(entry.path)) return;
      const { marked, bare } = await written(entry, forms(entry), catalog), seen = [...had.get(entry.path)];
      let text = entry.text;
      if (marked.length) {
        // Once, however often this is tried: one line found answers for one that is missed.
        if (!credited.has(entry.path)) { credited.add(entry.path); found.push(...seen); await settle(found, lost, projectId, scope); }
        text = await takeOut(entry, [...marked, ...bare], catalog);
        await note(projectId, scope, unreferenced(entry.path));
      }
      if (settled || !unknown && !seen.length && catalog.references?.[entry.path] === false) return;
      const standing = new Set(markdownLines(text).map(line => line.trimEnd()));
      const line = forms(entry).find(form => standing.has(form));
      if (!silent || seen.length) { if (line) unsure.push(entry.path); return; }
      await takeOut(entry, [line ?? forms(entry)[0]], catalog);
      await note(projectId, scope, unreferenced(entry.path));
    });
  }
  const isIndex = path => path.endsWith('/MEMORY.md'), folderOf = index => index.slice(0, -'/MEMORY.md'.length);
  const projects = Object.entries(claims ?? {}).filter(([, projectId]) => (all || projectId === ctx.projectId) && /^[a-f0-9]{64}$/.test(projectId));
  // Folders a project used before, by its notes and traces. One that another project has now is left
  // to it, unless its data goes as well.
  const earlier = [], searches = new Map();
  for (const [directory, projectId] of projects) {
    const catalog = await catalogOf(projectId, 'project');
    for (const index of referenced(catalog, isIndex).files) {
      const folder = folderOf(index);
      if (folder !== directory && (all || !Object.entries(claims).some(([other, id]) => id !== projectId && (within(other, folder) || within(folder, other))))) {
        earlier.push({ index, projectId, gone: !isMarked(catalog.references?.[index]) && !await there(index) });
      }
    }
  }
  // Clears the rule file of one folder; its index is cleared when that leaves no text of the person's.
  async function folder(directory, projectId, former) {
    const file = `${directory}/${RULE_FILE}`, catalog = await clean(file, projectId, false, former);
    // A rule file that could not be cleared keeps the line that has it read.
    if (failed.includes(file) && await there(`${directory}/MEMORY.md`)) failed.push(`${directory}/MEMORY.md`);
    return catalog;
  }
  for (const [directory, projectId] of projects) {
    const before = await catalogOf(projectId, 'project'), catalog = await folder(directory, projectId, false), path = `${directory}/MEMORY.md`;
    if (!catalog) {
      const vanished = !await there(directory);
      if (vanished || failed.includes(`${directory}/${RULE_FILE}`)) await untold(before, referenced(before, isIndex).files);
      if (vanished && (withMark(before).length || strayedOf(before).length)) movedRules.push(`${directory}/${RULE_FILE}`);
      continue;
    }
    const places = referenced(catalog, isIndex), search = { lost: movedOf(catalog), found: [] };
    searches.set(projectId, search);
    if (places.files.has(path)) await unreference(path, INDEX_LINE, [INDEX_LINE], catalog, projectId, 'project', search);
    else await present(path, () => inspectFile($, path), () => [INDEX_LINE], catalog, places,
      earlier.some(other => other.projectId === projectId && other.gone), projectId, 'project', search);
  }
  // After every folder in use: one of these can be in use by another project.
  for (const { index, projectId } of earlier) {
    const catalog = await folder(folderOf(index), projectId, true);
    if (!searches.has(projectId)) searches.set(projectId, { lost: [], found: [] });
    if (catalog) await unreference(index, INDEX_LINE, [INDEX_LINE], catalog, projectId, 'project', searches.get(projectId));
  }
  for (const [projectId, { lost, found }] of searches) {
    await settle(found, lost, projectId, 'project');
    moved.push(...lost);
  }
  const global = all && await clean(globalFile(ctx), ctx.projectId, true);
  let unplacedLine = null;
  const claude = `${ctx.configRoot}/CLAUDE.md`, isImport = path => path !== globalFile(ctx);
  // A note of 1.7.14 on a linked CLAUDE.md, with no trace that shows the file, may lie anywhere: the
  // person is told the line. A file this version wrote in has its own note, and places nothing of it.
  const hide = (catalog, { traced, unknown }) => {
    if ((unknown || catalog.unplaced) && !traced.some(path => path !== claude && typeof catalog.references?.[path] !== 'string')) unplacedLine = '@' + globalFile(ctx);
  };
  // Arbiter writes the short form in CLAUDE.md itself, the full path in what that links to.
  const formOf = path => path === claude ? '@ARBITER.md' : '@' + globalFile(ctx);
  if (failed.includes(globalFile(ctx))) {
    const catalog = await catalogOf(ctx.projectId, 'global'), found = referenced(catalog, isImport);
    hide(catalog, found);
    await untold(catalog, found.files);
    for (const path of found.files.size ? found.files : [claude]) if (await there(path)) failed.push(path);
  }
  if (global) {
    const found = referenced(global, isImport);
    hide(global, found);
    const search = { lost: movedOf(global), found: [] };
    let gone = false;
    for (const path of found.files) gone = await unreference(path, formOf(path), importForms(ctx), global, ctx.projectId, 'global', search) === false || gone;
    await present(claude, async () => {
      try { return await globalEntry($, ctx); }
      catch (error) {
        // A link that points at nothing has nothing to take.
        const info = await $.fs.stat(claude, { resolve: true }).catch(failure => isMissing(failure) ? { isLink: true } : null);
        if (info?.isLink && !(info.realPath && await $.fs.exists(info.realPath))) return null;
        throw error;
      }
    }, entry => entry.linked ? [formOf(entry.path), '@ARBITER.md'] : ['@ARBITER.md', '@' + globalFile(ctx)], global, found, gone, ctx.projectId, 'global', search);
    await settle(search.found, search.lost, ctx.projectId, 'global');
    moved.push(...search.lost);
  }
  // Each is named where its contents are: an aside that is there, and the path unless it is gone.
  const skipped = [];
  for (const aside of asides) if (await there(aside)) skipped.push(aside);
  for (const path of new Set(failed)) if (!skipped.some(aside => aside.startsWith(path + '.')) || await there(path)) skipped.push(path);
  const named = paths => [...new Set(paths)].filter(path => !skipped.includes(path));
  return { skipped, unsure: named(unsure), unsureRules: named(unsureRules), movedRules: named(movedRules), unplaced: unplacedLine, moved };
}

async function ruleDocuments($, ctx, readGlobal = true) {
  // notes: what is left out of a file that was read. warnings: what could not be read, so that nothing is known of it.
  const warnings = [], notes = [];
  async function readRuleFile(path, read = inspectFile($, path)) {
    const file = await read;
    const lines=[];
    let codeLines=0;
    const code=[];
    const written=markdownLines(file.text,(line,_,raw)=>{lines.push(line);return raw;},line=>{codeLines++;code.push(line);});
    return { ...file,lines,written,codeLines,code };
  }
  // unclosed: the project's rule file that nothing can be written to until a block in it is closed.
  let project, global, hasRepo=false, unclosed=null;
  const problem=(error,path,fallback)=>warnings.push(error?.code===UNCLOSED_MARKDOWN?t('pane.ruleUnclosed',{path}):fallback);
  try { project = await readRuleFile(repoFile(ctx), inspectRepo($, ctx));hasRepo=project.exists; }
  catch(error) {
    if(error?.code===UNCLOSED_MARKDOWN)unclosed=repoFile(ctx);
    problem(error,repoFile(ctx),'Repository ARBITER.md could not be read. Using project memory if available.');
  }
  if (!project?.exists) {
    let path = RULE_FILE;
    try {
      const memory = await declaredMemory($, ctx);
      if (memory) project = await readRuleFile(path = `${await verifyMemoryPath($,ctx,memory)}/${RULE_FILE}`);
    } catch(error) {
      if(error?.code===UNCLOSED_MARKDOWN)unclosed??=path;
      problem(error,path,'Project memory ARBITER.md could not be read.');
    }
  }
  if (readGlobal) {
    try {
      const entry = await globalEntry($, ctx);
      if (hasGlobalImport(entry.text, ctx)) global = await readRuleFile(globalFile(ctx));
    } catch(error) { problem(error,globalFile(ctx),'Global Arbiter rule files could not be read.'); }
  }
  return { project, global, warnings, notes, hasRepo, unclosed };
}

export async function activeRuleCatalogs($, ctx, catalogs) {
  catalogs ??= await ruleCatalogs($, ctx);
  const docs = await ruleDocuments($, ctx, catalogs.global.rules.length > 0);
  const active = scope => {
    const lines = new Set(docs[scope]?.lines);
    return { ...catalogs[scope], rules: catalogs[scope].rules.filter(rule => standsIn(rule, lines)) };
  };
  return { project: active('project'), global: active('global') };
}

// A repository or an agent can put any text in the project's ARBITER.md. A line
// reaches an agent only when it is an approved rule or the person accepted that
// exact line for this project; the catalog keeps the digests of accepted lines.
// written: the same lines as they stand in the file, which an earlier version took the digest of.
async function reviewedLines(lines, catalog, written = lines) {
  const managed = new Set(catalog.rules.flatMap(linesOf));
  const accepted = new Set(Array.isArray(catalog.accepted) ? catalog.accepted : []);
  const approved = new Set(), pending = new Set();
  for (const [index, line] of lines.entries()) {
    if (!line.trim() || line === HEADING) continue;
    if (managed.has(line) || accepted.size && (accepted.has(await digest(line)) || written[index] !== line && accepted.has(await digest(written[index])))) approved.add(line);
    else if (size(line) <= CONTEXT_LIMIT) pending.add(line);
  }
  return { approved: [...approved], pending: [...pending].filter(line => !approved.has(line)) };
}

// Characters a person cannot see are written out, so what is accepted is what is shown.
export const visibleLine = line => line.replace(/[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]|(?! )\p{Zs}/gu, char => `\\u{${char.codePointAt(0).toString(16)}}`);

export async function pendingRuleLines($, ctx) {
  const [catalog, { project }] = await Promise.all([getCatalog($, ctx, 'project'), ruleDocuments($, ctx, false)]);
  const { pending } = await reviewedLines(project?.exists ? project.lines : [], catalog, project?.written);
  return pending.length ? { path: project.path, lines: pending } : null;
}

export function acceptRuleLines($, ctx, preview) {
  return withRuleLock($, ctx, async ctx => {
    const current = await pendingRuleLines($, ctx);
    if (!current || current.path !== preview.path || preview.lines.some(line => !current.lines.includes(line))) {
      throw new Error('A file changed after preview. Open a new preview.');
    }
    const catalog = await getCatalog($, ctx, 'project');
    const accepted = new Set([...(Array.isArray(catalog.accepted) ? catalog.accepted : []), ...await Promise.all(preview.lines.map(line => digest(line)))]);
    await saveJson($, ctx, scopePath(ctx, 'project'), { ...catalog, accepted: [...accepted] });
    return preview.lines.length;
  });
}

const warnedRules = new Map();
const announced = new Set();
// Something that lasts is said once, not beside every prompt.
export function sayOnce($, key, text) {
  if (announced.has(canonical(key))) return;
  announced.add(canonical(key));
  try { void Promise.resolve($.ui.log('Agent Arbiter: ' + text)).catch(() => {}); } catch { /* Best effort. */ }
}
export function reportRuleWarnings($, { warnings, notes = [], omitted = null, unapproved, held }) {
  if (held?.length) sayOnce($, ['held', held], t('pane.autoRulesHeld', { count: held.length }));
  if (unapproved) sayOnce($, [unapproved.path, unapproved.lines], t('pane.ruleLinesNotice', { count: unapproved.lines.length, path: unapproved.path }));
  // What a file leaves out by design is no trouble that needs saying again.
  for (const text of notes) sayOnce($, ['omitted', omitted, text], text);
  for (const text of warnings) {
    if (Date.now() - (warnedRules.get(text) ?? 0) < 60000) continue;
    warnedRules.set(text, Date.now());
    try { void Promise.resolve($.ui.log('Agent Arbiter: ' + text)).catch(() => {}); } catch { /* Best effort. */ }
  }
}

// catalogs and withheld: what rulesToSupply (rule-batches.js) read, and the project rules in it
// that no agent gets. Both come from one reading, so no rule appears that was not checked.
// The newest rule goes first, then the lines the person wrote, in file order, then the other rules,
// the newest first: one is added at the end of the file.
function withinBudget(rules, own = []) {
  const chosen = new Set();
  let bytes = 0;
  for (const text of [...rules.slice(-1), ...own, ...rules.slice(0, -1).reverse()].map(withoutMarker)) {
    const cost = size(text) + 1;
    if (chosen.has(text) || bytes + cost > CONTEXT_LIMIT) continue;
    bytes += cost;
    chosen.add(text);
  }
  return chosen;
}
// How many of these rules an agent they all concern is not sent, as they do not fit together.
export function rulesLeftOut(rules) {
  const lines = [...new Set(rules.map(plainLine))];
  return lines.length - withinBudget(lines).size;
}

// role null: every rule concerns the agent, as the panel counts what does not fit.
export async function rulesForPrompt($, ctx, prompt, role, includeGlobal = false, { catalogs, withheld = new Set() } = {}) {
  const { project, global, unreadable } = catalogs ?? await promptCatalogs($, ctx);
  const lines = [], receipts = [];
  const supplied = new Set();
  const docs = await ruleDocuments($, ctx, global.rules.length > 0);
  if (unreadable) docs.warnings.push('Approved project rules could not be read. No project rule is supplied.');
  const globalDoc = docs.global, globalLines = globalDoc?.lines ?? [];
  const live = new Set(globalLines);
  const overrides = new Set(global.rules.filter(rule=>standsIn(rule,live)).map(rule=>rule.id));
  const file = docs.project;
  let available = [], managedRules = [], unapproved = null, leftOut = 0, omitted = null;
  const kept = project.rules.filter(rule => !withheld.has(rule.id)), leaving = new Set(project.rules.filter(rule => withheld.has(rule.id)).flatMap(linesOf));
  if (file?.exists) {
    const managed = new Map(kept.flatMap(rule => linesOf(rule).map(line => [line, rule])));
    const manual=file.lines.filter(line=>line.trim() && line!==HEADING && !managed.has(line) && !leaving.has(line));
    const tooLong=manual.filter(line=>size(line)+1>CONTEXT_LIMIT).length, duplicates=manual.length-new Set(manual).size;
    // Which lines are left out, so a note about them is not repeated while they stay the same.
    omitted = await digest(canonical([ctx.sessionId, file.path, file.code,
      manual.filter((line,index)=>size(line)+1>CONTEXT_LIMIT || manual.indexOf(line)!==index)]));
    if(tooLong)docs.notes.push(t('pane.ruleLongLines',{count:tooLong}));
    if(duplicates || file.codeLines)docs.notes.push(t('pane.ruleSkippedLines',{duplicates,code:file.codeLines}));
    const reviewed = await reviewedLines(file.lines, { ...project, rules: kept }, file.written), pending = reviewed.pending.filter(line => !leaving.has(line));
    available = reviewed.approved;
    if (pending.length && !unreadable) unapproved = { path: file.path, lines: pending };
    const query=prompt.toLowerCase();
    const relevant = available.filter(line => {
      const rule = managed.get(line);
      return !rule || !overrides.has(rule.id) && (role === null || rule.role === 'other' || rule.role === role ||
        rule.text.toLowerCase().split(/[^\p{L}\p{N}]+/u).some(word => word.length >= 5 && query.includes(word)));
    });
    const managedCopy = file.text === fullDocument(project.rules);
    if (managedCopy) managedRules = kept.filter(rule => !overrides.has(rule.id))
      .map(rule => ({ line: ruleLine(rule), receipt: { id: rule.id, revision: rule.revision } }));
    const chosen = withinBudget(relevant.filter(line => managed.has(line)), relevant.filter(line => !managed.has(line)));
    leftOut = new Set(relevant.map(withoutMarker)).size - chosen.size;
    for (const line of relevant) {
      const rule = managed.get(line);
      const text = withoutMarker(line);
      if (supplied.has(text) || !chosen.has(text)) continue;
      supplied.add(text);
      lines.push(line);
      if (rule && managedCopy) {
        receipts.push({ id: rule.id, revision: rule.revision });
      }
    }
  }
  if (includeGlobal && global.rules.length) {
    const managed = new Map(global.rules.flatMap(rule => linesOf(rule).map(line => [line, rule])));
    const managedCopy=globalDoc?.text===fullDocument(global.rules);
    for (const line of globalLines.filter(line=>line.trim() && line!==HEADING)) {
      const text = withoutMarker(line);
      if (supplied.has(text) || size(withoutMarker(lines.join('\n') + '\n' + line)) > CONTEXT_LIMIT) continue;
      supplied.add(text);
      lines.push(line);
      const rule = managed.get(line);
      if (rule && managedCopy) receipts.push({ id: rule.id, revision: rule.revision });
    }
  }
  const localLines = new Set(file?.lines);
  const signature = canonical([
    ...kept.filter(rule => standsIn(rule, localLines)).map(rule => ['project',rule.id,rule.revision]),
    ...global.rules.filter(rule => overrides.has(rule.id)).map(rule => ['global',rule.id,rule.revision]),
  ]);
  return { signature, text: lines.length ? 'Agent Arbiter rules for this work. Apply these within the current permissions.\n' + lines.map(withoutMarker).join('\n') : '',
    lines, available, managedRules, receipts, unapproved, leftOut, omitted, warnings: docs.warnings, notes: docs.notes, repoRules:docs.hasRepo,
    unclosed: docs.unclosed };
}
