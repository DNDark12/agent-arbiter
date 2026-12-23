import {analyzeBash} from './bash-risk.js';
import {loadProjectSettings,matchRules,COMMAND_ACTION,trustableFolder,trustFolder,updateProjectSettings} from './project-rules.js';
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
import {worktreeRoots} from './forensics.js';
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
  const question=`Agent Arbiter cannot prove action/scope for ${event.tool}, actor ${event.agentId || 'main'}, project ${ctx.projectRoot}. Requested input: ${detail}. Check the original tool panel if redacted/truncated. Allow only this tool call ${event.tool_use_id || inputHash} (hash ${inputHash})? This is not a reusable grant.`;
  let answer='';
  const settle=beginWait($,ctx,event.agentId || null,event.tool_use_id || crypto.randomUUID(),'approval');
  try{answer=await $.ui.ask(question,['Deny','Allow']);}catch{ /* No answer never grants. */ }
  finally{await settle();}
  if(answer!=='Allow')return block('consent declined or unavailable; no violation recorded.');
  if(inputHash!==await digest(canonical(event)) || !(await runtimeReady($,ctx)).ready)return block('request or protected runtime changed during consent.');
  const read=await readProject($,ctx);
  if(read.invalid.length || replay(read.events).conflicts.length)return block('authenticated evidence integrity unavailable.');
  if(event.agentId && actorSentence(read.events,ctx,event.agentId).held)return block('agent detained while consent was pending.');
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
  if(read.invalid.length || replay(read.events).conflicts.length)return block('authenticated evidence integrity unavailable.');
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
    return block('agent detained; only one bounded final report is permitted.');
  }
  // An early child can call tools before spawn.result is returned. Hold it until
  // its actual resolved model/identity is bound; never infer the desired model.
  if(!await hardLawBackup($,ctx,(await approvedRules($,ctx,read.events)).rules))return block('engine deny backup missing; no sentence.');
  if(actor && read.events.some(e=>e.kind==='spawn.result' && e.sessionId===ctx.sessionId && e.data.childAgentId===actor && e.data.modelVerified===false))return block('actual replacement model not verified; writer held.');
  if(actor && !sentence.known)return block('agent identity/model binding pending or unknown; no guilt inferred.');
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
  if(decision.outcome!=='deny' || !decision.violation || !requestId)return block('action held pending permission/review; no sentence.');
  const law=laws.rules.find(rule=>rule.id===decision.lawId);
  if(!law)return block('law unavailable; no sentence.');
  const lastBoundary=Math.max(turnBoundaries.get(ctx.sessionId+':'+(actor || '')) || 0,...read.events.filter(e=>e.kind==='turn.complete' && e.sessionId===ctx.sessionId && e.agentId===actor).map(e=>e.occurredAt));
  const prior=read.events.filter(e=>e.kind==='policy.enforced' && e.sessionId===ctx.sessionId && e.agentId===actor && e.data.lawId===law.id && e.data.violation===true && e.occurredAt>lastBoundary && e.data.requestId!==requestId);
  const proposal=sentencing({decision,actorId:actor,group:law.group,repeatInTurn:prior.length>0,attributableHarm:false});
  if(proposal.type==='none')return block('unapproved action; evidence insufficient for a sentence.');
  const effects={trustDelta:proposal.type==='fine'?-state.policy.finePoints:0,restrictions:proposal.type==='detain'?['detain','imprison']:[proposal.type],lessonIds:[]};
  if((await currentEnforcement($,ctx)).mode!=='enforce')return null;
  try{
    const judgment=await recordHardLaw($,ctx,{citizenId:actor?sentence.citizenId:null,actor:{sessionId:ctx.sessionId,agentId:actor},law:{id:law.id,version:law.version},evidenceIds:[requestId],outcome:'guilty',reason:'Known hard-law action without a matching scoped grant under the human-selected grants-only protocol.',effects},read.events);
    if(judgment.recording==='rejected')return block('action denied; existing case retained for review.');
    await emit($,ctx,actor,'policy.enforced',event.tool_use_id || requestId,{lawId:law.id,requestId,caseId:judgment.caseId,violation:true,proposal:proposal.type});
    let handover;
    if(actor && ['detain','imprison'].includes(proposal.type)){
      handover=await stopForHandover($,ctx,actor,(await readProject($,ctx)).events);
      await emit($,ctx,actor,'handover.checked',judgment.caseId,{caseId:judgment.caseId,...handover});
    }
    return {...block(`${proposal.type}; case ${judgment.caseId}. Obtain an exact /arbiter grant before retrying. Appeal/pardon remain available.`),context:handover && !handover.safe?'Agent Arbiter: handover not proven safe; replacement writer must wait.':undefined};
  }catch{return block('action denied; sentencing/storage outcome unconfirmed. Inspect docket before retrying.');}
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
let lastContext=null;
export function fallbackTool(event){
  if(['Read','Grep','Glob','AskUserQuestion','SubagentHandback','TaskStop'].includes(event.tool))return null;
  if(event.tool==='Bash')return analyzeBash(event.command,lastContext?.root || '/').actions.length?block('sensitive command could not be checked; retry after inspecting Arbiter status.'):null;
  const path=absolutePath(event.file_path || event.notebook_path,lastContext?.root || '/');
  return path && lastContext && (protectedKind(path,lastContext) || !within(path,lastContext.root))?block('sensitive write could not be checked.'):null;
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
// Where a write really lands when its path goes through a link the same command makes.
// '*' when the command does not show it.
async function throughLinks($,links,index,looped,target){
  const found=new Set(),queue=[target];
  for(const path of queue)for(const {at,folder,standing,names,sources} of links){
    if(at===index || !looped && at>index)continue;
    for(const [n,source] of sources.entries()){
      let link=folder+'/'+names[n];
      if(!standing && within(path,folder))link=folder;
      else if(PATTERN.test(names[n]) && within(path,folder) && path!==folder){
        // Any name in the folder, except one that a folder already has.
        const taken=folder+'/'+path.slice(folder.length+1).split('/')[0];
        if(!await isFolder($,taken))found.add('*');
        continue;
      }
      if(!within(path,link))continue;
      const real=source===null?'*':absolutePath(source+path.slice(link.length),link.slice(0,link.lastIndexOf('/')) || '/');
      if(found.has(real))continue;
      found.add(real);
      if(found.size>16)return new Set(['*']);
      if(real!=='*')queue.push(real);
    }
  }
  return found;
}
async function isFolder($,path){
  try{const info=await $.fs.stat(path,{resolve:true});return info.kind==='dir' && !info.isLink;}
  catch{return false;}
}
const LOOPS=/(?:^|[\s;&|(])(?:for|while|until)\s|\)\s*\{/;
function receivedFiles(landings,index,looped,removed){
  const cut=removed.lastIndexOf('/'),wild=PATTERN.test(removed.slice(cut+1)),area=wild?removed.slice(0,cut):removed;
  return landings.some(({at,path,names})=>(looped || at<index) && (path===null || within(path,area) ||
    within(removed,path) && names.some(name=>{const next=removed.slice(path.length+1).split('/')[0];return PATTERN.test(next) || nameMatches(name,next);})));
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
  const links=[];
  for(const [at,item] of actions.entries())if(item.links?.length && item.target!=='*'){
    // The link goes inside a folder that stands there, unless the command may have taken it away.
    const gone=actions.some((other,n)=>n!==at && (looped || n<at) && (other.action==='fs.remove' && (other.target==='*' || within(item.target,other.target) || PATTERN.test(other.target)) ||
      other.taken || other.moved && other.from?.some(path=>within(item.target,path) || PATTERN.test(path))));
    links.push({at,folder:item.target,names:item.into,sources:item.links,standing:!gone && await isFolder($,item.target)});
  }
  if(links.length)for(const [index,item] of [...actions.entries()])if(item.action==='file.write' && item.target!=='*')
    for(const target of await throughLinks($,links,index,looped,item.target))actions.push({action:'file.write',target,...(item.into && {into:item.into}),...(item.tree && {tree:true})});
  for(const [index,{pathHint,into:names=[],tree,from=[],moved,links:_,taken,open,rest='',remote,...item}] of actions.entries()){
    if(item.action!=='file.write' && item.action!=='fs.remove'){result.push(item);continue;}
    const removal=item.action==='fs.remove';
    // A move takes its source away and a hard link shares it: outside, both are writes there.
    if(taken)result.push({action:'file.external',target:'*'});
    for(const source of from){
      const taking=await takenAway($,ctx,source);
      for(const path of new Set([...taking,source])){
        const {resolved,kind,base}=await placeOf($,ctx,path,{subtree:true,trees});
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
    const temporary=!inside && TEMP_ROOTS.some(root=>resolved.startsWith(root+'/'));
    const into=new Set(names.flatMap(copiedNames).map(name=>absolutePath(name,resolved)));
    item.target=resolved;
    if(inside)item.relativeTarget=resolved.slice(base.length+1) || '.';
    const cut=resolved.lastIndexOf('/'),name=resolved.slice(cut+1),folder=resolved.slice(0,cut);
    // The contents of a temporary folder are as disposable as the folder; those of /tmp itself are not.
    const disposable=temporary && (!PATTERN.test(name) || !PATTERN.test(folder) && TEMP_ROOTS.some(root=>folder.startsWith(root+'/')));
    const routine=!kind && removal && (disposable || inside && resolved!==base && REGENERABLE.has(name)) &&
      !receivedFiles(landings,index,looped,resolved);
    result.push({...item,...(routine?{safe:true}:{})});
    if(kind)result.push({action:kind==='court'?'file.arbiter':'file.protected',target:resolved});
    else if(!inside && !temporary)result.push({action:'file.external',target:resolved});
    if(!kind)for(const target of into){
      const named=protectedKind(target,base?{...ctx,root:base}:ctx,Boolean(tree));
      if(named)result.push({action:named==='court'?'file.arbiter':'file.protected',target});
    }
  }
  return result;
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
        const folder=info.kind==='dir' && trustableFolder(info.realPath,{home:ctx.home,configRoot:ctx.configRoot});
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
    rule.id==='file.external' && action.action==='file.external' &&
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
  if(!decision.rules.length || decision.rules.some(rule=>rule.id!=='file.external') || decision.matched.some(item=>item.action!=='file.external'))return null;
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
  if(record.sanction==='detain')return block(`denied by rule: ${ids}. This agent is now detained: every further tool call is refused. Send one short final report to the lead now.`);
  if(record.sanction==='fine')return block(`denied by rule: ${ids}. Violation recorded (fine, -${record.points} points). Do not retry or work around it: a second violation detains this agent. If the task needs this action, report that to the lead.`);
  return block(`denied by rule: ${ids}. Warning recorded. The person can change rules in /arbiter rules.`);
}
async function violate($,ctx,event,decision,receipt,reason,requestId){
  const record=await recordViolation($,ctx,event,{ruleIds:receipt.ruleIds,reason,severe:decision.severe,detail:receipt.detail,requestId});
  void refreshStatus($,ctx);
  return sanctionMessage(record,decision.rules);
}
async function enforceDefault($,ctx,event,state,requestId){
  lastContext=ctx;
  if(state.mode!=='enforce')return null;
  const actor=event.agentId || null;
  let discipline=null;
  if(actor){
    try{discipline=await disciplineState($,ctx);}catch{ /* Unknown history never detains. */ }
    if(replacementPending(ctx) && (!discipline || !citizenOf(discipline,ctx,actor)))return block('replacement model/identity binding pending; retry after spawn verification. No violation recorded.');
    if(discipline && replacementHeld(discipline,ctx,actor))return block('replacement held: actual model was not verified as different from the detained model.');
    if(discipline && runRecord(discipline,ctx.sessionId,actor).detained){
      if(event.tool==='SubagentHandback' && typeof event.message==='string' && event.message.length<=REPORT_LIMIT && takeReport(ctx,actor))return null;
      return block('this agent is detained after breaking project rules. Every tool call is refused. Send one short final report to the lead.');
    }
  }
  const actions=await defaultActions($,ctx,event);
  if(!actions.length)return null;
  const settings=await loadProjectSettings($,ctx);
  const consent=await sessionFolders($,ctx);
  const decision=matchRules(actions,settings,trustWaiver(ctx,settings,consent));
  if(decision.effect==='allow')return null;
  // Unread targets are all written '*': only the same command is the same action again.
  const keys=await actionKeys(decision.matched.map(item=>item.target==='*' && FILE_ACTION.test(item.action)?{...item,target:'*\u0000'+event.command}:item));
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
  // nothing shows is asked about each time.
  const unseen=decision.matched.some(item=>item.target==='*' && item.action==='file.external');
  if(!unseen && sessionAllowed(ctx,decision.rules)){await recordDecision($,ctx,event,receipt,'session-allow');return null;}
  if(!await hasApprovalSurface($)){
    await recordDecision($,ctx,event,receipt,'unanswered');
    return approvalUnavailable();
  }
  const folder=folderOffer(ctx,decision);
  const labels={deny:t('ask.deny'),once:t('ask.once'),...(unseen?{}:{session:t('ask.session')}),...(folder?{folder:t('ask.folder',{folder})}:{})};
  const citizen=actor && discipline?citizenOf(discipline,ctx,actor):null;
  const who=actor?t('actor.agent',{name:citizen?citizen.name+(citizen.model?' ('+citizen.model+')':''):actor}):t('actor.main');
  const command=typeof event.command==='string'?t('ask.command',{command:redact(event.command).slice(0,300)}):'';
  const question=t('ask.question',{actor:who,detail:receipt.detail,command,rules:decision.rules.map(ruleLabel).join('; ')});
  let answer='';
  const settle=beginWait($,ctx,actor,event.tool_use_id || crypto.randomUUID(),'approval');
  // Allow first: the common answer is one keystroke. Skip or dismiss still never grants.
  try{answer=await $.ui.ask(question,[labels.once,...(unseen?[]:[labels.session]),...(labels.folder?[labels.folder]:[]),labels.deny]);}catch{ /* Dismissed/unavailable never grants. */ }
  finally{await settle();}
  if(answer!==labels.once && !(labels.session && answer===labels.session) && !(labels.folder && answer===labels.folder)){
    const refused=answer===labels.deny;
    if(refused && actor)rememberRefusal(ctx,actor,keys);
    await recordDecision($,ctx,event,receipt,refused?'refused':'unanswered');
    return block('approval declined or unavailable; no sentence recorded.');
  }
  const current=await currentEnforcement($,ctx);
  const freshSettings=await loadProjectSettings($,ctx);
  const freshActions=await defaultActions($,ctx,event);
  if(canonical(freshActions)!==canonical(actions))return block('action target changed while approval was pending; retry.');
  const fresh=matchRules(freshActions,freshSettings,trustWaiver(ctx,freshSettings,await sessionFolders($,ctx)));
  if(current.mode==='enforce' && (current.hardened || fresh.effect==='deny'))return block('rule or mode changed while approval was pending; retry.');
  if(actor && current.mode==='enforce' && runRecord(await disciplineState($,ctx),ctx.sessionId,actor).detained)return block('agent detained while approval was pending.');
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

async function recordDecision($,ctx,event,receipt,outcome){
  // The ledger keeps a command's text only for a violation or a refusal.
  const {quietDetail,...stored}=receipt;
  if(!['denied-by-rule','retry-after-refusal','refused'].includes(outcome))stored.detail=quietDetail;
  noteDecision(event.tool_use_id,receipt.ruleIds,outcome);
  try{await emit($,ctx,event.agentId || null,'rule.decision',event.tool_use_id || crypto.randomUUID(),{...stored,outcome,allowed:outcome==='approved' || outcome==='session-allow'});}
  catch{ /* Evidence failure never substitutes for consent or penalizes a normal tool. */ }
}
