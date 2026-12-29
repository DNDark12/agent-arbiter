// Domain operations shared by commands and the native pane. Callers enforce
// provenance: this module never manufactures a human command origin.
import {gateSettings,updateProjectSettings,resetProjectRules,withProjectLock,PROJECT_LOCK_BUSY} from './project-rules.js';
import {forgetCaches} from './events.js';
import {resetDiscipline} from './discipline.js';
import {resetJudge} from './judge.js';
import {emergencyStopped,resetEnforcement,setEmergencyOff,setMasterEnabled,sessionAllows,consentScope} from './control-state.js';
import {forgetSnapshots,refreshStatus,setSounds} from './status.js';
import {setLanguage,t} from './i18n.js';
import {checkRuleIndex,purgeManagedRuleFiles,withRuleLock} from './rule-files.js';
import {forgetActivity} from './notes.js';

export async function changeProjectMode($,ctx,mode) {
  if (!['enforce','observe','off'].includes(mode)) throw new Error('Invalid project mode');
  const saved = await updateProjectSettings($,ctx,latest=>({...latest,mode,hardened:false}));
  resetEnforcement(ctx);
  // Once saved, off holds for this project by its settings, and for no other.
  setEmergencyOff(false);
  await refreshStatus($,ctx);
  return saved;
}

// An answer "for the session" was given to a rule as it stood: switched or edited, it asks again.
export function forgetAnswers(ctx,ruleId) {
  const allowed=sessionAllows.get(consentScope(ctx));
  for (const key of allowed ?? []) if (JSON.parse(key)[0]===ruleId) allowed.delete(key);
}

export async function resetRules($,ctx) {
  const saved = await resetProjectRules($,ctx);
  sessionAllows.delete(consentScope(ctx));
  await refreshStatus($,ctx);
  return saved;
}

const GLOBAL_KEYS = ['agent-arbiter.enabled','agent-arbiter.language','agent-arbiter.sounds'];
export async function globalConfig($) { return (await $.config.list()).filter(row=>GLOBAL_KEYS.includes(row.key)); }

export async function changeGlobalConfig($,key,value) {
  if (!GLOBAL_KEYS.includes(key)) throw new Error('Invalid Arbiter configuration key');
  const row = (await globalConfig($)).find(row=>row.key===key);
  if (!row) throw new Error(t('settings.configUnavailable'));
  if (row.isLocked) throw new Error(t('settings.locked'));
  const result = await $.config.set({key,value});
  if (result.deny) throw new Error(result.deny);
  if (key==='agent-arbiter.enabled') setMasterEnabled(result.value);
  else if (key==='agent-arbiter.sounds') setSounds(result.value);
  else setLanguage(result.value,await $.env.get('LC_ALL') || await $.env.get('LANG') || '');
  return result.value;
}

const PROJECT=/^[a-f0-9]{64}$/;
// Deletes names in one of Arbiter's own folders and never through a link: it steps into the folder, sees
// that it stands where its name says, and deletes from there. $1 is the folder Claude keeps plugin
// data in, which the person may have placed elsewhere. A session that is writing can add a file to a
// folder just as it goes, so a folder that is left is tried again.
const REMOVE=`cd -P -- "$1" || exit 1
base=$(pwd -P); folder=$2; shift 2
if [ -n "$folder" ]; then
  [ -e "./$folder" ] || [ -L "./$folder" ] || exit 0
  cd -P -- "./$folder" || exit 1
  [ "$(pwd -P)" = "$base/$folder" ] || exit 3
fi
for name in "$@"; do
  /bin/rm -rf -- "./$name" 2>/dev/null || /bin/rm -rf -- "./$name" 2>/dev/null || /bin/rm -rf -- "./$name" || exit 1
done`;
const linkFound=path=>new Error(t('cmd.purgeLink',{path}));
async function present($,path) {
  if (!await $.fs.exists(path)) return false;
  if ((await $.fs.stat(path)).isLink) throw linkFound(path);
  return true;
}
// The folders in a folder of Arbiter's own that are named after a project or an anchor.
async function namedFolders($,path) {
  if (!await present($,path)) return [];
  const named=(await $.fs.list(path)).filter(entry=>PROJECT.test(entry.name)),link=named.find(entry=>entry.isLink);
  if (link) throw linkFound(`${path}/${link.name}`);
  return named.filter(entry=>entry.kind==='dir').map(entry=>entry.name);
}
// A link further down would go by itself, and what it leads to would be left untold.
async function noLinks($,paths) {
  for (const path of paths) {
    if (!await present($,path)) continue;
    const entries=await $.fs.list(path),link=entries.find(entry=>entry.isLink);
    if (link) throw linkFound(`${path}/${link.name}`);
    await noLinks($,entries.filter(entry=>entry.kind==='dir').map(entry=>`${path}/${entry.name}`));
  }
}
function withProjectLocks($,ctx,ids,work) {
  return ids.length ? withProjectLock($,{...ctx,projectId:ids[0]},({held})=>withProjectLocks($,{...ctx,held},ids.slice(1),work)) : work(ctx);
}

// Every link among Arbiter's folders stops the deletion before anything is deleted: what lies
// behind one is not Arbiter's to delete, and to pass over it would report data as gone that is not.
async function purgePlan($,ctx,root,all) {
  await present($,root);
  const kinds=['events','quarantine','reservations'],id=ctx.projectId;
  // The project's records lie in the standard store and in one per hardened anchor, whichever mode
  // is on now. quarantine: damaged records set aside. reservations: slots held for replacements.
  const stores=['v1',...(await namedFolders($,`${root}/v2`)).map(anchor=>`v2/${anchor}`)],ids=new Set([id]);
  await present($,`${root}/v1`);
  // The index names the folders whose rule files a purge clears: without it, lines would stay.
  if (!all) await present($,`${root}/v1/rule-memory.json`);
  await noLinks($,all?[root]:[`${root}/v1/projects/${id}`]);
  for (const store of stores) for (const kind of kinds) for (const name of await namedFolders($,`${root}/${store}/${kind}`)) if (all) ids.add(name);
  for (const name of await namedFolders($,`${root}/v1/projects`)) if (all) ids.add(name);
  if (!all) await noLinks($,stores.flatMap(store=>kinds.map(kind=>`${root}/${store}/${kind}/${id}`)));
  await checkRuleIndex($,ctx,[...ids]);
  return {ids:[...ids].sort(),ledgers:all?stores.map(store=>[store,kinds]):stores.flatMap(store=>kinds.map(kind=>[`${store}/${kind}`,[id]]))};
}

export async function purgeData($,ctx,all=false) {
  const data=`${ctx.configRoot}/plugins/data`,root=`${data}/agent-arbiter`,scope=t(all?'cmd.purgeAll':'cmd.purgeProject'),own=`v1/projects/${ctx.projectId}`;
  let answer='';
  try { answer=await $.ui.ask(t('cmd.purgeAsk',{scope}),[t('cmd.purgeNo'),t('cmd.purgeYes')]); } catch { /* No answer authorizes nothing. */ }
  if (answer!==t('cmd.purgeYes')) return {deleted:false,text:t('cmd.purgeCancelled')};
  if (!PROJECT.test(ctx.projectId) || ctx.archiveRoot!==`${root}/v1`) throw new Error('Unexpected Arbiter data path');
  const {ids,ledgers}=await purgePlan($,ctx,root,all);
  const remove=async (folder,names)=>{
    const {exitCode}=await $.process.run(['/bin/sh','-c',REMOVE,'sh',data,folder,...names]);
    if (exitCode===3) throw linkFound(`${data}/${folder}`);
    if (exitCode!==0) throw new Error(t('cmd.purgeFailed',{error:`exit ${exitCode}`}));
  };
  // Every lock is taken before anything changes, so a busy project leaves all as it was. The ledger goes
  // first: a session that took over a lock meanwhile finds nothing a rule could rest on, and what
  // it saved before is still in the catalog that says which lines are Arbiter's. The project's own
  // folder goes last, except the lock in it, which stays until it is released.
  const erase=async ({held})=>{
    await held();
    for (const [folder,names] of ledgers) await remove(`agent-arbiter/${folder}`,names);
    await held();
    const kept=await purgeManagedRuleFiles($,ctx,all);
    // What an earlier try could tell is told too: this one may have found the catalogs gone.
    left=left?{skipped:joined(left.skipped,kept.skipped),unsure:joined(left.unsure,kept.unsure),unsureRules:joined(left.unsureRules,kept.unsureRules),
      movedRules:joined(left.movedRules,kept.movedRules),moved:[...left.moved,...kept.moved],unplaced:left.unplaced ?? kept.unplaced}:kept;
    await held();
    if (all) await remove('',['agent-arbiter']);
    else await remove(`agent-arbiter/${own}`,(await $.fs.list(`${root}/${own}`)).map(entry=>entry.name).filter(name=>name!=='preferences.json.lock'));
    if (!all) await held();
  };
  const joined=(before,after)=>[...new Set([...before,...after])];
  const isOff=async()=>(await gateSettings($,ctx)).settings.mode==='off',stopped=emergencyStopped() || await isOff();
  let left=null;
  try {
    // Whoever took a lock over may have written since: once it is done, all of it is deleted again.
    for (let attempt=0,done=false;!done;attempt+=1) {
      let begun=false;
      try { await withRuleLock($,ctx,ctx=>withProjectLocks($,ctx,ids,ctx=>{begun=true;return erase(ctx);}));done=true; }
      catch (error) {
        if (error?.code===PROJECT_LOCK_BUSY && begun && attempt<2) continue;
        // The catalogs may be gone by now, so what they said is told with the failure.
        throw left?new Error([error.message,...leftLines(left)].join('\n')):error;
      }
    }
  } finally { forgetCaches();resetDiscipline();resetJudge();forgetSnapshots();
    // The settings that said off may be gone: Arbiter stays off here until the person turns it on.
    if (stopped && !await isOff()) setEmergencyOff(true);
  }
  if (!all) await $.process.run(['/bin/rmdir',`${root}/${own}`]); // Fails when another session wrote there since.
  forgetActivity(ctx,all);
  resetEnforcement(all?null:ctx);
  try { $.ui.status(undefined); } catch { /* Best effort. */ }
  await refreshStatus($,ctx); // The band counts again: nothing it showed is left.
  return {deleted:true,text:[t('cmd.purged',{scope}),...leftLines(left)].join('\n')};
}
// What a purge left of Arbiter's lines, or could not tell.
function leftLines({skipped,unsure,unsureRules,movedRules,unplaced,moved}) {
  const summary=[];
  if (skipped.length) summary.push(t('cmd.purgeRulesSkipped',{files:skipped.join(', ')}));
  if (unsureRules.length) summary.push(t('cmd.purgeUnsureRules',{files:unsureRules.join(', ')}));
  if (movedRules.length) summary.push(t('cmd.purgeRulesMoved',{files:movedRules.join(', ')}));
  if (unsure.length) summary.push(t('cmd.purgeUnsure',{files:unsure.join(', ')}));
  for (const line of new Set(moved.map(item=>item.line))) summary.push(t('cmd.purgeMoved',{line,files:[...new Set(moved.filter(item=>item.line===line).map(item=>item.path))].join(', ')}));
  if (unplaced) summary.push(t('cmd.purgeUnplaced',{line:unplaced}));
  return summary;
}
