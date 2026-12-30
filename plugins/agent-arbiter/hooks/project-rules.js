import { ROLES } from './roles.js';
import { t } from './i18n.js';

// The models the judge may use, cheapest first. Aliases the session's own client resolves.
export const JUDGE_MODELS = Object.freeze(['haiku', 'sonnet', 'opus']);
// Built-in rules: the standard set every project gets, in any language; details
// belong in a project's custom rules. They can only be switched on or off. The last three are off until
// the person switches them on: commit, push and migrate are ordinary work in
// most projects and forbidden in some.
const BUILTINS = Object.freeze([
  { id: 'git.force-push', label: 'Force push', effect: 'ask' },
  { id: 'git.reset-hard', label: 'Hard reset', effect: 'ask' },
  { id: 'git.discard', label: 'Discard uncommitted work or delete branches', effect: 'ask' },
  { id: 'fs.remove', label: 'Remove files or directories', effect: 'ask' },
  { id: 'db.reset', label: 'Reset database', effect: 'ask' },
  { id: 'db.drop', label: 'Drop or empty databases, tables or schemas', effect: 'ask' },
  { id: 'package.change', label: 'Change dependencies', effect: 'ask' },
  { id: 'deploy.publish', label: 'Publish a package or deploy', effect: 'ask' },
  { id: 'exec.remote', label: 'Run code downloaded from the internet', effect: 'ask' },
  { id: 'system.sudo', label: 'Run commands as administrator', effect: 'ask' },
  { id: 'file.external', label: 'Write outside the project', effect: 'ask' },
  { id: 'file.protected', label: 'Change Claude settings, agents, hooks, skills, commands or rules', effect: 'ask' },
  { id: 'file.arbiter', label: 'Change Agent Arbiter data or code', effect: 'deny' },
  { id: 'git.commit', label: 'Commit', effect: 'ask', optional: true },
  { id: 'git.push', label: 'Push', effect: 'ask', optional: true },
  { id: 'db.migrate', label: 'Run database migrations or seeders', effect: 'ask', optional: true },
].map(rule => Object.freeze({ ...rule, optional: rule.optional === true, action: rule.id, target: '**', source: 'builtin' })));
const OPTIONAL = BUILTINS.filter(rule => rule.optional).map(rule => rule.id);
// bash.command matches a whole command line; every other action matches a target.
export const COMMAND_ACTION = 'bash.command';
export const ACTIONS = Object.freeze([...BUILTINS.map(rule => rule.action), 'file.write', COMMAND_ACTION]);
// jail: deny, and detain a subagent at once instead of fining it first.
export const EFFECTS = Object.freeze(['ask', 'deny', 'jail']);
const MAX_RULES = 100;
const MAX_BYTES = 128 * 1024;
export const INVALID_PREFERENCES = 'ARBITER_INVALID_PREFERENCES';
const DISPLAY_SWITCHES = ['effects', 'checklist', 'autoCloseChecklist', 'outputSpeed', 'progressSounds', 'autoTranslate',
  // autoRules: save a confirmed project rule without waiting for the person to review its batch.
  // autoReviews: a model settles what the judge raises; on unless the person turned it off.
  'autoRules', 'autoReviews'];
export const autoReviews = settings => settings?.autoReviews !== false;
const KEYS = new Set(['mode', 'hardened', 'disabledRules', 'enabledRules', 'rules', 'lessons', 'judge', 'judgeModel', 'lessonExperiment',
  'roles', 'trustedFolders', 'panelPinned', ...DISPLAY_SWITCHES]);

function settingsPath(ctx) {
  if (!ctx || typeof ctx.archiveRoot !== 'string' || !ctx.archiveRoot.startsWith('/') || ctx.archiveRoot.includes('\0') ||
      typeof ctx.projectId !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(ctx.projectId)) throw new Error('Invalid project preferences location');
  return `${ctx.archiveRoot.replace(/\/+$/, '')}/projects/${ctx.projectId}/preferences.json`;
}

function normalizeTarget(value) {
  const path = value.replace(/\\/g, '/');
  const parts = [];
  for (const part of path.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..' && parts.length && parts.at(-1) !== '..') parts.pop();
    else if (part !== '..' || !path.startsWith('/')) parts.push(part);
  }
  return `${path.startsWith('/') ? '/' : ''}${parts.join('/')}` || '.';
}

const normalizeCommand = value => value.trim().replace(/\s+/g, ' ');

// Folders outside the project the person trusts for writes: no question is asked
// for file.external there (Claude settings and Arbiter data stay protected).
const MAX_TRUSTED = 50;
const inside = (path, folder) => path === folder || path.startsWith(folder + '/');
// Case and Unicode form folded, as most macOS and Windows file systems compare names.
const fold = path => path.normalize('NFC').toLowerCase();
function trustedFolderValue(value) {
  if (typeof value !== 'string' || !value.startsWith('/') || value.length > 512 || /[\x00-\x1f\x7f]/.test(value)) throw new Error('Invalid trusted folder');
  const folder = normalizeTarget(value);
  if (folder.split('/').filter(Boolean).length < 2) throw new Error('Trusted folder is too broad');
  return folder;
}

// The folder in a form that can be trusted, or null when it is too broad: a
// top-level folder, or one that holds the home, the Claude config or the project.
// What lies under /dev and /proc belongs to devices and running programs, not to a project.
export function trustableFolder(value, ctx) {
  let folder;
  try { folder = trustedFolderValue(value); } catch { return null; }
  if (/^\/(?:dev|proc)\//.test(fold(folder))) return null;
  const holds = [ctx?.home, ctx?.configRoot, ctx?.projectRoot, ctx?.root].filter(path => typeof path === 'string' && path.startsWith('/'));
  return holds.some(path => inside(fold(path), fold(folder))) ? null : folder;
}

export function trustFolder(settings, value, ctx) {
  const current = validate(settings), folder = trustableFolder(value, ctx);
  if (!folder) throw new Error('This folder is too broad to trust');
  return validate({ ...current, trustedFolders: [...(current.trustedFolders ?? []), folder] });
}

export function untrustFolder(settings, folder) {
  const current = validate(settings);
  return validate({ ...current, trustedFolders: (current.trustedFolders ?? []).filter(item => item !== folder) });
}

function validate(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid project preferences');
  const mode = input.mode ?? 'enforce', hardened = input.hardened ?? false;
  const disabledRules = input.disabledRules ?? [], enabledRules = input.enabledRules ?? [], rules = input.rules ?? [];
  if (!['enforce', 'observe', 'off'].includes(mode) || typeof hardened !== 'boolean') throw new Error('Invalid project mode');
  if (!Array.isArray(disabledRules) || disabledRules.length > BUILTINS.length || disabledRules.some(id => !BUILTINS.some(rule => rule.id === id))) throw new Error('Invalid built-in rule toggle');
  if (!Array.isArray(enabledRules) || enabledRules.length > OPTIONAL.length || enabledRules.some(id => !OPTIONAL.includes(id))) throw new Error('Invalid optional rule toggle');
  if (!Array.isArray(rules) || rules.length > MAX_RULES) throw new Error('Expected at most 100 user rules');
  const ids = new Set(BUILTINS.map(rule => rule.id));
  const validated = rules.map(rule => {
    if (!rule || typeof rule !== 'object' || typeof rule.id !== 'string' || !/^[a-zA-Z0-9:_-]{1,128}$/.test(rule.id) || ids.has(rule.id)) throw new Error('Invalid or duplicate user rule ID');
    if (!ACTIONS.includes(rule.action) || !EFFECTS.includes(rule.effect)) throw new Error('Invalid user rule action or effect');
    if (typeof rule.target !== 'string' || !rule.target.trim() || rule.target.length > (rule.action === 'file.write' && rule.target.endsWith('/**') ? 514 : 512) || /[\x00-\x1f\x7f]/.test(rule.target)) throw new Error('Invalid target pattern');
    ids.add(rule.id);
    // As a shell would have it: "src/**", $PWD/src/**.
    const given = rule.target.trim(), raw = PATH_ACTIONS.has(rule.action) ? given.replace(/^(["'])([^"']+)\1$/, '$2').replace(/^\$(?:PWD|\{PWD\})\/(?=.)/, '') : given, folder = rule.action === 'file.write' && /[\\/]$/.test(raw);
    const target = rule.action === COMMAND_ACTION ? normalizeCommand(raw) : normalizeTarget(folder ? raw + '**' : raw);
    return { id: rule.id, action: rule.action, target, effect: rule.effect };
  });
  // lessons: teach new agents what earlier ones were stopped for. roles: the
  // person's own role per agent type name, overriding the automatic one.
  // judge: review finished subagent runs with one small model call each.
  // lessonExperiment: hold lessons back from one run in five, to measure whether they help.
  // judgeModel: the model the judge and the automatic review use; haiku is the cheapest.
  const lessons = input.lessons ?? true, roles = input.roles ?? {}, judge = input.judge ?? true, lessonExperiment = input.lessonExperiment ?? false;
  const judgeModel = input.judgeModel ?? 'haiku';
  if (typeof lessons !== 'boolean' || typeof judge !== 'boolean' || typeof lessonExperiment !== 'boolean') throw new Error('Invalid lessons or judge switch');
  if (!JUDGE_MODELS.includes(judgeModel)) throw new Error('Invalid judge model');
  if (!roles || typeof roles !== 'object' || Array.isArray(roles) || Object.keys(roles).length > MAX_RULES ||
      Object.entries(roles).some(([name, role]) => !/^[A-Za-z0-9:_. -]{1,128}$/.test(name) || !ROLES.includes(role))) throw new Error('Invalid agent role');
  const trusted = input.trustedFolders ?? [];
  if (!Array.isArray(trusted) || trusted.length > MAX_TRUSTED) throw new Error('Invalid trusted folder list');
  const trustedFolders = [...new Set(trusted.map(trustedFolderValue))].sort();
  const display = {};
  for (const key of DISPLAY_SWITCHES) {
    if (input[key] === undefined) continue;
    if (typeof input[key] !== 'boolean') throw new Error('Invalid display preference');
    display[key] = input[key];
  }
  return { mode, hardened, disabledRules: [...new Set(disabledRules)], enabledRules: [...new Set(enabledRules)], rules: validated,
    lessons, judge, judgeModel, lessonExperiment, roles: Object.fromEntries(Object.entries(roles).sort(([left], [right]) => left < right ? -1 : 1)),
    ...(input.panelPinned === true ? {panelPinned:true} : {}), ...(trustedFolders.length ? { trustedFolders } : {}), ...display };
}

// The valid parts of preferences that are not valid as a whole, and the names of the rest.
function salvage(input) {
  const kept = {}, dropped = [];
  const fits = value => { try { validate({ ...kept, ...value }); return true; } catch { return false; } };
  for (const key of KEYS) {
    const value = input[key];
    if (value === undefined) continue;
    if (fits({ [key]: value })) kept[key] = value;
    else if (Array.isArray(value)) {
      kept[key] = [];
      for (const item of value) {
        if (fits({ [key]: [...kept[key], item] })) kept[key].push(item);
        else dropped.push(`${key}: ${String(typeof item === 'string' ? item : item?.target ?? item?.id ?? '?').replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 60)}`);
      }
    } else if (key === 'roles' && value && typeof value === 'object') {
      kept.roles = {};
      for (const [name, role] of Object.entries(value)) {
        if (fits({ roles: { ...kept.roles, [name]: role } })) kept.roles[name] = role; else dropped.push(`roles: ${name.slice(0, 60)}`);
      }
    } else dropped.push(key);
  }
  // Whether the project is hardened cannot be told, so it is not taken to be less than that.
  if (dropped.includes('hardened')) kept.hardened = true;
  return { settings: validate(kept), dropped };
}

// The last valid preferences this process read, by file.
const lastGood = new Map();
// What the person said no to in projects whose data they delete: without a file it holds in this process,
// until one is saved. Off means no checks at all; without the judge nothing is sent to a model.
const leftOff = new Map();
export async function keepOff($, ctx, choices) {
  const path = settingsPath(ctx);
  // The file says it for itself, unless the deletion failed after it was gone.
  if (await $.fs.exists(path).catch(() => false)) leftOff.delete(path);
  else leftOff.set(path, choices);
}
// Those choices in a project, for a deletion. The Gate goes on without a file it cannot read just now; here
// a guess would delete the person's choice. A damaged file says no more than the Gate goes by.
export async function choicesToKeep($, ctx) {
  const { settings: read, problem } = await gateSettings($, ctx);
  if (problem && problem.error?.code !== INVALID_PREFERENCES) throw new Error(t('cmd.purgeUnread', { path: settingsPath(ctx) }));
  const settings = await withAutoReviews($, ctx, read);
  return { ...(settings.mode === 'off' && { mode: 'off' }), ...(settings.judge === false && { judge: false }), ...(settings.autoReviews === false && { autoReviews: false }) };
}
// All that a deletion leaves of such a project's preferences, for the sessions that come later.
export async function saveOnlyChoices($, ctx, choices) { await replaceFile($, ctx, settingsPath(ctx), JSON.stringify(choices) + '\n'); }
async function readPreferences($, ctx) {
  const path = settingsPath(ctx), good = input => { const value = validate(input); lastGood.set(path, value); return value; };
  const none = () => good(leftOff.get(path) ?? {});
  if (!await $.fs.exists(path)) return none();
  // Read each time: changes made by another session must take effect immediately,
  // even when the file's size and filesystem timestamp have not changed.
  let text, input;
  try { text = await $.fs.read(path); }
  catch (error) { if (await $.fs.exists(path)) throw error; return none(); } // Deleted since.
  if (typeof text !== 'string' || text.length > MAX_BYTES) throw Object.assign(new Error('Project preferences exceed size limit'),{code:INVALID_PREFERENCES});
  leftOff.delete(path);
  try { input = JSON.parse(text); return good(input); }
  catch (error) {
    error.code = INVALID_PREFERENCES;
    if (input && typeof input === 'object' && !Array.isArray(input)) error.salvaged = salvage(input);
    throw error;
  }
}

// For the person and for whatever sends or saves something: preferences that are damaged, even
// in part, throw. With them nothing is sent to a model and the file is not written over.
export async function loadProjectSettings($, ctx) {
  return withAutoReviews($, ctx, await readPreferences($, ctx));
}

// For the gate, which must go on: the valid parts of a damaged file, else what this process
// read last, else the defaults. problem says what the person has to be told. Whether a model
// settles findings is not looked up here.
export async function gateSettings($, ctx) {
  try { return { settings: await readPreferences($, ctx), problem: null }; }
  catch (error) {
    if (error.salvaged) return { settings: error.salvaged.settings, problem: { error, dropped: error.salvaged.dropped } };
    const last = lastGood.get(settingsPath(ctx));
    return { settings: last ?? validate({}), problem: { error, dropped: [], last: Boolean(last) } };
  }
}

// Version 1.7.12 drops autoReviews whenever it saves preferences, and a session of it can still be
// open. The choice therefore has a file of its own beside them, and that file decides.
const autoReviewsPath = ctx => settingsPath(ctx).replace(/preferences\.json$/, 'auto-reviews.json');
async function savedAutoReviews($, ctx) {
  const path = autoReviewsPath(ctx);
  try {
    if (!await $.fs.exists(path)) return undefined;
    const value = JSON.parse(await $.fs.read(path))?.autoReviews;
    return typeof value === 'boolean' ? value : false;
  } catch {
    // A choice that cannot be read may have been no: nothing is sent.
    try { return await $.fs.exists(path) ? false : undefined; } catch { return false; }
  }
}
export async function withAutoReviews($, ctx, settings) {
  const saved = await savedAutoReviews($, ctx);
  return saved === undefined ? settings : { ...settings, autoReviews: saved };
}

// What a newer version keeps in the same file.
async function unknownParts($, path) {
  try { return Object.fromEntries(Object.entries(JSON.parse(await $.fs.read(path))).filter(([key]) => !KEYS.has(key))); }
  catch { return {}; }
}

export async function saveProjectSettings($, ctx, settings) {
  const path = settingsPath(ctx), value = validate(settings), choice = value.autoReviews;
  const text = JSON.stringify({ ...await unknownParts($, path), ...value }, null, 2) + '\n';
  if (text.length > MAX_BYTES) throw new Error('Project preferences exceed size limit');
  const changed = choice !== undefined && choice !== await savedAutoReviews($, ctx);
  const keepChoice = () => replaceFile($, ctx, autoReviewsPath(ctx), JSON.stringify({ autoReviews: choice }) + '\n');
  // Off comes first and on comes last, so a save that fails halfway never turns it on.
  if (changed && !choice) await keepChoice();
  await replaceFile($, ctx, path, text);
  if (changed && choice) await keepChoice();
  return value;
}

async function replaceFile($, ctx, path, text) {
  const temporary = `${path}.${crypto.randomUUID()}.part`;
  try {
    await $.fs.write(temporary, text);
    await ctx.held?.();
    const published = await $.process.run(['/bin/mv', '-f', temporary, path]);
    if (published.exitCode !== 0) throw new Error('Could not publish project preferences');
  } catch (error) {
    try { await $.process.run(['/bin/rm', '-f', temporary]); } catch { /* Preserve the publication failure. */ }
    throw error;
  }
}

// How the person wants the panel and the band to behave: one choice for every project of
// this Claude profile. Version 1.7.12 and earlier kept it per project; a project's own value
// applies until the shared file exists, and is ignored from then on.
const SHARED_DISPLAY = ['effects', 'autoCloseChecklist', 'outputSpeed', 'progressSounds', 'autoTranslate'];
const displayPath = ctx => `${ctx.archiveRoot.replace(/\/+$/, '')}/display.json`;
const displayOf = value => Object.fromEntries(SHARED_DISPLAY.map(key => [key, typeof value?.[key] === 'boolean' ? value[key] : undefined]));
async function savedDisplay($, ctx) {
  const path = displayPath(ctx);
  if (!await $.fs.exists(path)) return null;
  // A damaged file means the defaults: how things look never stops the plugin.
  try { return displayOf(JSON.parse(await $.fs.read(path))); } catch { return displayOf(null); }
}
export async function withDisplaySettings($, ctx, settings) {
  try { return { ...settings, ...await savedDisplay($, ctx) }; } catch { return settings; }
}

// Off by default, these were turned on where they were wanted; animations the other way round.
async function projectDisplays($, ctx) {
  const root = `${ctx.archiveRoot.replace(/\/+$/, '')}/projects`, found = {};
  if (!await $.fs.exists(root)) return found;
  for (const entry of await $.fs.list(root)) {
    if (!/^[a-f0-9]{64}$/.test(entry.name)) continue;
    let value;
    try { value = displayOf(await loadProjectSettings($, { ...ctx, projectId: entry.name })); } catch { continue; }
    for (const key of SHARED_DISPLAY) if (value[key] === (key !== 'effects')) found[key] = value[key];
  }
  return found;
}
async function editDisplay($, ctx, edit) {
  return withProjectLock($, { ...ctx, projectId: 'arbiter-display' }, async locked => {
    const saved = await savedDisplay($, ctx), next = edit(saved ?? await projectDisplays($, ctx), saved !== null);
    if (next) await replaceFile($, locked, displayPath(ctx), JSON.stringify(displayOf(next), null, 2) + '\n');
  });
}
export async function setDisplay($, ctx, key, value) {
  await editDisplay($, ctx, latest => ({ ...latest, [key]: value }));
}
// Once per profile: what the person had chosen in any project becomes the shared choice.
export async function shareDisplaySettings($, ctx) {
  if (!await $.fs.exists(displayPath(ctx))) await editDisplay($, ctx, (latest, exists) => exists ? null : latest);
}

const LOCK_STALE_MS = 10000;
const LOCK_TRIES = 60;
const LOCK_STALE_LOOKS = 20;
export const PROJECT_LOCK_BUSY = 'ARBITER_PROJECT_LOCK_BUSY';
const lockBusy = () => Object.assign(new Error(t('settings.projectLockBusy')), { code: PROJECT_LOCK_BUSY });
async function pause($, ms) {
  try { await $.clock.sleep(ms); } catch { /* Without a clock the next try follows at once. */ }
}

// Read, edit and write the preferences under a lock shared by every session, so
// two sessions changing rules at once never lose either change. The lock is a
// hard link, created only if absent.
async function editProjectSettings($, ctx, edit, recoverInvalid=false) {
  return withProjectLock($, ctx, async ctx => {
    let latest;
    try{latest=await loadProjectSettings($,ctx);}
    catch(error){
      if(!recoverInvalid || error.code!==INVALID_PREFERENCES)throw error;
      const {settings,dropped}=error.salvaged ?? {settings:validate({}),dropped:[]};
      latest=await withAutoReviews($,ctx,dropped.includes('hardened')?{...settings,hardened:false}:settings);
    }
    return await saveProjectSettings($,ctx,edit(latest));
  });
}

// Run work under the project's lock: no other session changes its preferences,
// or the project files Arbiter writes for the person, at the same time. A holder can be stopped for
// longer than its lock lasts, by a computer that sleeps for one, so a lock is taken over only when it
// is old and stays unchanged while its holder had time to go on. A holder that lost its lock all the
// same must not write any more: work gets the context with held, which throws then.
export async function withProjectLock($, ctx, work) {
  const path = settingsPath(ctx), lock = `${path}.lock`, token = crypto.randomUUID(), mine = `${lock}.${token}`;
  const holder = async () => { try { return await $.fs.read(lock); } catch { return null; } };
  const free = async owner => { if (await holder() === owner) await $.process.run(['/bin/rm', '-f', lock]); };
  const held = async () => { if (await holder() !== token) throw lockBusy(); await ctx.held?.(); };
  let lost = false;
  try {
    await $.fs.write(mine, token);
    for (let attempt = 0, seen = null, looks = 0; ; attempt += 1) {
      if ((await $.process.run(['/bin/ln', mine, lock])).exitCode === 0) break;
      // A deletion of the project's data took the token along: that says nothing about the lock.
      if (attempt < 2 * LOCK_TRIES && !await $.fs.exists(mine)) { lost = true; await $.fs.write(mine, token); continue; }
      if (attempt >= LOCK_TRIES) throw lockBusy();
      let old = null;
      try { if (Date.now() - (await $.fs.stat(lock)).mtimeMs > LOCK_STALE_MS) old = await holder(); } catch { /* The owner may be releasing it. */ }
      looks = old !== null && old === seen ? looks + 1 : 0;
      seen = old;
      if (looks >= LOCK_STALE_LOOKS) { await free(old); looks = 0; continue; }
      await pause($, 50);
    }
    try { return await work({ ...ctx, held }); }
    finally { await free(token); }
  } finally {
    await $.process.run(['/bin/rm', '-f', mine]);
    if (lost) await dropEmptyFolders($, ctx);
  }
}
// A session that waited while the data was deleted made its folders again for the token.
async function dropEmptyFolders($, ctx) {
  const root = ctx.archiveRoot.replace(/\/+$/, '');
  try {
    for (const path of [`${root}/projects/${ctx.projectId}`, `${root}/projects`, root, root.slice(0, root.lastIndexOf('/'))]) {
      if ((await $.process.run(['/bin/rmdir', path])).exitCode !== 0) return;
    }
  } catch { /* An empty folder says nothing. */ }
}

// AGENTS.md takes precedence. Only follow an instruction link inside the repo.
export async function projectInstructionFile($, ctx) {
  const root = ctx.projectRoot.replace(/\/+$/, '');
  const agents = `${root}/AGENTS.md`;
  const hasAgents = await $.fs.exists(agents);
  const path = hasAgents ? agents : `${root}/CLAUDE.md`;
  if (!hasAgents && !await $.fs.exists(path)) return { root, target: path, exists: false };
  const info = await $.fs.stat(path, { resolve: true });
  const target = info.realPath || path;
  if (!target.startsWith(root + '/')) throw new Error('The instruction file links outside the project');
  if (info.kind !== 'file') throw new Error('The instruction file is not a file');
  return { root, target, exists: true };
}

export async function updateProjectSettings($,ctx,edit){return editProjectSettings($,ctx,edit);}

// Reset only rules under the same cross-session lock. A real IO failure never
// authorizes replacing valid, unread preferences with defaults.
export async function resetProjectRules($,ctx){
  return editProjectSettings($,ctx,latest=>({...latest,disabledRules:[],enabledRules:[],rules:[]}),true);
}

function enabled(rule, settings) {
  return rule.optional ? settings.enabledRules.includes(rule.id) : !settings.disabledRules.includes(rule.id);
}

export function listRules(settings) {
  const value = validate(settings);
  return [...BUILTINS.map(rule => ({ ...rule, enabled: enabled(rule, value) })),
    ...value.rules.map(rule => ({ ...rule, source: 'user', enabled: true }))];
}

// Switch one built-in rule on or off, whichever list holds its switch.
export function switchBuiltin(settings, id, on) {
  const value = validate(settings), rule = BUILTINS.find(item => item.id === id);
  if (!rule) throw new Error('Unknown built-in rule');
  const list = rule.optional ? 'enabledRules' : 'disabledRules';
  const others = value[list].filter(item => item !== id);
  return { ...value, [list]: on === Boolean(rule.optional) ? [...others, id] : others };
}

// A search tests the same few rules on thousands of files.
const expressions = new Map();
function expressionOf(pattern, anyCase) {
  const key = (anyCase ? 'i:' : 'c:') + pattern;
  if (expressions.has(key)) return expressions.get(key);
  let expression = '';
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index];
    if (character === '*' && pattern[index + 1] === '*') {
      index += 1;
      if (pattern[index + 1] === '/') { index += 1; expression += '(?:.*/)?'; }
      else expression += '.*';
    } else if (character === '*') expression += '[^/]*';
    else expression += character.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  if (expressions.size >= 500) expressions.clear();
  expressions.set(key, new RegExp(`^${expression}$`, anyCase ? 'i' : ''));
  return expressions.get(key);
}
// Paths go by whatever case and Unicode form, as most macOS and Windows disks do: a folder that is not there yet
// has no spelling to look up. It can only protect more, never less.
const matches = (pattern, target, path) => path ? expressionOf(pattern.normalize('NFC'), true).test(normalizeTarget(target).normalize('NFC')) : expressionOf(pattern, false).test(normalizeTarget(target));
export const PATH_ACTIONS = new Set(['file.write', 'fs.remove', 'git.discard', 'file.external', 'file.protected', 'file.arbiter']);

// A command pattern is literal text where * stands for any run of characters. Each part is looked for once, after the
// one before it: a regular expression with several .* can take for ever on a long command.
function matchesCommand(pattern, command) {
  const text = normalizeCommand(command), [first, ...parts] = pattern.split('*'), last = parts.pop();
  if (last === undefined) return text === first;
  if (!text.startsWith(first) || text.length < first.length + last.length || !text.endsWith(last)) return false;
  let at = first.length;
  for (const part of parts) {
    at = text.indexOf(part, at);
    if (at < 0) return false;
    at += part.length;
  }
  return at <= text.length - last.length;
}
// src: a rule against removing a folder is about all that lies in it. One about writing src is about that name alone.
const below = pattern => pattern.split('/').at(-1).includes('*') || pattern === '.' || pattern === '/' ? null : pattern + '/**';
// What a path pattern cannot say, though it looks as if it did: such a rule would never hold.
const unsupported = ({ action, target }) => PATH_ACTIONS.has(action) && typeof target === 'string' && (/\?|\{[^{}]*,[^{}]*\}/.test(target) || /[*\/][^,]*,\s*\S*[*\/]/.test(target));
function supported(rule) {
  if (unsupported(rule)) throw new Error('Unsupported target pattern');
  return rule;
}

export function ruleApplies(rule, action) {
  if (action?.action !== rule.action) return false;
  const target = typeof action.target === 'string' ? action.target : '';
  if (rule.action === COMMAND_ACTION) return matchesCommand(rule.target, target);
  if (['git.push','git.force-push'].includes(rule.action)) {
    const branch = target.replace(/^(?:refs\/)?heads\//, '');
    const pattern = rule.target.replace(/^(?:(?:refs\/)?heads\/|refs\/remotes\/origin\/|origin\/)/, '');
    return matches(rule.target, target, false) || matches(pattern, branch, false) ||
      (typeof action.relativeTarget === 'string' && matches(rule.target, action.relativeTarget, false));
  }
  const path = PATH_ACTIONS.has(rule.action), inside = rule.action === 'fs.remove' && below(rule.target);
  if (inside && (matches(inside, target, true) || typeof action.relativeTarget === 'string' && matches(inside, action.relativeTarget, true))) return true;
  // hits: the rules the gate has found to name this place by another path.
  return Boolean(action.hits?.includes(rule.id)) || matches(rule.target, target, path) ||
    (typeof action.relativeTarget === 'string' && matches(rule.target, action.relativeTarget, path));
}

// effect is what the gate does: allow, ask, or deny. severe marks a jail rule.
// matched lists the classified actions some enabled rule applies to.
// exempt(rule, action): true where a rule is waived for one action, as a trusted
// folder waives the built-in outside-the-project question but no custom rule.
export function matchRules(actions, settings, exempt = () => false) {
  if (!Array.isArray(actions)) throw new Error('Expected classified actions');
  const hits = (rule, action) => !exempt(rule, action) && ruleApplies(rule, action);
  const rules = listRules(settings).filter(rule => rule.enabled && actions.some(action => hits(rule, action)));
  const blocking = rules.filter(rule => rule.effect !== 'ask');
  const decisive = blocking.length ? blocking : rules;
  return { effect: blocking.length ? 'deny' : rules.length ? 'ask' : 'allow', rules,
    severe: rules.some(rule => rule.effect === 'jail'),
    matched: actions.filter(action => decisive.some(rule => hits(rule, action))) };
}

export function createUserRule(settings, rule) {
  const value=validate(settings);
  return validate({...value,rules:[...value.rules,supported(rule)]});
}
function editableRule(settings,id,expected) {
  const value=validate(settings),rule=value.rules.find(item=>item.id===id);
  if(!rule)throw new Error('Custom rule no longer exists; reopen the list.');
  if(expected && ['id','action','target','effect'].some(field=>rule[field]!==expected[field]))throw new Error('Custom rule changed in another view; reopen it before saving.');
  return {value,rule};
}
export function updateUserRule(settings,id,changes,expected) {
  const {value,rule}=editableRule(settings,id,expected),next={...rule,...changes,id};
  // One saved by an earlier version can still get another effect.
  if(next.target!==rule.target || next.action!==rule.action)supported(next);
  return validate({...value,rules:value.rules.map(item=>item.id===id?next:item)});
}
export function deleteUserRule(settings,id,expected) {
  const {value}=editableRule(settings,id,expected);
  return {...value,rules:value.rules.filter(rule=>rule.id!==id)};
}
