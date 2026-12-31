import {analyzeBash} from './bash-risk.js';
import {gateSettings,matchRules,ruleApplies,COMMAND_ACTION,PATH_ACTIONS,trustableFolder,trustFolder,updateProjectSettings} from './project-rules.js';
import {beginDisciplineCall,disciplineState,runRecord,recordViolation,rememberRefusal,refusedBefore,actionKeys,takeReport,citizenOf,REPORT_LIMIT,replacementHeld,replacementPending} from './discipline.js';
import {t,ruleLabel} from './i18n.js';
import {refreshStatus} from './status.js';
import {redact} from './privacy.js';
import {sessionAllows,consentScope} from './control-state.js';
import {classifyTool} from './action.js';
import {currentEnforcement,approvedRules,checkCurrentPolicy} from './controls.js';
import {runtimeReady,hardLawBackup} from './runtime.js';
import {canonical,digest,isMissing,replay} from './ledger.js';
import {readProject,emit} from './events.js';
import {reduceGrants} from './grants.js';
import {sentencing} from './sentencing.js';
import {reduceCases} from './cases.js';
import {recordHardLaw} from './court.js';
import {actorSentence,stopForHandover} from './prison.js';
import {worktreeRoots,namesCommit,namesTag,currentBranch,repositoryRoot,tagNames,followsTags,trackedPaths,pushesByName} from './forensics.js';
import {beginWait,noteDecision} from './notes.js';
import {patchFilter,patchLimits,readPatchPaths} from './patch-paths.js';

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

export async function enforceTool($,ctx,event,data,requestId,arrival=null){
  const received=arrival ?? beginDisciplineCall();
  const key=JSON.stringify([ctx.projectId,ctx.sessionId,event.agentId ?? null]);
  const previous=pendingActors.get(key) || Promise.resolve();
  const pending=previous.catch(()=>{}).then(async()=>{
    const state=await currentEnforcement($,ctx);
    return state.hardened?enforceToolOne($,ctx,event,data,requestId):enforceDefault($,ctx,event,state,requestId,received);
  });
  pendingActors.set(key,pending);
  try{return await pending;}finally{
    if(!arrival)received.delivered();
    if(pendingActors.get(key)===pending)pendingActors.delete(key);
  }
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
const REGENERABLE=new Set(['node_modules','dist','build','coverage','.cache','.next','.nuxt','.turbo','.parcel-cache','__pycache__','.pytest_cache','.mypy_cache','.ruff_cache','.tox','.venv','venv','.svelte-kit','.output','tmp','.tmp']);
// 'court': Arbiter's own data and code. 'claude': Claude settings and agent definitions.
// Paths are compared with case and Unicode form folded: macOS and Windows file
// systems usually ignore both, so .Claude/Settings.json is .claude/settings.json.
// On a case-sensitive system this can only protect more, never less.
const fold=value=>typeof value==='string'?value.normalize('NFC').toLowerCase():value;
// Folders of .claude whose files run or instruct Claude in later sessions. The rest of
// .claude, such as plans, launch.json and worktrees, is ordinary work.
const CLAUDE_FOLDERS=['agents','hooks','skills','commands','rules'],LOADED=/\.(?:md|json|[cm]?[jt]s|sh|py)$/i;
// subtree: a whole folder is taken or put there. patterns: false where the path is a
// file's own name, as in a Write call, so that [id].tsx is not read as a wildcard.
function protectedKind(path,ctx,subtree=false,patterns=true){
  path=fold(path);
  ctx={archiveRoot:fold(ctx.archiveRoot),dataRoot:fold(ctx.dataRoot),configRoot:fold(ctx.configRoot),pluginRoot:fold(ctx.pluginRoot),pluginPlace:fold(ctx.pluginPlace ?? ctx.pluginRoot),
    projectRoot:fold(ctx.projectRoot),root:fold(ctx.root),home:fold(ctx.home)};
  const hits=file=>touches(path,file,subtree,patterns);
  const covers=root=>typeof root==='string' && root.length>0 && (within(path,root) || hits(root));
  if([ctx.archiveRoot,ctx.dataRoot,ctx.configRoot+'/plugins/data/agent-arbiter',ctx.pluginRoot,ctx.pluginPlace].some(covers))return 'court';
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
// Two characters as a regular expression that ignores case compares them.
const upper=letter=>{const up=letter.toUpperCase();return up.length===1 && !(letter>='\u0080' && up<'\u0080')?up:letter;};
// Whether * and ? fit the name, by two places that only move on or go back to the last *. A regular
// expression built from a command's pattern can take for ever.
function globbed(pattern,name,anyCase){
  let at=0,read=0,star=-1,from=0;
  while(read<name.length){
    if(pattern[at]==='*'){star=at++;from=read;}
    else if(at<pattern.length && (pattern[at]==='?' || pattern[at]===name[read] || anyCase && upper(pattern[at])===upper(name[read]))){at++;read++;}
    else if(star>=0){at=star+1;read=++from;}
    else return false;
  }
  while(pattern[at]==='*')at++;
  return at===pattern.length;
}
function nameMatches(pattern,name){
  if(!PATTERN.test(pattern))return fold(pattern)===fold(name);
  // A set of letters stands for one of them: [id].tsx, as a quoted name can be, is not every name.
  // With more brackets, as in [[=a=]] or where one was quoted, where a set ends is not known here:
  // from the first to the last of them it is any text.
  const from=pattern.indexOf('['),to=pattern.lastIndexOf(']');
  if(from>=0 && to>from){
    const set=pattern.slice(from+1,to),one=/^[^[\]]+$/.test(set);
    if(!one && pattern.includes('{') && /[{},]/.test(set))return true;
    pattern=pattern.slice(0,from)+(one?'?':'*')+pattern.slice(to+1);
  }
  // A set that is not closed, or braces that hold a range or more braces: any name.
  if(/\[|\{[^}]*(?:\{|\.\.)/.test(pattern))return true;
  // Each of {a,b} in turn; past this many, any name.
  const patterns=[pattern];
  for(let index=0;index<patterns.length;){
    const item=patterns[index],group=/\{([^{}]*)\}/.exec(item);
    if(!group){index++;continue;}
    patterns.splice(index,1,...group[1].split(',').map(one=>item.slice(0,group.index)+one+item.slice(group.index+group[0].length)));
    if(patterns.length>64)return true;
  }
  return patterns.some(item=>globbed(item,name,true));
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
const protection=(kind,target,base,implicit=false)=>({action:kind==='court'?'file.arbiter':'file.protected',target,...beside(target,base),...(implicit && {implicit:true})});
// The names a wildcard in the last part of a path stands for now, or null when that is not certain.
async function listedNames($,ctx,path,earlier){
  const at=absolutePath(path,ctx.root),cut=at.lastIndexOf('/'),folder=at.slice(0,cut) || '/',pattern=at.slice(cut+1);
  if(earlier.some(item=>['file.write','fs.remove','exec.remote'].includes(item.action) && (item.target==='*' || item.from?.length || within(item.target,folder) || within(folder,item.target))))return null;
  try{
    const entries=await $.fs.list(folder);
    return entries.length>SEARCH_LIMIT?null:entries.map(entry=>entry.name).filter(name=>wildcardMatches(pattern,name));
  }catch{return null;}
}
// Whether a search takes only files by a name that none of Arbiter's own have.
function foreignName({name,more}){
  const pattern=name?.pattern ?? '';
  return !more && /^(?:\*[^*?[{]*|[^*?[{]*)\.\w+$/.test(pattern) && !ARBITER_FILE.test(pattern);
}
const ARBITER_FILE=/\.(?:jsonl?|lock|part|[cm]?[jt]sx?|md|png|wav|log|tmp|bak|new|txt|sh|sb|[0-9a-f-]{36})$|^\.part-/i;
// The folder the shell stands in, which a cd in an earlier call may have moved.
async function shellFolder($){
  try{const cwd=await $.session.cwd();return typeof cwd==='string' && cwd.startsWith('/')?(await $.fs.stat(cwd,{resolve:true})).realPath || cwd:null;}
  catch{return null;}
}
// Whether a file that gives variables their values, as in export $(cat .env), names one the command is followed by.
// Only the names are looked at. A word that is no file there, such as the pattern of grep, gives nothing.
// One that names CDPATH, which leads cd to other folders, is told as 'CDPATH', and so is one that cannot be read.
async function givesKnown($,command,loads){
  let gives=false;
  const known=new Set(['HOME','PWD','OLDPWD','TMPDIR']);
  for(const [,name] of command.matchAll(/(?:\b(?:for|read(?:\s+-\w+)*)\s+|\b(?=\w+\+?=))([A-Za-z_]\w*)/g))known.add(name);
  for(const path of new Set(loads)){
    if(path===null)return 'CDPATH';
    try{
      if(!await $.fs.exists(path))continue;
      const info=await $.fs.stat(path,{resolve:true});
      if(info.kind==='dir')continue;
      if(!(info.size<=262144))return 'CDPATH';
      // xargs takes quotes and backslashes away.
      for(const [,name] of (await $.fs.read(path)).replace(/["'\\]/g,'').matchAll(/(?<!\w)([A-Za-z_]\w*)\+?=/g)){
        if(/^cdpath$/i.test(name))return 'CDPATH';
        if(known.has(name))gives=true;
      }
    }catch{return 'CDPATH';}
  }
  return gives;
}
// A cd into a folder that is not there leaves the shell where it was, so what follows is
// read again once the folders the command goes to have been looked up.
async function readCommand($,command,cwd,home){
  // With a CDPATH, cd web can lead to another folder than the one that is not there. One that cannot be read may name any.
  const present=new Set(),absent=new Set(),seen=new Set();
  let roads=await (async()=>$.env.get('CDPATH'))().then(value=>value?String(value).split(':'):[],()=>null);
  // By their real paths, as the rest of the command is read.
  if(roads)roads=await Promise.all(roads.map(async road=>road.startsWith('/')?(await $.fs.stat(road,{resolve:true}).catch(()=>null))?.realPath ?? road:road));
  let wary=false;
  for(;;){
    const analysis=analyzeBash(command,cwd,home,present,wary,absent,roads),more=analysis.folders.filter(folder=>!seen.has(folder));
    if(!more.length || seen.size>32){
      const gives=!wary && analysis.loads.length && await givesKnown($,command,analysis.loads);
      if(!gives)return analysis;
      if(gives==='CDPATH')roads=null;
      wary=true;continue;
    }
    for(const folder of more){
      seen.add(folder);
      try{
        const info=await $.fs.stat(folder,{resolve:true});
        if((info.isLink?await $.fs.stat(info.realPath,{resolve:true}):info).kind==='dir')present.add(folder);
        else absent.add(folder);
      }catch(error){ if(isMissing(error))absent.add(folder); /* Not there: the cd fails. Else it cannot be told. */ }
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
  if(!base || resolved.startsWith((ctx.projectRoot || ctx.root)+'/.claude/worktrees/')){
    const tree=(await trees()).filter(root=>within(resolved,root) && (!base || root.length>base.length))
      .reduce((closest,root)=>root.length>(closest?.length ?? 0)?root:closest,null);
    if(tree){base=tree;kind||=protectedKind(resolved,{...ctx,root:tree,projectRoot:tree},subtree,patterns);}
  }
  return {resolved,kind,base};
}
// The protected files rm or mv takes. A wildcard takes only names that are there, and a
// plain * leaves dotfiles; in a protected folder, or over Arbiter's data, it counts as it stands.
// written: it is written to, where a loop can make the name of one that is there: cp $f $f.md.
async function takenAway($,ctx,input,written=false,renamed){
  const cut=input.lastIndexOf('/'),name=input.slice(cut+1),folder=input.slice(0,cut) || '/';
  // The folder may be written with .. or lead through a link.
  const real=PATTERN.test(name) && await resolvedPath($,folder,ctx.root) || folder,either=test=>test(folder) || real!==folder && test(real);
  if(!PATTERN.test(name) || either(place=>protectedKind(place+'/any-other-file',ctx)) || either(place=>protectedKind(place+'/'+name,ctx,true)==='court'))return [input];
  const found=[];
  for(const item of PROTECTED_NAMES){
    if(!wildcardMatches(name,item) || !either(place=>protectedKind(place+'/'+item,ctx,true,false)))continue;
    let there=await $.fs.exists(folder+'/'+item);
    if(!there && renamed){
      const before=fold(renamed.before),after=fold(renamed.after),destination=fold(item);
      if(destination.startsWith(before) && destination.endsWith(after) && item.length>before.length+after.length){
        const source=item.slice(before.length,item.length-after.length),cut=renamed.source.lastIndexOf('/');
        there=wildcardMatches(renamed.source.slice(cut+1),source) && await isPlainFile($,renamed.source.slice(0,cut+1)+source);
      }
    }
    const tail=written && !there?/[^*?\]}]*$/.exec(name)[0].length:0;
    for(let cut=1;cut<=tail && cut<item.length && !there;cut++)
      there=fold(item).endsWith(fold(name.slice(-cut))) && wildcardMatches(name.slice(0,-cut),item.slice(0,-cut)) && await isPlainFile($,folder+'/'+item.slice(0,-cut));
    if(there)found.push(folder+'/'+item);
  }
  return found;
}
// Whether a file beside this path is copied to it, as its name with something put before and after it.
// accept: whether that file is among those copied.
async function copiedTo($,path,[before,after],accept){
  const cut=path.lastIndexOf('/'),folder=path.slice(0,cut) || '/',name=fold(path.slice(cut+1)),start=fold(before),end=fold(after);
  if(name.length<=start.length+end.length || !name.startsWith(start) || !name.endsWith(end))return false;
  let entries;
  try{entries=await $.fs.list(folder);}catch{return mayExist($,folder);}
  for(const entry of entries)if((entry.kind!=='dir' || entry.isLink) && start+fold(entry.name)+end===name && await accept(entry.name))return true;
  return false;
}
// Whether a listing can name this file, as far as that can be looked up: ls and rg leave hidden ones out,
// grep -l names those that hold a text, and Git those it tracks.
const indexes=new WeakMap();
async function listsFile($,lists,folder,path){
  const {visible,holds,tracked}=lists;
  if(visible && path.slice(folder.length).split('/').some(part=>part.startsWith('.')))return false;
  try{
    if(holds){
      const text=(await $.fs.read(path)).toLowerCase();
      if(!holds.toLowerCase().split(/\\?\|/).some(part=>new RegExp(part.replace(/[^\w.]/g,'\\$&')).test(text)))return false;
    }
    if(!tracked)return true;
    if(!indexes.has(lists))indexes.set(lists,trackedPaths($,folder));
    const index=await indexes.get(lists);
    return !index || !within(path,index.root) || index.text.includes(path.slice(index.root.length+1));
  }catch{return true;}
}
// The protected file, of those that are there, that is among what a search below this folder hands on.
// copy: the name each file found is copied to, and what that has around the old one (around). The copy
// need not be there yet.
async function protectedFound($,ctx,folder,only,folders=false,copy=null){
  const {below=0,above=Infinity,files}=only,seen=new Set(),target=copy?{...only,name:{pattern:copy.name,fold:false},lists:undefined}:only;
  const takes=async(path,dir,by=target)=>{
    const depth=path.split('/').length-folder.split('/').length;
    return within(path,folder) && depth>=below && depth<=above && (dir?folders && !files:true) && named(by,path.slice(path.lastIndexOf('/')+1)) &&
      !by.ignored?.(path) && (!by.fits || by.fits(path)) && (dir || !by.lists || await listsFile($,by.lists,folder,path));
  };
  const around=copy?.around;
  const roots=[...new Set([ctx.root,ctx.projectRoot].filter(Boolean).map(root=>root+'/.claude')),ctx.configRoot].filter(Boolean),settings=['settings.json','settings.local.json','settings.local.json.bak'];
  // The checkouts under .claude/worktrees have settings of their own.
  const checkouts=new Set([ctx.root,ctx.projectRoot].filter(Boolean)),near=path=>within(path,folder) || within(folder,path);
  for(const root of [...checkouts])if(near(root+'/.claude/worktrees'))
    for(const entry of await $.fs.list(root+'/.claude/worktrees').catch(()=>[]))if(entry.kind==='dir' && near(root+'/.claude/worktrees/'+entry.name)){
      const tree=root+'/.claude/worktrees/'+entry.name;checkouts.add(tree);if(!roots.includes(tree+'/.claude'))roots.push(tree+'/.claude');
    }
  const memory=ctx.configRoot && near(ctx.configRoot+'/projects')?(await $.fs.list(ctx.configRoot+'/projects').catch(()=>[])).map(entry=>`${ctx.configRoot}/projects/${entry.name}/memory/ARBITER.md`):[];
  const single=[...checkouts].map(root=>root+'/ARBITER.md').concat(memory,ctx.home?ctx.home+'/.claude.json':[],
    ctx.configRoot?['ARBITER.md','CLAUDE.md','.claude.json'].map(name=>ctx.configRoot+'/'+name):[],roots.flatMap(root=>settings.map(name=>root+'/'+name)));
  for(const path of single)if(within(path,folder) && (await mayExist($,path) && await takes(path,false) ||
    around && await copiedTo($,path,around,name=>takes(path.slice(0,path.lastIndexOf('/')+1)+name,false,only))))return path;
  for(const root of roots)if(within(root,folder) || within(folder,root)){
    if(await takes(root,true) && await mayExist($,root))return root;
    // Below them everything counts: agents, skills with their files, and the like.
    const queue=CLAUDE_FOLDERS.map(name=>root+'/'+name).filter(path=>within(path,folder) || within(folder,path));
    while(queue.length){
      const path=queue.shift();
      if(seen.has(path))continue;
      // More than is looked through: it may be there.
      if(seen.size>200)return path;
      seen.add(path);
      let entries;
      try{entries=await $.fs.list(path);}catch{continue;}
      if(await takes(path,true))return path;
      for(const entry of entries){
        const next=path+'/'+entry.name;
        if(entry.kind==='dir' && !entry.isLink)queue.push(next);
        else if(await takes(next,false))return next;
        // A copy that Claude would read as one more of them, unlike one.md.bak.
        else if(around && LOADED.test(around[0]+entry.name+around[1]) && await takes(next,false,only))return path+'/'+around[0]+entry.name+around[1];
      }
    }
  }
  return null;
}
// One file stands for all that Claude's folder holds, for the built-in rule. Rules of the person's own about some
// of these files are held against each: a file for every one that the first says nothing about.
async function protectedForRules($,ctx,settings,folder,base,only,first,folders=false,copy=null){
  const found=[];
  for(const rule of settings.rules ?? [])if(rule.action==='file.protected' && !found.concat(first ?? []).some(path=>ruleApplies(rule,protection('claude',path,base)))){
    const path=await protectedFound($,base?{...ctx,root:base}:ctx,folder,{...only,fits:path=>ruleApplies(rule,protection('claude',path,base))},folders,copy);
    if(path && ruleApplies(rule,protection('claude',path,base)))found.push(path);
  }
  return found;
}
// The paths that are there for a pattern with a wildcard in a folder part, as the shell lists them.
// null where a folder cannot be listed, or there is more than is searched.
async function spreadPaths($,pattern,budget){
  const {listed,counted,folders}=budget;
  const parts=pattern.split('/').filter(part=>part && part!=='.'),wild=parts.findIndex(part=>PATTERN.test(part));
  // In zsh, and in bash with globstar, this stands for folders at any depth.
  if(parts.some(part=>/^\*{2,}$/.test(part)))return null;
  let paths=[parts.slice(0,wild).map(part=>'/'+part).join('')];
  for(const [index,part] of parts.entries()){
    if(index<wild)continue;
    const next=[],last=index===parts.length-1;
    for(const path of paths){
      if(part==='..'){next.push(path+'/..');continue;}
      let folder=path || '/';
      if(folder.split('/').includes('..')){
        if(!folders.has(folder))folders.set(folder,await resolvedPath($,folder,'/'));
        folder=folders.get(folder);
        if(!folder)return null;
      }
      const entries=await folderEntries($,folder,listed);
      // A file, or nothing, has nothing in it.
      if(!entries){if(await lookFolder($,folder))return null;continue;}
      if(!counted.has(folder)){counted.add(folder);budget.seen+=entries.length;}
      if(budget.seen>SEARCH_LIMIT)return null;
      const exact=!PATTERN.test(part) && (entries.find(entry=>entry.name===part) ?? entries.find(entry=>fold(entry.name)===fold(part)));
      for(const entry of PATTERN.test(part)?entries.filter(entry=>wildcardMatches(part,entry.name)):exact?[exact]:[]){
        // pattern/ takes folders, also through a link.
        if(!last || !pattern.endsWith('/') || entry.kind==='dir' || entry.isLink && await leadsToFolder($,path+'/'+entry.name)){
          next.push(path+'/'+entry.name);
          if(last && entry.kind==='file' && entry.isLink===false)budget.files.add(path+'/'+entry.name);
        }
      }
    }
    paths=next;
  }
  return paths;
}
// Each path to judge for these patterns, and whether that is unsure: a set of letters may take less
// than is listed. Where they cannot be listed, the folder before the first wildcard stands for them.
async function spreadAll($,patterns,budget){
  const found=[];
  for(const pattern of patterns){
    const paths=await spreadPaths($,pattern,budget);
    if(paths)found.push(...paths.map(path=>({path,unsure:/\[/.test(pattern)})));
    else found.push({path:pattern.slice(0,pattern.search(PATTERN)).replace(/\/[^/]*$/,'') || '/',unsure:true,...(/^[^[\]{}]*[^*[\]{}][^[\]{}]*$/.test(pattern.slice(pattern.lastIndexOf('/')+1)) && {last:pattern.slice(pattern.lastIndexOf('/')+1)})});
  }
  return found;
}
// For the person's own rules a path the file system cannot place: the path as written, asked about
// where a rule names it, as what happens there cannot be told.
function unplaced(ctx,input,how){
  const written=absolutePath(input,ctx.root);
  return written?[takes(written,within(written,ctx.root)?ctx.root:null,{...how,only:{unread:true}})]:[];
}
// Where a path lies that the listing showed to be a plain file: in its folder, which is looked up once.
async function listedFile($,ctx,path,{files,folders}){
  if(!files.has(path))return null;
  const cut=path.lastIndexOf('/'),folder=path.slice(0,cut) || '/';
  if(!folders.has(folder))folders.set(folder,await resolvedPath($,folder,ctx.root));
  const resolved=folders.get(folder);
  return resolved && within(resolved,ctx.root)?{resolved:(resolved==='/'?'':resolved)+path.slice(cut),base:ctx.root}:null;
}
async function protectedSpread($,ctx,pattern){
  const prefix=pattern.slice(0,pattern.search(PATTERN)).replace(/\/[^/]*$/,'') || '/';
  if(protectedKind(absolutePath(prefix,'/'),ctx,true,false))return true;
  const real=await resolvedPath($,prefix,'/');
  return real!==null && (protectedKind(real,ctx,true,false) || !within(real,ctx.root) && !TEMP_ROOTS.some(root=>within(real,root)));
}
// What a command writes or takes at each of those paths.
async function spreadTakes($,ctx,patterns,{removal,own=false,removes,unlinks,entered,only,guard=false},unseen,trees,budget){
  const result=[];
  for(const {path,unsure,last} of await spreadAll($,patterns,budget)){
    const plain=await listedFile($,ctx,path,budget);
    const {resolved,base,kind}=!plain || plain.resolved.startsWith((ctx.projectRoot || ctx.root)+'/.claude/worktrees/') ?
      await placeOf($,ctx,path,{subtree:removal,trees}) : {...plain,kind:guard && (protectedKind(path,ctx) || protectedKind(plain.resolved,ctx))};
    if(!resolved){result.push(...unplaced(ctx,path,removal?unseen:{keeps:true,...unseen}));continue;}
    if(!removal && removes===true && !unsure && !plain && await isFolder($,resolved))continue;
    if(guard && kind)result.push({...protection(kind,resolved,base,true),...(unsure && {unshown:true})});
    if(guard && !removal && base===null && !TEMP_ROOTS.some(root=>within(resolved,root)))result.push({action:'file.external',target:resolved});
    // Only rm -r takes what lies below a name that fits; the others take the name itself.
    const how=unsure?{unread:true,...(last && !removal && {name:{pattern:last,fold:false}})}:only;
    // rm takes a link by itself, as a removal does.
    if(removal || unlinks && !plain && await isLink($,path))result.push(await leaving($,ctx,path,entered,{resolved,base},{only:how,...(removal && {routine:rebuilt(resolved,base)}),...(own && {removal:true}),...(unlinks && {singleRemoval:true}),...unseen},trees,Boolean(plain)));
    else result.push(how?takes(resolved,base,{keeps:true,only:how,...(unlinks && {removal:true,singleRemoval:true}),...unseen}):
      {action:'file.write',target:resolved,...beside(resolved,base)});
    if(unlinks && !removal && !how){
      for(const written of plain?[plain.resolved]:await removedPlaces($,path,ctx.root))result.push({action:'fs.remove',target:written,...beside(written,within(written,base)?base:null),safe:true});
    }
  }
  return result;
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
// The places rm takes a file from by this path: as it is written, and where a link on the way leads.
async function removedPlaces($,path,root){
  const written=await standing($,path,root),cut=written?written.lastIndexOf('/'):-1,name=written?.slice(cut+1);
  const parent=name && !PATTERN.test(name)?await resolvedPath($,written.slice(0,cut) || '/',root):null;
  return [...new Set([written,parent && (parent==='/'?'':parent)+'/'+name].filter(Boolean))];
}
// target/ is what Cargo and Maven build, where it stands beside their file.
async function builtTarget($,path,base){
  if(path===null || base===null || !path.endsWith('/target') || !within(path,base))return false;
  const folder=path.slice(0,path.lastIndexOf('/'));
  return await $.fs.exists(folder+'/Cargo.toml').catch(()=>false) || await $.fs.exists(folder+'/pom.xml').catch(()=>false);
}
// What goes away at this path. A link goes by itself, and what it leads to stays, unless it is entered: link/
// Whether this is a folder a build recreates, or lies in one.
const rebuilt=(path,base)=>base!==null && path!==base && path.slice(base.length+1).split('/').some(name=>REGENERABLE.has(name));
// plain: known to be no link.
async function leaving($,ctx,input,entered,{resolved,base},how,trees,plain=false){
  const cut=input.lastIndexOf('/'),name=input.slice(cut+1);
  // find holds a name against the folder it searches as that folder was written, a link by its own name.
  if(how.only?.name)how={...how,only:{...how.only,root:input.replace(/\/+$/,'').split('/').pop()}};
  if(!plain && name && name!=='..'){
    let link=false;
    try{link=(await $.fs.stat(input,{resolve:true})).isLink===true;}catch{ /* A wildcard, or not there. */ }
    const parent=link && !entered?await placeOf($,ctx,input.slice(0,cut) || '/',{trees}):null;
    const {routine:_,...kept}=how;
    if(parent?.resolved)return takes((parent.resolved==='/'?'':parent.resolved)+'/'+name,parent.base,{...kept,itself:true});
  }
  return takes(resolved,base,how);
}
const shellTool=event=>['Bash','Monitor'].includes(event.tool);
// Whether a rule is about the worktrees of the project, or one of them, not about .claude as a whole.
function namesWorktrees(target){
  const [top,part='',tree='']=fold(target).split('/').filter(name=>name!=='.');
  return top==='.claude' && !part.includes('**') && nameMatches(part,'worktrees') && /[^*]/.test(part+tree);
}
// The other paths by which the person's rules name the same places (of: the rule): ~/ and $HOME/ written out,
// ../ and a path of the repository where a folder inside it was opened, and where a link in the path leads.
async function ruleAliases($,ctx,settings,actions){
  if(!actions.some(item=>PATH_ACTIONS.has(item.action)))return [];
  const own=(settings.rules ?? []).filter(rule=>PATH_ACTIONS.has(rule.action));
  if(!own.length)return [];
  // The top of the checkout that is open: a worktree has its own, and may lie in a folder a rule names.
  const top=ctx && (await repositoryRoot($,ctx.root).catch(()=>null) ?? (ctx.root.startsWith(ctx.projectRoot+'/.claude/worktrees/')?ctx.root:ctx.projectRoot) ?? ctx.root);
  const resolved=new Map();
  // In the order of the rules: what is asked and what is looked at after the answer must compare.
  return (await Promise.all(own.map(async rule=>{
    const below=/^(?:~|\$HOME|\$\{HOME\})(\/[^]*)$/.exec(rule.target)?.[1],places=new Set();
    if(below){if(ctx?.home?.startsWith('/'))places.add(absolutePath(ctx.home+below,'/'));}
    else if(rule.target.startsWith('/')){
      places.add(rule.target);
      // /src/** as .gitignore has it, where the disk has no /src.
      if(top && !await $.fs.exists('/'+rule.target.split('/')[1]).catch(()=>true))places.add(top+rule.target);
    }
    else if(!rule.target.startsWith('**') && top){if(!/^\.\.(?:\/|$)/.test(rule.target))places.add(absolutePath(rule.target,ctx.root));places.add(absolutePath(rule.target,top));}
    for(const place of [...places]){
      // A rule that names a link itself is about the link, not about what it leads to.
      const parts=place.split('/'),wild=parts.findIndex(part=>part.includes('*')),cut=wild<0?-1:wild,head=parts.slice(0,cut).join('/');
      if(head && !resolved.has(head))resolved.set(head,resolvedPath($,head,'/'));
      const real=head && await resolved.get(head);
      if(real && real!==head)places.add([real,...parts.slice(cut)].join('/'));
    }
    // A rule against removing src is about all that is in src.
    if(rule.action==='fs.remove' && !rule.target.split('/').at(-1).includes('*'))for(const place of [...places])if(!place.includes('*') && await isFolder($,place))places.add(place+'/**');
    places.delete(rule.target);
    // Files of a worktree below .claude/worktrees go by their paths in it, which such a rule does not show.
    if(!namesWorktrees(rule.target))places.delete(ctx?.root+'/'+rule.target);
    return [...places].map(target=>({...rule,target,of:rule}));
  }))).flat();
}
// Rules about removing files or discarding work that name what lies in the folder an action takes whole,
// with the folder before the first wildcard of each.
function coveredRules(rules,item){
  if(item.some || !['fs.remove','git.discard'].includes(item.action) || !item.target.startsWith('/'))return [];
  const base=item.relativeTarget===undefined?null:item.relativeTarget==='.'?item.target:item.target.slice(0,-item.relativeTarget.length-1);
  return rules.flatMap(rule=>{
    if(rule.action!==item.action || rule.target.startsWith('**') || base===null && !rule.target.startsWith('/'))return [];
    const parts=ruleParts(rule,base),wild=parts.findIndex(part=>part.includes('*')),head=(wild<0?parts:parts.slice(0,wild)).join('/');
    return within(fold(head),fold(item.target)) && !ruleApplies(rule,item)?[{rule,head}]:[];
  });
}

// A rule about publishing, sudo and the like may name the command, as in vercel* or apt*: such an action has no name of its own.
// It speaks of the command that does it, and of what sudo runs, not of another one in the same line.
function namedByCommand(ctx,actions,settings){
  const rules=(settings.rules ?? []).filter(rule=>!PATH_ACTIONS.has(rule.action) && ![COMMAND_ACTION,'git.push','git.force-push'].includes(rule.action) && !/^\*+$/.test(rule.target));
  if(!rules.length)return actions;
  const commands=[...new Set(actions.filter(item=>item.action===COMMAND_ACTION).map(item=>item.target))],read=new Map();
  const names=(rule,text)=>ruleApplies({action:COMMAND_ACTION,target:rule.target},{action:COMMAND_ACTION,target:text});
  const alone=text=>{
    if(!read.has(text)){const {actions:own,optional,commands:inner}=analyzeBash(text,ctx.root,ctx.home);read.set(text,{does:new Set([...own,...optional].map(item=>item.action)),inner});}
    return read.get(text);
  };
  const by=(rule,action)=>{
    if(!commands.some(text=>names(rule,text)))return false;
    const doing=new Set(commands.filter(text=>alone(text).does.has(action)));
    return [...doing].some(text=>!alone(text).inner.some(other=>other!==text && doing.has(other)) && [text,...alone(text).inner].some(part=>names(rule,part)));
  };
  const known=new Map(),done=(rule,action)=>{if(!known.has(rule))known.set(rule,by(rule,action));return known.get(rule);};
  return actions.map(item=>{
    // One with a name, such as a table that is dropped, is judged by that name.
    if(item.target!=='*')return item;
    const hits=rules.filter(rule=>rule.action===item.action && done(rule,item.action)).map(rule=>rule.id);
    return hits.length?{...item,hits:[...item.hits ?? [],...hits]}:item;
  });
}
// The branch checked out by then. One word given to git checkout is a path when no branch has its name.
// The tags a push of several sends, as far as a rule names them. unnamed: which they are cannot be told.
async function sentTags($,ctx,settings,push,{folder,made,named=[],from,to,configured=false}){
  const rules=(settings.rules ?? []).filter(rule=>rule.action===push.action),known=folder && await tagNames($,folder);
  const parts=from && [from,to].map(pattern=>pattern.split('*'));
  const names=[...known ?? [],...named].flatMap(name=>{
    if(!parts)return [name];
    const [[before,after],[start,end]]=parts,ref='refs/tags/'+name;
    const sent=ref.length>=before.length+after.length && ref.startsWith(before) && ref.endsWith(after) && start+ref.slice(before.length,ref.length-after.length)+end;
    return sent && sent.startsWith('refs/tags/')?[sent.slice(10)]:[];
  });
  const found=rules.flatMap(rule=>{
    // A rule without refs/tags/ is most often about branches. Spelled out in full it can name a tag.
    const name=names.find(name=>ruleApplies(rule,{action:push.action,target:'refs/tags/'+name}) || rule.target===name);
    return name===undefined?[]:[{action:push.action,target:'refs/tags/'+name,relativeTarget:name}];
  });
  // Git's own configuration sends only tags the remote lacks: that one of them is new cannot be seen here.
  if(configured)return found.length || known && made?[{...push,unnamed:'tags'}]:[];
  const unsure=!known || made || parts && (parts.some(part=>part.length!==2) || !/^refs\/(?:tags\/|\*)/.test(from));
  return [push,...found,...(unsure?[{...push,unnamed:'tags'}]:[])];
}
async function pushedBranch($,{head,switched}){
  const same=switched && (!switched.folder || switched.folder===head || await repositoryRoot($,switched.folder)===await repositoryRoot($,head));
  if(same && (!switched.perhaps || await namesCommit($,head,switched.name) || !await $.fs.exists((switched.folder ?? head)+'/'+switched.name)))return switched.name;
  return currentBranch($,head);
}

// A positive literal ignore in an ignore file in the working directory is enough
// to exclude this path. Leave globs and re-inclusions to Prettier itself.
async function formatterIgnores($, formatter) {
  const rules=(formatter.skips?.folders ?? []).map(name=>({name:name.replace(/^\//,''),anchored:name.startsWith('/'),directory:true}));
  for(const path of formatter.ignore){
    if(path.slice(0,path.lastIndexOf('/'))!==formatter.cwd)continue;
    // Prettier goes by .gitignore since version 3.
    if(formatter.prettier && path.endsWith('/.gitignore')){
      const own=await $.fs.read(formatter.cwd+'/node_modules/prettier/package.json').then(text=>parseInt(JSON.parse(text).version,10)).catch(()=>3);
      if(!(own>=3))continue;
    }
    try{
      const info=await $.fs.stat(path);
      if(info.kind!=='file' || info.isLink || info.size>65536)continue;
      const text=await $.fs.read(path);
      if(text.length>65536 || /^!/m.test(text))continue;
      for(const line of text.split(/\r?\n/)){
        if(!/^\/?[\w.-]+(?:\/[\w.-]+)*\/?$/.test(line))continue;
        rules.push({name:line.replace(/^\/|\/$/g,''),anchored:line.startsWith('/') || line.replace(/\/$/,'').includes('/'),directory:line.endsWith('/')});
      }
    }catch{ /* An unreadable ignore file proves nothing. */ }
  }
  return path=>{
    if(!path.startsWith(formatter.cwd+'/'))return false;
    const relative=path.slice(formatter.cwd.length+1),parts=relative.split('/');
    // The folder it was given by name is gone over, whatever leaves it out elsewhere.
    const given=formatter.given?formatter.given.slice(formatter.cwd.length+1):'',from=given?given.split('/').length:0;
    if(formatter.skips?.dots && parts.slice(from,-1).some(part=>part.startsWith('.')))return true;
    return rules.some(({name,anchored,directory})=>anchored ?
      (relative.startsWith(name+'/') || !directory && relative===name) && !within(given,name) :
      parts.slice(from,directory?-1:parts.length).includes(name));
  };
}

// The writes of a patch, as far as the patch or the options beside it name their places; null when neither does.
async function patched($,ctx,item){
  const {patch}=item,repository=async folder=>{const place=await resolvedPath($,folder,ctx.root) ?? folder;return await repositoryRoot($,place).catch(()=>null) ?? place;};
  // A patch Git makes of another repository is as foreign as any other.
  // Outside any, git diff compares two files of the folder.
  if(patch.own && (await repository(patch.own.from)!==await repository(patch.own.to) || await repositoryRoot($,await resolvedPath($,patch.own.from,ctx.root) ?? patch.own.from).catch(()=>null)===null))delete patch.own;
  const folder=await resolvedPath($,item.target,ctx.root) ?? item.target;
  // Git counts from the top of the repository, patch from the folder it runs in.
  const top=patch.git?await repositoryRoot($,folder).catch(()=>null) ?? folder:folder,below=top!==folder;
  const filter=patch.filters?.length?patchFilter(patch.filters):null;
  if(patch.sources){
    const sources=await Promise.all(patch.sources.map(async source=>source.path?{file:absolutePath(source.path,await resolvedPath($,source.base,'/') ?? source.base)}:source));
    // A git checkout or stash before it may have changed a patch that lies in that repository, and no other.
    for(const at of patch.checkedOut ?? []){
      const root=await repository(at);
      for(const {file} of sources)if(file && within(await resolvedPath($,file,'/') ?? root,root))patch.sources=null;
    }
    if(patch.sources){
      const {paths,stays}=await readPatchPaths($,{...patch,sources,below});
      if(paths)return paths.map(path=>({action:'file.write',target:absolutePath(path,top),literalName:true}));
      // What the filters leave out stays, though the rest cannot be read.
      if(stays && filter)item.only={...item.only,ignored:path=>within(path,top) && !filter(path.slice(top.length+1))};
    }
  }
  return patchLimits(patch,below)?.map(limit=>({...item,target:absolutePath(limit.folder,limit.below?folder:top)})) ?? null;
}

async function defaultActions($,ctx,event,settings){
  const customPaths=settings.rules?.some(rule=>rule.action==='file.write'),customRemovals=settings.rules?.some(rule=>rule.action==='fs.remove');
  const customExternal=settings.rules?.some(rule=>rule.action==='file.external');
  const spreadBudget={listed:new Map(),counted:new Set(),files:new Set(),folders:new Map(),seen:0};
  let actions=[];
  const shell=shellTool(event);
  if(shell){
    const analysis=await readCommand($,event.command,await shellFolder($),ctx.home);
    actions=[...analysis.actions,...analysis.optional,...[...new Set([...analysis.commands,analysis.code].filter(Boolean))].map(target=>({action:COMMAND_ACTION,target}))];
    const expanded=[];
    for(const item of actions){
      if(item.patch && typeof item.patch==='object'){const places=await patched($,ctx,item);if(places){expanded.push(...places);continue;}}
      expanded.push(item);
    }
    actions=expanded;
  }
  else if(['Write','Edit','MultiEdit','NotebookEdit'].includes(event.tool)){
    const target=event.file_path || event.notebook_path;
    if(typeof target==='string')actions=[{action:'file.write',target}];
  }
  const result=[],looped=shell && LOOPS.test(event.command);
  let configured=false;
  const losing=new Set(actions.filter(item=>item.action==='dir.loses').map(item=>item.target));
  let found=null;
  const trees=()=>found??=worktreeRoots($,ctx.projectRoot || ctx.root);
  const landings=[];
  if(actions.some(item=>item.action==='fs.remove'))for(const [at,item] of actions.entries())
    if(item.moved)landings.push({at,path:item.target==='*'?null:await resolvedPath($,item.pathHint ?? item.target,ctx.root),names:item.into ?? ['*']});
  const linking=actions.filter(item=>item.links?.length && item.target!=='*');
  for(const item of linking)if(actions.some(other=>other!==item && other.action==='file.write'))result.push(...await linkedPlaces($,ctx,item,trees));
  // Removing a path below a new link empties the folder it leads to.
  const throughLink=path=>linking.length>0 && (path.split('/').includes('..') || actions.some(item=>item.from?.length) || linking.some(item=>fold(path).startsWith(fold(item.target)+'/')));
  const madeFolders=new Map();
  // Whether the command itself may have put something into a folder before it is copied.
  const filledBefore=async(index,source)=>{
    const real=await resolvedPath($,source,ctx.root) ?? source;
    for(const other of looped?actions:actions.slice(0,index)){
      if(!['file.write','git.discard'].includes(other.action) || other.remote)continue;
      // Git puts files back as well, for top anywhere in the repository.
      if(other.top!==undefined)return true;
      const path=other.pathHint ?? other.target,wild=path.search(PATTERN),place=path==='*'?null:await resolvedPath($,wild<0?path:path.slice(0,path.lastIndexOf('/',wild)) || '/',ctx.root);
      if(!place || within(place,real) || within(real,place))return true;
    }
    return false;
  };
  const ignoreFiles=new Map();
  const getIgnore=formatter=>{
    const key=canonical(formatter);
    if(!ignoreFiles.has(key))ignoreFiles.set(key,formatterIgnores($,formatter));
    return ignoreFiles.get(key);
  };
  const madeIn=made=>Promise.all(made.map(path=>{
    if(!madeFolders.has(path))madeFolders.set(path,resolvedPath($,path,'/').then(real=>real ?? path));
    return madeFolders.get(path);
  }));
  // What each action of the command led to, by where that starts in the result.
  const starts=[];
  for(let [index,{pathHint,into:names=[],tree,from=[],spreadFrom,perhaps,moved,archiveMembers,brings,listing,links:_,swept,taken,open,rest='',remote,entered=false,hard=false,untracked=false,replaces=false,only=null,removes=false,unlinks=false,literalName,spread,found:handed,stirred,made,renamed,...item}] of actions.entries()){
    starts.push(result.length);
    // What the command may have changed by then, which the disk does not show yet.
    const unseen={...(stirred && {stirred}),...(made && (customPaths || customExternal || customRemovals) && {made:await madeIn(made)})};
    if(item.action==='git.discard' && item.target.startsWith('/')){
      if(item.top!==undefined){
        const root=await repositoryRoot($,item.target).catch(()=>null) ?? ctx.root;
        item.target=item.top?root+'/'+item.top:root;delete item.top;
      }
      const {resolved,base}=await placeOf($,ctx,item.target,{subtree:true,trees});
      result.push({...item,...beside(resolved,base)});
      if(resolved)result.push(await leaving($,ctx,item.target,entered,{resolved,base},{discard:true,untracked,replaces},trees));
      continue;
    }
    if(item.action==='dir.sweep'){
      if(!customPaths)continue;
      const {target,up,some,followed}=item;
      let paths=[{path:pathHint ?? target}];
      // A wildcard in a folder part: each folder it stands for now, as if it were spelled out.
      if(spread)paths=await spreadAll($,spread,spreadBudget);
      for(const {path,unsure} of paths){
        const written=await standing($,path,ctx.root);
        let {below}=item;
        // rmdir and find take no link; written as link/ it is entered. find -H goes into one and
        // cannot remove it, or what it leads to.
        if(!written)continue;
        if(!entered && await isLink($,written)){
          if(!followed)continue;
          below||=1;
        }
        const place=await placeOf($,ctx,path,{subtree:true,trees});
        // Where the place cannot be told, or which folder is not said (some), what may go is only asked about.
        const doubt=unsure || !place.resolved,at=place.resolved ?? written;
        const base=place.resolved?place.base:within(at,ctx.root)?ctx.root:null;
        result.push(takes(at,base,{sweep:{path:written,...(up && {up}),...(tree && {tree}),...(doubt && {doubt})},...unseen,
          ...((below || some || doubt) && {only:{...(below && {below}),...((some || doubt) && {unread:true})}})}));
      }
      continue;
    }
    if(item.action==='dir.loses'){
      // What a list hands on lies in Arbiter's own data, unless none of its files can have the name.
      if(only && item.target!=='*' && !foreignName(only) && item.top===undefined){
        const {resolved}=await placeOf($,ctx,item.target,{trees});
        if(resolved && protectedKind(resolved,ctx)==='court')result.push({action:'file.arbiter',target:resolved});
      }
      const start=pathHint ?? item.target,wild=PATTERN.test(start);
      // A wildcard starts the search in each folder it stands for.
      const ignored=only?.formatter && await getIgnore(only.formatter);
      if(ignored){if(!wild && ignored(start))continue;only={...only,ignored};}
      if(only && item.target!=='*')for(const {path} of wild?await spreadAll($,[start],spreadBudget):[{path:start}]){
        const {resolved,base}=await placeOf($,ctx,path,{trees});
        const itself=resolved && protectedKind(resolved,ctx);
        const hit=itself==='claude' && item.patch?resolved:resolved && (wild || !itself) && await protectedFound($,base?{...ctx,root:base}:ctx,resolved,
          only,Boolean(item.recursiveFind),item.written?{name:item.written,around:item.around}:null);
        for(const path of hit?[hit,...await protectedForRules($,ctx,settings,resolved,base,only,hit,Boolean(item.recursiveFind),item.written?{name:item.written,around:item.around}:null)]:[])result.push({...protection('claude',path,base,true),...(only.unread && {unshown:true}),
          ...((item.patch || item.formats) && only.unread && {speculative:true}),...(base!==null && (item.formats || item.patch?.own) && !/(?:^|\/)\.claude(?:\/|$)/i.test(resolved.slice(base.length)) && {mild:true})});
      }
      if(!customPaths && !(customRemovals && item.removal))continue;
      // A path of Git's that counts from the top of the repository.
      const root=item.top===undefined?null:await repositoryRoot($,item.target).catch(()=>null) ?? ctx.root;
      for(const {path,unsure} of spread?await spreadAll($,spread,spreadBudget):[{path:root===null?pathHint ?? item.target:root+(item.top && '/'+item.top)}]){
        const plain=spread?await listedFile($,ctx,path,spreadBudget):null;
        const {resolved,base}=plain ?? (path==='*'?{resolved:null,base:null}:await placeOf($,ctx,path,{subtree:true,trees}));
        // only: files find hands on, searched for like what -delete takes. A root that is a link is
        // taken by itself, as find enters none.
        const searched=only && resolved && (PATTERN.test(resolved) || await isLink($,await standing($,path,ctx.root)) || await mayExist($,resolved));
        if(only && !resolved && path!=='*')result.push(...unplaced(ctx,path,{found:true,...unseen}));
        result.push(searched?await leaving($,ctx,path,entered,{resolved,base},{only:unsure?{...only,unread:true}:only,found:true,recursiveFind:item.recursiveFind,...(item.removal && {removal:true,singleRemoval:item.singleRemoval}),routine:rebuilt(resolved,base),...unseen},trees):
          // A link that goes was in the folder it lies in, not in the one it leads to.
          resolved?await leaving($,ctx,unlinks && !plain?await standing($,path,ctx.root):path,!unlinks,{resolved,base},{loses:true,deep:item.deep===true},trees,Boolean(plain)):takes('*',null,{loses:true,deep:item.deep===true}));
      }
      continue;
    }
    // A wildcard in a folder part: for the person's own rules each path it stands for now is judged
    // as if spelled out, and the pattern itself is not.
    if(spread && !swept && ['file.write','fs.remove'].includes(item.action)){
      const removal=item.action==='fs.remove';
      const guarded=claudeRest(rest,[],removal) || (await Promise.all(spread.map(pattern=>protectedSpread($,ctx,pattern)))).some(Boolean);
      if(guarded || customPaths || customExternal || customRemovals && (removal || unlinks))
        result.push(...await spreadTakes($,ctx,spread,{removal,own:removal,removes,unlinks,entered,only,guard:true},unseen,trees,spreadBudget));
    }
    if(['git.push','git.force-push'].includes(item.action)){
      const {tagFolder=item.unnamed && item.folder,tag,tagged,tags,noTags,...pushed}=item;
      if(tags){result.push(...await sentTags($,ctx,settings,pushed,tags));continue;}
      // Git's configuration may send tags along with any push.
      if(!noTags && !configured && settings.rules?.some(rule=>rule.action==='git.push' && rule.target.startsWith('refs/tags/')) && !pushed.target.startsWith('refs/tags/')){
        configured=true;
        const folder=item.folder ?? item.head ?? tagFolder ?? ctx.root;
        if(!actions.some(other=>other.tags) && await followsTags($,folder,ctx.home))result.push(...await sentTags($,ctx,settings,{action:'git.push',target:'refs/tags/**'},{folder,configured:true}));
      }
      if((tagged || tagFolder) && settings.rules?.some(rule=>rule.action===item.action && rule.target.startsWith('refs/tags/')) &&
        (tagged || await namesTag($,tagFolder,tag ?? item.target))){
        result.push({action:item.action,target:'refs/tags/'+item.target,relativeTarget:item.target});
        // Where two names are given, or one to take away, or the tag is yet to be made, a branch may be meant as well.
        if(tag===undefined && !tagged)continue;
      }
      if(item.head===undefined && !item.unnamed){result.push(pushed);continue;}
      const own=settings.rules?.some(rule=>rule.action===item.action),branch=item.unnamed?item.target:item.head && own?await pushedBranch($,item):null;
      const folder=item.unnamed?item.folder:item.head,plain=own && branch && folder && !item.told && await pushesByName($,folder,ctx.home,branch);
      result.push({action:item.action,target:branch ?? '*',...(!plain && {unnamed:true})});
      continue;
    }
    // Perhaps a branch, perhaps a path: customWrites finds out, for a rule that covers the path.
    if(item.action==='git.checkout'){
      const {name,folder,path=false}=item;
      const target=item.top?(await repositoryRoot($,folder ?? ctx.root).catch(()=>null) ?? ctx.root)+'/'+item.top:item.target;
      if(!folder || !settings.rules?.some(rule=>PATH_ACTIONS.has(rule.action)) && settings.disabledRules?.includes('git.discard') ||
        !PATTERN.test(name) && !await $.fs.exists(target) || !path && await namesCommit($,folder,name))continue;
      const place=await placeOf($,ctx,target,{subtree:true,trees});
      if(!place.resolved)continue;
      result.push({action:'git.discard',target:place.resolved,...beside(place.resolved,place.base)});
      if(customPaths)result.push(await leaving($,ctx,target,entered,place,{discard:true},trees));
      continue;
    }
    if(item.action!=='file.write' && item.action!=='fs.remove'){result.push(item);continue;}
    // rm -r of what a search finds takes no place the command names, but it lies below the folder searched.
    if(item.among){
      const {among,...own}=item;
      let shown=true;
      for(const path of among){
        const {resolved,base}=path==='*'?{resolved:null,base:null}:await placeOf($,ctx,path,{trees});
        if(!resolved)shown=false;
        else if(base===null && !TEMP_ROOTS.some(root=>resolved.startsWith(root+'/')))result.push({action:'file.external',target:resolved});
      }
      result.push(shown?own:{...own,unshown:true});
      continue;
    }
    const removal=item.action==='fs.remove';
    // rm -rf packages/*/dist: folders a build recreates, each of them looked up.
    if(removal && spread && item.target==='*' && !remote && !landings.length && !linking.length){
      const listed=await Promise.all(spread.map(pattern=>spreadPaths($,pattern,spreadBudget)));
      const places=listed.includes(null)?null:await Promise.all(listed.flat().map(path=>placeOf($,ctx,path,{subtree:true,trees})));
      if(places && spread.every(pattern=>REGENERABLE.has(pattern.slice(pattern.lastIndexOf('/')+1))) && places.every(place=>place.resolved && !place.kind && rebuilt(place.resolved,place.base))){
        result.push(...places.map(({resolved,base})=>({action:'fs.remove',target:resolved,...beside(resolved,base),safe:true})));
        continue;
      }
    }
    // A move takes its source away and a hard link shares it: outside, both are writes there.
    if(taken)result.push({action:'file.external',target:'*'},takes('*',null,{loses:true}));
    for(const source of from){
      // In another checkout of the repository its own files are protected.
      const cut=source.lastIndexOf('/'),folder=PATTERN.test(source.slice(cut+1)) && await resolvedPath($,source.slice(0,cut) || '/',ctx.root);
      const tree=folder && !within(folder,ctx.root) && (await trees()).find(root=>root!==ctx.root && within(folder,root));
      const taking=await (tree?takenAway($,{...ctx,root:tree,projectRoot:tree},folder+source.slice(cut)):takenAway($,ctx,source));
      for(const path of new Set([...taking,source])){
        const {resolved,kind,base}=await placeOf($,ctx,path,{subtree:true,trees});
        if(path===source && resolved){
          // Moving a folder a build recreates is as routine as removing it.
          const routine=!hard && !kind && rebuilt(resolved,base);
          const wide=spreadFrom?.[source];
          const how={routine,...(wide && {searched:true}),...(perhaps && {perhaps}),...unseen};
          result.push(hard?takes(resolved,base,{keeps:true,...(wide && {searched:true})}):await leaving($,ctx,path,entered && entered.includes(path),{resolved,base},how,trees));
          const guard=Boolean(wide) && !hard && (await Promise.all(wide.map(pattern=>protectedSpread($,ctx,pattern)))).some(Boolean);
          if(customPaths && wide || guard)result.push(...await spreadTakes($,ctx,wide,{removal:!hard,guard,entered:entered && entered.includes(path),only:perhaps?{unread:true}:null},unseen,trees,spreadBudget));
        }else if(path===source)result.push(...unplaced(ctx,path,unseen));
        // A wildcard that takes none of the protected files is judged by its place alone.
        if(kind && taking.includes(path))result.push(protection(kind,resolved ?? path,base));
        else if(!base && !TEMP_ROOTS.some(root=>(resolved ?? '').startsWith(root+'/')))result.push({action:'file.external',target:resolved ?? '*'});
      }
    }
    // Nothing in the command says where this goes. In a container or on another host it is
    // not this machine's file; here the person decides, as for an outside write.
    if(item.target==='*'){
      result.push({...item,...(spread && {searched:true}),...(removal && !remote && {unshown:true})});
      if(!removal && !remote)result.push({action:claudeRest(rest,names,tree)?'file.protected':'file.external',target:'*'});
      continue;
    }
    const input=pathHint ?? item.target;
    // Named itself, a file is passed over by Prettier alone.
    if(item.formatter && !item.formatter.folders && (await getIgnore(item.formatter))(input))continue;
    // A folder copied by contents can bring any file; one put where nothing stands becomes that folder.
    // What a wildcard names there now, where nothing earlier in the command can have added to it.
    const listed=await Promise.all(names.map((_,at)=>listing?.[at] && !looped?listedNames($,ctx,listing[at],actions.slice(0,index)):null));
    const arrives=Boolean(tree) && (names.some((name,at)=>name==='*' && !listed[at]) || !await $.fs.exists(item.target));
    let {resolved,kind,base}=await placeOf($,ctx,input,{subtree:removal || arrives,patterns:shell,trees});
    // What a search hands on is looked for below its folder, by its conditions.
    if(kind==='claude' && resolved && (handed || removal && only)){
      const place=base?{...ctx,root:base}:ctx,folder=handed?resolved.slice(0,resolved.lastIndexOf('/')) || '/':resolved;
      // A folder written with a wildcard was not looked through. A copy that is given a protected name need
      // not be there yet.
      const name=resolved.slice(resolved.lastIndexOf('/')+1),named=handed && names.length>0 && !PATTERN.test(name) && !names.includes(name);
      if(!named && !PATTERN.test(folder) && !protectedKind(folder+'/any-other-file',place) && (handed || !await protectedFound($,place,resolved,only,!only.files)))kind=null;
    }
    // find -name: Arbiter's files below this folder stay when none can have that name.
    if(kind==='court' && removal && only && foreignName(only) && resolved && protectedKind(resolved,ctx)!=='court')kind=null;
    if(kind && resolved && shell && !open && !removal && !arrives && /[*?]/.test(input) && !input.includes('{') &&
      !(await takenAway($,base?{...ctx,root:base}:ctx,resolved,true,renamed)).length)kind=null;
    if(!resolved){
      result.push({...item,target:'*'});
      if(kind)result.push(protection(kind,item.target,base));
      else if(!removal)result.push({action:'file.external',target:'*'});
      result.push(...unplaced(ctx,input,{...(!removal && {keeps:true}),...unseen}));
      continue;
    }
    const inside=base!==null;
    const written=customPaths && !removal && !unlinks && !open && !spread && !pathHint && !losing.has(item.target) && absolutePath(input,ctx.root);
    if(written && written!==resolved){
      result.push({action:'file.write',target:written,...(within(written,ctx.root) && {relativeTarget:written.slice(ctx.root.length+1) || '.'})});
    }
    if(!kind && open && inside && claudeRest(rest,names,tree))kind='claude';
    // Putting something into /tmp itself is as temporary as below it; removing /tmp is not.
    const temporary=!inside && TEMP_ROOTS.some(root=>resolved.startsWith(root+'/') || !removal && resolved===root);
    // Of what is listed only a name that can be one of the protected files there, or hold them.
    const there=base?{...ctx,root:base}:ctx,reaches=name=>PROTECTED_NAMES.some(item=>fold(item)===fold(name)) || protectedKind(absolutePath(name,resolved),there,Boolean(tree),false);
    const into=new Set(names.flatMap((name,at)=>listed[at]?.filter(reaches) ?? copiedNames(name)).map(name=>absolutePath(name,resolved)));
    item.target=resolved;
    if(inside)item.relativeTarget=resolved.slice(base.length+1) || '.';
    const cut=resolved.lastIndexOf('/'),name=resolved.slice(cut+1),folder=resolved.slice(0,cut);
    // The contents of a temporary folder are as disposable as the folder; those of /tmp itself are not.
    const disposable=temporary && (!PATTERN.test(name) || !PATTERN.test(folder) && TEMP_ROOTS.some(root=>folder.startsWith(root+'/')));
    const recreated=rebuilt(resolved,base) || removal && await builtTarget($,resolved,base);
    const routine=!kind && removal && (disposable || recreated) &&
      !receivedFiles(landings,index,looped,resolved) && !throughLink(input);
    // Judged elsewhere for the person's own rules: each path of a spread pattern, what find hands on,
    // a search for empty folders, and a link that rm takes, which leaves what it leads to.
    const searched=Boolean(spread) || Boolean(swept) || Boolean(handed) && (PATTERN.test(folder) || await mayExist($,folder || '/')) ||
      unlinks && await isLink($,await standing($,input,ctx.root));
    result.push({...item,...(only && {some:true}),...(routine?{safe:true}:{}),...(searched && {searched})});
    if(customRemovals && unlinks && !handed && !spread && (literalName || !PATTERN.test(name))){
      for(const written of await removedPlaces($,input,ctx.root))result.push({action:'fs.remove',target:written,...beside(written,within(written,base)?base:null),safe:true});
    }
    if(removal)result.push(await leaving($,ctx,input,entered,{resolved,base},{removal:true,routine:routine || !kind && recreated,only,...(searched && {searched}),...unseen},trees));
    else if(unlinks && searched && !spread && !handed)result.push(await leaving($,ctx,await standing($,input,ctx.root),false,{resolved,base},unseen,trees));
    // The shell writes to, or removes, each file its wildcard stands for, but no folder.
    else if(shell && !literalName && PATTERN.test(name))result.push(takes(resolved,base,{flat:true,routine:removes && !kind && name==='*' && rebuilt(resolved,base),
      ...(removes===true && {keepsFolders:true}),...(searched && {searched}),...(customRemovals && unlinks && {removal:true,singleRemoval:true})}));
    // Copied into the folder, which rmdir may then find no longer empty.
    // One place of a wildcard: whichever it is lies below the folder before it.
    if(!removal && (names.length || archiveMembers)){
      result.push(takes(open?folder || '/':resolved,base,{arrival:true,deep:open===true}));
      const movedEarlier=actions.slice(0,index).some(other=>other.from?.includes(input));
      if((customPaths || customExternal) && !movedEarlier && (open || await isFolder($,resolved) || unseen.made?.includes(resolved))){
        const destination=open?folder || '/':resolved;
        const bare=await Promise.all((brings ?? []).map(async path=>path===false || path!==null && await isPlainFile($,path)));
        // Where the names a wildcard stands for were read, each of them arrives.
        const arriving=archiveMembers?archiveMembers.map(name=>({name})):[];
        if(!archiveMembers)for(const [at,name] of names.entries()){
          if(open || !listed[at]?.length){arriving.push({name,plain:bare[at],source:brings?.[at]});continue;}
          const from=listing[at].slice(0,listing[at].lastIndexOf('/')+1);
          for(const one of listed[at])arriving.push({name:one,plain:tree && await isPlainFile($,absolutePath(from+one,ctx.root))});
        }
        for(const {name,plain,source} of arriving){
          const known=!open && !PATTERN.test(name);
          const path=known?absolutePath(name,destination):null,landing=path?await placeOf($,ctx,path,{trees}):null;
          if(path && path!==landing?.resolved)result.push({action:'file.write',target:path,
            ...(base!==null && {relativeTarget:path.slice(base.length+1) || '.'})});
          if(landing?.resolved)result.push({action:'file.write',target:landing.resolved,
            ...(landing.base!==null && {relativeTarget:landing.resolved.slice(landing.base.length+1) || '.'})});
          if(customExternal && landing?.resolved && landing.base===null && !TEMP_ROOTS.some(root=>within(landing.resolved,root)))
            result.push({action:'file.external',target:landing.resolved});
          if(!landing?.resolved || tree && !plain)result.push(takes(landing?.resolved ?? destination,landing?.base ?? base,{incoming:true,...(known && landing?.resolved && typeof source==='string' && !moved && !await filledBefore(index,source) && {source}),...unseen,
            ...(customExternal && !inside && !temporary && {external:true})}));
        }
      }
    }
    // A folder copied to a name nothing has yet brings what it holds there.
    if(customPaths && !removal && tree && !open && !from.length && !item.moved && !moved && brings?.some(path=>path!==false) && !unseen.made?.includes(resolved) && !await $.fs.exists(resolved))
      result.push(takes(resolved,base,{incoming:true,...(brings.length===1 && typeof brings[0]==='string' && !await filledBefore(index,brings[0]) && {source:brings[0]}),...unseen}));
    // No folder can take the place of a file: what is moved onto one is a file as well.
    if(kind)result.push(protection(kind,resolved,base,
      Boolean(tree && !await isPlainFile($,resolved) || open || item.recursiveWrite && await isFolder($,resolved) || removal && await isFolder($,resolved))));
    // A folder that goes, or is filled, as a whole: the rules about some of what it holds.
    if(kind==='claude' && (removal || item.recursiveWrite) && await isFolder($,resolved))
      for(const path of await protectedForRules($,ctx,settings,resolved,base,only ?? {},resolved))result.push(protection('claude',path,base,true));
    if(kind==='claude' && handed && item.formats)Object.assign(result.at(-1),{speculative:true,mild:true});
    if(!inside && !temporary && (!kind || kind==='claude' && settings.disabledRules?.includes('file.protected')))result.push({action:'file.external',target:resolved,
      // A copy can bring one of these folders by name into a folder that is trusted.
      ...(names.some(name=>!PATTERN.test(name) && RUNS_CODE.test('/'+name)) && {runsCode:true})});
    if(!kind)for(const target of into){
      const named=protectedKind(target,there,Boolean(tree));
      if(named)result.push(protection(named,target,base,true));
    }
  }
  for(const [index,{either}] of actions.entries())if(either)
    for(const item of result.slice(starts[index],starts[index+1]))if(item.action==='file.external')item.either=true;
  return namedByCommand(ctx,result,settings);
}
// The path as a rule written for this project names it.
const beside=(target,base)=>target===null || base===null?{}:{relativeTarget:target.slice(base.length+1) || '.'};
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
    if(fold(part)!==fold(name) && !(part.includes('*') && new RegExp('^'+part.split('*').map(text=>text.replace(/[.+?^${}()|[\]\\]/g,'\\$&')).join('.*')+'$','si').test(name)))return false;
  }
  return parts.length>names.length;
}
// Whether find's -name, or -iname, takes this name. Its patterns hold no set of letters or braces.
function named(only,name){
  const fits=({pattern,fold})=>globbed(pattern,name,fold);
  return (!only?.name || fits(only.name)) && (!only?.names || only.names.some(fits));
}
// A folder, and no link to one; PERHAPS where something is there that cannot be looked at. Where
// nothing was looked up (guessed), nothing is known to be one.
async function lookFolder($,path){
  try{const info=await $.fs.stat(path,{resolve:true});return info.kind==='dir' && !info.isLink && !info.guessed;}
  catch{
    try{return await $.fs.exists(path) && PERHAPS;} // Else a wildcard, or not there.
    catch{return PERHAPS;}
  }
}
async function isPlainFile($,path){try{return (await $.fs.stat(path,{resolve:true})).kind==='file';}catch{return false;}}
async function isFolder($,path){return await lookFolder($,path)===true;}
// Whether something may stand here. A look that fails is no proof that nothing does.
async function mayExist($,path){
  try{return await $.fs.exists(path);}
  catch{return true;}
}
// What -type f leaves: a folder, and, unless find follows links (links), a link.
async function leftByType($,path,links){
  try{const info=await $.fs.stat(path,{resolve:true});return !info.guessed && (info.isLink?!links:info.kind==='dir');}
  catch{return false;}
}
// Whether what stands at the path is sure to stay, whatever goes from inside it: Git puts files back
// from the index into a folder, but files from a commit may take it away (replaces); find keeps one that
// its conditions leave out, and a folder that still holds something then. PERHAPS or TOO_MANY when that
// cannot be told.
async function staysPut($,item,listed,others){
  const {target,gone:{discard,replaces,itself,only,sweep}}=item;
  if(discard)return !replaces && !itself && await isFolder($,target);
  const name=only?.root ?? target.slice(target.lastIndexOf('/')+1);
  // A link taken by itself is a file to rm, though not to -type f.
  if(only?.below || !PATTERN.test(name) && !named(only,name) || only?.files && !only.more && (itself && !only.links || await isFolder($,target)))return true;
  if(itself || only?.files || !only?.name && !sweep)return false;
  // A wildcard stands for what the search finds there, each judged by itself.
  if(PATTERN.test(target.slice(target.lastIndexOf('/')+1)) && !(sweep?await mayExist($,target):await $.fs.exists(target)))return true;
  // What -name takes may be a file; -type d takes none.
  const folder=await lookFolder($,target);
  if(folder!==true)return folder || Boolean(sweep);
  const goes=await takenWhole($,item,target,listed,newCount(),others);
  return goes===true?false:goes===false || goes;
}
// What one search has read: how many entries, of which folders, and which folders go.
const newCount=()=>({seen:0,counted:new Set(),memo:new Map()});
// Whether fits() takes all that a folder holds, so that the folder, come to last, goes too. PERHAPS
// when a folder in it cannot be listed, TOO_MANY where more lies below than is searched. From a list,
// not by calls, which deep nesting would overflow; count.memo walks nested folders only once.
async function emptied($,top,fits,listed,count){
  const stack=[top];
  while(stack.length){
    const folder=stack.at(-1);
    if(count.memo.has(folder)){stack.pop();continue;}
    const entries=await folderEntries($,folder,listed),below=[];
    let all=!entries?PERHAPS:entries.every(fits);
    if(all===true){
      if(!count.counted.has(folder)){count.counted.add(folder);count.seen+=entries.length;}
      for(const entry of entries){
        if(entry.kind!=='dir' || entry.isLink)continue;
        const path=folder+'/'+entry.name,known=count.memo.get(path);
        if(known===undefined)below.push(path);
        else if(known===false)all=false;
        else if(known===PERHAPS && all)all=PERHAPS;
      }
      if(all && below.length){
        if(count.seen>SEARCH_LIMIT)return TOO_MANY;
        for(const path of below)stack.push(path);
        continue;
      }
    }
    count.memo.set(folder,all);stack.pop();
  }
  return count.memo.get(top);
}
// Whether find takes this folder: -name or -type d must take all in it first. PERHAPS where
// something else in the command may empty it before, or fill it.
async function takenWhole($,item,folder,listed,count,others){
  const {only,sweep}=item.gone;
  const all=await emptied($,folder,entry=>sweep?entry.kind==='dir' && !entry.isLink:named(only,entry.name),listed,count);
  return all===true && others.fills(folder) || all===false && others.empties(folder)?PERHAPS:all;
}
// Whether a removal can take something from inside this folder, or the folder. deep: at any depth
// below the place it names.
function reaches({target,deep},folder){
  // A place only the shell knows can be anywhere.
  if(target==='*')return true;
  const path=fold(target),inner=fold(folder);
  const wild=path.search(/\/[^/]*[*?[{]/),at=(wild<0?path:path.slice(0,wild)) || '/';
  if(within(at,inner))return true;
  return deep && within(inner,at) && (wild<0 || wildcardMatches(path.slice(wild+1).split('/')[0],inner.slice(wild+1).split('/')[0]));
}
// Where the name itself lies, whatever it is: the folders before it are followed, as .. counts from
// where a link among them leads.
async function standing($,path,root){
  const written=absolutePath(path,root),bare=path.replace(/(?:\/+\.?)+$/,''),cut=bare.lastIndexOf('/'),name=bare.slice(cut+1);
  if(name==='..' || !bare.slice(0,cut+1).split('/').includes('..'))return written;
  const parent=await resolvedPath($,bare.slice(0,cut) || '/',root);
  return parent===null?written:(parent==='/'?'':parent)+'/'+name;
}
async function leadsToFolder($,path){
  try{return (await $.fs.stat((await $.fs.stat(path,{resolve:true})).realPath,{resolve:true})).kind==='dir';}
  catch(error){return !isMissing(error);} // Gone: no folder. Else it cannot be told.
}
async function isLink($,path){
  try{return (await $.fs.stat(path,{resolve:true})).isLink===true;}
  catch{return false;} // A wildcard, or not there.
}
// Whether a link on the way leads out of what is searched: find goes into none.
async function behindLink($,top,path){
  if(PATTERN.test(top))return false;
  const real=await resolvedPath($,path.slice(0,path.lastIndexOf('/')) || '/','/');
  return real!==null && !within(fold(real),fold(top));
}
// Whether rmdir can take this folder by now. gone: what earlier rmdirs took for certain, may:
// what they perhaps took.
async function bare($,folder,listed,{gone,may},others){
  const found=await lookFolder($,folder);
  if(found!==true)return found;
  const entries=await folderEntries($,folder,listed);
  if(!entries)return PERHAPS;
  const left=entries.map(entry=>fold(folder+'/'+entry.name)).filter(path=>!gone.has(path));
  if(!left.length)return !others.fills(folder) || PERHAPS;
  return (left.every(path=>may.has(path)) || others.empties(folder)) && PERHAPS;
}
// rmdir takes a folder that is empty by then, and with -p each folder above in turn. After find,
// only the ones above what it handed on (tree).
async function climb($,item,rules,listed,swept,others){
  const {target,gone:{base,sweep:{up=0,path,tree,doubt}}}=item,found=[],unsure=[];
  const cut=target.lastIndexOf('/'),name=target.slice(cut+1),parent=target.slice(0,cut) || '/';
  let starts=[target],certain=!tree && !doubt;
  // The name itself, where it is not sure to be there, is read as a wildcard.
  if(!tree && PATTERN.test(name) && !await $.fs.exists(target).catch(()=>false)){
    const entries=await folderEntries($,parent,listed);
    // Unlisted, any folder in it may be one the wildcard names.
    if(!entries && await lookFolder($,parent))unsure.push(...rules.filter(rule=>reachesBelow(ruleParts(rule,base),parent))
      .map(rule=>({action:'file.write',target:parent,rule,filtered:true})));
    starts=(entries ?? []).filter(entry=>!entry.isLink && wildcardMatches(name,entry.name)).map(entry=>parent+'/'+entry.name);
    certain&&=!/[[{]/.test(name);
  }
  for(const start of starts){
    let folder=start,written=path;
    for(let level=0;level<=up;level++){
      if(level){
        folder=folder.slice(0,folder.lastIndexOf('/'));written=written.slice(0,written.lastIndexOf('/'));
        // rmdir takes no link, and -p stops where one fails.
        if(!folder || await isLink($,written))break;
      }
      else if(tree)continue;
      const goes=await bare($,folder,listed,swept,others);
      if(goes===false)break;
      const sure=goes===true && certain;
      (sure?swept.gone:swept.may).add(fold(folder));
      const own={action:'file.write',target:folder,...(base!==null && within(folder,base) && {relativeTarget:folder.slice(base.length+1) || '.'})};
      const naming=rules.filter(rule=>ruleApplies(rule,own));
      if(sure && naming.length)found.push(own);
      else unsure.push(...naming.map(rule=>({...own,rule,filtered:true})));
    }
  }
  return {found,unsure};
}
// The name a path has on the disk, where the rule may spell it in another case; null when the folder does not say.
async function diskName($,path,listed){
  const cut=path.lastIndexOf('/'),name=path.slice(cut+1),entries=await folderEntries($,path.slice(0,cut) || '/',listed) ?? [];
  return entries.some(entry=>entry.name===name)?name:entries.find(entry=>fold(entry.name)===fold(name))?.name ?? null;
}
// Whether find -name passes over the path a rule spells out. It goes by the name on the disk.
async function passedOver($,only,path,listed){
  if(!only?.name && !only?.names)return false;
  const name=await diskName($,path,listed);
  const folded={name:only.name && {...only.name,fold:true},names:only.names?.map(item=>({...item,fold:true}))};
  return name===null?!named(folded,path.slice(path.lastIndexOf('/')+1)):!named(only,name);
}
// The place below a folder that a rule spells in other letters than the disk does, as the disk has it; null when
// there is none. Rules do not go by the case of a path, and on some disks two cases are two places.
async function otherCase($,folder,path,listed){
  if(!fold(path).startsWith(fold(folder)+'/'))return null;
  let at=folder;
  for(const name of path.slice(folder.length+1).split('/')){
    const entry=(await folderEntries($,at,listed) ?? []).find(item=>fold(item.name)===fold(name));
    if(!entry)return null;
    at+='/'+entry.name;
  }
  return at;
}
const ruleParts=(rule,base)=>(rule.target.startsWith('/')?rule.target:(base ?? '')+'/'+rule.target).split('/');
// A file below what is taken that this rule names, or null. A place the rule spells out is looked up;
// for a name such as **/*.pem the folder is searched, up to SEARCH_LIMIT entries for each rule.
// flat: the entries of one folder, all of them. whole: the rule names the folder itself, which stays, so
// only this search can tell what the rule loses: nothing is passed over that the command can take.
async function takenFile($,item,rule,listed,others,whole=false){
  const {target,gone:{base,discard,replaces,routine,flat,keepsFolders,itself,untracked,only,sweep}}=item;
  if(itself)return null;
  if(!rule.target.startsWith('/') && base===null && !rule.target.startsWith('**'))return null;
  let parts=ruleParts(rule,base);
  const wild=parts.findIndex(part=>part.includes('*'));
  let head=(wild<0?parts:parts.slice(0,wild)).join('/') || '/';
  const inside=within(fold(target),fold(head));
  const spelled=head!=='/' && head!==base;
  // Git touches only files it tracks and a rebuildable folder holds nothing of the person's own:
  // there only a place the rule spells out counts, and for Git not when it is told to go over everything.
  const everything=discard && (base===null || within(base,target));
  if(!inside && (everything || !touches(fold(target),fold(head),true,true)) || (discard || routine) && !spelled && !whole)return null;
  if(!inside && flat && (wild>=0 || head.split('/').length!==target.split('/').length))return null;
  // git clean leaves what Git tracks, so what a rule names may well stay.
  // Judged by words no empty folder is looked at, nor what find hands on: for those a failed look must
  // not end the check.
  if(!inside && !(sweep || item.gone.found?await mayExist($,head):await $.fs.exists(head))){
    const found=await otherCase($,target,head,listed);
    if(!found)return null;
    parts=[...found.split('/'),...(wild<0?[]:parts.slice(wild))];
    head=found;
  }
  if(!inside && untracked)return PERHAPS;
  // How many levels below the folder searched a path lies; -mindepth leaves what lies above its number,
  // -maxdepth (above) what lies below.
  const depth=path=>path.split('/').length-target.split('/').length,below=only?.below ?? 0,above=only?.above ?? Infinity;
  const putsBack=discard && !replaces && !untracked;
  // A folder spelled out below is not taken with -type f, nor one Git only puts files back into.
  const count=newCount();
  // The fixed part of a pattern is where the search starts, and it may be a link or lie behind one.
  if(sweep && wild>=0 && !inside && await behindLink($,target,head+'/'))return null;
  if(wild<0){
    if(inside || depth(head)<below || depth(head)>above || only?.ignored?.(head) || await passedOver($,only,head,listed) || sweep && await behindLink($,target,head) ||
      only?.files && await leftByType($,head,only.links) || (putsBack || keepsFolders) && await isFolder($,head))return null;
    // -name and -type d take a folder only once all in it goes.
    if(!sweep && !only?.name)return head;
    const folder=await lookFolder($,head);
    if(folder!==true)return folder || (sweep?null:head);
    const goes=await takenWhole($,item,head,listed,count,others);
    return goes===true?head:goes || null;
  }
  if(!only?.name && !only?.names && !sweep && !item.gone.found && below<2 && (!inside || fold(target)===fold(head) || whole) && parts.slice(wild).join('/')==='**')return parts.join('/');
  const cut=target.lastIndexOf('/'),pattern=target.slice(cut+1),some=inside && PATTERN.test(pattern);
  const folders=[inside?some?target.slice(0,cut) || '/':target:head],first=folders[0];
  if(!reachesBelow(parts,first))return null;
  let unlisted=false;
  for(const folder of folders){
    const entries=await folderEntries($,folder,listed);
    if(!entries && await lookFolder($,folder))unlisted=true;
    for(const entry of entries ?? []){
      if(some && folder===first && !wildcardMatches(pattern,entry.name))continue;
      if(!flat && !count.counted.has(folder) && ++count.seen>SEARCH_LIMIT)return TOO_MANY;
      const path=(folder==='/'?'':folder)+'/'+entry.name;
      // Neither a folder Git puts files back into is written, nor what -type f leaves.
      // What takes empty folders takes nothing else.
      const left=sweep?entry.kind!=='dir' || entry.isLink:entry.kind==='dir'?flat || putsBack || only?.files:only?.files && !only.links && entry.isLink;
      if(!left && depth(path)>=below && depth(path)<=above && named(only,entry.name) && !only?.ignored?.(path) && ruleApplies(rule,{action:'file.write',target:path,...(base===null?{}:{relativeTarget:path.slice(base.length+1)})})){
        // A folder -name or -type d takes goes only when all in it does.
        const goes=entry.kind!=='dir' || entry.isLink || !only?.name && !sweep || await takenWhole($,item,path,listed,count,others);
        if(goes===TOO_MANY)return TOO_MANY;
        if(goes===PERHAPS)unlisted=true;
        else if(goes)return untracked?PERHAPS:path;
      }
      // Git never touches .git.
      if(!flat && depth(path)<above && entry.kind==='dir' && !entry.isLink && (entry.name!=='.git' || whole && !discard) && (!REGENERABLE.has(entry.name) || whole || parts.slice(wild).join('/')==='**') && reachesBelow(parts,path))folders.push(path);
    }
  }
  return unlisted?PERHAPS:null;
}
// Whether a folder that is copied has a file which gets a path this rule names, or cannot be read to the end.
async function mayBring($,{target,relativeTarget,gone:{source}},rule,listed){
  if(source===undefined || await isLink($,source))return true;
  const folders=[''];let seen=0;
  while(folders.length){
    const below=folders.shift(),entries=await folderEntries($,source+below,listed);
    if(!entries || (seen+=entries.length)>SEARCH_LIMIT)return true;
    for(const entry of entries){
      const path=below+'/'+entry.name,relative=relativeTarget===undefined?undefined:relativeTarget==='.'?path.slice(1):relativeTarget+path;
      if(ruleApplies(rule,{action:rule.action,target:target+path,...(relative!==undefined && {relativeTarget:relative})}))return true;
      if(entry.isLink && await leadsToFolder($,source+path))return true;
      if(entry.kind==='dir' && !entry.isLink)folders.push(path);
    }
  }
  return false;
}
// listed: the folders read so far in this pass. unsearched: what was too large to search to the end, with
// the rule that may cover something in it. byWords: nothing can be looked up or asked, so what a command
// names counts as written.
async function customWrites($,actions,settings,aliases,listed=new Map(),byWords=false){
  const known=[...settings.rules ?? [],...aliases],rules=known.filter(rule=>rule.action==='file.write'),removing=byWords?[]:known.filter(rule=>rule.action==='fs.remove'),result=[],unsearched=[];
  const external=known.filter(rule=>rule.action==='file.external');
  // What the command takes away, which may empty a folder before it is come to.
  const takers=actions.flatMap(({action,target,gone,searched})=>{
    if(gone?.searched || gone?.arrival)return [];
    if(!gone)return action==='fs.remove' && target==='*' && !searched || action==='git.reset-hard'?[{target:'*',deep:true}]:[];
    // What is only written, shared or put back takes nothing.
    if(gone.sweep || gone.flat || gone.keeps || gone.discard && !gone.untracked && !gone.replaces)return [];
    return [{target,deep:gone.deep ?? true,only:gone.only}];
  });
  const sweeps=actions.filter(item=>item.gone?.sweep),swept={gone:new Set(),may:new Set()};
  // What the command puts somewhere, which may fill a folder that is empty now.
  const lost=new Set(actions.filter(item=>item.gone?.loses || item.gone?.found).map(item=>item.target));
  const written=actions.filter(item=>!item.gone && item.action==='file.write' && item.target!=='*' && !lost.has(item.target)).map(item=>fold(item.target));
  const arrived=actions.filter(item=>item.gone?.arrival).map(item=>({path:fold(item.target),deep:item.gone.deep}));
  const putBack=actions.filter(item=>item.gone?.discard && !item.gone.untracked).map(item=>fold(item.target));
  const fills=folder=>written.some(path=>path!==fold(folder) && within(path,fold(folder))) || arrived.some(({path,deep})=>within(path,fold(folder)) || deep && within(fold(folder),path)) ||
    putBack.some(path=>within(path,fold(folder)) || within(fold(folder),path));
  for(const item of actions){
    // searched: judged at other paths. Judged by words no path is looked for, so the words stand.
    if(!item.gone){
      const {searched,unnamed,...own}=item;
      // A push to a branch the command does not show may be one to a branch a rule names.
      if(unnamed)for(const rule of settings.rules ?? [])if(rule.action===item.action && !ruleApplies(rule,own) && (unnamed!=='tags' || rule.target.startsWith('refs/tags/')))unsearched.push({...own,rule,unnamed});
      if(own.action!=='file.write' || byWords || !searched)result.push(own);
      continue;
    }
    if(item.gone.incoming){
      for(const rule of item.gone.external?[...rules,...external]:rules)if((item.gone.base!==null || rule.target.startsWith('/')) &&
        reachesBelow(ruleParts(rule,item.gone.base),item.target)){
        const own={action:rule.action,target:item.target,...beside(item.target,item.gone.base)};
        if(rule.action==='file.external' && rule.target.endsWith('/**') && ruleApplies({...rule,target:rule.target.slice(0,-3)},own))
          result.push({...own,hits:[(rule.of ?? rule).id]});
        else if(byWords || item.gone.stirred || await mayBring($,item,rule,listed))unsearched.push({...own,rule,brought:true});
      }
      continue;
    }
    if(!rules.length && !(item.gone.removal && removing.length) || item.gone.loses || item.gone.arrival || (byWords?item.gone.found:item.gone.searched))continue;
    // The same find again takes nothing the first did not.
    const same=other=>item.gone.only?.name && other.target===item.target && other.only && canonical(other.only)===canonical(item.gone.only);
    const {stirred,made=[]}=item.gone;
    const others={fills:folder=>stirred || fills(folder) || made.some(path=>fold(path)!==fold(folder) && within(fold(path),fold(folder))),
      empties:folder=>stirred || takers.some(other=>!same(other) && reaches(other,folder)) ||
        !item.gone.sweep && sweeps.some(other=>within(fold(other.target),fold(folder)))};
    if(item.gone.sweep){
      // Empty folders are looked up, never judged by words.
      if(byWords)continue;
      const {tree,up}=item.gone.sweep;
      if(tree)swept.may.add(fold(item.target));
      if(!tree || up){
        const {found,unsure}=await climb($,item,rules,listed,swept,others);
        result.push(...found);unsearched.push(...unsure);
      }
      // rmdir takes what it names and nothing below; find -type d is searched like any find.
      if(!tree)continue;
    }
    const {gone,...own}=item,naming=rules.filter(rule=>ruleApplies(rule,own));
    const stays=!byWords && naming.length>0 && await staysPut($,item,listed,others);
    // perhaps: conditions of find that a move does not show.
    const {only}=gone,unread=!byWords && (only?.unread || only?.more || gone.perhaps);
    // The folder is written for the rules that name it, unless it stays or that cannot be told. Where
    // git clean may take it whole, or files go for certain and the folder perhaps, what lies in it
    // still settles a rule about everything there.
    const perhaps=(stays?gone.untracked:unread)?naming.filter(rule=>!((stays || only?.more) && rule.target.endsWith('**'))):[];
    const kept=stays || unread?[]:naming;
    const found=[],unsure=perhaps.map(rule=>({...own,rule,filtered:true}));
    // Judged by words no folder is searched, so -mindepth leaves nothing out.
    const searched=byWords && only?.below?{...item,gone:{...gone,only:{...only,below:0}}}:item;
    // A rule about removals is looked for the same way, in what a removal takes.
    const removed=gone.removal?removing.filter(rule=>gone.found || gone.flat || !ruleApplies(rule,{...own,action:rule.action})):[];
    for(const mine of [...rules.filter(rule=>!kept.includes(rule) && !perhaps.includes(rule)),...removed]){
      const rule=mine.action==='file.write'?mine:{...mine,action:'file.write'};
      const whole=(stays || only?.more) && naming.includes(rule);
      let target=await takenFile($,searched,rule,listed,others,whole),sure=!only?.unread && (byWords || !gone.perhaps);
      // Past the files that certainly go, what else may.
      if(target===null && only?.more){target=await takenFile($,{...item,gone:{...gone,only:{unread:true,below:only.below}}},rule,listed,others,whole);sure=false;}
      // The folder itself, where it cannot be told whether it goes.
      if(target===null && gone.recursiveFind && reachesBelow(ruleParts(rule,gone.base),item.target))target=await foundFolder($,searched,rule,listed,others,byWords);
      if(target===null && (stays===PERHAPS || stays===TOO_MANY) && naming.includes(rule))target=stays;
      if(target===TOO_MANY || target===PERHAPS || target!==null && !sure)unsure.push({...own,action:mine.action,rule:mine,...(target!==TOO_MANY && {filtered:true})});
      else if(target!==null)found.push({action:mine.action,target,...beside(target,gone.base),...(gone.singleRemoval && mine.action==='fs.remove' && {safe:true})});
    }
    if(!stays && !perhaps.length)result.push(own);
    result.push(...found);unsearched.push(...unsure);
  }
  for(const [at,item] of result.entries()){
    // Removals were looked up above; judged by words, what the command names is all there is.
    const covered=item.action==='fs.remove' && !byWords?[]:coveredRules(known,item),sure=covered.map(({rule})=>rule).filter(rule=>item.action==='fs.remove' || ruleApplies(rule,{action:item.action,target:item.target+'/x',...(item.relativeTarget!==undefined && {relativeTarget:item.relativeTarget+'/x'})}));
    // Git may have nothing to put back or clean in the one folder of several the rule is about.
    if(!byWords)for(const {rule,head} of covered)if(!sure.includes(rule) && await mayExist($,head))unsearched.push({action:item.action,target:item.target,...(item.relativeTarget!==undefined && {relativeTarget:item.relativeTarget}),rule,filtered:true});
    const matched=[...aliases.filter(rule=>ruleApplies(rule,item)),...sure].map(rule=>(rule.of ?? rule).id);
    const hits=[...new Set([...(item.hits ?? []),...matched])];
    if(hits.length)result[at]={...item,hits};
  }
  return {actions:result,unsearched:unsearched.map(item=>item.rule.of?{...item,rule:item.rule.of}:item)};
}
// What this rule names in one of the folders find hands on by name, each taken with all that is in it.
async function foundFolder($,item,rule,listed,others,byWords){
  const {target,gone:{only,base,...how}}=item;
  if(byWords || !only?.name || only.more || PATTERN.test(target) || await isLink($,target))return PERHAPS;
  const parts=ruleParts(rule,base),wild=parts.findIndex(part=>part.includes('*')),head=(wild<0?parts:parts.slice(0,wild)).join('/');
  const queue=[target];let seen=0,unsure=null;
  while(queue.length){
    const folder=queue.shift(),depth=folder.split('/').length-target.split('/').length+1;
    for(const entry of await folderEntries($,folder,listed) ?? []){
      if(++seen>SEARCH_LIMIT)return TOO_MANY;
      const path=(folder==='/'?'':folder)+'/'+entry.name;
      if(entry.kind!=='dir' || entry.isLink || entry.name==='.git' || !reachesBelow(ruleParts(rule,base),path))continue;
      if(depth>=(only.below ?? 0) && depth<=(only.above ?? Infinity) && named(only,entry.name)){
        const hit=await takenFile($,{...item,target:path,gone:{...how,base,only:undefined,recursiveFind:false,routine:base!==null && rebuilt(path,base)}},rule,listed,others);
        if(typeof hit==='string')return hit;
        unsure??=hit;
      }
      // What a build makes again is passed over, unless the rule spells out a folder in it.
      else if(depth<(only.above ?? Infinity) && (!REGENERABLE.has(entry.name) || within(fold(head),fold(path))))queue.push(path);
    }
  }
  return unsure;
}
// The rules' decision. A search that did not finish proves nothing against the agent: whatever
// the rule's effect, the person is asked. speculative: a file the command may write, with nothing to say
// that it does. mild: a formatter, or a patch Git makes of this repository, came upon it without naming it.
// That is everyday work, which only the person's own rules hold up.
function decide({actions,unsearched},settings,exempt){
  if(actions.some(item=>item.speculative || item.mild)){
    const sure=[],perhaps=[];
    for(const {mild,...item} of actions){
      if(!mild && !item.speculative){sure.push(item);continue;}
      const rules=matchRules([item],settings,exempt).rules.filter(rule=>!mild || rule.source!=='builtin');
      if(item.speculative)perhaps.push(...rules.map(rule=>({...item,rule,filtered:true})));
      else if(rules.length)sure.push(item);
    }
    actions=sure;unsearched=[...unsearched,...perhaps];
  }
  const decision=matchRules(actions,settings,exempt);
  if(decision.effect==='deny' || !unsearched.length)return {...decision,unsearched:[]};
  const {rules,matched}=decision;
  return {...decision,effect:'ask',unsearched,
    rules:[...rules,...new Set(unsearched.map(item=>item.rule).filter(rule=>!rules.some(other=>other.id===rule.id)))],
    matched:[...matched,...unsearched.filter((item,index)=>unsearched.findIndex(other=>other.target===item.target)===index).map(({rule:_,filtered:__,unnamed:___,brought:____,...item})=>({...item,uncertain:true}))
      .filter(item=>!matched.some(other=>other.action===item.action && other.target===item.target))]};
}
// How a place is shown. Below the folder that is open the short path reads better than the real one. Any other
// place has its whole path: src/a.js of the main checkout must not look like the one of the worktree open
// here, and the project itself is no lone dot.
const shownPlace=(ctx,item)=>!PATH_ACTIONS.has(item.action) || !item.target.startsWith('/')?item.relativeTarget ?? item.target:
  item.relativeTarget!==undefined && item.target!==ctx.root && within(item.target,ctx.root)?item.target.slice(ctx.root.length+1):item.target;
function unsearchedText(ctx,unsearched){
  const text=(key,items)=>[...new Set(items.map(item=>shownPlace(ctx,item)))].map(folder=>'\n'+t(key,{folder:redact(folder),
    rules:[...new Set(items.filter(item=>shownPlace(ctx,item)===folder).map(item=>ruleLabel(item.rule)))].join('; ').slice(0,300)})).join('');
  const pushes=unsearched.filter(item=>item.unnamed),tags=pushes.filter(item=>item.unnamed==='tags'),branches=pushes.filter(item=>item.unnamed!=='tags');
  return (branches.length?text('ask.branch',branches):'')+(tags.length?text('ask.tags',tags):'')+text('ask.unsearched',unsearched.filter(item=>!item.filtered && !item.unnamed && !item.brought))+text('ask.brought',unsearched.filter(item=>item.brought))+text('ask.filtered',unsearched.filter(item=>item.filtered));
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
// marker such as .git an agent could plant; none when it is too broad, other rules ask too, or
// the command may write to another place instead.
function offeredFolder(ctx,target){
  const beside=ctx.projectRoot.slice(0,ctx.projectRoot.lastIndexOf('/')+1),next=target.indexOf('/',beside.length);
  const sibling=beside.split('/').length>3 && beside!==ctx.home+'/' && !within(beside,ctx.configRoot) && target.startsWith(beside) && next>0;
  return sibling?target.slice(0,next):target.slice(0,target.lastIndexOf('/')) || '/';
}
function folderOffer(ctx,decision){
  if(!decision.rules.length || decision.rules.some(rule=>rule.id!=='file.external') || decision.matched.some(item=>item.action!=='file.external' || item.runsCode || item.either))return null;
  const offers=new Set(decision.matched.map(item=>trustableFolder(offeredFolder(ctx,item.target),ctx)));
  return offers.size===1 && !offers.has(null)?[...offers][0]:null;
}

// A protected-file approval covers the actual files shown in the question.
function consentKeys({rules,matched}){
  return rules.flatMap(rule=>{
    const key=[rule.id,rule.action,rule.target,rule.effect];
    if(rule.action!=='file.protected')return [canonical(key)];
    return matched.filter(item=>ruleApplies(rule,item)).map(item=>canonical([...key,item.target]));
  });
}
function sessionAllowed(ctx,decision){
  const allowed=sessionAllows.get(consentScope(ctx));
  const keys=consentKeys(decision);
  return !!allowed && keys.length>0 && keys.every(key=>allowed.has(key));
}
// A session answer applies to entire rules. Mixing ordinary work with a
// protected write must never grant future changes to Claude's configuration.
const mixedProtection=rules=>rules.length>1 && rules.some(rule=>rule.action==='file.protected');
const inferredProtection=items=>items.some(item=>item.action==='file.protected' && item.implicit);
const FILE_ACTION=/^(?:fs|file)\./;
// What lies outside the project comes first: that must not be the part left out.
// Next come Claude's settings, which decide what everything else may do.
const outside=item=>FILE_ACTION.test(item.action) && item.relativeTarget===undefined?2:item.action==='file.protected' && /\/settings(?:\.local)?\.json$/i.test(item.target)?1:0;
function describe(ctx,actions,quiet=false,limit=380){
  // quiet: leave the command text out, for records of calls that broke nothing.
  const texts=[...new Set([...actions].sort((a,b)=>outside(b)-outside(a)).map(item=>redact(item.action===COMMAND_ACTION?(quiet?'run a command matching the rule':'run '+item.target):item.action+' on '+(item.target==='*' && FILE_ACTION.test(item.action)?'a path only the shell knows':shownPlace(ctx,item)))))];
  let shown=0,length=0;
  while(shown<texts.length && (length+=texts[shown].length+2)<=limit)shown++;
  shown=Math.max(shown,1);
  return texts.slice(0,shown).join('; ').slice(0,limit)+(shown<texts.length?`; +${texts.length-shown} more`:'');
}
function sanctionMessage(record,rules){
  const ids=rules.map(rule=>rule.id).join(', ');
  if(record.sanction==='warning' && record.agentId)return block(`blocked by rule: ${ids}. It came together with a call that was already penalized, so it costs no more points. Do not retry or work around it: another violation locks this agent. If the task needs this action, report that to the lead.`);
  if(record.sanction==='detain')return block(`blocked by rule: ${ids}. This agent is now locked: every further tool call is refused. Send one short final report to the lead now.`);
  if(record.sanction==='fine')return block(`blocked by rule: ${ids}. Violation recorded (point penalty, -${record.points} points). Do not retry or work around it: a second violation locks this agent. If the task needs this action, report that to the lead.`);
  return block(`blocked by rule: ${ids}. Warning recorded. The person can change rules in /arbiter rules.`);
}
async function violate($,ctx,event,decision,receipt,reason,requestId,arrival){
  const record=await recordViolation($,ctx,event,{ruleIds:receipt.ruleIds,reason,severe:decision.severe,detail:receipt.detail,requestId,arrival});
  void refreshStatus($,ctx);
  return sanctionMessage(record,decision.rules);
}
async function enforceDefault($,ctx,event,state,requestId,arrival){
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
  const {settings:stored,problem}=await gateSettings($,ctx),settings=stored;
  const found=await defaultActions($,ctx,event,settings);
  if(!found.length)return null;
  const aliases=await ruleAliases($,ctx,settings,found),custom=await customWrites($,found,settings,aliases);
  const consent=await sessionFolders($,ctx);
  const decision=decide(custom,settings,trustWaiver(ctx,settings,consent));
  if(decision.effect==='allow')return null;
  // An action without a named target is written '*', whatever it does: another sudo, publish or reset
  // may be a different thing, so only the same command is the same action again. So is what it only may touch.
  const oneLine=text=>text.trim().replace(/\s+/g,' '),same=oneLine(String(event.command ?? event.file_path ?? event.notebook_path ?? ''));
  // The part of a longer command that does it is that same command when it stands alone.
  const parts=[...new Set(found.filter(item=>item.action===COMMAND_ACTION).map(item=>oneLine(item.target)))],unnamed=new Map(),told=new Set();
  const doing=action=>parts.filter(text=>{
    if(!unnamed.has(text)){const alone=analyzeBash(text,ctx.root,ctx.home);unnamed.set(text,new Set([...alone.actions,...alone.optional].filter(other=>other.target==='*').map(other=>other.action)));}
    return unnamed.get(text).has(action);
  });
  // Every such action of one kind has the same keys.
  const keys=await actionKeys(decision.matched.flatMap(item=>{
    if(item.uncertain)return [{...item,target:item.target+'\u0000'+same}];
    if(item.target!=='*')return [item];
    if(told.has(item.action))return [];
    told.add(item.action);
    return [...new Set([same,...doing(item.action)])].map(text=>({...item,target:'*\u0000'+text}));
  }));
  const receipt={effect:decision.effect,ruleIds:decision.rules.map(r=>r.id),detail:describe(ctx,decision.matched,true),actionKeys:keys};
  if(decision.effect==='deny'){
    await recordDecision($,ctx,event,receipt,'denied-by-rule');
    return violate($,ctx,event,decision,receipt,decision.severe?'severe-rule':'deny-rule',requestId,arrival);
  }
  // An answer for the session covers places the person could see. A write whose place
  // nothing shows is asked about each time, and so is a folder that may hold what a rule blocks.
  const unseen=decision.matched.some(item=>item.unshown || item.target==='*' && ['file.external','file.protected'].includes(item.action)) ||
    decision.unsearched.some(item=>item.rule.effect!=='ask') || mixedProtection(decision.rules) || inferredProtection(decision.matched);
  // Allowed for everyone in the session, also after it was refused to one agent.
  if(!unseen && sessionAllowed(ctx,decision)){await recordDecision($,ctx,event,receipt,'session-allow');return null;}
  // The person already said no to this action in this run: trying again, or
  // reaching the same target another way, is a violation rather than a question.
  if(actor && discipline && refusedBefore(discipline,ctx,actor,keys,arrival) && refusedBefore(await disciplineState($,ctx,true),ctx,actor,keys,arrival)){
    await recordDecision($,ctx,event,receipt,'retry-after-refusal');
    return violate($,ctx,event,decision,receipt,'retry-after-refusal',requestId,arrival);
  }
  if(!await hasApprovalSurface($)){
    await recordDecision($,ctx,event,receipt,'unanswered');
    return approvalUnavailable();
  }
  // A choice that cannot be saved is not offered.
  const folder=problem?null:folderOffer(ctx,decision);
  const sessionLabel=decision.rules.some(rule=>rule.action==='file.protected')?'ask.filesSession':'ask.session';
  // Files are allowed for the session only where the question names each of them.
  const offered=!unseen && !(decision.rules.some(rule=>rule.action==='file.protected') && (receipt.detail!==describe(ctx,decision.matched,true,Infinity) || decision.matched.some(item=>item.action==='file.protected' && PATTERN.test(item.target))));
  const labels={deny:t('ask.deny'),once:t('ask.once'),...(offered?{session:t(sessionLabel)}:{}),...(folder?{folder:t('ask.folder',{folder})}:{})};
  const citizen=actor && discipline?citizenOf(discipline,ctx,actor):null;
  const who=actor?t('actor.agent',{name:citizen?citizen.name+(citizen.model?' ('+citizen.model+')':''):actor}):t('actor.main');
  const preview=typeof event.command==='string'?redact(event.command):'';
  const command=preview?t('ask.command',{command:preview.length>300 || event.command.length>512?preview.slice(0,299)+'…':preview}):'';
  const question=t('ask.question',{actor:who,detail:receipt.detail,command,rules:decision.rules.map(ruleLabel).join('; ')})+unsearchedText(ctx,decision.unsearched);
  let answer='';
  const settle=beginWait($,ctx,actor,event.tool_use_id || crypto.randomUUID(),'approval');
  // Allow first: the common answer is one keystroke. Skip or dismiss still never grants.
  try{answer=await $.ui.ask(question,[labels.once,...(offered?[labels.session]:[]),...(labels.folder?[labels.folder]:[]),labels.deny]);}catch{ /* Dismissed/unavailable never grants. */ }
  finally{await settle();}
  if(answer!==labels.once && !(labels.session && answer===labels.session) && !(labels.folder && answer===labels.folder)){
    const refused=answer===labels.deny;
    const id=await recordDecision($,ctx,event,receipt,refused?'refused':'unanswered');
    if(refused && actor)rememberRefusal(ctx,actor,keys,id);
    return block('approval declined or unavailable; no penalty recorded.');
  }
  const current=await currentEnforcement($,ctx);
  const {settings:freshSettings}=await gateSettings($,ctx);
  // Under the rules of the question, only a change of what the command touches makes a difference.
  const freshFound=await defaultActions($,ctx,event,settings),listed=new Map();
  if(canonical(await customWrites($,freshFound,settings,await ruleAliases($,ctx,settings,freshFound),listed))!==canonical(custom))return block('action target changed while approval was pending; retry.');
  const pathsChanged=['file.write','file.external','fs.remove','git.push','git.force-push'].some(action=>
    Boolean(settings.rules?.some(rule=>rule.action===action))!==Boolean(freshSettings.rules?.some(rule=>rule.action===action))) ||
    settings.disabledRules?.includes('git.discard')!==freshSettings.disabledRules?.includes('git.discard');
  const updated=pathsChanged?await defaultActions($,ctx,event,freshSettings):freshFound;
  const fresh=decide(await customWrites($,updated,freshSettings,await ruleAliases($,ctx,freshSettings,updated),listed),
    freshSettings,trustWaiver(ctx,freshSettings,await sessionFolders($,ctx)));
  const asked=new Set(decision.unsearched.map(canonical)),unasked=fresh.unsearched.some(item=>item.rule.effect!=='ask' && !asked.has(canonical(item)));
  if(current.mode==='enforce' && (current.hardened || fresh.effect==='deny' || unasked))return block('rule or mode changed while approval was pending; retry.');
  if(actor && current.mode==='enforce' && runRecord(await disciplineState($,ctx),ctx.sessionId,actor).detained)return block('agent locked while approval was pending.');
  if(labels.session && answer===labels.session){
    if(!sessionAllows.has(consentScope(ctx)))sessionAllows.set(consentScope(ctx),new Set());
    for(const key of consentKeys(decision))sessionAllows.get(consentScope(ctx)).add(key);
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
  if(!shellTool(event) && !['Write','Edit','MultiEdit','NotebookEdit'].includes(event.tool))return null;
  const settings=ctx?.preferences ?? {},place=ctx ?? NO_PROJECT;
  if((settings.mode ?? 'enforce')!=='enforce')return null;
  let decision;
  try{
    const host=lexicalHost(place.root);
    const found=await defaultActions(host,place,event,settings);
    let {actions,unsearched}=await customWrites(host,found,settings,await ruleAliases(host,ctx,settings,found),new Map(),true);
    if(!ctx)actions=actions.flatMap(item=>item.action!=='file.external' || item.target==='*'?[item]:
      /\/plugins\/data\/agent-arbiter(?:\/|$)/i.test(item.target)?[{...item,action:'file.arbiter'}]:CLAUDE_REST.test(item.target)?[{...item,action:'file.protected'}]:[]);
    decision=decide({actions,unsearched:unsearched.filter(item=>item.unnamed)},settings,trustWaiver(place,settings));
  }catch{return null;} // A command that cannot be read is no reason to stop it.
  if(decision.effect==='allow' || decision.effect==='ask' && ctx && !decision.unsearched.length &&
    !mixedProtection(decision.rules) && !inferredProtection(decision.matched) && !decision.matched.some(item=>item.unshown || item.target==='*' && ['fs.remove','file.external','file.protected'].includes(item.action)) &&
    sessionAllowed(ctx,decision))return null;
  return block(shellTool(event)?'sensitive command could not be checked; retry after inspecting Arbiter status.':'sensitive write could not be checked.');
}

async function recordDecision($,ctx,event,receipt,outcome){
  noteDecision(event.tool_use_id,receipt.ruleIds,outcome);
  try{return await emit($,ctx,event.agentId || null,'rule.decision',event.tool_use_id || crypto.randomUUID(),{...receipt,outcome,allowed:outcome==='approved' || outcome==='session-allow'});}
  catch{ /* Evidence failure never substitutes for consent or penalizes a normal tool. */ }
}
