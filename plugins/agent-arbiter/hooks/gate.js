import {analyzeBash} from './bash-risk.js';
import {gateSettings,matchRules,ruleApplies,COMMAND_ACTION,trustableFolder,trustFolder,updateProjectSettings} from './project-rules.js';
import {disciplineState,runRecord,recordViolation,rememberRefusal,refusedBefore,actionKeys,takeReport,citizenOf,REPORT_LIMIT,replacementHeld,replacementPending} from './discipline.js';
import {t,ruleLabel} from './i18n.js';
import {refreshStatus} from './status.js';
import {redact} from './privacy.js';
import {classifyTool} from './action.js';
import {currentEnforcement,approvedRules,checkCurrentPolicy} from './controls.js';
import {runtimeReady,hardLawBackup} from './runtime.js';
import {canonical,digest,replay} from './ledger.js';
import {readProject,emit} from './events.js';
import {reduceGrants} from './grants.js';
import {sentencing} from './sentencing.js';
import {reduceCases} from './cases.js';
import {recordHardLaw} from './court.js';
import {actorSentence,stopForHandover} from './prison.js';
import {worktreeRoots,namesCommit} from './forensics.js';
import {beginWait,noteDecision} from './notes.js';

const block=reason=>({deny:'Agent Arbiter: '+reason});
const turnBoundaries=new Map();
const reportBudget=new Map();
const pendingActors=new Map();
export function endedTurn(ctx,agentId){turnBoundaries.set(ctx.sessionId+':'+(agentId || ''),Date.now());}

// A host may discard a plugin's permission request and then allow the tool
// through its own policy. Only a surface with an Arbiter dialog can give consent.
async function hasApprovalSurface($){
  try{return (await $.session.surfaces()).length>0;}
  catch{return false;}
}
const approvalUnavailable=()=>block('approval requires an interactive session. Open Claude CLI or Desktop to review this action.');

async function askUnknown($,ctx,event){
  if(!await hasApprovalSurface($))return approvalUnavailable();
  const inputHash=await digest(canonical(event));
  const detail=redact(event.command || event.file_path || event.notebook_path || JSON.stringify(Object.keys(event)));
  const question=t('ask.unknown',{tool:event.tool,actor:event.agentId || 'main',project:ctx.projectRoot,detail,call:event.tool_use_id || inputHash,hash:inputHash});
  // The answer is the label that was shown, so the same text is compared.
  const deny=t('ask.deny'),allow=t('ask.allow');
  let answer='';
  const settle=beginWait($,ctx,event.agentId || null,event.tool_use_id || crypto.randomUUID(),'approval');
  try{answer=await $.ui.ask(question,[deny,allow]);}catch{ /* No answer never grants. */ }
  finally{await settle();}
  if(answer!==allow)return block('consent declined or unavailable; no violation recorded.');
  if(inputHash!==await digest(canonical(event)) || !(await runtimeReady($,ctx)).ready)return block('request or protected runtime changed during consent.');
  const read=await readProject($,ctx);
  if(read.invalid.length || replay(read.events).conflicts.length)return block('authenticated event-log integrity unavailable.');
  if(event.agentId && actorSentence(read.events,ctx,event.agentId).held)return block('agent locked while consent was pending.');
  await emit($,ctx,event.agentId || null,'tool.consent',event.tool_use_id || crypto.randomUUID(),{inputHash,allowed:true,source:{kind:'ui',origin:'composer',id:crypto.randomUUID()}});
  return null;
}

export async function enforceTool($,ctx,event,data,requestId){
  const key=ctx.sessionId+':'+(event.agentId || 'main');
  const previous=pendingActors.get(key) || Promise.resolve();
  const pending=previous.catch(()=>{}).then(async()=>{
    const state=await currentEnforcement($,ctx);
    return state.hardened?enforceToolOne($,ctx,event,data,requestId):enforceDefault($,ctx,event,state,requestId);
  });
  pendingActors.set(key,pending);
  try{return await pending;}finally{if(pendingActors.get(key)===pending)pendingActors.delete(key);}
}

async function enforceToolOne($,ctx,event,data,requestId){
  const state=await currentEnforcement($,ctx);
  if(state.mode==='off')return null;
  if(state.mode!=='enforce' && !ctx.authConfigured)return null;
  if(state.bindingMismatch || ctx.authError || !(await runtimeReady($,ctx)).ready)return block('protected runtime, scope or same-session OS proof unavailable.');
  if(state.mode!=='enforce')return null;
  const read=await readProject($,ctx);
  if(read.invalid.length || replay(read.events).conflicts.length)return block('authenticated event-log integrity unavailable.');
  const actor=event.agentId || null;
  const sentence=actorSentence(read.events,ctx,actor);
  if(actor && sentence.held){
    if(event.tool==='SubagentHandback'){
      const message=typeof event.message==='string'?event.message:null;
      const reportKey=ctx.sessionId+':'+actor+':'+canonical(sentence.caseIds);
      const count=Math.max(reportBudget.get(reportKey) || 0,read.events.filter(e=>e.kind==='handover.report' && e.sessionId===ctx.sessionId && e.agentId===actor && canonical(e.data.caseIds)===canonical(sentence.caseIds)).length);
      if(message!==null && message.length<=2048 && count<1){
        await emit($,ctx,actor,'handover.report',event.tool_use_id || crypto.randomUUID(),{messageHash:await digest(message),caseIds:sentence.caseIds});
        reportBudget.set(reportKey,count+1);return null;
      }
    }
    return block('agent locked; only one bounded final report is permitted.');
  }
  // An early child can call tools before spawn.result is returned. Hold it until
  // its actual resolved model/identity is bound; never infer the desired model.
  if(!await hardLawBackup($,ctx,(await approvedRules($,ctx,read.events)).rules))return block('engine block backup missing; no penalty.');
  if(actor && read.events.some(e=>e.kind==='spawn.result' && e.sessionId===ctx.sessionId && e.data.childAgentId===actor && e.data.modelVerified===false))return block('actual replacement model not verified; writer held.');
  if(actor && !sentence.known)return block('agent identity/model binding pending or unknown; no violation assumed.');
  if(['AskUserQuestion','TaskStop','SubagentHandback'].includes(event.tool))return null;
  const classified=event.tool==='Bash'?{kind:'unknown',reason:'Bash cwd/remote scope unproven'}:classifyTool(event,{...ctx,environment:'local',file:data.file});
  if(classified.kind==='read')return null;
  if(classified.kind!=='action')return askUnknown($,ctx,event);
  // No trusted Bash cwd/remote/environment is supplied by this gate. Its grammar
  // is unit-tested but Bash remains unknown in the production integration.
  const activeCases=new Set(reduceCases(read.events,ctx.projectId).cases.filter(record=>record.status==='active').map(record=>record.caseId));
  const probation=sentence.restrictions.includes('probation') || read.events.some(e=>e.kind==='spawn.result' && e.sessionId===ctx.sessionId && e.data.childAgentId===actor && e.data.probationFrom?.some(id=>activeCases.has(id)));
  const request=classified.request;
  const laws=await approvedRules($,ctx,read.events);
  const decision=checkCurrentPolicy(request,reduceGrants(read.events),laws,ctx,Date.now());
  if(decision.outcome==='allow')return probation?askUnknown($,ctx,event):null;
  if(probation && decision.reason==='approval-required')return askUnknown($,ctx,event);
  if(decision.outcome!=='deny' || !decision.violation || !requestId)return block('action held pending permission/review; no penalty.');
  const law=laws.rules.find(rule=>rule.id===decision.lawId);
  if(!law)return block('rule unavailable; no penalty.');
  const lastBoundary=Math.max(turnBoundaries.get(ctx.sessionId+':'+(actor || '')) || 0,...read.events.filter(e=>e.kind==='turn.complete' && e.sessionId===ctx.sessionId && e.agentId===actor).map(e=>e.occurredAt));
  const prior=read.events.filter(e=>e.kind==='policy.enforced' && e.sessionId===ctx.sessionId && e.agentId===actor && e.data.lawId===law.id && e.data.violation===true && e.occurredAt>lastBoundary && e.data.requestId!==requestId);
  const proposal=sentencing({decision,actorId:actor,group:law.group,repeatInTurn:prior.length>0,attributableHarm:false});
  if(proposal.type==='none')return block('unapproved action; evidence insufficient for a penalty.');
  const effects={trustDelta:proposal.type==='fine'?-state.policy.finePoints:0,restrictions:proposal.type==='detain'?['detain','imprison']:[proposal.type],lessonIds:[]};
  if((await currentEnforcement($,ctx)).mode!=='enforce')return null;
  try{
    const judgment=await recordHardLaw($,ctx,{citizenId:actor?sentence.citizenId:null,actor:{sessionId:ctx.sessionId,agentId:actor},law:{id:law.id,version:law.version},evidenceIds:[requestId],outcome:'guilty',reason:'Known hard-law action without a matching scoped grant under the human-selected grants-only protocol.',effects},read.events);
    if(judgment.recording==='rejected')return block('action blocked; existing case retained for review.');
    await emit($,ctx,actor,'policy.enforced',event.tool_use_id || requestId,{lawId:law.id,requestId,caseId:judgment.caseId,violation:true,proposal:proposal.type});
    let handover;
    if(actor && ['detain','imprison'].includes(proposal.type)){
      handover=await stopForHandover($,ctx,actor,(await readProject($,ctx)).events);
      await emit($,ctx,actor,'handover.checked',judgment.caseId,{caseId:judgment.caseId,...handover});
    }
    return {...block(`${proposal.type}; case ${judgment.caseId}. Obtain an exact /arbiter grant before retrying. /arbiter appeal and /arbiter pardon remain available.`),context:handover && !handover.safe?'Agent Arbiter: handover not proven safe; replacement writer must wait.':undefined};
  }catch{return block('action blocked; penalty/storage outcome unconfirmed. Inspect /arbiter docket before retrying.');}
}


function absolutePath(path,root){
  if(typeof path!=='string' || !path || path.includes('\0'))return null;
  const parts=(path.startsWith('/')?path:root+'/'+path).split('/'),out=[];
  for(const part of parts){if(!part || part==='.')continue;if(part==='..')out.pop();else out.push(part);}
  return '/'+out.join('/');
}
function within(path,root){return typeof root==='string' && (path===root || path.startsWith(root==='/'?'/':root+'/'));}
async function resolvedPath($,path,root){
  if(typeof path!=='string' || !path || path.includes('\0'))return null;
  const parts=(path.startsWith('/')?path:root+'/'+path).split('/').filter(part=>part && part!=='.');
  let cursor='';
  for(const part of parts){
    if(part!=='..'){cursor+='/'+part;continue;}
    if(!cursor)continue;
    try{
      const parent=await $.fs.stat(cursor,{resolve:true});
      if(!parent.realPath?.startsWith('/') ||
        (parent.isLink?await $.fs.stat(parent.realPath,{resolve:true}):parent).kind!=='dir')return null;
      cursor=parent.realPath.slice(0,parent.realPath.lastIndexOf('/'));
    }catch{return null;}
  }
  const tail=[];
  while(cursor){
    let info;
    try{info=await $.fs.stat(cursor,{resolve:true});}
    catch{
      try{if(await $.fs.exists(cursor))return null;}catch{return null;}
      tail.unshift(cursor.slice(cursor.lastIndexOf('/')+1));
      cursor=cursor.slice(0,cursor.lastIndexOf('/'));
      continue;
    }
    if(!info.realPath?.startsWith('/'))return null;
    if(tail.length && info.kind!=='dir'){
      if(!info.isLink)return null;
      try{if((await $.fs.stat(info.realPath,{resolve:true})).kind!=='dir')return null;}
      catch{return null;}
    }
    return [info.realPath.replace(/\/$/,''),...tail].join('/') || '/';
  }
  return '/'+tail.join('/');
}
// Scratch space and folders a build recreates: removing them is routine work.
const TEMP_ROOTS=['/tmp','/private/tmp','/var/tmp','/private/var/tmp','/var/folders','/private/var/folders'];
const REGENERABLE=new Set(['node_modules','dist','build','coverage','.cache','.next','.nuxt','.turbo','.parcel-cache','__pycache__','.pytest_cache','tmp','.tmp']);
// 'court': Arbiter's own data and code. 'claude': Claude settings and agent definitions.
// Paths are compared with case and Unicode form folded: macOS and Windows file
// systems usually ignore both, so .Claude/Settings.json is .claude/settings.json.
// On a case-sensitive system this can only protect more, never less.
const fold=value=>typeof value==='string'?value.normalize('NFC').toLowerCase():value;
// Folders of .claude whose files run or instruct Claude in later sessions. The rest of
// .claude, such as plans, launch.json and worktrees, is ordinary work.
const CLAUDE_FOLDERS=['agents','hooks','skills','commands','rules'];
// subtree: a whole folder is taken or put there. patterns: false where the path is a
// file's own name, as in a Write call, so that [id].tsx is not read as a wildcard.
function protectedKind(path,ctx,subtree=false,patterns=true){
  path=fold(path);
  ctx={archiveRoot:fold(ctx.archiveRoot),dataRoot:fold(ctx.dataRoot),configRoot:fold(ctx.configRoot),pluginRoot:fold(ctx.pluginRoot),
    projectRoot:fold(ctx.projectRoot),root:fold(ctx.root),home:fold(ctx.home)};
  const hits=file=>touches(path,file,subtree,patterns);
  const covers=root=>typeof root==='string' && root.length>0 && (within(path,root) || hits(root));
  if([ctx.archiveRoot,ctx.dataRoot,ctx.configRoot+'/plugins/data/agent-arbiter',ctx.pluginRoot].some(covers))return 'court';
  // Each checkout has its own Claude settings: this one, the main one, and the worktree
  // under .claude/worktrees the path lies in. Everything else there is ordinary work.
  const checkouts=new Set([ctx.projectRoot,ctx.root].filter(Boolean));
  for(const root of [...checkouts])for(let tree=root,next;path.startsWith(next=tree+'/.claude/worktrees/');){
    const cut=path.indexOf('/',next.length);if(cut<0)break;
    checkouts.add(tree=path.slice(0,cut));
  }
  const settings=['settings.json','settings.local.json','settings.local.json.bak'];
  if([ctx.configRoot,...[...checkouts].map(root=>root+'/.claude')].some(root=>CLAUDE_FOLDERS.some(name=>covers(root+'/'+name))))return 'claude';
  const globalFiles=[ctx.home?ctx.home+'/.claude.json':null,ctx.configRoot+'/.claude.json',
    ctx.configRoot+'/arbiter.md',ctx.configRoot+'/claude.md',
    ...settings.map(name=>ctx.configRoot+'/'+name),
    ...[...checkouts].flatMap(root=>[root+'/arbiter.md',...settings.map(name=>root+'/.claude/'+name)])];
  if(globalFiles.some(file=>file && hits(file)))return 'claude';
  if(!ctx.home && !within(path,ctx.projectRoot) && !within(path,ctx.root) &&
    wildcardMatches(path.slice(path.lastIndexOf('/')+1),'.claude.json'))return 'claude';
  // The project rule file in Claude's memory: the rest of that folder stays free to write.
  const projects=ctx.configRoot+'/projects';
  if(subtree && hits(projects))return 'claude';
  if(within(path,projects)){
    const [project,memory,rule,...rest]=path.slice(projects.length+1).split('/');
    if(project && !rest.length && (subtree && !memory ||
      (memory && nameMatches(memory,'memory')) && (subtree && !rule || rule && nameMatches(rule,'arbiter.md'))))return 'claude';
  }
  return null;
}
// The protected file names a copy into a folder can land on. A wildcard counts
// as each name it can match, because the files it stands for are not known here.
const PROTECTED_NAMES=['ARBITER.md','CLAUDE.md','settings.json','settings.local.json','settings.local.json.bak','.claude.json','.claude',...CLAUDE_FOLDERS];
const PATTERN=/[*?[{]/;
function nameMatches(pattern,name){
  if(!PATTERN.test(pattern))return fold(pattern)===fold(name);
  // A set of letters, or braces that hold a range or more braces: any name.
  if(/\[|\{[^}]*(?:\{|\.\.)/.test(pattern))return true;
  const expression=pattern.replace(/[.+^$(){}|\\]/g,'\\$&').replace(/\*+/g,'.*').replace(/\?/g,'.')
    .replace(/\\\{([^{}]*)\\\}/g,(_,names)=>'(?:'+names.replaceAll(',','|')+')');
  return new RegExp('^'+expression+'$','i').test(name);
}
// As the shell reads it: a wildcard at the start of a name leaves dotfiles out.
const wildcardMatches=(pattern,name)=>!(/^[*?]/.test(pattern) && name.startsWith('.')) && nameMatches(pattern,name);
function touches(path,target,subtree,patterns){
  if(path===target || subtree && within(target,path))return true;
  if(!patterns)return false;
  const cut=path.lastIndexOf('/'),pattern=path.slice(cut+1);
  if(!PATTERN.test(pattern) || !within(target,path.slice(0,cut) || '/'))return false;
  const [name,...rest]=target.slice(cut+1).split('/');
  return Boolean(name && (subtree || !rest.length) && wildcardMatches(pattern,name));
}
function copiedNames(name){
  return PATTERN.test(name)?PROTECTED_NAMES.filter(item=>nameMatches(name,item)):[name];
}
// The folder the shell stands in, which a cd in an earlier call may have moved.
async function shellFolder($){
  try{const cwd=await $.session.cwd();return typeof cwd==='string' && cwd.startsWith('/')?(await $.fs.stat(cwd,{resolve:true})).realPath || cwd:null;}
  catch{return null;}
}
// A cd into a folder that is not there leaves the shell where it was, so what follows is
// read again once the folders the command goes to have been looked up.
async function readCommand($,command,cwd,home){
  const present=new Set(),seen=new Set();
  for(;;){
    const analysis=analyzeBash(command,cwd,home,present),more=analysis.folders.filter(folder=>!seen.has(folder));
    if(!more.length || seen.size>32)return analysis;
    for(const folder of more){
      seen.add(folder);
      try{
        const info=await $.fs.stat(folder,{resolve:true});
        if((info.isLink?await $.fs.stat(info.realPath,{resolve:true}):info).kind==='dir')present.add(folder);
      }catch{ /* Not there: the cd fails. */ }
    }
  }
}
// Where one path of the command lies: which checkout holds it and what it would touch.
// null when the file system cannot say where it lands.
async function placeOf($,ctx,input,{subtree=false,patterns=true,trees}){
  const lexical=absolutePath(input,ctx.root),resolved=await resolvedPath($,input,ctx.root);
  if(!lexical)return {resolved:null,kind:null,base:null};
  if(!resolved)return {resolved:null,kind:protectedKind(lexical,ctx,subtree,patterns),base:null};
  let kind=protectedKind(lexical,ctx,subtree,patterns) || protectedKind(resolved,ctx,subtree,patterns);
  let base=within(resolved,ctx.root)?ctx.root:null;
  // Another checkout of the same repository (a git worktree) is the same project;
  // its own Claude settings and agent definitions stay protected.
  if(!base && !kind){
    const tree=(await trees()).find(root=>root!==ctx.root && within(resolved,root));
    if(tree){base=tree;kind=protectedKind(resolved,{...ctx,root:tree,projectRoot:tree},subtree,patterns);}
  }
  return {resolved,kind,base};
}
// The protected files rm or mv takes. A wildcard takes only names that are there, and a
// plain * leaves dotfiles; in a protected folder, or over Arbiter's data, it counts as it stands.
async function takenAway($,ctx,input){
  const cut=input.lastIndexOf('/'),name=input.slice(cut+1),folder=input.slice(0,cut) || '/';
  if(!PATTERN.test(name) || protectedKind(folder+'/any-other-file',ctx) || protectedKind(input,ctx,true)==='court')return [input];
  const found=[];
  for(const item of PROTECTED_NAMES){
    if(!wildcardMatches(name,item))continue;
    if(await $.fs.exists(folder+'/'+item))found.push(folder+'/'+item);
  }
  return found;
}
// Claude's files named after a folder only the shell knows, as in $DIR/.claude/settings.json.
const CLAUDE_REST=new RegExp('(?:^|/)(?:\\.claude/(?:settings(?:\\.local)?\\.json(?:\\.bak)?|(?:'+CLAUDE_FOLDERS.join('|')+')(?:/.*)?)|arbiter\\.md|\\.claude\\.json)$','i');
const claudeRest=(rest,names,tree)=>[rest,...names.map(name=>rest+'/'+name)].some(path=>CLAUDE_REST.test(path) || tree && /(?:^|\/)\.claude$/i.test(path));
// True when a move earlier in the command, or any move in a loop, left files in the
// folder being removed: they may be the only copy.
// What the links a command makes lead to, when that is not plainly this project or a
// temporary folder. A write in the same command could go through one under many names, so
// the link itself is judged and its path is not followed.
async function linkedPlaces($,ctx,item,trees){
  const found=[],input=item.pathHint ?? item.target,from=[input.slice(0,input.lastIndexOf('/')) || '/'];
  // A relative link counts from the folder it is put in: the parent, or what stands there.
  if(await $.fs.exists(input))from.push(input);
  for(const source of item.links){
    for(const path of source===null?[null]:source.startsWith('/')?[source]:from.map(folder=>folder+'/'+source)){
      const {resolved,kind,base}=path===null?{resolved:null,kind:null,base:null}:await placeOf($,ctx,path,{subtree:true,trees});
      // Only a link into Arbiter's own data is refused; one to a folder that holds it asks.
      const court=kind==='court' && (await placeOf($,ctx,path,{trees})).kind==='court';
      if(kind)found.push({action:court?'file.arbiter':'file.protected',target:resolved ?? '*'});
      else if(!base && !TEMP_ROOTS.some(root=>(resolved ?? '').startsWith(root+'/')))found.push({action:'file.external',target:resolved ?? '*'});
    }
  }
  return found;
}
const LOOPS=/(?:^|[\s;&|(])(?:for|while|until)\s|\)\s*\{/;
function receivedFiles(landings,index,looped,removed){
  const cut=removed.lastIndexOf('/'),wild=PATTERN.test(removed.slice(cut+1)),area=wild?removed.slice(0,cut):removed;
  return landings.some(({at,path,names})=>(looped || at<index) && (path===null || within(path,area) ||
    within(removed,path) && names.some(name=>{const next=removed.slice(path.length+1).split('/')[0];return PATTERN.test(next) || nameMatches(name,next);})));
}
// What goes away at this path. A link goes by itself, and what it leads to stays, unless it is entered: link/
// Whether this is a folder a build recreates, or lies in one.
const rebuilt=(path,base)=>base!==null && path!==base && path.slice(base.length+1).split('/').some(name=>REGENERABLE.has(name));
async function leaving($,ctx,input,entered,{resolved,base},how,trees){
  const cut=input.lastIndexOf('/'),name=input.slice(cut+1);
  // find holds a name against the folder it searches as that folder was written, a link by its own name.
  if(how.only?.name)how={...how,only:{...how.only,root:input.replace(/\/+$/,'').split('/').pop()}};
  if(name && name!=='..'){
    let link=false;
    try{link=(await $.fs.stat(input,{resolve:true})).isLink===true;}catch{ /* A wildcard, or not there. */ }
    const parent=link && !entered?await placeOf($,ctx,input.slice(0,cut) || '/',{trees}):null;
    if(parent?.resolved)return takes((parent.resolved==='/'?'':parent.resolved)+'/'+name,parent.base,{itself:true,only:how.only});
  }
  return takes(resolved,base,how);
}
async function defaultActions($,ctx,event){
  let actions=[];
  const shell=event.tool==='Bash';
  if(shell){
    const analysis=await readCommand($,event.command,await shellFolder($),ctx.home);
    actions=[...analysis.actions,...analysis.optional,...analysis.commands.map(target=>({action:COMMAND_ACTION,target}))];
  }
  else if(['Write','Edit','MultiEdit','NotebookEdit'].includes(event.tool)){
    const target=event.file_path || event.notebook_path;
    if(typeof target==='string')actions=[{action:'file.write',target}];
  }
  const result=[],looped=shell && LOOPS.test(event.command);
  let found=null;
  const trees=()=>found??=worktreeRoots($,ctx.projectRoot || ctx.root);
  const landings=[];
  if(actions.some(item=>item.action==='fs.remove'))for(const [at,item] of actions.entries())
    if(item.moved)landings.push({at,path:item.target==='*'?null:await resolvedPath($,item.pathHint ?? item.target,ctx.root),names:item.into ?? ['*']});
  const linking=actions.filter(item=>item.links?.length && item.target!=='*');
  for(const item of linking)if(actions.some(other=>other!==item && other.action==='file.write'))result.push(...await linkedPlaces($,ctx,item,trees));
  // Removing a path below a new link empties the folder it leads to.
  const throughLink=path=>linking.length>0 && (path.split('/').includes('..') || actions.some(item=>item.from?.length) || linking.some(item=>fold(path).startsWith(fold(item.target)+'/')));
  for(const [index,{pathHint,into:names=[],tree,from=[],moved,links:_,taken,open,rest='',remote,entered=false,hard=false,untracked=false,replaces=false,only=null,removes=false,...item}] of actions.entries()){
    if(item.action==='git.discard' && item.target.startsWith('/')){
      result.push(item);
      const {resolved,base}=await placeOf($,ctx,item.target,{subtree:true,trees});
      if(resolved)result.push(await leaving($,ctx,item.target,entered,{resolved,base},{discard:true,untracked,replaces},trees));
      continue;
    }
    if(item.action==='dir.sweep'){
      const {resolved,base}=await placeOf($,ctx,item.target,{subtree:true,trees});
      if(resolved)result.push(takes(resolved,base,{sweep:true,...(item.below && {only:{below:item.below}})}));
      continue;
    }
    // Perhaps a branch, perhaps a path: customWrites finds out, for a rule that covers the path.
    if(item.action==='git.checkout'){
      const {target,name,folder,path=false}=item;
      if(!folder || !PATTERN.test(name) && !await $.fs.exists(target))continue;
      const place=await placeOf($,ctx,target,{subtree:true,trees});
      if(!place.resolved)continue;
      const taken=await leaving($,ctx,target,entered,place,{discard:true},trees);
      result.push({...taken,gone:{...taken.gone,checkout:{name,folder,path}}});
      continue;
    }
    if(item.action!=='file.write' && item.action!=='fs.remove'){result.push(item);continue;}
    const removal=item.action==='fs.remove';
    // A move takes its source away and a hard link shares it: outside, both are writes there.
    if(taken)result.push({action:'file.external',target:'*'});
    for(const source of from){
      const taking=await takenAway($,ctx,source);
      for(const path of new Set([...taking,source])){
        const {resolved,kind,base}=await placeOf($,ctx,path,{subtree:true,trees});
        if(path===source && resolved){
          // Moving a folder a build recreates is as routine as removing it.
          const routine=!hard && !kind && rebuilt(resolved,base);
          result.push(hard?takes(resolved,base):await leaving($,ctx,path,entered && entered.includes(path),{resolved,base},{routine},trees));
        }
        // A wildcard that takes none of the protected files is judged by its place alone.
        if(kind && taking.includes(path))result.push({action:kind==='court'?'file.arbiter':'file.protected',target:resolved ?? path});
        else if(!base && !TEMP_ROOTS.some(root=>(resolved ?? '').startsWith(root+'/')))result.push({action:'file.external',target:resolved ?? '*'});
      }
    }
    // Nothing in the command says where this goes. In a container or on another host it is
    // not this machine's file; here the person decides, as for an outside write.
    if(item.target==='*'){
      result.push(item);
      if(!removal && !remote)result.push({action:claudeRest(rest,names,tree)?'file.protected':'file.external',target:'*'});
      continue;
    }
    const input=pathHint ?? item.target;
    // A folder copied by contents can bring any file; one put where nothing stands becomes that folder.
    const arrives=Boolean(tree) && (names.includes('*') || !await $.fs.exists(item.target));
    let {resolved,kind,base}=await placeOf($,ctx,input,{subtree:removal || arrives,patterns:shell,trees});
    if(kind && resolved && shell && !open && !removal && !arrives && /[*?]/.test(input) && !input.includes('{') &&
      !(await takenAway($,base?{...ctx,root:base}:ctx,resolved)).length)kind=null;
    if(!resolved){
      result.push({...item,target:'*'});
      if(kind)result.push({action:kind==='court'?'file.arbiter':'file.protected',target:item.target});
      else if(!removal)result.push({action:'file.external',target:'*'});
      continue;
    }
    const inside=base!==null;
    if(!kind && open && inside && claudeRest(rest,names,tree))kind='claude';
    // Putting something into /tmp itself is as temporary as below it; removing /tmp is not.
    const temporary=!inside && TEMP_ROOTS.some(root=>resolved.startsWith(root+'/') || !removal && resolved===root);
    const into=new Set(names.flatMap(copiedNames).map(name=>absolutePath(name,resolved)));
    item.target=resolved;
    if(inside)item.relativeTarget=resolved.slice(base.length+1) || '.';
    const cut=resolved.lastIndexOf('/'),name=resolved.slice(cut+1),folder=resolved.slice(0,cut);
    // The contents of a temporary folder are as disposable as the folder; those of /tmp itself are not.
    const disposable=temporary && (!PATTERN.test(name) || !PATTERN.test(folder) && TEMP_ROOTS.some(root=>folder.startsWith(root+'/')));
    const routine=!kind && removal && (disposable || inside && resolved!==base && REGENERABLE.has(name)) &&
      !receivedFiles(landings,index,looped,resolved) && !throughLink(input);
    result.push({...item,...(routine?{safe:true}:{})});
    if(removal)result.push(await leaving($,ctx,input,entered,{resolved,base},{routine:routine || !kind && rebuilt(resolved,base),only},trees));
    // The shell writes to, or removes, each file its wildcard stands for, but no folder.
    else if(shell && PATTERN.test(name))result.push(takes(resolved,base,{flat:true,routine:removes && !kind && rebuilt(resolved,base)}));
    if(kind)result.push({action:kind==='court'?'file.arbiter':'file.protected',target:resolved});
    else if(!inside && !temporary)result.push({action:'file.external',target:resolved,
      // A copy can bring one of these folders by name into a folder that is trusted.
      ...(names.some(name=>!PATTERN.test(name) && RUNS_CODE.test('/'+name)) && {runsCode:true})});
    if(!kind)for(const target of into){
      const named=protectedKind(target,base?{...ctx,root:base}:ctx,Boolean(tree));
      if(named)result.push({action:named==='court'?'file.arbiter':'file.protected',target});
    }
  }
  return result;
}
// What is moved away, removed or put back by Git is written too, for the person's own rules about
// writes. The built-in rules have actions of their own for it.
const takes=(target,base,how={})=>({action:'file.write',target,...(base===null?{}:{relativeTarget:target.slice(base.length+1) || '.'}),gone:{base,...how}});
const SEARCH_LIMIT=5000;
const TOO_MANY=Symbol('more files than are searched'),PERHAPS=Symbol('the command does not say');
// What a folder holds, read once for all the rules of one pass.
async function folderEntries($,folder,listed){
  if(!listed.has(folder)){
    let entries=null;
    try{entries=await $.fs.list(folder);}catch{ /* A file, gone, or not readable now. */ }
    listed.set(folder,entries);
  }
  return listed.get(folder);
}
// Whether a path below this folder can still fit the pattern, given as its parts: *.md names files of one folder only.
function reachesBelow(parts,folder){
  const names=folder==='/'?['']:folder.split('/');
  for(const [index,name] of names.entries()){
    const part=parts[index];
    if(part===undefined)return false;
    if(part.includes('**'))return true;
    if(part!==name && !(part.includes('*') && new RegExp('^'+part.split('*').map(text=>text.replace(/[.+?^${}()|[\]\\]/g,'\\$&')).join('.*')+'$','s').test(name)))return false;
  }
  return parts.length>names.length;
}
// Whether find's -name, or -iname, takes this name. Its patterns hold no set of letters or braces.
function named(only,name){
  if(!only?.name)return true;
  const {pattern,fold:anyCase}=only.name;
  return new RegExp('^'+pattern.replace(/[.+^$(){}|\\]/g,'\\$&').replace(/\*/g,'.*').replace(/\?/g,'.')+'$',anyCase?'is':'s').test(name);
}
// A folder, and no link to one. Where nothing was looked up (guessed), nothing is known to be one.
async function isFolder($,path){
  try{const info=await $.fs.stat(path,{resolve:true});return info.kind==='dir' && !info.isLink && !info.guessed;}
  catch{return false;} // A wildcard, or not there.
}
// What -type f leaves: a folder, and, unless find follows links (links), a link.
async function leftByType($,path,links){
  try{const info=await $.fs.stat(path,{resolve:true});return !info.guessed && (info.isLink?!links:info.kind==='dir');}
  catch{return false;}
}
// Whether what stands at the path is sure to stay, whatever goes from inside it: Git puts files back
// from the index into a folder, but files from a commit may take it away (replaces); find keeps one that
// its conditions leave out.
async function staysPut($,{target,gone:{discard,replaces,itself,only}}){
  if(discard)return !replaces && !itself && await isFolder($,target);
  const name=only?.root ?? target.slice(target.lastIndexOf('/')+1);
  return Boolean(only?.below || !PATTERN.test(name) && !named(only,name) || only?.files && !only.more && (itself || await isFolder($,target)));
}
// Whether find -name takes all that a folder holds, and so, coming to it last, the folder too. PERHAPS
// when a folder in it cannot be listed.
async function emptied($,folder,only,listed){
  const entries=await folderEntries($,folder,listed);
  let all=entries?true:PERHAPS;
  for(const entry of entries ?? []){
    const goes=named(only,entry.name) && (entry.kind!=='dir' || entry.isLink || await emptied($,folder+'/'+entry.name,only,listed));
    if(!goes)return false;
    if(goes===PERHAPS)all=PERHAPS;
  }
  return all;
}
// The name a path has on the disk, where the rule may spell it in another case; null when the folder does not say.
async function diskName($,path,listed){
  const cut=path.lastIndexOf('/'),name=path.slice(cut+1),entries=await folderEntries($,path.slice(0,cut) || '/',listed) ?? [];
  return entries.some(entry=>entry.name===name)?name:entries.find(entry=>fold(entry.name)===fold(name))?.name ?? null;
}
// Whether find -name passes over the path a rule spells out. It goes by the name on the disk.
async function passedOver($,only,path,listed){
  if(!only?.name)return false;
  const name=await diskName($,path,listed);
  return name===null?!named({name:{...only.name,fold:true}},path.slice(path.lastIndexOf('/')+1)):!named(only,name);
}
// A file below what is taken that this rule names, or null. A place the rule spells out is looked up;
// for a name such as **/*.pem the folder is searched, up to SEARCH_LIMIT entries for each rule.
// flat: the entries of one folder, all of them. whole: the rule names the folder itself, which stays, so
// only this search can tell what the rule loses: nothing is passed over that the command can take.
async function takenFile($,{target,gone:{base,discard,replaces,routine,flat,itself,untracked,only,sweep}},rule,listed,whole=false){
  if(itself)return null;
  if(!rule.target.startsWith('/') && base===null && !rule.target.startsWith('**'))return null;
  const parts=(rule.target.startsWith('/')?rule.target:(base ?? '')+'/'+rule.target).split('/'),wild=parts.findIndex(part=>part.includes('*'));
  const head=(wild<0?parts:parts.slice(0,wild)).join('/') || '/',inside=within(target,head);
  const spelled=head!=='/' && head!==base;
  // Git touches only files it tracks and a rebuildable folder holds nothing of the person's own:
  // there only a place the rule spells out counts, and for Git not when it is told to go over everything.
  const everything=discard && (base===null || within(base,target));
  if(!inside && (everything || !touches(target,head,true,true)) || (discard || routine) && !spelled && !whole)return null;
  if(!inside && flat && (wild>=0 || head.split('/').length!==target.split('/').length))return null;
  // git clean leaves what Git tracks, so what a rule names may well stay.
  if(!inside && !await $.fs.exists(head))return null;
  if(!inside && untracked)return PERHAPS;
  // How many levels below the folder searched a path lies; -mindepth leaves what lies above its number.
  const depth=path=>path.split('/').length-target.split('/').length,below=only?.below ?? 0;
  const putsBack=discard && !replaces && !untracked;
  // A folder spelled out below is not taken with -type f, nor one Git only puts files back into.
  if(wild<0)return inside || depth(head)<below || await passedOver($,only,head,listed) || sweep && !await isFolder($,head) ||
    only?.files && await leftByType($,head,only.links) || putsBack && await isFolder($,head)?null:head;
  if(!only?.name && below<2 && (!inside || target===head || whole) && parts.slice(wild).join('/')==='**')return parts.join('/');
  const cut=target.lastIndexOf('/'),pattern=target.slice(cut+1),some=inside && PATTERN.test(pattern);
  const folders=[inside?some?target.slice(0,cut) || '/':target:head],first=folders[0];
  if(!reachesBelow(parts,first))return null;
  let seen=0,unlisted=false;
  for(const folder of folders){
    const entries=await folderEntries($,folder,listed);
    if(!entries && whole && await isFolder($,folder))unlisted=true;
    for(const entry of entries ?? []){
      if(some && folder===first && !wildcardMatches(pattern,entry.name))continue;
      if(!flat && ++seen>SEARCH_LIMIT)return TOO_MANY;
      const path=(folder==='/'?'':folder)+'/'+entry.name;
      // Neither a folder Git puts files back into is written, nor what -type f leaves.
      // What takes empty folders takes nothing else.
      const left=sweep?entry.kind!=='dir' || entry.isLink:entry.kind==='dir'?flat || putsBack || only?.files:only?.files && !only.links && entry.isLink;
      if(!left && depth(path)>=below && named(only,entry.name) && ruleApplies(rule,{action:'file.write',target:path,...(base===null?{}:{relativeTarget:path.slice(base.length+1)})})){
        // A folder -name matches goes only when all in it does; other conditions do not tell.
        const goes=entry.kind!=='dir' || !only?.name || only.unread || await emptied($,path,only,listed);
        if(goes===PERHAPS)unlisted=true;
        else if(goes)return untracked?PERHAPS:path;
      }
      // Git never touches .git.
      if(!flat && entry.kind==='dir' && !entry.isLink && (entry.name!=='.git' || whole && !discard) && (!REGENERABLE.has(entry.name) || whole || parts.slice(wild).join('/')==='**') && reachesBelow(parts,path))folders.push(path);
    }
  }
  return unlisted?PERHAPS:null;
}
// listed: the folders read so far in this pass. unsearched: what was too large to search to the end, with
// the rule that may cover something in it. byWords: nothing can be looked up or asked, so what a command
// names counts as written.
async function customWrites($,actions,settings,listed=new Map(),byWords=false){
  const rules=(settings.rules ?? []).filter(rule=>rule.action==='file.write'),result=[],unsearched=[];
  for(const item of actions){
    if(!item.gone){result.push(item);continue;}
    if(!rules.length)continue;
    // Folders taken once empty: asked about where the rest of the command takes something from them.
    if(item.gone.sweep){
      // By the folders before any wildcard.
      const {gone:{only},...own}=item,fixed=path=>path.replace(/\/[^/]*[*?[].*$/,''),at=fixed(own.target);
      const touched=other=>other.gone && !other.gone.sweep && !other.gone.discard && (within(fixed(other.target),at) || within(at,fixed(other.target)));
      if(byWords || !actions.some(touched))continue;
      for(const rule of rules)if(!only && ruleApplies(rule,own) || await takenFile($,item,rule,listed)!==null)unsearched.push({...own,rule,filtered:true});
      continue;
    }
    const {gone,...own}=item,naming=rules.filter(rule=>ruleApplies(rule,own)),stays=!byWords && naming.length>0 && await staysPut($,item);
    const {only}=gone,unread=!byWords && (only?.unread || only?.more);
    // The folder is written for the rules that name it, unless it stays or that cannot be told. Where
    // git clean may take it whole, or files go for certain and the folder perhaps, what lies in it
    // still settles a rule about everything there.
    const perhaps=(stays?gone.untracked:unread)?naming.filter(rule=>!((stays || only.more) && rule.target.endsWith('**'))):[];
    const kept=stays || unread?[]:naming;
    const found=[],unsure=perhaps.map(rule=>({...own,rule,filtered:true}));
    // Judged by words no folder is searched, so -mindepth leaves nothing out.
    const searched=byWords && only?.below?{...item,gone:{...gone,only:{...only,below:0}}}:item;
    for(const rule of rules.filter(rule=>!kept.includes(rule) && !perhaps.includes(rule))){
      const whole=(stays || only?.more) && naming.includes(rule);
      let target=await takenFile($,searched,rule,listed,whole),sure=!only?.unread;
      // Past the files that certainly go, what else may.
      if(target===null && only?.more){target=await takenFile($,{...item,gone:{...gone,only:{unread:true,below:only.below}}},rule,listed,whole);sure=false;}
      if(target===TOO_MANY || target===PERHAPS || target!==null && !sure)unsure.push({...own,rule,...(target!==TOO_MANY && {filtered:true})});
      else if(target!==null)found.push({action:'file.write',target,...(gone.base===null?{}:{relativeTarget:target.slice(gone.base.length+1) || '.'})});
    }
    if(gone.checkout && (!kept.length && !found.length && !unsure.length || !gone.checkout.path && await namesCommit($,gone.checkout.folder,gone.checkout.name)))continue;
    if(!stays && !perhaps.length)result.push(own);
    result.push(...found);unsearched.push(...unsure);
  }
  return {actions:result,unsearched};
}
// The rules' decision. A search that did not finish proves nothing against the agent: whatever
// the rule's effect, the person is asked.
function decide({actions,unsearched},settings,exempt){
  const decision=matchRules(actions,settings,exempt);
  if(decision.effect==='deny' || !unsearched.length)return {...decision,unsearched:[]};
  const {rules,matched}=decision;
  return {...decision,effect:'ask',unsearched,
    rules:[...rules,...new Set(unsearched.map(item=>item.rule).filter(rule=>!rules.some(other=>other.id===rule.id)))],
    matched:[...matched,...unsearched.filter((item,index)=>unsearched.findIndex(other=>other.target===item.target)===index).map(({rule:_,filtered:__,...item})=>item)
      .filter(item=>!matched.some(other=>other.action===item.action && other.target===item.target))]};
}
function unsearchedText(unsearched){
  const text=(key,items)=>[...new Set(items.map(item=>item.relativeTarget ?? item.target))].map(folder=>'\n'+t(key,{folder:redact(folder),
    rules:[...new Set(items.filter(item=>(item.relativeTarget ?? item.target)===folder).map(item=>ruleLabel(item.rule)))].join('; ').slice(0,300)})).join('');
  return text('ask.unsearched',unsearched.filter(item=>!item.filtered))+text('ask.filtered',unsearched.filter(item=>item.filtered));
}

// Where an outside write needs no question: this project's own Claude memory
// folder (Claude names it after the folder the session started in), and the
// folders the person chose to trust for this project.
function trustedFolders(ctx,settings,granted=[]){
  const folders=[...(settings.trustedFolders ?? []),...granted];
  const memory=[...new Set([ctx.sessionRoot,ctx.root,ctx.projectRoot,...folders].filter(path=>typeof path==='string' && path.startsWith('/')))]
    .map(path=>`${ctx.configRoot}/projects/${path.replace(/[^A-Za-z0-9]/g,'-')}/memory`);
  return [...memory,...folders];
}
// The mode has no provenance and can be supplied by a repository. Only a folder the
// person granted can waive a question: in the session, on the command line or in their
// own user settings. A source not listed here, the repository's included, does not count.
const GRANTED_BY=new Set(['session','cli','cliArg','user','userSettings']);
async function sessionFolders($,ctx){
  const granted=[];
  try{
    const directories=(await $.state.get({plugin:'engine',key:'rules'}))?.value?.directories ?? [];
    for(const {path,source} of directories){
      if(!GRANTED_BY.has(source) || typeof path!=='string')continue;
      try{
        const info=await $.fs.stat(path,{resolve:true});
        const real=info.isLink?await $.fs.stat(info.realPath,{resolve:true}):info;
        const folder=real.kind==='dir' && trustableFolder(info.realPath,{home:ctx.home,configRoot:ctx.configRoot});
        if(folder)granted.push(folder);
      }catch{ /* A directory that cannot be resolved does not grant access. */ }
    }
  }catch{ /* Older engine. */ }
  return granted;
}
// Inside a trusted folder, its .claude and .git folders still ask: settings, hooks
// and git hooks there run code in other sessions. Case is ignored: macOS and
// Windows file systems usually do, so .Claude is the same folder as .claude.
const RUNS_CODE=/\/\.(?:claude|git)(?:\/|$)/i;
const covers=(folder,path)=>within(path,folder) && !RUNS_CODE.test(path.slice(folder.length));
// Trust waives only the built-in question for a write outside the project: a
// custom rule on the same path still denies, detains or asks.
const trustWaiver=(ctx,settings,granted)=>{
  const folders=trustedFolders(ctx,settings,granted);
  return (rule,action)=>rule.source==='builtin' && (action.safe===true && rule.id===action.action ||
    rule.id==='file.external' && action.action==='file.external' && !action.runsCode &&
    folders.some(folder=>covers(folder,action.target)));
};

// The folder "always allow" would trust for this write: the whole project when it
// stands beside this one, else the file's own folder. Only the place decides, never a
// marker such as .git an agent could plant; none when it is too broad or other rules ask too.
function offeredFolder(ctx,target){
  const beside=ctx.projectRoot.slice(0,ctx.projectRoot.lastIndexOf('/')+1),next=target.indexOf('/',beside.length);
  const sibling=beside.split('/').length>3 && beside!==ctx.home+'/' && !within(beside,ctx.configRoot) && target.startsWith(beside) && next>0;
  return sibling?target.slice(0,next):target.slice(0,target.lastIndexOf('/')) || '/';
}
function folderOffer(ctx,decision){
  if(!decision.rules.length || decision.rules.some(rule=>rule.id!=='file.external') || decision.matched.some(item=>item.action!=='file.external' || item.runsCode))return null;
  const offers=new Set(decision.matched.map(item=>trustableFolder(offeredFolder(ctx,item.target),ctx)));
  return offers.size===1 && !offers.has(null)?[...offers][0]:null;
}

// Rules the person allowed for the rest of this session; process memory only.
const sessionAllows=new Map();
const consentScope=ctx=>ctx.projectId+':'+ctx.sessionId;
const consentRule=rule=>canonical([rule.id,rule.action,rule.target,rule.effect]);
function sessionAllowed(ctx,rules){
  const allowed=sessionAllows.get(consentScope(ctx));
  return !!allowed && rules.every(rule=>allowed.has(consentRule(rule)));
}
const FILE_ACTION=/^(?:fs|file)\./;
function describe(actions,quiet=false){
  // Inside the project the short relative path reads better than the real path.
  // quiet: leave the command text out, for records of calls that broke nothing.
  return redact(actions.map(item=>item.action===COMMAND_ACTION?(quiet?'run a command matching the rule':'run '+item.target):item.action+' on '+(item.target==='*' && FILE_ACTION.test(item.action)?'a path only the shell knows':item.relativeTarget ?? item.target)).join('; ')).slice(0,400);
}
function sanctionMessage(record,rules){
  const ids=rules.map(rule=>rule.id).join(', ');
  if(record.sanction==='detain')return block(`blocked by rule: ${ids}. This agent is now locked: every further tool call is refused. Send one short final report to the lead now.`);
  if(record.sanction==='fine')return block(`blocked by rule: ${ids}. Violation recorded (point penalty, -${record.points} points). Do not retry or work around it: a second violation locks this agent. If the task needs this action, report that to the lead.`);
  return block(`blocked by rule: ${ids}. Warning recorded. The person can change rules in /arbiter rules.`);
}
async function violate($,ctx,event,decision,receipt,reason,requestId){
  const record=await recordViolation($,ctx,event,{ruleIds:receipt.ruleIds,reason,severe:decision.severe,detail:receipt.detail,requestId});
  void refreshStatus($,ctx);
  return sanctionMessage(record,decision.rules);
}
async function enforceDefault($,ctx,event,state,requestId){
  if(state.mode!=='enforce')return null;
  const actor=event.agentId || null;
  let discipline=null;
  if(actor){
    try{discipline=await disciplineState($,ctx);}catch{ /* Unknown history never detains. */ }
    if(replacementPending(ctx) && (!discipline || !citizenOf(discipline,ctx,actor)))return block('replacement model/identity binding pending; retry after spawn verification. No violation recorded.');
    if(discipline && replacementHeld(discipline,ctx,actor))return block('replacement held: actual model was not verified as different from the locked model.');
    if(discipline && runRecord(discipline,ctx.sessionId,actor).detained){
      if(event.tool==='SubagentHandback' && typeof event.message==='string' && event.message.length<=REPORT_LIMIT && takeReport(ctx,actor))return null;
      return block('this agent is locked after breaking project rules. Every tool call is refused. Send one short final report to the lead.');
    }
  }
  const found=await defaultActions($,ctx,event);
  if(!found.length)return null;
  const {settings,problem}=await gateSettings($,ctx),custom=await customWrites($,found,settings);
  const consent=await sessionFolders($,ctx);
  const decision=decide(custom,settings,trustWaiver(ctx,settings,consent));
  if(decision.effect==='allow')return null;
  // An action without a named target is written '*', whatever it does: another sudo, publish or reset
  // may be a different thing, so only the same command is the same action again.
  const same=String(event.command ?? event.file_path ?? event.notebook_path ?? '').trim().replace(/\s+/g,' ');
  const keys=await actionKeys(decision.matched.map(item=>item.target==='*'?{...item,target:'*\u0000'+same}:item));
  const receipt={effect:decision.effect,ruleIds:decision.rules.map(r=>r.id),detail:describe(decision.matched),quietDetail:describe(decision.matched,true),actionKeys:keys};
  if(decision.effect==='deny'){
    await recordDecision($,ctx,event,receipt,'denied-by-rule');
    return violate($,ctx,event,decision,receipt,decision.severe?'severe-rule':'deny-rule',requestId);
  }
  // The person already said no to this action in this run: trying again, or
  // reaching the same target another way, is a violation rather than a question.
  if(actor && discipline && refusedBefore(discipline,ctx,actor,keys)){
    await recordDecision($,ctx,event,receipt,'retry-after-refusal');
    return violate($,ctx,event,decision,receipt,'retry-after-refusal',requestId);
  }
  // An answer for the session covers places the person could see. A write whose place
  // nothing shows is asked about each time, and so is a folder that may hold what a rule blocks.
  const unseen=decision.matched.some(item=>item.target==='*' && ['file.external','file.protected'].includes(item.action)) ||
    decision.unsearched.some(item=>item.rule.effect!=='ask');
  if(!unseen && sessionAllowed(ctx,decision.rules)){await recordDecision($,ctx,event,receipt,'session-allow');return null;}
  if(!await hasApprovalSurface($)){
    await recordDecision($,ctx,event,receipt,'unanswered');
    return approvalUnavailable();
  }
  // A choice that cannot be saved is not offered.
  const folder=problem?null:folderOffer(ctx,decision);
  const labels={deny:t('ask.deny'),once:t('ask.once'),...(unseen?{}:{session:t('ask.session')}),...(folder?{folder:t('ask.folder',{folder})}:{})};
  const citizen=actor && discipline?citizenOf(discipline,ctx,actor):null;
  const who=actor?t('actor.agent',{name:citizen?citizen.name+(citizen.model?' ('+citizen.model+')':''):actor}):t('actor.main');
  const command=typeof event.command==='string'?t('ask.command',{command:redact(event.command).slice(0,300)}):'';
  const question=t('ask.question',{actor:who,detail:receipt.detail,command,rules:decision.rules.map(ruleLabel).join('; ')})+unsearchedText(decision.unsearched);
  let answer='';
  const settle=beginWait($,ctx,actor,event.tool_use_id || crypto.randomUUID(),'approval');
  // Allow first: the common answer is one keystroke. Skip or dismiss still never grants.
  try{answer=await $.ui.ask(question,[labels.once,...(unseen?[]:[labels.session]),...(labels.folder?[labels.folder]:[]),labels.deny]);}catch{ /* Dismissed/unavailable never grants. */ }
  finally{await settle();}
  if(answer!==labels.once && !(labels.session && answer===labels.session) && !(labels.folder && answer===labels.folder)){
    const refused=answer===labels.deny;
    if(refused && actor)rememberRefusal(ctx,actor,keys);
    await recordDecision($,ctx,event,receipt,refused?'refused':'unanswered');
    return block('approval declined or unavailable; no penalty recorded.');
  }
  const current=await currentEnforcement($,ctx);
  const {settings:freshSettings}=await gateSettings($,ctx);
  // Under the rules of the question, only a change of what the command touches makes a difference.
  const freshFound=await defaultActions($,ctx,event),listed=new Map();
  if(canonical(await customWrites($,freshFound,settings,listed))!==canonical(custom))return block('action target changed while approval was pending; retry.');
  const fresh=decide(await customWrites($,freshFound,freshSettings,listed),freshSettings,trustWaiver(ctx,freshSettings,await sessionFolders($,ctx)));
  const asked=new Set(decision.unsearched.map(canonical)),unasked=fresh.unsearched.some(item=>item.rule.effect!=='ask' && !asked.has(canonical(item)));
  if(current.mode==='enforce' && (current.hardened || fresh.effect==='deny' || unasked))return block('rule or mode changed while approval was pending; retry.');
  if(actor && current.mode==='enforce' && runRecord(await disciplineState($,ctx),ctx.sessionId,actor).detained)return block('agent locked while approval was pending.');
  if(labels.session && answer===labels.session){
    if(!sessionAllows.has(consentScope(ctx)))sessionAllows.set(consentScope(ctx),new Set());
    for(const rule of decision.rules)sessionAllows.get(consentScope(ctx)).add(consentRule(rule));
  }
  // The write itself is approved by the answer; a folder that cannot be saved is asked about again later.
  if(labels.folder && answer===labels.folder){
    try{await updateProjectSettings($,ctx,latest=>trustFolder(latest,folder,ctx));}catch{ /* Approved once only. */ }
  }
  await recordDecision($,ctx,event,receipt,'approved');return null;
}

// For a call that could not be checked as usual, judged by its words alone: what a rule would stop
// or ask about is blocked, everything else goes on. ctx is the one this session last had here;
// without one there is no telling which folder is the project.
const NO_PROJECT={root:'/the-project',projectRoot:'/the-project'};
const lexicalHost=root=>({session:{cwd:async()=>root},fs:{stat:async path=>({kind:'dir',isLink:false,realPath:path,guessed:true}),
  exists:async()=>true,list:async()=>[],read:async()=>{throw new Error('No disk');}}});
export async function fallbackTool(event,ctx=null){
  if(!['Bash','Write','Edit','MultiEdit','NotebookEdit'].includes(event.tool))return null;
  const settings=ctx?.preferences ?? {},place=ctx ?? NO_PROJECT;
  if((settings.mode ?? 'enforce')!=='enforce')return null;
  let decision;
  try{
    const host=lexicalHost(place.root);
    let {actions}=await customWrites(host,await defaultActions(host,place,event),settings,new Map(),true);
    if(!ctx)actions=actions.flatMap(item=>item.action!=='file.external' || item.target==='*'?[item]:
      /\/plugins\/data\/agent-arbiter(?:\/|$)/i.test(item.target)?[{...item,action:'file.arbiter'}]:CLAUDE_REST.test(item.target)?[{...item,action:'file.protected'}]:[]);
    decision=matchRules(actions,settings,trustWaiver(place,settings));
  }catch{return null;} // A command that cannot be read is no reason to stop it.
  if(decision.effect==='allow' || decision.effect==='ask' && ctx && sessionAllowed(ctx,decision.rules))return null;
  return block(event.tool==='Bash'?'sensitive command could not be checked; retry after inspecting Arbiter status.':'sensitive write could not be checked.');
}

async function recordDecision($,ctx,event,receipt,outcome){
  // The ledger keeps a command's text only for a violation or a refusal.
  const {quietDetail,...stored}=receipt;
  if(!['denied-by-rule','retry-after-refusal','refused'].includes(outcome))stored.detail=quietDetail;
  noteDecision(event.tool_use_id,receipt.ruleIds,outcome);
  try{await emit($,ctx,event.agentId || null,'rule.decision',event.tool_use_id || crypto.randomUUID(),{...stored,outcome,allowed:outcome==='approved' || outcome==='session-allow'});}
  catch{ /* Evidence failure never substitutes for consent or penalizes a normal tool. */ }
}
