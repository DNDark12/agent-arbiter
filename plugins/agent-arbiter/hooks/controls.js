import {ruleLabel,t} from './i18n.js';
import {INVALID_PREFERENCES,autoReviews,gateSettings,listRules,loadProjectSettings,updateProjectSettings} from './project-rules.js';
import {openRulesPane,paneAwaitingSurface,shownError} from './rules-pane.js';
import { profileRuntime, bootstrapRuntime, probeRuntime, runtimeReady, hardLawBackup, inspectRuntime } from './runtime.js';
import { handleCaseCommand } from './court.js';
import { canonical, digest, replay } from './ledger.js';
import { observationContext, configRoot } from './context.js';
import { emit, readProject, quarantineProject } from './events.js';
import { normalizeGrant, reduceGrants } from './grants.js';
import { compileRules, evaluate } from './statutes.js';
import { sentencing } from './sentencing.js';
import { disciplineState, docket, docketText, releaseViolations, reopenRefusals, sessionsOf } from './discipline.js';
import {changeProjectMode,purgeData} from './panel-actions.js';
import {modes,enforcedSessions,courtDisabled,setEmergencyOff,emergencyStopped} from './control-state.js';
export {setMasterEnabled,courtDisabled,enforcementArmed} from './control-state.js';
import { refreshStatus } from './status.js';
import { waitingLines } from './band.js';
import { reduceScores, scoreTable } from './scoring.js';
import { projectLessons, lessonEffects, lessonTable, shareLessons, unshareLessons, withdrawShared, openLibrary, experimentResults, LIBRARY_REFUSED } from './lessons.js';
import { allProjectScores } from './scoring.js';
import { lostOrUnread } from './retention.js';
import { ROLES, roleOf } from './roles.js';
import { reduceReviews, judgeUsage, reviewTable, decideFinding, decideExemplar } from './judge.js';
import { updatePlugin } from './update.js';
import { redact } from './privacy.js';
import {pendingRuleLines} from './rule-files.js';
import {pendingRuleBatches} from './rule-batches.js';

const staleSources = new Set();
const HUMAN = new Set(['composer', 'bridge']);
// Default mode needs only the first line. The second belongs to the optional
// hardened runtime and its signed case ledger.
const usage = () => t('cmd.usage');
// As many reviews as reviewTable (judge.js) lists at once.
const REVIEW_PAGE = 12;
function reply(value) { return { text: typeof value === 'string' ? value : canonical(value) }; }
function key(ctx) { return `${ctx.projectId}:${ctx.sessionId}`; }
function trusted(e) { return HUMAN.has(e.origin?.kind); }
// What waits for the person beside what the band counts: as in the panel's inbox.
async function unsettledLines($, ctx) {
  const lines = [], add = (text, command = null) => lines.push({text,command,waiting:true});
  if (ctx.preferencesError) add(t('overview.settingsDamaged'));
  const pending = await pendingRuleLines($,ctx).catch(()=>null);
  if (pending) add(t('pane.ruleLinesWaiting',{count:pending.lines.length}));
  if (!autoReviews(ctx.preferences)) {
    const events = await readProject($,ctx).then(read=>read.events).catch(()=>[]);
    const examples = reduceReviews(events,ctx.projectId).filter(review=>review.exemplar.state==='candidate').length;
    if (examples) add(t('overview.examples',{count:examples}),'findings');
    const batches = await pendingRuleBatches($,ctx,events).catch(()=>[]);
    if (batches.length) add(t('pane.ruleBatchesWaiting',{count:batches.length}));
  }
  return lines;
}
// The panel in words, for a host that draws none: what waits and how the session goes, then the
// commands that say more. Written as markdown, which an editor renders and a console still reads.
async function textPanel($, ctx, rulesPage, notice) {
  const mode = (await currentEnforcement($,ctx)).mode;
  const title = 'Agent Arbiter · '+t('pane.modeLabel.'+mode);
  if (rulesPage === null) {
    const lines = [...await waitingLines($,ctx),...await unsettledLines($,ctx)];
    return [title,'',...(lines.some(line=>line.waiting)?[]:['- '+t('overview.calm')]),
      ...lines.map(({text,command})=>'- '+text+(command?' · `/arbiter '+command+'`':'')),'',
      ...['rules','status','docket','findings','citizens','help commands'].map(command=>`- \`/arbiter ${command}\` ${t('cmd.editor.'+command)}`),'',
      notice].join('\n');
  }
  const size = 12;
  const rules = listRules(ctx.preferences);
  const rows = [...rules.filter(rule=>rule.source==='user'),...rules.filter(rule=>rule.source==='builtin')];
  const pages = Math.max(1,Math.ceil(rows.length/size)), page = Math.min(rulesPage,pages);
  const items = rows.slice((page-1)*size,page*size).map(rule=>{
    const effect = rule.enabled ? t('effect.'+rule.effect) : t('cmd.off');
    const label = redact(ruleLabel(rule));
    return `- ${effect} · \`${rule.id}\` · ${rule.source==='user'?'`'+label+'`':label}`;
  });
  return [title,t('cmd.editorRules',{page,pages}),'',...(ctx.preferencesError?[t('overview.settingsDamaged'),'']:[]),...items,
    ...(page<pages?['',t('cmd.editorRulesNext',{page:page+1})]:[]),...(notice?['',notice]:[])].join('\n');
}
// Markdown joins lines that follow each other, and reads <id> as a tag. Where no pane can be drawn
// the reader is an editor, so each such line ends in a hard break and usage lists its commands as code.
export function asMarkdown(text) {
  const lines = text.split('\n').map(line=>line.split(/(\x60[^\x60]*\x60)/).map((part,index)=>
    index%2?part:part.replace(/<(\p{L}[^<>]*|\{[^<>]*)>/gu,'&lt;$1&gt;')).join(''));
  return lines.map((line,index)=>line && lines[index+1] && !/^\s*- /.test(lines[index+1])?line+'  ':line).join('\n');
}
export async function editorOnly($) {
  try { const surfaces = await $.session.surfaces(); return Array.isArray(surfaces) && !surfaces.length; }
  catch { return false; }
}
const commandList = text => t('cmd.editor.help commands')+'\n\n'+text.slice(text.indexOf('/arbiter ')+9).split(' | ').map(command=>`- \`/arbiter ${command}\``).join('\n');
function sorted(events) { return [...events].sort((a,b)=>a.occurredAt-b.occurredAt || a.id.localeCompare(b.id)); }
function modeFrom(events, ctx) {
  const entries = sorted(events).filter(e=>e.kind==='court.mode' && e.sessionId===ctx.sessionId && HUMAN.has(e.data.source?.origin));
  const mode=entries.at(-1)?.data.mode;
  return mode==='off'?'off':ctx.signer && mode==='enforce'?'enforce':'observe';
}
export async function currentEnforcement($,ctx) {
  if(courtDisabled())return {mode:'off'};
  const active=enforcedSessions.get(ctx.sessionId);
  if(active && active.projectId!==ctx.projectId)return {...active,hardened:true,bindingMismatch:true};
  const {settings:preferences,problem}=await gateSettings($,ctx);
  // A hardened switch that cannot be read counts as on, except without a key: there it would only observe.
  if(!preferences.hardened || preferences.mode!=='enforce' || !ctx.authConfigured && problem?.dropped.includes('hardened'))return {mode:preferences.mode,hardened:false};
  if(ctx.authConfigured && (ctx.authError || !ctx.signer))return {mode:'enforce',hardened:true,bindingMismatch:true,unconfirmed:true};
  if(active)return {...active,hardened:true,bindingMismatch:active.anchor!==ctx.anchor};
  const k=key(ctx);
  if(!modes.has(k)){
    const read=await readProject($,ctx);
    if(ctx.authConfigured && (read.invalid.length || replay(read.events).conflicts.length))return {mode:'enforce',hardened:true,bindingMismatch:true,unconfirmed:true};
    modes.set(k,modeFrom(read.events,ctx));
    if(modes.get(k)==='enforce' && !read.invalid.length){
      const event=sorted(read.events).filter(e=>e.kind==='court.mode' && e.sessionId===ctx.sessionId && HUMAN.has(e.data.source?.origin)).at(-1);
      if(event?.data.policy && event.data.binding){
        const value={mode:'enforce',policy:event.data.policy,...event.data.binding};
        enforcedSessions.set(ctx.sessionId,value);
        return {...value,hardened:true,bindingMismatch:value.projectId!==ctx.projectId || value.anchor!==ctx.anchor};
      }
      return {mode:'enforce',hardened:true,bindingMismatch:true};
    }
  }
  return {mode:modes.get(k) || 'observe',hardened:true};
}

export async function observing($) {
  if(courtDisabled())return false;
  const ctx=await observationContext($);
  return (await currentEnforcement($,ctx)).mode!=='off';
}

export async function approvedRules($, ctx, events) {
  const approvals = new Map();
  // Legacy withdrawal claims can reduce availability, never silently remove a deny.
  const held = new Set(events.filter(e=>['laws.withdrawn','laws.held'].includes(e.kind)).map(e=>e.data.approvalId));
  for (const event of sorted(events)) {
    if (event.kind==='laws.approved' && HUMAN.has(event.data.source?.origin)) approvals.set(event.data.document.path, event);
  }
  const rules = [], inactive = [], holds = [];
  for (const event of approvals.values()) {
    const data = event.data;
    let current = null;
    try { current = await digest(await $.fs.read(data.document.path)); } catch { /* Unreadable source cannot grant authority. */ }
    const staleKey=`${ctx.projectId}:${event.id}`;
    if (held.has(event.id) || current !== data.document.version) staleSources.add(staleKey);
    if (staleSources.has(staleKey) && !held.has(event.id)) {
      // Protective observation only: it cannot grant or withdraw a denial. Persist
      // before returning a decision so restoring bytes after restart cannot reopen it.
      await emit($,ctx,null,'laws.held',event.id,{approvalId:event.id,reason:'source-pending-human-review'});
    }
    if (staleSources.has(staleKey)) {
      inactive.push({approvalId:event.id,reason:'source-pending-human-review'});
      holds.push(...data.rules);
      rules.push(...data.rules.filter(rule=>rule.effect==='deny'));
      continue;
    }
    rules.push(...data.rules);
  }
  const compiled=await compileRules(rules);
  return {...compiled,version:await digest(canonical([compiled.version,holds])),inactive,holds};
}

export function checkCurrentPolicy(request, grants, laws, ctx, now) {
  const matches=rule=>rule.action===request?.action && (rule.target===null || rule.target===request?.target) &&
    (rule.environment===null || rule.environment===request?.environment);
  const priority=Math.max(-Infinity,...laws.rules.filter(matches).map(rule=>rule.priority));
  const hold=laws.holds.filter(matches).sort((a,b)=>b.priority-a.priority || a.id.localeCompare(b.id))[0];
  if (hold && hold.priority>=priority) return {outcome:'deny',reason:'law-source-pending-review',lawId:hold.id,grantId:null,violation:false};
  return evaluate(request,grants,laws.rules,ctx,now);
}

async function approveLaws($, ctx, input, source) {
  if (input.source!==undefined && !['global','project','user'].includes(input.source)) throw new Error('Unknown law source');
  const global = input.source === 'global';
  const kind = global ? 'global' : input.source === 'user' ? 'user' : 'project';
  const relative = input.path || 'CLAUDE.md';
  if (typeof relative!=='string' || relative.includes('\0') || relative.includes('..') || relative.startsWith('/') || !relative.endsWith('.md')) throw new Error('Expected project-relative markdown source');
  const base = global ? await configRoot($) : ctx.projectRoot;
  if (global && relative!=='CLAUDE.md') throw new Error('Global source must be CLAUDE.md');
  const path = `${base}/${relative}`;
  const info = await $.fs.stat(path,{resolve:true});
  const resolvedBase = (await $.fs.stat(base,{resolve:true})).realPath || base;
  if (info.kind!=='file' || !info.realPath?.startsWith(resolvedBase+'/')) throw new Error('Law source escapes its approved directory');
  const version = await digest(await $.fs.read(path));
  if (!Array.isArray(input.rules) || !input.rules.length || input.rules.length>100) throw new Error('Expected 1-100 explicit rules');
  const custom = input.rules.map((rule,index)=>({...rule,id:`${kind}:${relative}:${index}`,source:{kind,id:relative},version,priority:global?20:kind==='user'?40:30}));
  const compilation = await compileRules(custom);
  await emit($,ctx,null,'laws.approved',source.id,{source,document:{path,version},rules:custom});
  return {approved:true,version,ruleCount:custom.length,compilationVersion:compilation.version};
}

export async function handleCourt($, e) {
  // `/arbiter open` says in words what a bare `/arbiter` does.
  const args = e.args.trim().replace(/^(open(\s+panel)?|panel)$/,'');
  const split = args.indexOf(' ');
  const command = split<0 ? args : args.slice(0,split);
  const body = split<0 ? '' : args.slice(split+1).trim();
  // lessons changes something by its first word only, which is read the same way here and below.
  const words = body.split(/\s+/).filter(Boolean);
  const mutation = ['off','mode','grant','request','revoke','release','reconsider','role','finding','exemplar','purge','update'].includes(command) || (command==='judge' && ['on','off'].includes(body)) || (command==='lessons' && ['on','off','share','unshare','experiment'].includes(words[0])) || (command==='laws' && body.startsWith('approve')) || ['cleanup','quarantine'].includes(command) || (command==='runtime' && !body.startsWith('profile') && !['status','inspect'].includes(body));
  if (mutation && !trusted(e)) return reply(t('cmd.human'));
  // An ordinary message can end up behind /arbiter: what acts at once takes no further words.
  if (body && ['off','update','quarantine','reconsider'].includes(command) || command==='release' && /^all\s/.test(body) ||
      ['finding','exemplar','role'].includes(command) && body.split(/\s+/).length>2) return reply(usage());
  // Emergency switch takes effect even when context or disk is unavailable.
  if (command==='off' || (command==='mode' && body==='off')) setEmergencyOff(true);
  let ctx;
  try {
    // Needs no project: it updates the installed plugin itself.
    if(command==='update')return reply(await updatePlugin($));
    ctx = await observationContext($,{authentication:command==='runtime' || command==='mode' && (body.startsWith('hardened') || body.startsWith('enforce '))});
    const source = {kind:'command',origin:e.origin?.kind || 'unclassified',id:crypto.randomUUID()};
    if(command==='' || command==='rules'){
      const page = /^text(?:\s+([1-9]\d{0,2}))?$/.exec(body);
      if (command==='rules' && body && !page) return reply(t('cmd.editorRulesUsage'));
      let notice = command === '' ? t('cmd.editorOverview') : '';
      // A person's request can reach the session before Desktop attaches. The host keeps an undrawn pane until then.
      if (!page && (trusted(e) || !await editorOnly($))) {
        try {
          const opened = await openRulesPane($,ctx,command===''?'inbox':'rules');
          if (opened?.isPlaced) return reply(t('pane.opened'));
          notice = t(paneAwaitingSurface(opened) ? 'pane.awaitingSurface' : 'pane.notPlaced');
        } catch (error) { notice = t('pane.failed',{error:error.message ?? String(error)}); }
      }
      return reply(await textPanel($,ctx,command==='rules'?Number(page?.[1] ?? 1):null,notice));
    }
    if(command==='quarantine'){
      const {paths,conflicts}=await quarantineProject($,ctx);
      return reply([t('settings.quarantined',{count:paths.length,conflicts:conflicts.length}),...new Set(paths.map(path=>path.slice(0,path.lastIndexOf('/'))))].join('\n'));
    }
    if(command==='help' && body==='commands' && await editorOnly($))return reply(commandList(usage().split('\n')[0]));
    if(command==='help')return reply(body==='advanced'?usage().split('\n')[1]:body==='commands'?usage().split('\n')[0]:t('settings.help'));
    if(command==='reconsider'){
      const count=await reopenRefusals($,ctx,source);
      // A locked agent is refused all the same: only its release lets it be asked about again.
      const locked=(await disciplineState($,ctx,true)).violations.some(record=>record.status==='active' && record.sanction==='detain' && record.agentId && sessionsOf(ctx.sessionId).includes(record.sessionId));
      return reply([count?t('cmd.reconsidered',{count}):t('cmd.reconsiderNone'),...(locked?[t('cmd.reconsiderLocked')]:[])].join('\n'));
    }
    if(command==='purge'){
      if(!['','all'].includes(body))return reply(usage());
      // What stopped it says what to do next: a link to remove, or a session to wait for.
      try{return reply((await purgeData($,ctx,body==='all')).text);}
      catch(error){return reply(shownError(error).slice(0,1000));}
    }
    if(command==='citizens' && body==='all')return reply(await allProjectScores($,ctx));
    if(command==='citizens'){
      const settings=await loadProjectSettings($,ctx);
      const {events,invalid}=await readProject($,ctx);
      return reply(scoreTable(reduceScores(events,ctx.projectId,await disciplineState($,ctx,true),settings.roles,reduceReviews(events,ctx.projectId),await lostOrUnread($,ctx,invalid))));
    }
    if(['judge','findings','finding','exemplar'].includes(command)){
      const settings=await loadProjectSettings($,ctx);
      if(command==='judge' && ['on','off'].includes(body)){
        await updateProjectSettings($,ctx,latest=>({...latest,judge:body==='on'}));
        return reply(t('cmd.judgeSwitch',{state:t('cmd.'+body)}));
      }
      const events=(await readProject($,ctx)).events,reviews=reduceReviews(events,ctx.projectId);
      if(command==='finding' || command==='exemplar'){
        const [ref,verb]=body.split(/\s+/);
        const decision={confirm:'confirmed',dismiss:'dismissed',approve:'approved',reject:'rejected'}[verb];
        const evidenceId=command==='finding'?await decideFinding($,ctx,reviews,ref,decision,source):await decideExemplar($,ctx,reviews,ref,decision,source);
        if(!evidenceId)return reply(t(command==='finding'?'cmd.findingUsage':'cmd.exemplarUsage'));
        if(['dismissed','rejected'].includes(decision))await withdrawShared($,ctx);
        await refreshStatus($,ctx);
        return reply(t('cmd.decided',{ref,decision}));
      }
      // The table holds the newest reviews; a page number reads the ones before them.
      const page=body===''?1:/^[1-9]\d{0,3}$/.test(body)?Number(body):0;
      if(!page)return reply(usage());
      const older=reviews.slice(0,Math.max(0,reviews.length-(page-1)*REVIEW_PAGE));
      const table=reviewTable(older,judgeUsage(events,ctx.projectId),settings),left=older.length-REVIEW_PAGE;
      return reply(left>0?table.replace(t('tbl.judgeMore',{count:left}),t('tbl.judgeMorePage',{count:left,page:page+1})):table);
    }
    if(command==='role'){
      const [name,role]=body.split(/\s+/);
      if(!name || !(role==='auto' || ROLES.includes(role)))return reply(t('cmd.roleUsage',{roles:ROLES.join('|')}));
      let roles;
      await updateProjectSettings($,ctx,latest=>{roles={...latest.roles};if(role==='auto')delete roles[name];else roles[name]=role;return {...latest,roles};});
      return reply(t(role==='auto'?'cmd.roleAuto':'cmd.role',{name,role:roleOf(name,roles)}));
    }
    if(command==='lessons'){
      const settings=await loadProjectSettings($,ctx);
      const [verb,target]=words,said=words.join(' ');
      const picks=words.length===2 && (verb==='share' || verb==='unshare');
      if(!picks && !['','on','off','library','experiment on','experiment off'].includes(said))return reply(usage());
      if(verb==='experiment'){
        const on=target==='on';
        await updateProjectSettings($,ctx,latest=>({...latest,lessonExperiment:on}));
        return reply(t('cmd.experimentSwitch',{state:t(on?'cmd.on':'cmd.off')}));
      }
      if(['on','off'].includes(said)){
        await updateProjectSettings($,ctx,latest=>({...latest,lessons:said==='on'}));
        return reply(t('cmd.lessonsSwitch',{state:t('cmd.'+said)}));
      }
      if(said==='library'){
        const library=await openLibrary($,ctx);
        return reply(library.length?[t('cmd.libraryHead'),...library.map(entry=>`${entry.id} · ${entry.agentName} (${entry.role}) · ${entry.text}`)].join('\n'):t('cmd.libraryNone'));
      }
      if(verb==='unshare'){
        const removed=await unshareLessons($,ctx,target);
        return reply(removed.length?t('cmd.unshared',{count:removed.length}):t('cmd.unshareNone'));
      }
      const lessons=await projectLessons($,ctx,settings);
      if(verb==='share'){
        const chosen=target==='all'?lessons.filter(lesson=>!lesson.held):lessons.filter(lesson=>target.length>=4 && lesson.id.startsWith(target));
        if(!chosen.length)return reply(t('cmd.lessonNone'));
        const added=await shareLessons($,ctx,chosen);
        return reply(added.length?t('cmd.shared',{count:added.length}):t('cmd.sharedNone'));
      }
      const events=(await readProject($,ctx)).events,discipline=await disciplineState($,ctx);
      const experiment=settings.lessonExperiment || events.some(event=>event.kind==='spawn.result' && event.data?.lessonsHeldOut)?experimentResults(events,ctx.projectId,discipline):null;
      return reply(lessonTable(lessons,lessonEffects(events,ctx.projectId,lessons,discipline),settings.lessons,experiment));
    }
    // Default mode keeps violations, not signed cases: release one here.
    // Damaged settings must not keep a lock from being cleared.
    if(command==='release' && !(await gateSettings($,ctx)).settings.hardened){
      const state=await disciplineState($,ctx,true);
      const eligible=state.violations.filter(record=>record.status!=='released');
      const space=body.indexOf(' '),wanted=space<0?body:body.slice(0,space),reason=space<0?null:body.slice(space+1).trim();
      const ids=wanted==='all'?eligible.map(record=>record.id):eligible.filter(record=>wanted.length>=8 && record.id.startsWith(wanted)).map(record=>record.id);
      if(!ids.length)return reply(t('cmd.releaseNone'));
      await releaseViolations($,ctx,ids,source,reason);
      await refreshStatus($,ctx);
      return reply(t('cmd.released',{count:ids.length}));
    }
    if(command==='mode' && ['enforce','observe','off'].includes(body) || command==='off'){
      const mode=command==='off'?'off':body;
      await changeProjectMode($,ctx,mode);
      const text=t('cmd.mode',{mode:t('pane.modeLabel.'+mode)});
      return reply(mode!=='off' && courtDisabled()?text+' '+t('cmd.modeGlobalOff'):text);
    }
    if(command==='runtime'){
      if(body==='profile' || body.startsWith('profile '))return reply(await profileRuntime($,ctx,body==='profile'?{}:JSON.parse(body.slice(8))));
      if(body==='bootstrap')return reply(await bootstrapRuntime($,ctx,e.origin));
      if(body==='probe')return reply(await probeRuntime($,ctx));
      if(body==='inspect')return reply(await inspectRuntime($,ctx));
      if(body==='status')return reply({...await runtimeReady($,ctx),authConfigured:ctx.authConfigured,authenticated:!!ctx.signer});
      return reply(t('cmd.usageRuntime'));
    }
    if(command==='mode' && (body.startsWith('enforce ') || body.startsWith('hardened'))){
      const ready=await runtimeReady($,ctx);
      if(!ctx.signer || !ready.ready)return reply(t('cmd.runtimeNotReady',{reason:ready.reason || 'anchored proof required'}));
      let policy;try{policy=JSON.parse(body.slice(body.startsWith('hardened')?'hardened'.length:'enforce'.length).trim());}catch{return reply(t('cmd.attestation'));}
      if(!Number.isSafeInteger(policy.finePoints) || policy.finePoints<=0 || policy.grantsOnly!==true || policy.trustedHost!==true || policy.noOutsideWriters!==true ||
        !Array.isArray(policy.replacementModels) || !policy.replacementModels.length || policy.replacementModels.some(model=>typeof model!=='string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{3,200}$/.test(model) || ['haiku','sonnet','opus','inherit','default'].includes(model)))return reply(t('cmd.attestation'));
      const read=await readProject($,ctx);
      if(read.invalid.length || replay(read.events).conflicts.length)return reply(t('cmd.activationRefused'));
      if(!await hardLawBackup($,ctx,(await approvedRules($,ctx,read.events)).rules))return reply(t('cmd.backupMissing'));
      const binding={projectId:ctx.projectId,anchor:ctx.anchor,fingerprint:ready.fingerprint};
      await emit($,ctx,null,'court.mode',source.id,{mode:'enforce',source,policy,binding});
      await updateProjectSettings($,ctx,latest=>({...latest,mode:'enforce',hardened:true}));
      modes.set(key(ctx),'enforce');enforcedSessions.set(ctx.sessionId,{mode:'enforce',policy,...binding});
      return reply({mode:'enforce',scope:'same-session hard laws',authenticated:true});
    }
    if (['','status','verify','cleanup'].includes(command)) return null;
    const read = await readProject($,ctx);
    const conflicts = replay(read.events).conflicts;
    if (command==='evidence') {
      if (!/^[a-f0-9]{64}$/.test(body)) return reply(t('cmd.eventId'));
      const matches=read.events.filter(event=>event.id===body);
      const disputed=conflicts.some(c=>c.id===body || c.targetId===body || c.requestIds?.includes(body) || c.resultIds?.includes(body));
      const integrity={invalidCount:read.invalid.length,conflictCount:conflicts.length,disputed};
      return reply(matches.length===1 ? {...matches[0],integrity} : {found:matches.length>0,variants:matches,integrity});
    }
    const caseAnswer=await handleCaseCommand($,e,ctx,read,command,body);
    // `docket cases` lists the signed case ledger of the experimental hardened runtime.
    if (command==='docket' && body!=='cases') {
      const {settings}=await gateSettings($,ctx);
      if (!settings.hardened) return reply(docketText(await disciplineState($,ctx,true),settings.rules,body==='all'?Infinity:undefined));
    }
    if (caseAnswer && command==='docket' && !(await gateSettings($,ctx)).settings.hardened) {
      // Default mode records violations beside any cases from the hardened ledger.
      try { return reply({...JSON.parse(caseAnswer.text),violations:docket(await disciplineState($,ctx,true))}); }
      catch { return caseAnswer; }
    }
    if (caseAnswer) return caseAnswer;
    if (read.invalid.length || conflicts.length) return reply(t('cmd.authorityUnavailable'));
    if (command==='grants') return reply({grants:reduceGrants(read.events).filter(g=>g.projectId===ctx.projectId && g.sessionId===ctx.sessionId)});
    if (command==='grant' || command==='request') {
      const input = JSON.parse(body);
      const now=Date.now();
      const candidate={...input,id:crypto.randomUUID(),expiresAt:input.expiresAt??now+86400000,scope:input.scope??{kind:'session',id:ctx.sessionId}};
      let grant=normalizeGrant(candidate,ctx,source,now);
      if (!grant) return reply(t('cmd.grantInvalid'));
      if (command==='request') {
        // The answer is the label that was shown, so the same text is compared.
        const deny=t('ask.deny'),allow=t('ask.allow');
        const question=t('ask.grant',{action:grant.action,target:grant.target,environment:grant.environment,project:ctx.projectRoot,session:ctx.sessionId,
          actor:grant.agentId || t('ask.grantAll'),scope:`${grant.scope.kind}:${grant.scope.id}`,until:new Date(grant.expiresAt).toISOString()});
        let answer='';
        try { answer=await $.ui.ask(question,[deny,allow]); }
        catch { /* Dismissed/unavailable/no answer never authorizes. */ }
        if (answer!==allow) { await emit($,ctx,null,'grant.declined',source.id,{source}); return reply({granted:false}); }
        grant=normalizeGrant(grant,ctx,{...source,kind:'ui'},Date.now());
        if (!grant) return reply({granted:false,reason:'expired-during-consent'});
      }
      const evidenceId=await emit($,ctx,null,'grant.created',source.id,{grant});
      return reply({grantId:grant.id,granted:true,evidenceId});
    }
    if (command==='revoke') {
      const grant=reduceGrants(read.events).find(g=>g.id===body && g.projectId===ctx.projectId && g.sessionId===ctx.sessionId);
      if (!grant) return reply(t('cmd.grantNone'));
      await emit($,ctx,null,'grant.revoked',source.id,{grantId:body,source});
      return reply({revoked:body});
    }
    if (command==='laws') {
      if (body.startsWith('approve ')) {
        const input=JSON.parse(body.slice(8));
        if((await currentEnforcement($,ctx)).mode==='enforce' && !await hardLawBackup($,ctx,input.rules || []))return reply(t('cmd.backupRequired'));
        return reply(await approveLaws($,ctx,input,source));
      }
      if (body) return reply(usage());
      return reply(await approvedRules($,ctx,read.events));
    }
    if (command==='check') {
      const request=JSON.parse(body);
      const laws=await approvedRules($,ctx,read.events);
      const decision=checkCurrentPolicy(request,reduceGrants(read.events),laws,ctx,Date.now());
      const law=laws.rules.find(rule=>rule.id===decision.lawId) || laws.holds.find(rule=>rule.id===decision.lawId);
      const basis={lawId:law?.id??null,lawVersion:law?.version??null,lawSource:law?.source??null,compilationVersion:laws.version};
      const proposal=sentencing({decision,actorId:request.agentId??null,group:law?.group,repeatInTurn:false,attributableHarm:false});
      // Preview inputs are user assertions, never evidence that an agent acted.
      const previewId=source.id;
      const evidenceId=await emit($,ctx,null,'policy.preview',previewId,{source,inputHash:await digest(canonical(request)),decision,proposal,basis,evaluationOnly:true});
      return reply({mode:(await currentEnforcement($,ctx)).mode,evaluationOnly:true,decision,proposal,basis,executed:false,evidenceId});
    }
    return null; // Existing status/verify/cleanup handler owns these commands.
  } catch (error) {
    if (error?.code === LIBRARY_REFUSED) return reply(error.message);
    const damaged = error?.code === INVALID_PREFERENCES || ctx?.preferencesError && error?.message === ctx.preferencesError.message;
    // Where no panel can be drawn, /arbiter rules cannot reset them.
    const broken = damaged ? t(await editorOnly($) ? 'overview.settingsDamaged' : 'cmd.settingsDamaged') : '';
    if (emergencyStopped()) {
      if (ctx) await refreshStatus($,ctx);
      return reply(t('cmd.offUnavailable')+(broken ? '\n'+broken : ''));
    }
    return reply(broken || t('cmd.failed'));
  }
}
