import test from 'node:test';
import assert from 'node:assert/strict';
import { posix } from 'node:path';
import { currentInstall, updatePlugin } from '../plugins/agent-arbiter/hooks/update.js';
import { handleCourt } from '../plugins/agent-arbiter/hooks/controls.js';
import { setLanguage } from '../plugins/agent-arbiter/hooks/i18n.js';

const CONFIG = '/home/me/.claude';
const ROOT = `${CONFIG}/plugins/cache/agent-arbiter/agent-arbiter/1.2.0`;
const INSTALLED = `${CONFIG}/plugins/installed_plugins.json`;
const DESKTOP = '/Apps/Claude/claude-code/2.1.326/claude.app/Contents/MacOS/claude';

// execPath: CLAUDE_CODE_EXECPATH, unset in the engine's own environment on the
// desktop app. parent: what the engine's executable reads as. onPath: whether
// a bare `claude` starts.
function host({ root = ROOT, scope = 'user', projectPath, exit = {}, next = '1.2.1',
  execPath, parent = DESKTOP, onPath = false } = {}) {
  const entry = version => ({ scope, installPath: `${CONFIG}/plugins/cache/agent-arbiter/agent-arbiter/${version}`, version, ...(projectPath ? { projectPath } : {}) });
  let installed = { version: 2, plugins: { 'agent-arbiter@agent-arbiter': [entry('1.2.0')], 'other@elsewhere': [{ scope: 'user', installPath: '/x', version: '9' }] } };
  const runs = [];
  const $ = {
    plugin: { root, name: 'agent-arbiter' },
    env: { get: async key => ({ CLAUDE_CONFIG_DIR: CONFIG, CLAUDE_CODE_EXECPATH: execPath })[key] },
    fs: { read: async path => { if (path !== INSTALLED) throw new Error('missing'); return JSON.stringify(installed); },
      stat: async path => { if (path !== parent) throw new Error('ENOENT'); return { kind: 'file', realPath: parent }; } },
    process: { run: async (argv, init) => {
      if (argv[0] === '/bin/sh') return { exitCode: 0, stdout: '4242\n', stderr: '' };
      if (argv[0] === '/bin/ps') return { exitCode: 0, stdout: argv.at(-1) === '4242' ? `${parent}\n` : '', stderr: '' };
      if (argv[0] === 'claude' && !onPath) throw new Error('ENOENT: Executable not found in $PATH: "claude"');
      runs.push({ argv, init });
      const step = argv.slice(1, 3).join(' ');
      if (exit[step]) return { exitCode: exit[step], stdout: '', stderr: 'network down' };
      if (step === 'plugin update') installed = { ...installed, plugins: { ...installed.plugins, 'agent-arbiter@agent-arbiter': [entry(next)] } };
      return { exitCode: 0, stdout: '', stderr: '' };
    } },
  };
  return { $, runs };
}

test('on the desktop app, update runs the engine\'s own CLI: no claude on PATH, no CLAUDE_CODE_EXECPATH', async () => {
  setLanguage('en');
  const { $, runs } = host();
  assert.equal(await updatePlugin($), 'Agent Arbiter updated from 1.2.0 to 1.2.1. Restart Claude Code to load it.');
  assert.deepEqual(runs.map(run => run.argv), [
    [DESKTOP, 'plugin', 'marketplace', 'update', 'agent-arbiter'],
    [DESKTOP, 'plugin', 'update', 'agent-arbiter@agent-arbiter', '--scope', 'user'],
  ]);
  assert.ok(runs.every(run => run.init.timeoutMs === 120000 && run.init.cwd === undefined));
});

test('CLAUDE_CODE_EXECPATH comes first when the engine has it', async () => {
  const { $, runs } = host({ execPath: '/opt/claude' });
  await updatePlugin($);
  assert.ok(runs.every(run => run.argv[0] === '/opt/claude'));
});

test('a CLI run by node is not taken for the engine: claude on PATH is used', async () => {
  const { $, runs } = host({ parent: '/usr/local/bin/node', onPath: true });
  await updatePlugin($);
  assert.ok(runs.length === 2 && runs.every(run => run.argv[0] === 'claude'));
});

test('with no CLI to start, update says so instead of a raw error', async () => {
  setLanguage('en');
  const { $, runs } = host({ parent: '/usr/local/bin/node' });
  assert.match(await updatePlugin($), /^Agent Arbiter could not find the Claude Code CLI\. .*ENOENT/);
  assert.equal(runs.length, 0);
});

test('update says when the newest version is already installed', async () => {
  setLanguage('en');
  const { $ } = host({ next: '1.2.0' });
  assert.equal(await updatePlugin($), 'Agent Arbiter 1.2.0 is already the newest version in the agent-arbiter marketplace.');
});

test('a local install is updated from its project folder', async () => {
  const { $, runs } = host({ scope: 'local', projectPath: '/work/app' });
  $.session = { root: async () => '/work/app' };
  await updatePlugin($);
  assert.deepEqual(runs[1].argv.slice(-2), ['--scope', 'local']);
  assert.ok(runs.every(run => run.init.cwd === '/work/app'));
});

test('a non-Git project opened through a symlink keeps its own local installation',async ()=>{
 const {$,runs}=host({scope:'local',projectPath:'/work/actual'});
 $.session={root:async()=>'/work/alias'};
 const stat=$.fs.stat;
 $.fs.stat=async path=>path==='/work/alias'?{kind:'dir',realPath:'/work/actual'}:stat(path);
 await updatePlugin($);
 assert.equal(runs[1]?.init.cwd,'/work/actual');
});

test('linked project scopes prefer the deepest real directory and then the local install',async ()=>{
 const {$}=host();
 const roots = new Map([
  ['/open','/work/app/src'],
  ['/long-alias-to-work','/work'],
  ['/app','/work/app'],
  ['/same-app','/work/app'],
 ]);
 $.session={root:async()=>'/open'};
 $.fs.stat=async path=>({kind:'dir',realPath:roots.get(path)});
 const installs=[
  {scope:'local',projectPath:'/long-alias-to-work'},
  {scope:'project',projectPath:'/same-app'},
  {scope:'local',projectPath:'/app'},
 ].map(entry=>({...entry,installPath:ROOT,version:'1.2.0'}));
 $.fs.read=async()=>JSON.stringify({plugins:{'agent-arbiter@agent-arbiter':installs}});
 assert.equal((await currentInstall($))?.projectPath,'/app');
});

test('a parent folder of the shown path does not hide the installation of the real folder',async ()=>{
 const {$}=host(),roots=new Map([['/work/links','/work/links'],['/work/links/app','/srv/app'],['/work/links/app/src','/srv/app/src'],['/srv/app','/srv/app']]);
 let open='/work/links/app',installs=[];
 $.session={root:async()=>open};
 $.fs.stat=async path=>({kind:'dir',realPath:roots.get(path)});
 $.fs.read=async()=>JSON.stringify({plugins:{'agent-arbiter@agent-arbiter':installs.map(entry=>({...entry,installPath:ROOT,version:'1.2.0'}))}});
 const parent={scope:'project',projectPath:'/work/links'},real={scope:'local',projectPath:'/srv/app'},shown={scope:'local',projectPath:'/work/links/app'};
 for(const [at,list,expected] of [['/work/links/app',[parent,real],real],['/work/links/app',[real,parent],real],['/work/links/app/src',[parent,real],real],
  ['/work/links/app',[parent],parent],['/work/links/app',[parent,real,shown],shown],['/work/links/app',[parent,shown,real],shown],['/work/links',[parent,real],parent]]){
  open=at;installs=list;
  assert.equal((await currentInstall($))?.projectPath,expected.projectPath,at+' '+list.map(entry=>entry.projectPath));
 }
});

test('where only the shown path tells, the nearest folder above it counts, however long the real paths are',async ()=>{
 const {$}=host(),roots=new Map([['/w/app/src','/srv/src'],['/w','/a/very/long/real/folder'],['/w/app','/b']]);
 const parent={scope:'local',projectPath:'/w'},near={scope:'project',projectPath:'/w/app'};
 $.session={root:async()=>'/w/app/src'};
 $.fs.stat=async path=>({kind:'dir',realPath:roots.get(path)});
 for(const list of [[parent,near],[near,parent]]){
  $.fs.read=async()=>JSON.stringify({plugins:{'agent-arbiter@agent-arbiter':list.map(entry=>({...entry,installPath:ROOT,version:'1.2.0'}))}});
  assert.equal((await currentInstall($))?.projectPath,'/w/app');
 }
});

test('a failed marketplace refresh stops before the plugin is touched', async () => {
  setLanguage('en');
  const { $, runs } = host({ exit: { 'plugin marketplace': 1 } });
  assert.equal(await updatePlugin($), 'Agent Arbiter update stopped at marketplace update (exit 1): network down');
  assert.equal(runs.length, 1);
});

test('a copy loaded from a source folder is not updated', async () => {
  setLanguage('en');
  const { $, runs } = host({ root: '/src/agent-arbiter/extension' });
  assert.match(await updatePlugin($), /not installed from a marketplace/);
  assert.equal(runs.length, 0);
});

test('opt-in update check respects traffic restrictions and only reads the official manifest', async () => {
  const { updateAvailability } = await import('../plugins/agent-arbiter/hooks/update.js');
  const { $, runs } = host();
  let reads = 0, restricted = '1';
  const env = $.env.get;
  $.env.get = async key => key === 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC' ? restricted : env(key);
  $.http = { fetch: async url => {
    reads++;
    assert.equal(url, 'https://raw.githubusercontent.com/DNDark12/agent-arbiter/main/plugins/agent-arbiter/.claude-plugin/plugin.json');
    return { ok:true, text:'{"name":"agent-arbiter","version":"1.10.0"}' };
  } };
  assert.equal((await updateAvailability($)).status, 'disabled');
  assert.equal(reads, 0);
  restricted = '';
  assert.deepEqual(await updateAvailability($), { status:'available', version:'1.10.0' });
  assert.equal(reads, 1);
  assert.equal(runs.length, 0);
});

test('only a person can run update: a plugin or SDK origin is refused', async () => {
  setLanguage('en');
  const { $, runs } = host();
  const { text } = await handleCourt($, { args: 'update', origin: { kind: 'plugin', name: 'other' } });
  assert.match(text, /Human composer\/bridge approval required/);
  assert.equal(runs.length, 0);
});

test('the engine is found with absolute tools only, and must be a file named claude', async () => {
  const seen = [];
  const { $ } = host({ parent: '/Apps/claude-wrapper/claude' });
  const run = $.process.run;
  $.process.run = async (argv, init) => { seen.push(argv[0]); return run(argv, init); };
  $.fs.stat = async () => { throw new Error('ENOENT'); };
  const { executables } = await import('../plugins/agent-arbiter/hooks/update.js');
  assert.deepEqual(await executables($), ['claude']);
  assert.ok(seen.every(path => path.startsWith('/')));
});

test('a second update before the restart says what waits, not that nothing was installed', async () => {
  setLanguage('en');
  const { $ } = host();
  await updatePlugin($);
  assert.equal(await updatePlugin($), 'Agent Arbiter updated from 1.2.0 to 1.2.1. Restart Claude Code to load it.');
});

test('with the same version installed for two projects, the open one is updated', async () => {
  setLanguage('en');
  const { $, runs } = host();
  const list = ['/work/other', '/work/app'].map(projectPath => ({ scope: 'project', projectPath, installPath: ROOT, version: '1.2.0' }));
  $.fs.read = async path => { if (path !== INSTALLED) throw new Error('missing'); return JSON.stringify({ plugins: { 'agent-arbiter@agent-arbiter': list } }); };
  $.session = { root: async () => '/work/app/api' };
  await updatePlugin($);
  assert.ok(runs.length === 2 && runs.every(run => run.init.cwd === '/work/app'));
  $.session.root = async () => '/work/third'; runs.length = 0;
  assert.match(await updatePlugin($), /none of which is this one: \/work\/other, \/work\/app\. Run/);
  assert.equal(runs.length, 0);
  list.push({ scope: 'user', installPath: ROOT, version: '1.2.0' });
  await updatePlugin($);
  assert.deepEqual(runs[1].argv.slice(-2), ['--scope', 'user']);
});

test('the version that runs, still installed for another project, does not stand for one that has moved on', async () => {
  const { $ } = host(), next = ROOT.replace(/[^/]+$/, '1.9.0');
  const other = { scope: 'project', projectPath: '/work/other', installPath: ROOT, version: '1.2.0' };
  let list = [];
  $.fs.read = async path => { if (path !== INSTALLED) throw new Error('missing'); return JSON.stringify({ plugins: { 'agent-arbiter@agent-arbiter': list } }); };
  $.session = { root: async () => '/work/app' };
  for (const own of [{ scope: 'user', installPath: next, version: '1.9.0' }, { scope: 'project', projectPath: '/work/app', installPath: next, version: '1.9.0' }])
    for (list of [[other, own], [own, other]]) assert.deepEqual(await currentInstall($), { ...own, id: 'agent-arbiter@agent-arbiter' }, own.scope);
  list = [{ scope: 'project', projectPath: '/work/app', installPath: next, version: '1.9.0' }, { scope: 'user', installPath: ROOT, version: '1.2.0' }];
  assert.equal((await currentInstall($)).scope, 'project');
  list = [other];
  assert.equal(await currentInstall($), null);
});

test('Update does not launch either CLI command for a single unrelated project installation', async () => {
  const { $, runs } = host({ scope: 'project', projectPath: '/work/other' });
  $.session = { root: async () => '/work/app' };
  assert.match(await updatePlugin($), /none of which is this one/);
  assert.deepEqual(runs, []);
});

// A git checkout with one linked worktree beside it, and a project of its own.
function repositories($, root) {
  const files = { '/work/app/.git': null, '/work/app-feature/.git': 'gitdir: /work/app/.git/worktrees/app-feature\n',
    '/work/app/.git/worktrees/app-feature/commondir': '../..\n', '/work/other/.git': null, '/work/app/.git/HEAD': 'ref: refs/heads/main\n',
    '/work/app/.git/worktrees/app-feature/HEAD': 'ref: refs/heads/feature\n', '/work/other/.git/HEAD': 'ref: refs/heads/main\n' };
  const folders = new Set(['/work/app', '/work/app-feature', '/work/app/apps', '/work/app/apps/api', '/work/app/apps/api/sub', '/work/app/apps/web', '/work/app-feature/apps', '/work/app-feature/apps/api', '/work/other', '/work/app/.git', '/work/other/.git', '/work/app/.git/worktrees/app-feature']);
  const { read, stat } = $.fs;
  $.fs.exists = async given => { const path = posix.normalize(given); return folders.has(path) || Object.hasOwn(files, path); };
  $.fs.read = async path => typeof files[posix.normalize(path)] === 'string' ? files[posix.normalize(path)] : read(path);
  $.fs.stat = async given => { const path = posix.normalize(given); return folders.has(path) ? { kind: 'dir', realPath: path } : Object.hasOwn(files, path) ? { kind: 'file', realPath: path } : stat(path); };
  $.session = { root: async () => root };
}

test('an install for a project covers a worktree beside it, and no unrelated project', async () => {
  setLanguage('en');
  for (const scope of ['project', 'local']) {
    const { $, runs } = host({ scope, projectPath: '/work/app' });
    repositories($, '/work/app-feature');
    assert.match(await updatePlugin($), /updated from 1\.2\.0 to 1\.2\.1/, scope);
    assert.equal(runs[1].init.cwd, '/work/app');
  }
  const { $, runs } = host({ scope: 'project', projectPath: '/work/app' });
  repositories($, '/work/other');
  assert.match(await updatePlugin($), /none of which is this one/);
  assert.equal(runs.length, 0);
});

test('a managed install is updated with its scope', async () => {
  setLanguage('en');
  const { $, runs } = host({ scope: 'managed' });
  assert.match(await updatePlugin($), /updated from/);
  assert.deepEqual(runs[1].argv.slice(-2), ['--scope', 'managed']);
});

// entries: [scope, projectPath, version]; the running copy is version `runs`.
function hosted(entries, root, runs = '1.2.0') {
  const folder = version => `${CONFIG}/plugins/cache/agent-arbiter/agent-arbiter/${version}`;
  const installed = { version: 2, plugins: { 'agent-arbiter@agent-arbiter': entries.map(([scope, projectPath, version = '1.2.0']) => ({ scope, installPath: folder(version), version, ...(projectPath ? { projectPath } : {}) })) } };
  const $ = { plugin: { root: folder(runs), name: 'agent-arbiter' }, env: { get: async key => key === 'CLAUDE_CONFIG_DIR' ? CONFIG : undefined },
    fs: { read: async path => { if (path !== INSTALLED) throw new Error('missing'); return JSON.stringify(installed); }, stat: async () => { throw new Error('ENOENT'); } } };
  repositories($, root);
  return $;
}

test('the person’s own or the managed install counts before one of another checkout', async () => {
  for (const scope of ['user', 'managed']) {
    const install = await currentInstall(hosted([['local', '/work/app'], [scope]], '/work/app-feature'));
    assert.equal(install.scope, scope);
  }
});

test('two folders of one checkout are not two checkouts', async () => {
  for (const [session, project] of [['/work/app/apps/api', '/work/app/apps/web'], ['/work/app/apps/api', '/work/app/apps/api/sub']])
    assert.equal(await currentInstall(hosted([['project', project]], session)), null, project);
});

test('another checkout counts for the same place inside the repository', async () => {
  assert.equal(await currentInstall(hosted([['project', '/work/app/apps/web']], '/work/app-feature/apps/api')), null);
  for (const project of ['/work/app', '/work/app/apps'])
    assert.equal((await currentInstall(hosted([['project', project]], '/work/app-feature/apps/api')))?.projectPath, project);
});

test('among other checkouts the running copy counts first', async () => {
  const install = await currentInstall(hosted([['project', '/work/app/apps', '1.2.0'], ['project', '/work/app', '1.2.1']], '/work/app-feature/apps/api', '1.2.1'));
  assert.equal(install.version, '1.2.1');
});

test('among other checkouts the nearest folder counts, not the longest path',async()=>{
 const entries=[['project','/work/app-feature'],['project','/work/app/apps']];
 for(const list of [entries,[...entries].reverse()]){
  const $=hosted(list,'/work/third/apps/api'),{exists,read}=$.fs;
  $.fs.exists=async path=>path==='/work/third/.git' || exists(path);
  $.fs.read=async path=>path==='/work/third/.git'?'gitdir: /work/app/.git/worktrees/app-feature\n':read(path);
  const {stat}=$.fs;$.fs.stat=async path=>path.startsWith('/work/third')?{kind:path.endsWith('.git')?'file':'dir',realPath:path}:stat(path);
  assert.equal((await currentInstall($))?.projectPath,'/work/app/apps');
 }
});

test('a symlink to a worktree subfolder finds the matching install in another checkout',async()=>{
 const alias='/home/me/editor/alias',worktree='/work/app-feature/apps/api',projectPath='/work/app/apps';
 const {$,runs}=host({scope:'project',projectPath});
 repositories($,alias);
 const stat=$.fs.stat;
 $.fs.stat=async (path,...options)=>path===alias?{kind:'dir',realPath:worktree}:stat(path,...options);
 assert.equal((await currentInstall($))?.projectPath,projectPath);
 assert.match(await updatePlugin($),/updated from 1\.2\.0 to 1\.2\.1/);
 assert.equal(runs[1]?.init.cwd,projectPath);
});

test('a worktree install wins over a project above only the displayed symlink path',async()=>{
 const shown='/home/me/editor',alias=shown+'/alias',worktree='/work/app-feature/apps/api',projectPath='/work/app/apps';
 const {$,runs}=host({scope:'project',projectPath});
 repositories($,alias);
 const {read,stat}=$.fs;
 $.fs.stat=async (path,...options)=>path===alias?{kind:'dir',realPath:worktree}:stat(path,...options);
 $.fs.read=async path=>{
  const data=await read(path);
  if(path!==INSTALLED)return data;
  const installed=JSON.parse(data),list=installed.plugins['agent-arbiter@agent-arbiter'];
  list.push({scope:'project',projectPath:shown,installPath:ROOT,version:'1.2.0'});
  return JSON.stringify(installed);
 };
 assert.equal((await currentInstall($))?.projectPath,projectPath);
 assert.match(await updatePlugin($),/updated from 1\.2\.0 to 1\.2\.1/);
 assert.deepEqual(runs.map(run=>run.init.cwd),[projectPath,projectPath]);
});

test('the package and the plugin give the same version',async()=>{
  const { readFile } = await import('node:fs/promises');
  const version = async path => JSON.parse(await readFile(new URL(path, import.meta.url), 'utf8')).version;
  assert.equal(await version('../package.json'), await version('../plugins/agent-arbiter/.claude-plugin/plugin.json'));
});
