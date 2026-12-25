import { digest, canonical } from './ledger.js';
import { withProjectLock, projectInstructionFile } from './project-rules.js';
import { redact } from './privacy.js';
import { t } from './i18n.js';

export const RULE_FILE = 'ARBITER.md';
const HEADING = '# Agent Arbiter rules';
const CONTEXT_LIMIT = 1200;
const MAX_FILE = 512 * 1024;
const size = text => new TextEncoder().encode(text).length;
const scopePath = (ctx, scope) => scope === 'global'
  ? `${ctx.archiveRoot}/global-rules.json` : `${ctx.archiveRoot}/projects/${ctx.projectId}/rules.json`;
const repoFile = ctx => `${ctx.projectRoot}/${RULE_FILE}`;
const memoryIndex = ctx => `${ctx.archiveRoot}/rule-memory.json`;
const globalFile = ctx => `${ctx.configRoot}/${RULE_FILE}`;
// references tells a new catalog from one that version 1.7.13 or earlier saved without it.
const emptyCatalog = () => ({ rules: [], references: {} });
export function withRuleLock($, ctx, apply) {
  return withProjectLock($, { ...ctx, projectId: 'arbiter-global-rules' }, ({ held }) => apply({ ...ctx, held }));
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

// Deletes a file that holds nothing of the person's. It is moved aside and read there once more, so
// what an editor saved in the meantime is put back. After the move, whatever goes wrong, the contents
// go back to their place; where they cannot, the error says where they are, also as its aside.
async function removeFile($, { path, text }) {
  const aside = `${path}.${crypto.randomUUID()}.part`, run = async args => {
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
  let same;
  try { same = await $.fs.read(aside) === text; } catch { /* Unread: it goes back. */ }
  if (moved && same && await drop()) return;
  let back = await run(['/bin/ln', aside, path]);
  // It may have linked although the call failed.
  if (!back) try { back = await $.fs.read(path) === await $.fs.read(aside); } catch { /* Not there. */ }
  // Without hard links it is moved back, unless a new file stands there.
  if (!back && !await $.fs.exists(path).catch(() => true)) back = await run(['/bin/mv', '-n', aside, path]) && !await there();
  if (!back || !await drop()) throw Object.assign(new Error(`${path} changed. Its last contents are in ${aside}.`), { aside });
  throw new Error(same === false ? `${path} changed in the editor. Review it before retrying.` : `Could not remove ${path}.`);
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
  return { memory, repo: await $.fs.exists(repoFile(ctx)), global: globalFile(ctx) };
}

export function safeRuleText(value, scope) {
  if (typeof value !== 'string' || value.trim() !== value || value.length < 12 || size(value) > 320 ||
      /[\x00-\x1f\x7f\u2028\u2029<>@\x60]/.test(value) || redact(value) !== value ||
      /^[#>*!]|\]\(|\[REDACTED/i.test(value)) return '';
  // Global guidance must be generic. The reviewer still sees and approves the text.
  if (scope === 'global' && /[/\\]|\b(?:https?|localhost)\b|\b[A-Fa-f0-9]{12,}\b|\w+\.(?:js|ts|php|md|json|yml|yaml)\b/i.test(value)) return '';
  return value;
}

const sameText = (a, b) => a.trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ') === b.trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ');
// A line Arbiter adds without a press carries its rule's key, so the same words written by
// hand are never mistaken for it, wherever they stand. Agents are not sent the marker.
const plainLine = rule => '- ' + rule.text;
const ruleLine = rule => plainLine(rule) + (rule.marked ? ` <!-- arbiter:${rule.id} -->` : '');
const withoutMarker = line => line.replace(/ <!-- arbiter:[a-z0-9-]+ -->$/, '');
const fullDocument = rules => HEADING + '\n\n' + rules.map(ruleLine).join('\n') + '\n';
const INDEX_LINE = '- [Agent Arbiter project rules](ARBITER.md)';
const linkText = 'Read and follow the [Agent Arbiter rules]';
const hasGlobalImport = (text, ctx) => markdownLines(text).some(line =>
  /^\s*@(?:\.\/)?ARBITER\.md\s*$/.test(line) || line.trim() === '@' + globalFile(ctx));

async function globalEntry($, ctx) {
  const path = `${ctx.configRoot}/CLAUDE.md`;
  if (!await $.fs.exists(path)) return inspectFile($, path);
  const info = await $.fs.stat(path, { resolve: true });
  if (!info.isLink) return inspectFile($, path);
  const target = info.realPath;
  if (!target || !/\.md$/i.test(target) || info.kind !== 'file' || ![ctx.home, ctx.configRoot].some(root => root && target.startsWith(root + '/')) ||
      within(ctx.archiveRoot, target) || target === globalFile(ctx)) throw new Error('Global CLAUDE.md must link to a regular file in your home folder.');
  const recheck = async () => {
    if ((await $.fs.stat(path, { resolve: true })).realPath !== target) throw new Error('Global CLAUDE.md symlink changed.');
  };
  return { ...await inspectFile($, target), recheck, linked: true };
}
function markdownLines(text, select = line => line) {
  const ordinary = [];
  let fence = '', comment = false;
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    const boundary = /^ {0,3}(```+|~~~+)(.*)$/.exec(line);
    if (fence) {
      if (boundary && boundary[1].startsWith(fence) && !boundary[2].trim()) fence = '';
    } else if (comment || /^ {0,3}<!--/.test(line)) comment = !line.includes('-->');
    else if (boundary) fence = boundary[1];
    else ordinary.push(select(line, index));
  }
  if (fence || comment) throw new Error('Close the unclosed Markdown block before adding rules.');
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
// Who wrote the line that has a rule file read, by the file it is in: the line Arbiter wrote, or false
// for the person's, so that a purge takes back the first only. A line that already stands is the
// person's where nothing shows that Arbiter ever wrote in this scope. Without a note it is otherwise
// taken for Arbiter's, as is every one in a catalog saved by version 1.7.13 or earlier, even an empty one.
// A reference that a purge kept, for text in ARBITER.md, is later the person's too: the catalog that knew is gone.
function references(catalog, path, line, stands) {
  const noted = catalog.references?.[path];
  const owner = !stands ? line : noted ?? (!catalog.references || catalog.rules.length || catalog.removed?.length || tracesOf(catalog).length ? undefined : false);
  return owner === undefined ? catalog.references : { ...catalog.references, [path]: owner };
}
function publishDocument(text, current, retained, additions) {
  if (!text) return fullDocument(additions);
  // Without a rule in it the document is not one Arbiter wrote: the person added an empty line.
  // Nor may writing it anew drop a line the person wrote.
  const written = new Set([...retained, ...additions].map(plainLine));
  const kept = current.every(rule => !theirs(rule) || written.has(plainLine(rule)));
  if ([kept ? current : [], retained].some(rules => rules.length && text === fullDocument(rules))) return fullDocument([...retained, ...additions]);
  return appendLines(text, additions.map(ruleLine), HEADING);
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
  let updates, noted;
  // A rule whose line already stands uses the person's words, unless Arbiter wrote them for this rule
  // before. It is noted on the rule, and a purge leaves that line. An automatic rule stays unmarked.
  function owned(text) {
    const started = new Set(writingOf(catalog));
    const standing = new Set(markdownLines(text).filter(line => !started.has(line)));
    additions = additions.map(rule => {
      const line = plainLine(rule);
      if (rule.auto) return standing.has(line) ? rule : { ...rule, marked: true };
      const before = catalog.rules.find(item => !item.marked && plainLine(item) === line);
      return standing.has(line) && (!before || before.standing || before.auto) ? { ...rule, standing: true } : rule;
    });
  }
  if (scope === 'global') {
    const file = await inspectFile($, globalFile(ctx));
    const entry = await globalEntry($, ctx);
    owned(file.text);
    const text = publish(file.text);
    if (size(text) > CONTEXT_LIMIT) throw new Error('Global ARBITER.md exceeds the context budget.');
    const reference = hasGlobalImport(entry.text, ctx);
    const link = entry.linked ? '@' + globalFile(ctx) : '@ARBITER.md';
    noted = references(catalog, `${ctx.configRoot}/CLAUDE.md`, link, reference);
    updates = [prepare(file, text), reference ? null : prepare(entry, appendLines(entry.text, [link]))];
  } else {
    const memory = await resolveMemory($, ctx);
    const file = await inspectFile($, `${memory}/${RULE_FILE}`);
    owned(file.text);
    const entry = await inspectFile($, `${memory}/MEMORY.md`);
    const local = prepare(file, publish(file.text));
    const index = prepare(entry, appendLines(entry.text, [INDEX_LINE]));
    noted = references(catalog, entry.path, INDEX_LINE, markdownLines(entry.text).includes(INDEX_LINE));
    updates = [local, index];
    // Only manual approval can update the repository, even if a copy appears during preparation.
    if (additions.every(rule => !rule.auto)) {
      const repo = await inspectFile($, repoFile(ctx));
      if (repo.exists) updates.push(prepare(repo, publish(repo.text)));
    }
  }
  const removed = (catalog.removed ?? []).filter(entry => !additions.some(rule => rule.id === entry.id));
  // Saved before the files are written: a publication that stops halfway is then not mistaken for
  // the person's own lines when it is saved again, and a purge can take it back.
  const lines = additions.filter(rule => !theirs(rule)).map(ruleLine);
  const begun = { ...catalog, writing: [...new Set([...writingOf(catalog), ...lines])], ...(noted && { references: noted }) };
  const { writing: _, ...settled } = catalog, others = writingOf(catalog).filter(line => !lines.includes(line));
  return { updates, begun, value: { ...settled, ...(others.length && { writing: others }), rules: [...retained, ...additions.map(rule => ({ ...rule, activeAt: date }))],
    // The repository's copy is the person's own.
    ...(catalog.removed && { removed }), ...(noted && { references: noted }), traces: await traced(tracesOf(catalog), updates.slice(0, 2), catalog.rules.map(ruleLine)) } };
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
      // Without its catalog entry nobody manages a line: take it out where the file is still as written.
      for (const update of changes.updates.filter(Boolean).reverse()) {
        let done = false;
        for (let left = 3; left && !done; left -= 1) {
          try {
            const file = await inspectFile($,update.path);
            if (file.text === update.next) await (update.exists ? writeFile($,prepare(file,update.text)) : removeFile($,file));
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
        .filter(([, line]) => line === false || standing.has(line))) };
      try { await saveJson($,ctx,path,{ ...catalog, ...(writing.length && { writing }), ...(Object.keys(references).length && { references }) }); }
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
    inspectFile($, repoFile(ctx)), projectInstructionFile($, ctx)]);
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
// traces: the empty lines Arbiter put in this file. One goes with the line it stands before, unless
// it now keeps two texts of the person apart, or anything before it was changed since: the person may
// have written the line breaks there, and they stay.
// Arbiter writes a line once: where it stands several times, the copy its trace points at goes, else
// the last one. An indented copy is the person's.
async function withoutLines(text, remove, traces = []) {
  const lines = text.split(/(?<=\n)/), places = new Map(), traced = new Map();
  markdownLines(text, (line, index) => { const key = line.trimEnd(); if (remove.has(key)) places.set(key, [...places.get(key) ?? [], index]); });
  for (const [line, found] of places) {
    let chosen = found.at(-1);
    for (const trace of traces.filter(trace => trace.line === line)) for (const at of found) {
      if (at < 2 || !isEmpty(lines[at - 1])) continue;
      const before = lines.slice(0, at - 1).join(''), open = String(trace.gap).split('\n').length > 2;
      if (await digest(open ? before.replace(/\r?\n$/, '') : before) === trace.after) { chosen = at; traced.set(trace, at); }
    }
    places.set(line, chosen);
  }
  const removed = new Set(places.values());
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
    const files = [await inspectFile($, repoFile(ctx)), ...await memoryRuleFile($, ctx)];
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

// The user's exported repo copy is independent. Only remove exact managed
// guidance from memory and the Global file, preserving handwritten text. Call it under the rule
// lock and delete the catalogs under the same one: a rule saved in between would leave a line
// nobody manages.
export async function purgeManagedRuleFiles($, ctx, all) {
  const failed = [], asides = [];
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
  const unreferenced = path => ({ references, ...catalog }) => ({ ...catalog, references: { ...references, [path]: false } });
  const claims = await attempt(memoryIndex(ctx), async () => {
    const index = await readJson($, memoryIndex(ctx), {});
    if (!index || typeof index !== 'object' || Array.isArray(index)) throw new Error('Invalid rule memory index.');
    return index;
  });
  // How often each line stood when its file was first read: a later try takes no second copy.
  const counted = new Map();
  // Takes the lines and what stood around them out of a file; a file Arbiter made goes when nothing else is left.
  async function takeOut(file, lines, catalog) {
    const found = markdownLines(file.text).map(line => line.trimEnd()), count = line => found.filter(item => item === line).length;
    const had = counted.get(file.path) ?? new Map();
    counted.set(file.path, had);
    for (const line of lines) if (!had.has(line)) had.set(line, count(line)); // A rule saved since counts from now.
    const left = lines.filter(line => had.get(line) && count(line) >= had.get(line));
    const traces = tracesOf(catalog, file.path), next = await withoutLines(file.text, new Set(left), traces.filter(trace => typeof trace.line === 'string'));
    // Arbiter's heading and the empty line below it, still where it put them.
    const head = fullDocument([]).slice(0, -1), bare = !next || next === head && file.text.startsWith(head), begun = traces.find(trace => typeof trace.created === 'boolean');
    if (file.exists && bare && begun?.created) await removeFile($, file);
    else if (file.exists) await writeFile($, prepare(file, bare && begun ? '' : next));
    return next;
  }
  // Returns the catalog when the file has no text of the person's, so that nothing needs its import.
  async function clean(filePath, projectId, global = false) {
    return attempt(filePath, async () => {
      const catalog = await getCatalog($, { ...ctx, projectId }, global ? 'global' : 'project');
      // A reference Arbiter wrote can outlive the rules and the traces, so it alone is reason to look.
      if (!catalog.rules.length && !writingOf(catalog).length && !tracesOf(catalog, filePath).length && !Object.values(catalog.references ?? {}).some(Boolean)) return null;
      if (!global) {
        const directory = filePath.slice(0, -(RULE_FILE.length + 1));
        if (!await $.fs.exists(directory)) return null;
        await verifyMemoryPath($, ctx, directory);
      }
      // A line the person wrote stays.
      const written = [...new Set([...catalog.rules.filter(rule => !theirs(rule)).map(ruleLine), ...writingOf(catalog)])];
      const next = await takeOut(await inspectFile($, filePath), written, catalog);
      // Only what this purge read is noted: another session may have saved a rule since.
      if (written.length) await note(projectId, global ? 'global' : 'project', now => ({ ...now,
        writing: writingOf(now).filter(line => !written.includes(line)),
        rules: now.rules.map(rule => written.includes(ruleLine(rule)) ? { ...rule, standing: true } : rule) }));
      return markdownLines(next).some(line => line.trim() && line.trim() !== HEADING) ? null : catalog;
    });
  }
  for (const [directory, projectId] of Object.entries(claims ?? {})) {
    if ((!all && projectId !== ctx.projectId) || !/^[a-f0-9]{64}$/.test(projectId)) continue;
    const file = `${directory}/${RULE_FILE}`, catalog = await clean(file, projectId);
    const path = `${directory}/MEMORY.md`;
    // A rule file that could not be cleared keeps the line that has it read.
    if (failed.includes(file) && await there(path)) failed.push(path);
    if (catalog && catalog.references?.[path] !== false) await attempt(path, async () => {
      await takeOut(await inspectFile($, path), [INDEX_LINE], catalog);
      await note(projectId, 'project', unreferenced(path));
    });
  }
  const catalog = all && await clean(globalFile(ctx), ctx.projectId, true);
  const path = `${ctx.configRoot}/CLAUDE.md`, noted = catalog?.references?.[path];
  let link = noted;
  if (failed.includes(globalFile(ctx)) && await there(path)) failed.push(path);
  if (catalog && noted !== false) await attempt(path, async () => {
    const entry = await globalEntry($, ctx);
    // Without a note: the form Arbiter writes for this kind of file, else the other one.
    const forms = entry.linked ? ['@' + globalFile(ctx), '@ARBITER.md'] : ['@ARBITER.md', '@' + globalFile(ctx)];
    link ??= forms.find(form => markdownLines(entry.text).some(line => line.trimEnd() === form)) ?? forms[0];
    await takeOut(entry, [link], catalog);
    await note(ctx.projectId, 'global', unreferenced(path));
  });
  // Each is named where its contents are: an aside that is there, and the path unless it is gone.
  const skipped = [];
  for (const aside of asides) if (await there(aside)) skipped.push(aside);
  for (const path of failed) if (!skipped.some(aside => aside.startsWith(path + '.')) || await there(path)) skipped.push(path);
  return skipped;
}

async function ruleDocuments($, ctx, readGlobal = true) {
  const warnings = [];
  async function readRuleFile(path) {
    const file = await inspectFile($, path);
    return { ...file, lines: markdownLines(file.text) };
  }
  let project, global;
  try { project = await readRuleFile(repoFile(ctx)); }
  catch { warnings.push('Repository ARBITER.md could not be read. Using project memory if available.'); }
  if (!project?.exists) {
    try {
      const memory = await declaredMemory($, ctx);
      if (memory) project = await readRuleFile(`${await verifyMemoryPath($,ctx,memory)}/${RULE_FILE}`);
    } catch { warnings.push('Project memory ARBITER.md could not be read.'); }
  }
  if (readGlobal) {
    try {
      const entry = await globalEntry($, ctx);
      if (hasGlobalImport(entry.text, ctx)) global = await readRuleFile(globalFile(ctx));
    } catch { warnings.push('Global Arbiter rule files could not be read.'); }
  }
  return { project, global, warnings };
}

export async function activeRuleCatalogs($, ctx, catalogs) {
  catalogs ??= await ruleCatalogs($, ctx);
  const docs = await ruleDocuments($, ctx, catalogs.global.rules.length > 0);
  const active = scope => {
    const lines = new Set(docs[scope]?.lines);
    return { ...catalogs[scope], rules: catalogs[scope].rules.filter(rule => lines.has(ruleLine(rule))) };
  };
  return { project: active('project'), global: active('global') };
}

// A repository or an agent can put any text in the project's ARBITER.md. A line
// reaches an agent only when it is an approved rule or the person accepted that
// exact line for this project; the catalog keeps the digests of accepted lines.
async function reviewedLines(lines, catalog) {
  const managed = new Set(catalog.rules.map(ruleLine));
  const accepted = new Set(Array.isArray(catalog.accepted) ? catalog.accepted : []);
  const approved = [], pending = [];
  for (const line of new Set(lines.filter(line => line.trim() && line !== HEADING))) {
    if (managed.has(line) || accepted.size && accepted.has(await digest(line))) approved.push(line);
    else if (size(line) <= CONTEXT_LIMIT) pending.push(line);
  }
  return { approved, pending };
}

// Characters a person cannot see are written out, so what is accepted is what is shown.
export const visibleLine = line => line.replace(/[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]|(?! )\p{Zs}/gu, char => `\\u{${char.codePointAt(0).toString(16)}}`);

export async function pendingRuleLines($, ctx) {
  const [catalog, { project }] = await Promise.all([getCatalog($, ctx, 'project'), ruleDocuments($, ctx, false)]);
  const { pending } = await reviewedLines(project?.exists ? project.lines : [], catalog);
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
export function reportRuleWarnings($, { warnings, unapproved, held }) {
  if (held?.length) sayOnce($, ['held', held], t('pane.autoRulesHeld', { count: held.length }));
  if (unapproved) sayOnce($, [unapproved.path, unapproved.lines], t('pane.ruleLinesNotice', { count: unapproved.lines.length, path: unapproved.path }));
  for (const text of warnings) {
    if (Date.now() - (warnedRules.get(text) ?? 0) < 60000) continue;
    warnedRules.set(text, Date.now());
    try { void Promise.resolve($.ui.log('Agent Arbiter: ' + text)).catch(() => {}); } catch { /* Best effort. */ }
  }
}

// catalogs and withheld: what rulesToSupply (rule-batches.js) read, and the project rules in it
// that no agent gets. Both come from one reading, so no rule appears that was not checked.
export async function rulesForPrompt($, ctx, prompt, role, includeGlobal = false, { catalogs, withheld = new Set() } = {}) {
  const { project, global, unreadable } = catalogs ?? await promptCatalogs($, ctx);
  const lines = [], receipts = [];
  const docs = await ruleDocuments($, ctx, global.rules.length > 0);
  if (unreadable) docs.warnings.push('Approved project rules could not be read. No project rule is supplied.');
  const globalDoc = docs.global, globalLines = globalDoc?.lines ?? [];
  const live = new Set(globalLines);
  const overrides = new Set(global.rules.filter(rule=>live.has(ruleLine(rule))).map(rule=>rule.id));
  const file = docs.project;
  let available = [], managedRules = [], unapproved = null;
  const kept = project.rules.filter(rule => !withheld.has(rule.id)), leaving = new Set(project.rules.filter(rule => withheld.has(rule.id)).map(ruleLine));
  if (file?.exists) {
    const managed = new Map(kept.map(rule => [ruleLine(rule), rule]));
    const reviewed = await reviewedLines(file.lines, { ...project, rules: kept }), pending = reviewed.pending.filter(line => !leaving.has(line));
    available = reviewed.approved;
    if (pending.length && !unreadable) unapproved = { path: file.path, lines: pending };
    const query=prompt.toLowerCase();
    const relevant = available.filter(line => {
      const rule = managed.get(line);
      return !rule || !overrides.has(rule.id) && (rule.role === 'other' || rule.role === role ||
        rule.text.toLowerCase().split(/[^\p{L}\p{N}]+/u).some(word => word.length >= 5 && query.includes(word)));
    });
    const managedCopy = file.text === fullDocument(project.rules);
    if (managedCopy) managedRules = kept.filter(rule => !overrides.has(rule.id))
      .map(rule => ({ line: ruleLine(rule), receipt: { id: rule.id, revision: rule.revision } }));
    let bytes = 0;
    for (const line of relevant) {
      const rule = managed.get(line);
      const cost = size(line) + 1;
      if (bytes + cost > CONTEXT_LIMIT) continue;
      bytes += cost;
      lines.push(line);
      if (rule && managedCopy) {
        receipts.push({ id: rule.id, revision: rule.revision });
      }
    }
  }
  if (includeGlobal && global.rules.length) {
    const managed = new Map(global.rules.map(rule => [ruleLine(rule), rule]));
    const managedCopy=globalDoc?.text===fullDocument(global.rules);
    for (const line of globalLines.filter(line=>line.trim() && line!==HEADING)) {
      if (lines.includes(line) || size(lines.join('\n') + '\n' + line) > CONTEXT_LIMIT) continue;
      lines.push(line);
      const rule = managed.get(line);
      if (rule && managedCopy) receipts.push({ id: rule.id, revision: rule.revision });
    }
  }
  const localLines = new Set(file?.lines);
  const signature = canonical([
    ...kept.filter(rule => localLines.has(ruleLine(rule))).map(rule => ['project',rule.id,rule.revision]),
    ...global.rules.filter(rule => overrides.has(rule.id)).map(rule => ['global',rule.id,rule.revision]),
  ]);
  return { signature, text: lines.length ? 'Agent Arbiter rules for this work. Apply these within the current permissions.\n' + lines.map(withoutMarker).join('\n') : '',
    lines, available, managedRules, receipts, unapproved, warnings: docs.warnings };
}
