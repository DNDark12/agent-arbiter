// The parts of the host the plugin uses, on a disk in memory: fast enough for thousands of runs.
import { createHash } from 'node:crypto';
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// The plugin as another session runs it: the same code, with caches and notes of its own.
export async function anotherSession(t) {
  const folder = await mkdtemp(join(tmpdir(), 'arbiter-session-')); t.after(() => rm(folder, { recursive: true, force: true }));
  await cp(new URL('../plugins/agent-arbiter/hooks', import.meta.url), `${folder}/hooks`, { recursive: true });
  await writeFile(`${folder}/package.json`, '{"type":"module"}');
  return name => import(pathToFileURL(`${folder}/hooks/${name}`).href);
}

// step: the file system keeps times in steps of so many milliseconds.
export function memoryDisk(now, { step = 0 } = {}) {
  const files = new Map(), dirs = new Set(['/']), links = new Map(), state = { blocked: false, calls: 0 };
  const parent = path => path.slice(0, path.lastIndexOf('/')) || '/';
  // A folder changes when a name in it comes or goes. Without a step no two changes happen at the same time.
  const kept = time => step ? Math.floor(time / step) * step : time;
  const changed = new Map(); let changes = 0; const touch = path => changed.set(parent(path), kept(now() + (changes += 1) / 1000));
  const mkdir = path => { for (let at = path; !dirs.has(at); at = parent(at)) { dirs.add(at); touch(at); } };
  // links: a name that stands for another file, as CLAUDE.md in a dotfiles folder. Folders are never links here.
  const real = path => { for (let left = 8; left && links.has(path); left -= 1) path = links.get(path); return path; };
  const put = (path, text) => { path = real(path); mkdir(parent(path)); if (!files.has(path)) touch(path); files.set(path, { text, mtimeMs: kept(now()), version: (files.get(path)?.version ?? 0) + 1 }); };
  const missing = path => Object.assign(new Error('ENOENT ' + path), { code: 'ENOENT' });
  const check = path => { state.calls += 1; if (state.blocked && path.includes('/quarantine/')) throw new Error('EIO ' + path); };
  const info = path => { if (links.has(path)) return { ...info(real(path)), isLink: true, realPath: real(path) };
    const file = files.get(path); if (!file && !dirs.has(path)) throw missing(path);
    return { kind: file ? 'file' : 'dir', isLink: false, realPath: path, mtimeMs: file?.mtimeMs ?? changed.get(path) ?? 0, ctimeMs: file?.version ?? 0, size: file?.text.length ?? 0, version: file?.version ?? 1 }; };
  const fs = { stat: async path => { check(path); return info(path); }, read: async path => { check(path); if (!files.has(real(path))) throw missing(path); return files.get(real(path)).text; },
    exists: async path => { state.calls += 1; return files.has(real(path)) || dirs.has(real(path)); },
    write: async (path, text, options) => { path = real(path); const version = files.get(path)?.version ?? 0;
      if (options?.ifVersion !== undefined && options.ifVersion !== version) return { isSet: false, version }; put(path, text); return { isSet: true, version: version + 1 }; },
    list: async path => { check(path); if (!dirs.has(path)) throw missing(path); const names = new Set();
      for (const item of [...files.keys(), ...dirs]) if (item !== '/' && parent(item) === path) names.add(item); return [...names].map(item => ({ name: item.slice(item.lastIndexOf('/') + 1), ...info(item) })); } };
  const run = async ([command, ...rest]) => { state.calls += 1; const args = rest.filter(arg => !arg.startsWith('-')), name = command.split('/').at(-1); let exitCode = 0;
    if (name === 'mkdir') { if (!rest.includes('-p') && dirs.has(args[0])) exitCode = 1; else mkdir(args[0]); }
    else if (name === 'ln') { if (!files.has(args[0]) || files.has(args[1])) exitCode = 1; else { mkdir(parent(args[1])); touch(args[1]); files.set(args[1], { ...files.get(args[0]) }); } }
    else if (name === 'mv') { if (!files.has(args[0]) || rest.includes('-n') && files.has(args[1])) exitCode = files.has(args[0]) ? 0 : 1; else { files.set(args[1], files.get(args[0])); files.delete(args[0]); touch(args[0]); touch(args[1]); } }
    else if (name === 'rmdir') { if ([...files.keys(), ...dirs].some(item => item.startsWith(args[0] + '/'))) exitCode = 1; else { dirs.delete(args[0]); touch(args[0]); } }
    else if (name === 'rm') { for (const target of args) if (links.delete(target)) touch(target); else for (const item of [...files.keys(), ...dirs]) if (item === target || rest.includes('-rf') && item.startsWith(target + '/')) { files.delete(item); if (rest.includes('-rf')) dirs.delete(item); touch(item); } }
    else if (name === 'lsof') exitCode = 1; // No program has any file open, unless a test says so.
    else if (name === 'sh' && rest[2] === 'prune') {
      const [base, ...folders] = rest.slice(3);
      for (const folder of folders) await run(['/bin/rmdir', `${base}/${folder}`]);
    }
    else if (name === 'sh') { // The deletion: names in a folder below the first argument.
      const [base, folder, ...names] = rest.slice(3);
      return run(['/bin/rm', '-rf', '--', ...names.map(item => [base, folder, item].filter(Boolean).join('/'))]); }
    else exitCode = 1;
    return { exitCode, stdout: '', stderr: '' }; };
  // Lets something else happen before the nth call on the disk from now: another session, say.
  const interrupt = (count, work) => { state.pending = { left: count, work }; };
  const pause = async () => { const { pending } = state; if (pending && pending.left-- <= 0) { state.pending = null; await pending.work(); } };
  for (const key of Object.keys(fs)) { const call = fs[key]; fs[key] = async (...args) => { await pause(); return call(...args); }; }
  return { files, dirs, links, state, put, mkdir, fs, interrupt, run: async args => { await pause(); return run(args); } };
}

export function memoryHost({ root, config, disk, model, session = () => 's', sleep = () => {} }) {
  const quiet = async () => {};
  return { plugin: { root }, clock: { sleep: async ms => { sleep(ms); await new Promise(setImmediate); } }, settings: { read: async () => ({}) }, tool: { list: async () => [] }, command: { register: quiet },
    session: { root: async () => root, cwd: async () => root, id: async () => session(), repo: async () => null, surfaces: async () => ['terminal'], version: async () => ({ version: '2.1.342' }), model: async () => 'm' },
    env: { get: async key => key === 'CLAUDE_CONFIG_DIR' ? config : undefined }, ui: { ask: async (_question, options) => options.at(-1), toast() {}, invalidate() {}, status() {}, log: quiet },
    fs: disk.fs, process: { run: disk.run }, model: { complete: model } };
}

// Hashes at once, so that a turn of the event loop shows all background work. Returns the undo.
export function fastDigest() {
  const digest = crypto.subtle.digest;
  crypto.subtle.digest = async (_name, data) => { const bytes = createHash('sha256').update(Buffer.from(data.buffer ?? data, data.byteOffset ?? 0, data.byteLength)).digest(); return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength); };
  return () => { crypto.subtle.digest = digest; };
}

// Work left running in the background is done once the disk stays quiet.
export async function quietDisk(disk) {
  for (let seen = -1; seen !== disk.state.calls;) { seen = disk.state.calls; for (let turn = 0; turn < 3; turn += 1) await new Promise(setImmediate); }
}
