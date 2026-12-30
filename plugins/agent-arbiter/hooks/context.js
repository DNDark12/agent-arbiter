import { digest, storeMark } from './ledger.js';
import { loadAuthentication } from './runtime.js';
import { gateSettings, withAutoReviews, withDisplaySettings } from './project-rules.js';

function pluginDirectory($) {
  try { return $.plugin.root; } catch { return null; }
}

export async function configRoot($) {
  const configured = await $.env.get('CLAUDE_CONFIG_DIR');
  const path = configured || `${await $.env.get('HOME') || ''}/.claude`;
  if (!path.startsWith('/') || path.includes('\0') || path === '/.claude') throw new Error('Absolute Claude config directory unavailable');
  return path.replace(/\/+$/, '');
}

// Arbiter relies on POSIX paths and on a few tools in /bin for atomic publication and deletion:
// macOS and Linux. Elsewhere it stays inactive instead of half working.
export async function platformSupported($) {
  try {
    if (/windows/i.test(String(await $.env.get('OS') ?? ''))) return false;
    await configRoot($);
  } catch { return false; }
  return !(await missingTools($)).length;
}

const TOOLS = ['ln', 'mv', 'rm', 'mkdir', 'rmdir', 'sh'].map(name => `/bin/${name}`);
// Some Linux systems, such as NixOS, keep only a shell in /bin. A host that shows no /bin at all
// says nothing about its tools.
export async function missingTools($) {
  try {
    if (!await $.fs.exists('/bin')) return [];
    const there = await Promise.all(TOOLS.map(path => $.fs.exists(path)));
    return TOOLS.filter((_, index) => !there[index]);
  } catch { return []; }
}

export async function storageRoot($) {
  return `${await configRoot($)}/plugins/data/agent-arbiter/v1`;
}

export async function realPath($, path) {
  try { return (await $.fs.stat(path, { resolve: true })).realPath || path; }
  catch { return path; }
}

export async function observationContext($, options = {}) {
  const sessionRoot = await $.session.root();
  const root = await realPath($, sessionRoot);
  let projectRoot = root;
  try { const repo = await $.session.repo(); if (repo?.root) projectRoot = await realPath($, repo.root); }
  catch { /* Repo unavailable: explicitly fall back to directory scope. */ }
  const configuredRoot=await realPath($,await configRoot($));
  const ctx={root,sessionRoot,projectRoot,sessionId:await $.session.id(),configRoot:configuredRoot,home:await $.env.get('HOME') || null,pluginRoot:pluginDirectory($),pluginPlace:await realPath($,pluginDirectory($)),
    projectId:await digest(projectRoot),checkoutId:await digest(root),archiveRoot:`${configuredRoot}/plugins/data/agent-arbiter/v1`};
  // Damaged preferences never take the context away: the gate still has rules to apply.
  const {settings,problem}=await gateSettings($,ctx);
  const preferences=await withDisplaySettings($,ctx,await withAutoReviews($,ctx,settings));
  const auth=preferences.hardened && preferences.mode==='enforce' || options.authentication ? await loadAuthentication($,ctx) : {signer:null,anchor:null,configured:false,authError:false,authReason:null};
  const dataRoot=auth.anchor?`${configuredRoot}/plugins/data/agent-arbiter/v2/${auth.anchor}`:ctx.archiveRoot;
  let mark;
  try{mark=await storeMark($,{...ctx,dataRoot});}catch{ /* Recording reports a ledger that cannot be read. */ }
  return {...ctx,mark,preferences,...(problem?{preferencesProblem:problem,preferencesError:problem.error}:{}),signer:auth.signer,anchor:auth.anchor,authConfigured:auth.configured,authError:auth.authError,authReason:auth.authReason,dataRoot};
}
