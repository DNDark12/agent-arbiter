// Domain operations shared by commands and the native pane. Callers enforce
// provenance: this module never manufactures a human command origin.
import {choicesToKeep,keepOff,saveOnlyChoices,updateProjectSettings,resetProjectRules,withProjectLock,PROJECT_LOCK_BUSY} from './project-rules.js';
import {forgetCaches} from './events.js';
import {forgetDiscipline} from './discipline.js';
import {resetJudge} from './judge.js';
import {emergencyStopped,resetEnforcement,setEmergencyOff,setMasterEnabled,sessionAllows,consentScope} from './control-state.js';
import {forgetSnapshots,refreshStatus,setSounds} from './status.js';
import {setLanguage,t} from './i18n.js';
import {checkRuleIndex,purgeManagedRuleFiles,withRuleLock,RULE_LOCK_PROJECT} from './rule-files.js';
import {forgetActivity} from './notes.js';
import {shownError} from './rules-pane.js';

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
const KINDS=['events','quarantine','reservations'];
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
// Only empty folders can go after the locks are released. Check each parent before entering it.
const PRUNE=`cd -P -- "$1" || exit 1
base=$(pwd -P); shift
for path in "$@"; do
  (
    case "$path" in
      */*) parent=\${path%/*}; cd -P -- "./$parent" 2>/dev/null || exit 0
           [ "$(pwd -P)" = "$base/$parent" ] || exit 0 ;;
    esac
    /bin/rmdir -- "./\${path##*/}" 2>/dev/null || :
  )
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
// Some at a time: with hundreds of projects, one after another would hold the first locks for too long.
const AT_ONCE=16;
async function eachOf(list,work) {
  for (let at=0;at<list.length;at+=AT_ONCE) await Promise.all(list.slice(at,at+AT_ONCE).map(work));
}
async function withProjectLocks($,ctx,ids,work) {
  const holds=[],tasks=[];
  let release;
  const done=new Promise(resolve=>{release=resolve;});
  const take=id=>new Promise((taken,failed)=>{
    const task=withProjectLock($,{...ctx,held:undefined,projectId:id},async ({held})=>{holds.push(held);taken();await done;});
    tasks.push(task);
    task.catch(failed);
  });
  try {
    await eachOf(ids,take);
    return await work({...ctx,held:async()=>{await ctx.held?.();await Promise.all(holds.map(held=>held()));}});
  } finally { release(); await Promise.allSettled(tasks); }
}

async function purgeScope($,root,id,all) {
  // The project's records lie in the standard store and in one per hardened anchor, whichever mode
  // is on now. quarantine: damaged records set aside. reservations: slots held for replacements.
  const stores=['v1',...(await namedFolders($,`${root}/v2`)).map(anchor=>`v2/${anchor}`)],ids=new Set([id]);
  const ledgers=stores.flatMap(store=>KINDS.map(kind=>`${store}/${kind}`));
  for (const ledger of ledgers) for (const name of await namedFolders($,`${root}/${ledger}`)) if (all) ids.add(name);
  for (const name of await namedFolders($,`${root}/v1/projects`)) if (all) ids.add(name);
  return {ids:[...ids].sort(),stores,ledgers};
}
// Every link among Arbiter's folders stops the deletion before anything is deleted: what lies
// behind one is not Arbiter's to delete, and to pass over it would report data as gone that is not.
async function purgePlan($,ctx,root,all) {
  await present($,root);
  const id=ctx.projectId;
  await present($,`${root}/v1`);
  // The index names the folders whose rule files a purge clears: without it, lines would stay.
  if (!all) await present($,`${root}/v1/rule-memory.json`);
  await noLinks($,all?[root]:[`${root}/v1/projects/${id}`]);
  const plan=await purgeScope($,root,id,all);
  if (!all) await noLinks($,plan.ledgers.map(ledger=>`${root}/${ledger}/${id}`));
  await checkRuleIndex($,ctx,plan.ids);
  return plan;
}

export async function purgeData($,ctx,all=false) {
  const data=`${ctx.configRoot}/plugins/data`,root=`${data}/agent-arbiter`,scope=t(all?'cmd.purgeAll':'cmd.purgeProject');
  let answer='';
  try { answer=await $.ui.ask(t('cmd.purgeAsk',{scope}),[t('cmd.purgeNo'),t('cmd.purgeYes')]); } catch { /* No answer authorizes nothing. */ }
  if (answer!==t('cmd.purgeYes')) return {deleted:false,text:t('cmd.purgeCancelled')};
  if (!PROJECT.test(ctx.projectId) || ctx.archiveRoot!==`${root}/v1`) throw new Error('Unexpected Arbiter data path');
  let plan=await purgePlan($,ctx,root,all),deleting=false;
  const remove=async (folder,names)=>{
    const target=folder?`agent-arbiter/${folder}`:'agent-arbiter';
    const {exitCode}=await $.process.run(['/bin/sh','-c',REMOVE,'sh',data,target,...names]);
    if (exitCode===3) throw linkFound(`${data}/${target}`);
    if (exitCode!==0) throw new Error(t('cmd.purgeFailed',{error:`exit ${exitCode}`}));
  };
  // Every lock is taken before anything changes, so a busy project leaves all as it was. The ledger goes
  // first: a session that took over a lock meanwhile finds nothing a rule could rest on, and what
  // it saved before is still in the catalog that says which lines are Arbiter's. The project's own
  // folder goes last, except the lock in it, which stays until it is released.
  // A project that is off stays off, and one without a judge stays without: those words are all that is left of its settings.
  const SAVED='preferences.json',LOCK=SAVED+'.lock';
  const late=new Set();
  const clear=async (folder,keep)=>{
    const path=folder?`${root}/${folder}`:root;
    if (await present($,path)) await remove(folder,(await $.fs.list(path)).map(entry=>entry.name).filter(name=>!keep(name)));
  };
  const erase=async locked=>{
    const {ids,stores,ledgers}=plan,selected=new Set(ids);
    const {held}=locked;
    await held();
    if (all && !deleting) {
      const now=await purgeScope($,root,ctx.projectId,true);
      if (now.ids.some(id=>!selected.has(id)) || now.stores.some(store=>!stores.includes(store))) return false;
    }
    await eachOf(ids,async id=>{
      const choices={...await choicesToKeep($,{...ctx,projectId:id}),...(id===ctx.projectId && emergencyStopped() && {mode:'off'})};
      if (Object.keys(choices).length) kept.set(id,choices); else kept.delete(id);
    });
    deleting=true;
    // Remove only entries in the locked scope. A new project can write in any of these folders.
    const keepLate=name=>{
      if (!PROJECT.test(name) || selected.has(name)) return false;
      late.add(name);
      return true;
    };
    for (const folder of ledgers) {
      if (all) await clear(folder,keepLate);
      else await remove(folder,ids);
    }
    await held();
    const found=await purgeManagedRuleFiles($,ctx,all);
    // What an earlier try could tell is told too: this one may have found the catalogs gone.
    left=left?{skipped:joined(left.skipped,found.skipped),unsure:joined(left.unsure,found.unsure),unsureRules:joined(left.unsureRules,found.unsureRules),
      movedRules:joined(left.movedRules,found.movedRules),moved:[...left.moved,...found.moved],unplaced:left.unplaced ?? found.unplaced}:found;
    await held();
    // held once for all of them: each would look at every lock.
    await eachOf([...kept],([id,choices])=>saveOnlyChoices($,{...locked,held:undefined,projectId:id},choices));
    await eachOf(ids,id=>clear(`v1/projects/${id}`,name=>name===LOCK || (kept.has(id) && name===SAVED)));
    if (all) {
      await clear(`v1/projects/${RULE_LOCK_PROJECT}`,name=>name===LOCK);
      await clear('v1/projects',name=>keepLate(name) || PROJECT.test(name) || name===RULE_LOCK_PROJECT);
      await clear('v1',name=>KINDS.includes(name) || name==='projects');
      for (const store of stores.slice(1)) await clear(store,name=>KINDS.includes(name));
      await clear('v2',name=>PROJECT.test(name));
      await clear('',name=>name==='v1' || name==='v2');
    }
    await held();
    return true;
  };
  const joined=(before,after)=>[...new Set([...before,...after])];
  const kept=new Map(emergencyStopped()?[[ctx.projectId,{mode:'off'}]]:[]);
  let left=null;
  try {
    // Whoever took a lock over may have written since: once it is done, all of it is deleted again.
    for (let attempt=0;;attempt+=1) {
      let begun=false;
      try {
        if (await withRuleLock($,ctx,ctx=>withProjectLocks($,ctx,plan.ids,ctx=>{begun=true;return erase(ctx);}))) break;
        if (attempt===2) throw Object.assign(new Error(t('settings.projectLockBusy')),{code:PROJECT_LOCK_BUSY});
        plan=await purgePlan($,ctx,root,all);
      }
      catch (error) {
        if (error?.code===PROJECT_LOCK_BUSY && begun && attempt<2) continue;
        // The catalogs may be gone by now, so what they said is told with the failure.
        throw deleting?Object.assign(new Error([t('cmd.purgeHalf',{error:shownError(error)}),...(left?leftLines(left):[])].join('\n')),{code:error?.code}):error;
      }
    }
  } finally { forgetCaches();forgetSnapshots();
    // Where nothing was deleted, every lock and refusal stands as before.
    if (deleting) { forgetDiscipline();resetJudge(); }
    // A deletion that failed halfway may have taken the settings that said off.
    for (const [id,choices] of kept) await keepOff($,{...ctx,projectId:id},choices);
  }
  if (all) {
    const folders=[...plan.ids.map(id=>`v1/projects/${id}`),`v1/projects/${RULE_LOCK_PROJECT}`,'v1/projects',
      ...plan.ledgers,...plan.stores,'v2'].map(folder=>`agent-arbiter/${folder}`);
    await $.process.run(['/bin/sh','-c',PRUNE,'prune',data,...folders,'agent-arbiter']);
  } else await $.process.run(['/bin/rmdir',`${root}/v1/projects/${ctx.projectId}`]);
  forgetActivity(ctx,plan.ids);
  resetEnforcement(all?null:ctx);
  try { $.ui.status(undefined); } catch { /* Best effort. */ }
  await refreshStatus($,ctx); // The band counts again: nothing it showed is left.
  const count=(...keys)=>[...kept.values()].filter(choices=>keys.some(key=>key in choices)).length;
  return {deleted:true,text:[t('cmd.purged',{scope:all?t('cmd.purgeSnapshot'):scope}),
    ...(count('mode')?[t(all?'cmd.purgeOffAll':'cmd.purgeOff',{count:count('mode')})]:[]),
    ...(count('judge','autoReviews')?[t(all?'cmd.purgeJudgeOffAll':'cmd.purgeJudgeOff',{count:count('judge','autoReviews')})]:[]),
    ...(late.size?[t('cmd.purgeLate',{count:late.size})]:[]),...leftLines(left)].join('\n')};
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
