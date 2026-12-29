// /arbiter update: refresh the marketplace this copy was installed from, then
// update it with the Claude Code CLI. The new version loads after a restart.
import { t } from './i18n.js';
import { configRoot, realPath } from './context.js';
import { repositoryRoot, sameRepository } from './forensics.js';

const TIMEOUT_MS = 120000;
const OFFICIAL_PLUGIN = 'agent-arbiter@agent-arbiter';
const MANIFEST = 'https://raw.githubusercontent.com/DNDark12/agent-arbiter/main/plugins/agent-arbiter/.claude-plugin/plugin.json';
const versionParts = value => typeof value === 'string' && /^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(value) ? value.split('.').map(Number) : null;
const trim = path => typeof path === 'string' ? path.replace(/\/+$/, '') : '';

async function installations($) {
  const data = JSON.parse(await $.fs.read(`${await configRoot($)}/plugins/installed_plugins.json`));
  const plugins = data?.plugins && typeof data.plugins === 'object' ? data.plugins : {};
  return Object.entries(plugins).flatMap(([id, list]) => Array.isArray(list) ? list.map(entry => ({ ...entry, id })) : []);
}

const sameInstall = (left, right) => left.id === right.id && left.scope === right.scope &&
  (left.scope === 'user' || left.projectPath === right.projectPath);

// The installations whose files may be running now: those in this very folder, and those of the same plugin
// in a folder beside it, where an update has moved them on. A copy loaded from a source folder has
// none, and is updated from that source instead.
async function candidates($) {
  const root = trim($.plugin.root), above = path => path.slice(0, path.lastIndexOf('/'));
  try {
    const valid = (await installations($)).filter(entry => /^[^@\s]+@[^@\s]+$/.test(entry.id)), runs = entry => trim(entry.installPath) === root;
    const beside = root.includes('/plugins/cache/') ? valid.filter(entry => !runs(entry) && above(trim(entry.installPath)) === above(root)) : [];
    return [valid.filter(runs), beside];
  } catch { return [[], []]; }
}

// The same place in another checkout of the repository: how deep in it the installation lies, else 0. Two
// folders of one checkout are not that.
async function otherCheckout($, session, installed) {
  if (!await sameRepository($, session, installed)) return 0;
  const here = await repositoryRoot($, session), there = await repositoryRoot($, installed);
  const inside = installed.slice(there.length) + '/';
  return here !== there && (session.slice(here.length) + '/').startsWith(inside) ? inside.length : 0;
}

// Two projects can have the same version from the same folder: the one that is open counts, or another
// the person's own installation or the managed one, then one for another checkout of its repository,
// the running copy first. null when none tells.
export async function currentInstall($) {
  const [running, beside] = await candidates($);
  let project = '';
  try { project = trim(await $.session.root()); } catch { /* Only the installations tell. */ }
  const found = [...running, ...beside];
  const own = found.filter(entry => ['local', 'project'].includes(entry.scope) && trim(entry.projectPath));
  // The real folders decide: a folder above the path that is shown need not lie above the project.
  const shown = own.filter(entry => (project + '/').startsWith(trim(entry.projectPath) + '/'));
  // depth: how near an installation is to the open folder, by the paths that chose it.
  const depth = new Map();
  let scoped = [];
  const personal = found.find(entry => entry.scope === 'user') ?? found.find(entry => entry.scope === 'managed');
  let elsewhere = false;
  if (project && own.length) {
    const here=trim(await realPath($,project));
    const real = new Map(await Promise.all(own.map(async entry => [entry, trim(await realPath($,entry.projectPath))])));
    scoped = own.filter(entry => (here + '/').startsWith(real.get(entry) + '/'));
    for (const entry of scoped) depth.set(entry, real.get(entry).length);
    // A linked worktree can lie beside its project, and the displayed path may hide its Git directory.
    if (!scoped.length && (!personal || shown.length)) {
      for (const entry of own) {
        const inside = await otherCheckout($, here, real.get(entry));
        if (inside) { scoped.push(entry); depth.set(entry, inside); }
      }
      elsewhere = scoped.length > 0;
      if (elsewhere && personal) return personal;
    }
    if (!scoped.length) for (const entry of shown) { scoped.push(entry); depth.set(entry, trim(entry.projectPath).length); }
  }
  const runs = entry => Number(Boolean(elsewhere) && running.includes(entry));
  scoped.sort((left, right) => runs(right) - runs(left) || depth.get(right) - depth.get(left) ||
    Number(right.scope === 'local') - Number(left.scope === 'local') || Number(shown.includes(right)) - Number(shown.includes(left)));
  return scoped[0] ?? personal ?? null;
}

async function runningVersion($) {
  try {
    const manifest = JSON.parse(await $.fs.read(`${$.plugin.root}/.claude-plugin/plugin.json`));
    if (manifest.name === 'agent-arbiter' && versionParts(manifest.version)) return manifest.version;
  } catch { /* The folder is named after its version. */ }
  const folder = trim($.plugin.root).split('/').at(-1);
  return versionParts(folder) ? folder : null;
}
export async function loadedVersion($) { return await runningVersion($) ?? (await currentInstall($))?.version ?? null; }

// A read-only check. Use a fixed public URL and never send credentials or session data.
export async function updateAvailability($) {
  try {
    if (await $.env.get('CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC')) return { status: 'disabled' };
    const install = await currentInstall($);
    const installed = versionParts(install?.version);
    if (install?.id !== OFFICIAL_PLUGIN || !installed) return { status: 'unsupported' };
    const response = await $.http.fetch(MANIFEST);
    if (!response.ok || typeof response.text !== 'string' || response.text.length > 20000) return { status: 'failed' };
    const manifest = JSON.parse(response.text), remote = versionParts(manifest.version);
    if (manifest.name !== 'agent-arbiter' || !remote) return { status: 'failed' };
    const different = remote.findIndex((part, index) => part !== installed[index]);
    return { status: different >= 0 && remote[different] > installed[different] ? 'available' : 'current', version: manifest.version };
  } catch { return { status: 'failed' }; }
}

// Where the Claude Code CLI may be, best first. The desktop app runs its own
// copy that is not on PATH and sets CLAUDE_CODE_EXECPATH only for its children,
// so the engine's own executable is asked for as well.
export async function executables($) {
  const found = [];
  const add = path => { if (typeof path === 'string' && path && !found.includes(path)) found.push(path); };
  add(await $.env.get('CLAUDE_CODE_EXECPATH'));
  add(await engineExecutable($));
  add('claude');
  return found;
}

// The engine's own executable: the parent of a command it starts. Only the
// shell's own $PPID and absolute tools are used, so nothing on PATH runs, and
// the answer must be a real file named claude.
async function engineExecutable($) {
  try {
    const shell = await $.process.run(['/bin/sh', '-c', 'echo "$PPID"'], { timeoutMs: 5000 });
    const pid = String(shell.stdout ?? '').trim();
    if (shell.exitCode !== 0 || !/^[1-9][0-9]*$/.test(pid)) return null;
    let path = null;
    try { path = (await $.fs.stat(`/proc/${pid}/exe`, { resolve: true })).realPath ?? null; } catch { /* Not Linux. */ }
    if (!path) {
      const ps = await $.process.run(['/bin/ps', '-o', 'comm=', '-p', pid], { timeoutMs: 5000 });
      path = ps.exitCode === 0 ? String(ps.stdout ?? '').trim() : null;
    }
    if (!path?.startsWith('/') || path.split('/').at(-1) !== 'claude') return null;
    const file = await $.fs.stat(path, { resolve: true });
    return file.kind === 'file' ? file.realPath || path : null;
  } catch { return null; }
}

const tail = result => String(result.stderr || result.stdout || '').trim().split('\n').slice(-3).join(' ').slice(0, 400);

export async function updatePlugin($) {
  const install = await currentInstall($);
  if (!install) {
    const projects = [...new Set((await candidates($)).flat().map(entry => entry.projectPath).filter(Boolean))];
    return projects.length ? t('update.otherProjects', { projects: projects.join(', ') }) : t('update.notInstalled');
  }
  const marketplace = install.id.slice(install.id.indexOf('@') + 1);
  // A project or local install is updated from its own project folder.
  const init = { timeoutMs: TIMEOUT_MS, ...(install.scope !== 'user' && install.projectPath ? { cwd: install.projectPath } : {}) };
  const steps = [
    ['marketplace update', ['plugin', 'marketplace', 'update', marketplace]],
    ['plugin update', ['plugin', 'update', install.id, ...(install.scope ? ['--scope', install.scope] : [])]],
  ];
  let programs = await executables($), failure = '';
  for (const [step, args] of steps) {
    let result = null;
    // The first step keeps the first executable that starts; the second reuses it.
    while (!result && programs.length) {
      try { result = await $.process.run([programs[0], ...args], init); }
      catch (error) { failure = String(error?.message || error).slice(0, 400); programs = programs.slice(1); }
    }
    if (!result) return t(step === steps[0][0] ? 'update.noCli' : 'update.failed', { step, code: '-', detail: failure });
    programs = programs.slice(0, 1);
    if (result.exitCode !== 0) return t('update.failed', { step, code: result.exitCode, detail: tail(result) });
  }
  let after = null;
  try { after = (await installations($)).find(entry => sameInstall(entry, install)) ?? null; } catch { /* Report what is known. */ }
  // Until a restart the version that runs is the one before the last update.
  const version = after?.version ?? install.version, from = await runningVersion($) ?? install.version;
  return version === from ? t('update.current', { version, marketplace }) : t('update.done', { from, to: version });
}
