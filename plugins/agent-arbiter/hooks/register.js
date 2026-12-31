import {registerCommand,registerRulesPane} from './rules-pane.js';
import {registerBand} from './band.js';
import { enforceTool, endedTurn, fallbackTool } from './gate.js';
import { protectionArmed, consumeRuntimeProbe, completeRuntimeProbe } from './runtime.js';
import { classifyTool } from './action.js';
import { actorSentence, stopForHandover } from './prison.js';
import { enforceSpawn, rememberSpawn } from './spawn.js';
import { handleCourt, asMarkdown, editorOnly, observing, currentEnforcement, enforcementArmed, courtDisabled, setMasterEnabled } from './controls.js';
import { emit, forgetCaches, readProject, readProjectShared } from './events.js';
import { canonical, digest, openStore, replay, STORE_DELETED } from './ledger.js';
import { redact, fileMetadata } from './privacy.js';
import { observationContext as context, configRoot, missingTools, platformSupported } from './context.js';
import { citizen, bindCitizen } from './citizens.js';
import { transcriptCoverage, gitSnapshot, gitHead } from './forensics.js';
import {continueSession,sessionsOf, beginDisciplineCall, rememberCitizen, takeSpawnNote, handbackNoteFor, replacementAllowed, rejectReplacement, beginReplacement, endReplacement } from './discipline.js';
import { setLanguage, t } from './i18n.js';
import { chime, refreshStatus, setSounds, statusCounts } from './status.js';
import { disciplineState } from './discipline.js';
import { reduceReviews } from './judge.js';
import { rememberBrief, rememberResumed, rememberAgentTurn, rememberMainTurn, addToMainTurn, mainTurnId, noteActivity, beginWrite, resetJudge, takeEvidence, judgeRun, captureHandback } from './judge.js';
import { briefProfile, effectiveRole } from './roles.js';
import { maintain, pruneProject, RETENTION_DAYS } from './retention.js';
import { backgroundOwner, beginActivity, beginWait, carryBackgroundCommands, endActorActivity, endBackgroundCommand, endedTask, startedTask, taskId, forgetActivity, recordOutputRate, shortLine, seenRunning, startBackgroundCommand } from './notes.js';
import { settleReviews } from './auto-review.js';
import { calledNames, chainedChecks, combinedResults, checkKind, testCounts, verificationCheck, verificationResult } from './history.js';
import { CHECKLIST_TOOL, NATIVE_TASKS, checklistSummary, nativeOperation, registerChecklistTool, reportedOperation, saveChecklist } from './checklist.js';
import { teachMain } from './lessons.js';
import { reportRuleWarnings, withoutMarker } from './rule-files.js';
import { classifyReview, classifyWaiting, rulesToSupply, saveReadyRules } from './rule-batches.js';
import { INVALID_PREFERENCES, shareDisplaySettings } from './project-rules.js';
import { globalConfig } from './panel-actions.js';

const offers = new Map();
// Session id -> the main agent's lessons that session's conversation already holds ({ key, version }).
const taughtMain = new Map();
// The first prompt waits this long for a history that is still being read. A session of one prompt has no later one to be taught in.
const COLD_LESSON_WAIT_MS = 2000;
const mainRules = new Map(), turnRules = new Map(), agentRules = new Map();
const deliveryKey = (ctx, key) => JSON.stringify([ctx.projectId, ctx.sessionId, key]);
function keepDelivery(map, key, value) {
  map.delete(key);
  map.set(key, value);
  if (map.size > 256) map.delete(map.keys().next().value);
}
// A fast task can finish before its launch reply is recorded. Keep that notice only
// in memory until the matching start exists in the same generation of the ledger.
const earlyTaskEnds = new Map(), resumingTasks = new Map(), taskLaunches = new Map();
const taskEndKey = (ctx, task, callId = null) => JSON.stringify([ctx.dataRoot, ctx.projectId, ctx.sessionId, ctx.mark, task, callId]);
function recordTaskEnd($, ctx, ended, toolCallId) {
  return emit($, ctx, null, 'tool.background', toolCallId, { ...ended, toolCallId });
}

async function launchedEarlier($, ctx, task) {
  const { events } = await readProject($, ctx);
  const settled = new Set(events.filter(event => event.kind === 'tool.background').map(event => event.data.toolCallId));
  return events.findLast(event => event.sessionId === ctx.sessionId && event.kind === 'tool.result' &&
    event.data.background === task && event.data.toolCallId && !settled.has(event.data.toolCallId))?.data.toolCallId;
}

// recorded: false once the person turned Arbiter off here; the count in the band ends all the same.
function finishTask($, ctx, ended, recorded = true) {
  ctx=backgroundOwner(ctx,ended.task);
  // An agent or workflow that /clear left running was started in the session before.
  const started=sessionsOf(ctx.sessionId).find(sessionId=>taskLaunches.has(taskEndKey({...ctx,sessionId},ended.task)));
  if(started)ctx={...ctx,sessionId:started};
  endBackgroundCommand($, ctx, ended.task);
  if (!recorded || !ctx.mark || courtDisabled()) return;
  const key = taskEndKey(ctx, ended.task);
  const launch = taskLaunches.get(key), resuming = resumingTasks.get(key);
  if (!launch || resuming && launch.toolCallId !== resuming) {
    const early = taskEndKey(ctx, ended.task, resuming);
    keepDelivery(earlyTaskEnds, early, ended);
    // Started before this module was loaded again: only the ledger still knows the call.
    if (!launch && !resuming) void launchedEarlier($, ctx, ended.task).then(toolCallId => {
      if (!toolCallId || earlyTaskEnds.get(early) !== ended) return;
      earlyTaskEnds.delete(early);
      return recordTaskEnd($, ctx, ended, toolCallId);
    }).catch(error => warn($, error));
  } else if (!launch.ended) {
    launch.ended = true;
    void recordTaskEnd($, ctx, ended, launch.toolCallId).catch(error => {
      launch.ended = false;
      return warn($, error);
    });
  }
}
let failures = 0;
function applyGlobalSwitch(rows) {
  const enabled = rows.find(row => row.key === 'agent-arbiter.enabled')?.value;
  if (typeof enabled === 'boolean') setMasterEnabled(enabled);
  const sounds = rows.find(row => row.key === 'agent-arbiter.sounds')?.value;
  if (typeof sounds === 'boolean') setSounds(sounds);
}
async function syncGlobalSwitch($) {
  try { applyGlobalSwitch(await globalConfig($)); }
  catch { /* Keep the last confirmed switch value. */ }
}
// The sessions whose ledger could not be opened: the person knows.
const ledgerOut = new Set();
let sequence = 0;
const boot = crypto.randomUUID();
function armed(){return !courtDisabled() && (protectionArmed() || enforcementArmed());}

async function warn($, error) {
  if (error?.code === STORE_DELETED) return; // The person deleted what this belongs to.
  if (error?.code === INVALID_PREFERENCES) return; // Told once, by tellProblem.
  failures += 1;
  if (ledgerOut.has(await sessionKey($))) return; // Told when it went out of reach.
  try { await $.ui.log(t('cmd.logIncomplete')); } catch { /* Never change a tool result because logging failed. */ }
}


let supported, missing = [];
const UNSUPPORTED = () => missing.length ? t('cmd.missingTools', { tools: missing.join(', ') }) : t('cmd.unsupported');
async function platformReady($) {
  if (supported === undefined) {
    supported = await platformSupported($);
    if (!supported) missing = await missingTools($);
    if (!supported) { try { await $.ui.log(UNSUPPORTED()); } catch { /* The notice is best effort. */ } }
  }
  return supported;
}

async function collecting($) {
  if (!await platformReady($)) return false;
  await syncGlobalSwitch($);
  const key = await sessionKey($);
  try {
    const active = await observing($);
    if (key && !courtDisabled()) keepDelivery(switchedOff, key, !active);
    return active;
  } catch (error) {
    if (switchedOff.get(key)) return false; // Off stays off while nothing can be read.
    await warn($, error);
    return true; // Observe failures never alter tool execution.
  }
}

// The context of a hook that records. renewed: the ledger is not the one this session last recorded
// in, as another session may have deleted it. What was noted for a review or a turn since then belongs
// to the deleted one. The violations this session remembers stay, as they may still hold an agent.
const stores = new Map();
// Who is in a turn now, and whose turn began before the data was deleted: that turn is not saved.
const inTurn = new Set(), lapsed = new Set();
const turnOf = (ctx, agentId) => deliveryKey(ctx, agentId || null);
function noteTurn(ctx, agentId, starts = false) {
  const actor = turnOf(ctx, agentId);
  if (starts) lapsed.delete(actor);
  else if (ctx.renewed && !inTurn.has(actor)) lapsed.add(actor);
  inTurn.add(actor);
}
async function recording($) {
  return openLedger($, await projectContext($));
}
async function openLedger($, project) {
  const ctx = await openStore($, project), key = `${ctx.dataRoot}/${ctx.projectId}`, before = stores.get(key);
  if (!ctx.mark) return ctx;
  stores.set(key, ctx.mark);
  if (!before || before === ctx.mark) return ctx;
  forgetCaches(); resetJudge(); forgetActivity(ctx);
  turnRules.clear(); agentRules.clear();
  const here = JSON.stringify([ctx.projectId]).slice(0, -1) + ',';
  for (const actor of inTurn) if (actor.startsWith(here)) lapsed.add(actor);
  return { ...ctx, renewed: true };
}

// The last context of each session in this process, for when a new one cannot be built, and whether
// its project was switched off.
const contexts = new Map(), switchedOff = new Map();
async function sessionKey($) {
  try { return canonical([await $.session.id(), await $.session.root()]); } catch { return null; }
}
// Claude may have moved to another folder since the session was opened: the folder of the session itself pairs them.
async function clearKey($, e) {
  return JSON.stringify([await configRoot($), await $.session.root().catch(() => null) ?? e.cwd]);
}
async function projectContext($) {
  const key = await sessionKey($);
  let ctx;
  try { ctx = await context($); }
  catch (error) {
    if (armed() || !contexts.has(key)) throw error;
    return contexts.get(key);
  }
  if (key) keepDelivery(contexts, key, ctx);
  if (ctx.preferencesProblem) await tellProblem($, ctx);
  return ctx;
}

// Damaged settings weaken or change what the person chose, so they hear of it, once per session.
const toldProblems = new Set();
async function tellProblem($, { projectId, sessionId, preferencesProblem: { dropped, last } }) {
  const key = canonical([projectId, sessionId]);
  if (toldProblems.has(key)) return;
  toldProblems.add(key);
  // Where no panel can be drawn, /arbiter rules cannot reset them.
  const fix = t(await editorOnly($) ? 'cmd.settingsFixElsewhere' : 'cmd.settingsFix');
  try { await $.ui.log(dropped.length ? t('cmd.settingsPartly', { parts: dropped.slice(0, 5).join(', ') + (dropped.length > 5 ? ', …' : ''), fix }) : t(last ? 'cmd.settingsLast' : 'cmd.settingsDefault', { fix })); }
  catch { /* The panel shows it too. */ }
}

// The context the rules are applied in. A ledger that cannot be opened makes the record
// incomplete and changes nothing else; hardened mode still stops, as its evidence is the ledger.
// The mark of such a context fits no ledger, so nothing it holds is written later.
const NO_LEDGER = 'unavailable';
async function supervised($) {
  const project = await projectContext($);
  try {
    const ctx = await openLedger($, project);
    if (!ctx.mark && !ctx.authError) throw new Error('The ledger could not be opened');
    ledgerOut.delete(await sessionKey($));
    return ctx;
  } catch (error) {
    if (armed()) throw error;
    await warn($, error);
    ledgerOut.add(await sessionKey($));
    return { ...project, mark: NO_LEDGER };
  }
}

// The hook itself failed before the call went on.
async function unchecked($, e, next) {
  return await fallbackTool(e, contexts.get(await sessionKey($)) ?? null) ?? next(e);
}

function offerKey(input) {
  return canonical([input.subagentType || input.agent || '', input.provider || null]);
}

async function recordChecklist($, ctx, key, op) {
  const result = await saveChecklist($, ctx, key, op);
  if (ctx.preferences.progressSounds && result.chime) chime($, result.chime);
  const summary = checklistSummary(result);
  await refreshStatus($, ctx, result.addedWork ? result.revision : 0);
  return summary;
}

async function summary($, cleanup, markdown) {
  const ctx = await context($);
  const pruned = cleanup ? await pruneProject($, ctx) : null;
  const {events,invalid,parts,removed} = await readProject($, ctx, cleanup);
  const state = replay(events);
  const mode=(await currentEnforcement($,ctx)).mode;
  const counts = statusCounts(await disciplineState($, ctx, true), reduceReviews(events, ctx.projectId), Date.now(), ctx.preferences);
  const metrics = { mode, events: state.eventCount, runs: state.runs.length, calls: state.toolCalls.length,
    invalid: invalid.length, conflicts: state.conflicts.length, parts: parts.length, ...counts, failures };
  if (markdown) return t('cmd.statusTable', { ...metrics, mode: t('pane.modeLabel.' + mode) });
  const lines = [t('cmd.status', metrics)];
  if (cleanup) lines.push(t('cmd.cleanup', { parts: removed + (pruned.parts || 0), days: RETENTION_DAYS,
    removed: `${pruned.removed}${pruned.skipped ? ` (${pruned.skipped})` : ''}` }));
  return lines.join('\n');
}

/** @type {import('claude-code').Register} */
export const register = (on, options = {}) => {
  let stream = null;
  const warming = new Map();
  const clearing = new Map();
  const CLEAR_HANDOFF_MS = 10_000;
  setMasterEnabled(options.enabled);
  setLanguage(options.language);
  setSounds(options.sounds);
  registerRulesPane(on,()=>failures);
  registerBand(on);
  on('session.start', async ($, e, next) => {
    // options are those of the start of this process; the person may have picked another language since.
    let chosen = options.language;
    try {
      const rows = await globalConfig($);
      chosen = rows.find(row => row.key === 'agent-arbiter.language')?.value ?? chosen;
      applyGlobalSwitch(rows);
    } catch { /* Not every host lists its settings. */ }
    try { setLanguage(chosen, ['en', 'vi'].includes(chosen) ? '' : await $.env.get('LC_ALL') || await $.env.get('LANG') || ''); }
    catch { /* English stays the fallback. */ }
    // Retry a transient startup failure before reading project data. Desktop also registers on attach.
    try { await registerCommand($).catch(() => registerCommand($)); }
    catch { /* A missing command registry must not stop collection. */ }
    try {
      try { await shareDisplaySettings($, await context($)); } catch { /* Each project keeps its own until a later session. */ }
      if (!await collecting($)) return next(e);
      const ctx = await recording($);
      if (ctx.preferences.checklist) {
        try { await registerChecklistTool($); } catch { /* Task progress is optional. */ }
      }
      await emit($, ctx, null, 'session.start', boot, {
        progress: 1,
        mode: (await currentEnforcement($,ctx)).mode, engineVersion: redact((await $.session.version()).version),
        model: redact(await $.session.model()), git: await gitSnapshot($, ctx.root) });
      // Let the status scan verify cold records before the other startup reads
      // compete for the same files. Gate and prompt rules still read independently.
      const key = deliveryKey(ctx, ctx.mark);
      const warm = refreshStatus($, ctx);
      keepDelivery(warming, key, warm);
      void warm.then(async () => {
        if (warming.get(key) === warm) warming.delete(key);
        void maintain($, ctx);
        await saveReadyRules($, ctx).catch(() => {});
        const count = await settleReviews($, ctx);
        if (count + await classifyWaiting($, ctx)) await refreshStatus($, ctx);
      }).catch(error => warn($, error));
    } catch (error) { await warn($, error); }
    return next(e);
  });

  // Module session.start is process startup. /clear pairs the classic end and start events.
  on('classic.SessionEnd', { reason: 'clear' }, async ($, e, next) => {
    try {
      const key = await clearKey($, e), now = Date.now(), previous = clearing.get(key);
      const waiting = previous && previous.until > now ? previous.count : 0;
      keepDelivery(clearing,key,{id:waiting?null:e.session_id,count:waiting+1,until:now+CLEAR_HANDOFF_MS});
    } catch { /* A progress row must never change the result of clearing a session. */ }
    return next(e);
  });
  on('classic.SessionStart', { source: 'clear' }, async ($, e, next) => {
    try {
      const key = await clearKey($, e), previous = clearing.get(key);
      if (previous) {
        clearing.delete(key);
        // If clears overlap, neither new session can be paired with certainty.
        if (previous.until > Date.now()) {
          if (previous.count > 1) keepDelivery(clearing,key,{...previous,count:previous.count-1});
          else if (previous.id && previous.id !== e.session_id) {
            // What still runs goes on in the new session: commands, and agents with the locks and refusals they have.
            continueSession(e.session_id, previous.id);
            carryBackgroundCommands({ ...await context($), sessionId: e.session_id }, previous.id);
            void refreshStatus($, await context($));
          }
        }
      }
    } catch { /* A progress row must never change the result of clearing a session. */ }
    return next(e);
  });

  on('agent.offer', async ($, e, next) => {
    if (!await collecting($)) return next(e);
    offers.set(offerKey(e), { source: e.source, provider: e.provider });
    return next(e);
  }).catch(($,e,next)=>next.called?next(e):armed()?{isOffered:false}:next(e));

  on('agent.spawn', async ($, e, next) => {
    if (!await collecting($)) return next(e);
    let ctx, identity = null, spawnPolicy, delivered = [];
    const originalInput=e;
    const actor = e.parentAgentId || null;
    const attempt = `${e.tool_use_id || 'unlinked'}:${boot}:${++sequence}`;
    try {
      ctx = await supervised($);
      identity = await citizen($, ctx.root, (await $.session.version()).version, e, offers.get(offerKey(e)), null);
      spawnPolicy=await enforceSpawn($,ctx,e,identity);
      if(spawnPolicy.deny)return spawnPolicy;
      e=spawnPolicy.input;
      if (e.resume?.agentId) agentRules.delete(deliveryKey(ctx, e.resume.agentId));
      if (!e.resume && typeof e.prompt === 'string') {
        try {
          const role = effectiveRole(e.subagentType, originalInput.prompt ?? '', ctx.preferences.roles);
          const rules = await rulesToSupply($, ctx, originalInput.prompt ?? '', role, ['Explore', 'Plan'].includes(e.subagentType));
          reportRuleWarnings($, rules);
          if (rules.text) e = { ...e, prompt: e.prompt + '\n\n' + rules.text };
          delivered = rules.receipts;
        } catch { /* Unavailable guidance does not block an ordinary spawn. */ }
      }
      if(spawnPolicy.replacement?.blockedModels)beginReplacement(ctx,attempt);
      await emit($, ctx, actor, 'spawn.request', attempt, { spawnAttemptId: attempt, toolCallId: e.tool_use_id || null,
        agentType: redact(e.subagentType), resumeAgentId: e.resume?.agentId || null, citizen: identity,
        task: shortLine(originalInput.description) || null,
        git: await gitSnapshot($, ctx.root), idScope: 'hook-invocation' });
    } catch (error) {
      await warn($, error);
      if(armed()){endReplacement(ctx,attempt);return {deny:'Agent Arbiter: spawn supervision unavailable.'};}
    }
    let result;
    // Before the agent goes on, as its turn can start before this returns.
    const unresume = ctx ? rememberResumed(ctx, originalInput) : null;
    try { result = await next(e); }
    catch (error) {
      unresume?.();
      endReplacement(ctx,attempt);
      try { if (ctx) await emit($, ctx, actor, 'spawn.result', attempt, { spawnAttemptId: attempt, childAgentId: null, status: 'exception', citizen: null }); } catch (error) { await warn($, error); }
      throw error;
    }
    if (result?.deny) unresume?.();
    try {
      if (ctx) {
        // Use the definition observed before starting, so a concurrent edit cannot rebind it.
        if (identity && !result.deny) {
          identity = await bindCitizen(identity, ctx.projectId, result.model);
        }
        const modelVerified=(!spawnPolicy?.expectedModel || result.model===spawnPolicy.expectedModel) && replacementAllowed(spawnPolicy?.replacement,identity?.resolvedModel ?? result.model);
        if(!modelVerified && spawnPolicy?.replacement?.blockedModels)rejectReplacement(ctx,result.agentId,e.tool_use_id);
        try{await emit($, ctx, actor, 'spawn.result', attempt, { spawnAttemptId: attempt,
          childAgentId: result.agentId || null, status: result.deny ? 'denied' : 'started', citizen: result.deny ? null : identity,
          modelVerified,probationFrom:spawnPolicy?.probationFrom || [],
          reservationIds:spawnPolicy?.reservationIds || [],reservationClaim:spawnPolicy?.reservationClaim || null,
          ...(spawnPolicy?.replacement?{replacement:spawnPolicy.replacement}:{}),
          ...(spawnPolicy?.lessonExperiment?{lessonExperiment:true}:{}),
          ...(spawnPolicy?.lessons?.length?{lessons:spawnPolicy.lessons}:{}),...(spawnPolicy?.lessonsHeldOut?{lessonsHeldOut:true}:{}),
          ...(typeof originalInput.prompt==='string' && !originalInput.resume?{profile:briefProfile(originalInput.prompt)}:{}) });}catch(error){await warn($,error);}
        if(result.agentId && !result.deny){
          if (delivered.length) keepDelivery(agentRules, deliveryKey(ctx, result.agentId), delivered);
          void refreshStatus($,ctx);
          rememberCitizen(ctx,result.agentId,identity);
          rememberBrief(ctx,result.agentId,originalInput,identity);
          rememberSpawn(ctx,result.agentId,{input:originalInput,identity,offer:offers.get(offerKey(e))});
          if(!modelVerified){
            let history=[];try{history=(await readProject($,ctx)).events;}catch(error){await warn($,error);}
            const stopped=await stopForHandover($,ctx,result.agentId,history);
            await emit($,ctx,result.agentId,'replacement.rejected',attempt,{reason:'actual-model-mismatch',...stopped});
          }
        }
      }
    } catch (error) { await warn($, error); }
    finally{endReplacement(ctx,attempt);}
    return result;
  }).catch(($,e,next)=>next.called?next(e):armed()?{deny:'Agent Arbiter spawn gate failed.'}:next(e));

  on('tool.call', async ($, e, next) => {
    const arrival=e.agentId?beginDisciplineCall():null;
    if (!await collecting($)) return next(e);
    let ctx, requestId;
    const actor = e.agentId || null;
    const key = e.tool_use_id || `${boot}:${++sequence}`;
    const data = { tool: redact(e.tool), toolCallId: e.tool_use_id || null };
    try{ctx=await supervised($);noteTurn(ctx,actor);}catch(error){await warn($,error);}
    if (e.tool === CHECKLIST_TOOL) {
      if (!ctx?.preferences.checklist || actor || (next.origin?.plugin && next.origin.plugin !== 'engine')) return { deny: 'This session has no main-thread checklist reporting access.' };
      try {
        const updated = await recordChecklist($, ctx, key, reportedOperation(e));
        return { result: `${updated.completed}/${updated.total}` };
      } catch (error) { return { deny: String(error.message || 'Checklist update unavailable.').slice(0, 140) }; }
    }
    const probe=ctx?consumeRuntimeProbe(ctx,e,next.origin,$.plugin.name):null;
    if(probe){
      let result;
      try{result=await next(e);}catch(error){
        try{await completeRuntimeProbe($,ctx,probe,{isError:true});}catch{ /* Preserve the original tool failure. */ }
        throw error;
      }
      let status;
      try{status=await completeRuntimeProbe($,ctx,probe,result);}
      catch{status={ready:false,reason:'Probe verification/cleanup outcome unconfirmed; inspect runtime status.'};}
      return {...result,context:'Agent Arbiter runtime probe: '+canonical(status)};
    }
    try {
      if(!ctx)ctx=await supervised($);
      if(!actor)data.turnId=mainTurnId(ctx);
      data.head = await gitHead($, ctx.root);
      data.inputHash = await digest(canonical(JSON.parse(JSON.stringify(e))));
      if (typeof e.command === 'string') {
        // Arguments can contain arbitrary secrets; retain only safe executable text.
        const executable = e.command.trim().match(/^[A-Za-z0-9_./-]+/);
        data.command = executable ? `${redact(executable[0])} [arguments redacted]` : '[redacted]';
      }
      try { const names = calledNames(e); if (names.length) data.names = names; } catch { /* Only the history shows them. */ }
      if (['Write', 'Edit', 'NotebookEdit'].includes(e.tool)) {
        const path = e.file_path || e.notebook_path;
        if (typeof path === 'string') data.file = await fileMetadata(ctx.root, path, $, ctx.sessionRoot);
      }
      if(data.file)data.environment='local';
      const classification=e.tool==='Bash'?{kind:'unknown'}:classifyTool(e,{...ctx,environment:'local',file:data.file});
      if(classification.kind==='action')data.action=classification.request;
      requestId=await emit($, ctx, actor, 'tool.request', key, data);
    } catch (error) { await warn($, error); }
    const handback=ctx && actor && e.tool==='SubagentHandback' && typeof e.message==='string'?captureHandback(ctx,actor,e.message):null;
    if(ctx){
      const denied=await enforceTool($,ctx,e,data,requestId,arrival);
      if(denied){
        try{await emit($,ctx,actor,'tool.result',key,{...data,status:'denied',court:true});}catch(error){await warn($,error);}
        noteActivity(ctx,actor,{tool:e.tool,target:data.file?.path ?? data.command,status:'denied'},data.turnId);
        arrival?.delivered();
        return denied;
      }
      const enforcement=e.tool==='SubagentHandback' && typeof e.message==='string'?await currentEnforcement($,ctx):null;
      if(enforcement?.mode==='enforce' && enforcement.hardened){
        const sentence=actorSentence((await readProject($,ctx)).events,ctx,actor);
        if(sentence.caseIds.length)e={...e,message:e.message+'\n[Agent Arbiter active cases: '+sentence.caseIds.slice(0,8).join(', ')+'. Use /arbiter docket for evidence and appeal.]'};
      }else if(enforcement?.mode==='enforce' && actor){
        // The lead reads the handback: tell it what the Arbiter did to this agent.
        const note=await handbackNoteFor($,ctx,actor);
        if(note)e={...e,message:e.message+note};
      }
    }else if(armed())return {deny:'Agent Arbiter context unavailable.'};
    else if(!courtDisabled()){
      const denied=await fallbackTool(e);
      if(denied)return denied;
    }
    let check = null, outcome = null;
    // The judge's view of a redacted command: which check it ran, read from its text.
    const judgedCheck = ctx && e.tool === 'Bash' ? checkKind(e.command) : null;
    if (ctx && e.tool === 'Bash') {
      let cwd = ctx.root;
      try { cwd = await $.session.cwd() || cwd; } catch { /* Older engine or fixture. */ }
      try { check = await verificationCheck(e.command, [ctx.checkoutId, cwd]); }
      catch { /* Optional history metadata. */ }
    }
    const finish = ctx && actor ? beginActivity($, ctx, actor, key, 'tool', data.tool) : null;
    const wrote = ctx && data.file?.path ? await beginWrite($, ctx, actor, data.file.path) : null;
    const prompt = !actor && (e.tool === 'AskUserQuestion' ? 'question' : e.tool === 'ExitPlanMode' ? 'plan' : null);
    const settle = ctx && prompt && next.origin?.plugin !== $.plugin.name ? beginWait($, ctx, actor, key, prompt) : null;
    const resumeId = e.tool === 'Agent' ? e.resume?.agentId : null;
    const resuming = ctx?.mark && data.toolCallId && typeof resumeId === 'string' ? taskEndKey(ctx, resumeId) : null;
    if (resuming) keepDelivery(resumingTasks, resuming, data.toolCallId);
    const forgetResume = () => {
      if (resuming && resumingTasks.get(resuming) === data.toolCallId) resumingTasks.delete(resuming);
    };
    const calledAt = Date.now();
    let result, returnedAt, listed = null;
    try {
      result = await next(e); returnedAt = Date.now();
      // Its place in line is taken as the answer comes: Claude's own list took the calls in that order.
      if (ctx?.preferences.checklist && !actor && NATIVE_TASKS.has(e.tool)) {
        listed = recordChecklist($, ctx, key, (state, live) => nativeOperation(e, result, state, live)).catch(() => { /* Leave the original native task operation intact. */ });
      }
      if(result && !result.deny && !result.isError)handback?.();
    }
    catch (error) {
      forgetResume();
      try { if (ctx) await emit($, ctx, actor, 'tool.result', key, { ...data, status: 'exception' }); } catch (error) { await warn($, error); }
      throw error;
    } finally {
      finish?.();
      await wrote?.(Boolean(result) && !result.deny && !result.isError);
      if (settle) await settle();
      if (check && result && result.deny === undefined) {
        const read = verificationResult(check, result, e.command);
        outcome = read.outcome;
        try {
          const previous = outcome === 'failed' && check.key && ctx.preferences.progressSounds ?
            (await readProjectShared($, ctx)).events.findLast(event => event.kind === 'progress.check' &&
              event.sessionId === ctx.sessionId && event.agentId === actor && event.data.key === check.key && event.data.outcome !== 'unknown') : null;
          // A longer command can hold several checks, each with a result of its own.
          const found = read.reason === 'compound' ? combinedResults(check, e.command, result) : [{ ...check, ...read }];
          for (const [index, item] of found.entries()) await emit($, ctx, actor, 'progress.check', index ? `${key}:${index}` : key, item);
          try { $.ui.invalidate('ui.render'); } catch { /* The next pane render reads the new check. */ }
          if (outcome === 'failed' && check.key && ctx.preferences.progressSounds && previous?.data.outcome !== 'failed') chime($, 'check-failed');
        }
        catch { /* The original result is authoritative. */ }
        void refreshStatus($, ctx);
      }
    }
    if (ctx && e.tool === 'TaskStop' && taskId(e.task_id) && !result.deny && !result.isError && result.result) {
      finishTask($, ctx, { task: e.task_id, status: 'stopped' });
    }
    if(ctx && ['TaskOutput','BashOutput'].includes(e.tool) && taskId(e.task_id) && !result.deny && !result.isError){
      const output=result.result?.task ?? result.result;
      const received=output?.taskId ?? output?.id ?? e.task_id;
      const status=output?.status==='killed'?'stopped':output?.status;
      if(received===e.task_id && ['completed','failed','stopped'].includes(status))finishTask($,ctx,{task:e.task_id,status});
      else if(received===e.task_id && ['running','in_progress','pending'].includes(status))seenRunning($,ctx,e.task_id);
    }
    if (ctx && e.tool === 'Bash' && !result.deny && !result.isError) {
      // Sent to the background at once, it has run since the answer; the call before may have waited
      // for permission. One moved there later has run since its call.
      startBackgroundCommand($, ctx, result.result?.backgroundTaskId,
        { description: e.description, programs: data.names, startedAt: e.run_in_background === true ? returnedAt : calledAt });
    }
    // A line joined by && that succeeded ran its checks to the end, though it is no single command.
    const chained=judgedCheck && !check?.key && !result.deny && verificationResult({key:true},result).outcome==='passed'?chainedChecks(e.command,result):[];
    // Otherwise the numbers its test runner printed say more than that a check was there.
    const runs=judgedCheck && !check?.key && !chained.length && !result.deny?testCounts(result):[];
    if(ctx)noteActivity(ctx,actor,{tool:e.tool,target:data.file?.path ?? data.command,status:result.deny?'denied':result.isError?'error':'completed',...(wrote?{writeNoted:true}:{}),
      ...(judgedCheck?{check:check?.key?{kind:check.kind,outcome:outcome ?? 'unknown'}:chained.length?chained.map(kind=>({kind,outcome:'passed'})):
        [...(runs.length?[{kind:'test',outcome:'printed',runs}]:[]),...(runs.length && judgedCheck==='test'?[]:[{kind:judgedCheck,outcome:'unattributed'}])]}:{})},data.turnId);
    // A spawn the Arbiter moved to another model: say so to whoever started it.
    const spawnNote=e.tool_use_id && !result.deny?takeSpawnNote(e.tool_use_id):null;
    if(spawnNote)result={...result,context:[...(Array.isArray(result.context)?result.context:[]),spawnNote]};
    try {
      if (ctx) {
        const background = !result.deny && !result.isError && startedTask(result.result);
        const payload = { ...data,
          head: await gitHead($, ctx.root), outputHash: await digest(canonical(JSON.parse(JSON.stringify(result)))),
          exitCode: Number.isInteger(result.result?.exitCode) ? result.result.exitCode : null,
          exitCodeStatus: Number.isInteger(result.result?.exitCode) ? 'reported' : 'unavailable',
          status: result.deny ? 'denied' : result.isError ? 'error' : 'completed',
          ...(background && { background }) };
        await emit($, ctx, actor, 'tool.result', key, payload);
        if (background && ctx.mark && requestId && data.toolCallId) {
          const task = taskEndKey(ctx, background), pending = taskEndKey(ctx, background, resuming ? data.toolCallId : null);
          const ended = earlyTaskEnds.get(pending);
          keepDelivery(taskLaunches, task, { toolCallId: data.toolCallId, ended: false });
          if (ended) {
            earlyTaskEnds.delete(pending);
            finishTask($, ctx, ended);
          }
        }
      }
    } catch (error) { await warn($, error); }
    finally { forgetResume(); }
    await listed;
    return result;
  }).catch(($,e,next)=>next.called?next(e):armed()?{deny:'Agent Arbiter hardened tool gate failed; execution refused.'}:courtDisabled()?next(e):unchecked($,e,next));

  on('turn.start', async ($, e, next) => {
    // Every turn starts here, also one no plain prompt began.
    if (e.agentId) {
      if (await collecting($)) try {
        const ctx = await recording($);
        noteTurn(ctx, e.agentId, true);
        rememberAgentTurn(ctx, e);
      } catch (error) { await warn($, error); }
    } else {
      stream = null;
      if (await collecting($)) {
        try {
          const ctx = await recording($);
          noteTurn(ctx, null, true);
          rememberMainTurn(ctx, e);
          const supplied = mainRules.get(deliveryKey(ctx, null))?.receipts;
          if (supplied?.length && e.turnId) keepDelivery(turnRules, deliveryKey(ctx, e.turnId), supplied);
          if (ctx.preferences.outputSpeed) stream = { ctx, id: e.turnId };
        } catch (error) { await warn($, error); }
      }
    }
    return next(e);
  });

  // The main agent learns from its own record: its lessons ride beside the first
  // prompt of a session, and beside a later one only when they have changed.
  on('prompt.submit', async ($, e, next) => {
    if (e.origin?.kind === 'task-notification') {
      // The notice goes on at once; what it says is noted meanwhile.
      const forwarded = Promise.resolve(next(e));
      forwarded.catch(() => {});
      const ended = endedTask(e.text);
      if (ended) try { finishTask($, await projectContext($), ended, await collecting($)); }
      catch (error) { void warn($, error); }
      return forwarded;
    }
    if (e.command || e.isMeta || !await collecting($)) return next(e);
    let ctx, lesson = null, rules = null, addition = null;
    try {
      ctx = await recording($);
      if (e.turnId) addition = addToMainTurn(ctx, e.turnId, e.text);
      try {
        const prompt = e.text ?? '';
        rules = await rulesToSupply($, ctx, prompt, effectiveRole('main', prompt, ctx.preferences.roles));
        reportRuleWarnings($, rules);
      } catch { /* An unreadable rule file never changes the prompt. */ }
      const taught = taughtMain.get(ctx.sessionId) ?? null;
      const warm = !taught && warming.get(deliveryKey(ctx, ctx.mark));
      const teach = () => teachMain($, ctx, taught, rules?.signature);
      if (warm) {
        // A slow cold read may delay new advice until a later prompt. Existing
        // advice still gets its withdrawal check before this prompt is sent.
        let expired = false;
        const advice = warm.then(() => expired ? null : teach());
        const deadline = (async () => {
          try { await $.clock.sleep(COLD_LESSON_WAIT_MS); }
          catch { return advice; }
          expired = true;
          return null;
        })();
        lesson = await Promise.race([advice, deadline]);
      } else lesson = await teach();
    } catch (error) { await warn($, error); }
    const key = ctx && deliveryKey(ctx, null), previous = key && mainRules.get(key);
    let rulesText = '';
    if (rules && (previous || rules.lines.length)) {
      const supplied = previous?.supplied ?? new Set();
      const available = new Set(rules.available);
      const removed = rules.warnings.length ? [] : [...supplied].filter(line => !available.has(line));
      if (removed.length) {
        rulesText = 'Agent Arbiter project rules supplied earlier that are no longer active:\n' + removed.map(withoutMarker).join('\n');
      }
      if (rules.lines.some(line => !supplied.has(line))) rulesText = [rulesText, rules.text].filter(Boolean).join('\n\n');
      const nextSupplied = new Set([...supplied, ...rules.lines]);
      for (const line of removed) nextSupplied.delete(line);
      // A rule supplied earlier is still in this conversation, whatever this prompt is about.
      keepDelivery(mainRules, key, { supplied: nextSupplied,
        receipts: rules.managedRules.filter(rule => nextSupplied.has(rule.line)).map(rule => rule.receipt) });
    } else if (previous) {
      keepDelivery(mainRules, key, { ...previous, receipts: [] });
    }
    const submitted=key && mainRules.get(key);
    let result;
    try {
      result = await next(rulesText || lesson?.text
        ? { ...e, context: [...(e.context ?? []), ...[rulesText, lesson?.text].filter(Boolean)] } : e);
    }
    finally {
      if (!result || result.drop) addition?.dropped();
      else addition?.entered(result.text);
      if ((!result || result.drop) && key && mainRules.get(key)===submitted) {
        if(previous)keepDelivery(mainRules,key,previous);
        else mainRules.delete(key);
      }
    }
    if (!result?.drop && lesson?.sent) {
      taughtMain.set(ctx.sessionId, lesson.sent);
      try { if (lesson.lessons?.length) await emit($, ctx, null, 'lessons.taught', `${boot}:${++sequence}`, { audience: 'main', lessons: lesson.lessons }); }
      catch (error) { await warn($, error); }
    }
    return result;
  }).catch(($, e, next) => next(e));

  // A compacted conversation may have lost the lessons: tell them again.
  on('session.compact', async ($, e, next) => {
    const result = await next(e);
    if (!result?.skip) {
      try {
        const ctx = await context($);
        if (e.agentId) agentRules.delete(deliveryKey(ctx, e.agentId));
        else {
          // What was told stays known: the summary may repeat a lesson that is withdrawn later.
          const sent = taughtMain.get(ctx.sessionId);
          if (sent) taughtMain.set(ctx.sessionId, { ...sent, key: '', version: null });
          mainRules.delete(deliveryKey(ctx, null));
        }
      } catch { /* They are sent again at the next session. */ }
    }
    return result;
  });

  on('tool.list', async ($, e, next) => {
    const result = await next(e);
    if (!result.value?.some(tool => tool.name === CHECKLIST_TOOL)) return result;
    try {
      const ctx = await context($);
      if (ctx.preferences.checklist && ctx.preferences.mode !== 'off' && !courtDisabled()) return result;
    } catch { /* Hide the optional tool when its preference is unavailable. */ }
    return { ...result, value: result.value.filter(tool => tool.name !== CHECKLIST_TOOL) };
  });

  on('turn.step', async function* ($, e, next) {
    if (e.agentId || !stream || stream.id !== e.turnId) return yield* next(e);
    const { ctx } = stream, source = next(e);
    let first = null, last = null, finished = false;
    try {
      for (;;) {
        const chunk = await source.next();
        if (chunk.done) {
          finished = true;
          return chunk.value;
        }
        const part = chunk.value;
        if (['text', 'thinking', 'tool', 'input'].includes(part.kind)) {
          last = Date.now();
          first ??= last;
        } else if (part.kind === 'stop' && first !== null && last > first) {
          recordOutputRate($, ctx, part.usage?.output_tokens, last - first);
        }
        yield part;
      }
    } finally {
      if (!finished) {
        try { await source.return?.(); } catch { /* Preserve the original cancellation. */ }
      }
    }
  });

  on('turn.complete', async ($, e, next) => {
    if (!await collecting($)) return next(e);
    let ctx, evidence = null, ended = null, over = false;
    try {
      ctx = await recording($);
      evidence = takeEvidence($, ctx, e);
      endedTurn(ctx,e.agentId || null);
      await endActorActivity($,ctx,e.agentId || null);
      const usage = {};
      for (const key of ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens']) {
        const value = e.usage?.[key];
        if (Number.isFinite(value) && value >= 0) usage[key] = value;
      }
      const ruleTurn = deliveryKey(ctx, e.turnId ?? ''), actor = deliveryKey(ctx, e.agentId);
      const delivered = e.agentId ? agentRules.get(actor) : turnRules.get(ruleTurn);
      turnRules.delete(ruleTurn);
      // A turn that began before the deletion is over with it, whatever it did since.
      over = lapsed.delete(turnOf(ctx, e.agentId)) || ctx.renewed;
      inTurn.delete(turnOf(ctx, e.agentId));
      if (!over) ended = await emit($, ctx, e.agentId || null, 'turn.complete', e.turnId || `${boot}:${++sequence}`, {
        turnId: e.turnId || null, reason: redact(e.reason), isAborted: e.isAborted === true, durationMs: e.durationMs,
        usage, model: e.usage?.model ? redact(e.usage.model) : null, ...(delivered?.length ? { rulesDelivered: delivered } : {}),
        transcript: await transcriptCoverage($, e.agentId), git: await gitSnapshot($, ctx.root) });
    } catch (error) { await warn($, error); }
    // The judge reviews in the background: the turn is handed back as soon as its evidence is taken.
    await evidence;
    if (over) evidence = null;
    if (ctx) void refreshStatus($, ctx);
    if (ctx) void judgeRun($, ctx, e, evidence, ended).then(async review => {
      if (review) void refreshStatus($, ctx);
      // First, and after every turn: neither a failed rule classification nor a turn without
      // a review keeps a finding waiting. It never throws.
      if (await settleReviews($, ctx)) await refreshStatus($, ctx);
      if (review && await classifyReview($, ctx, review)) await refreshStatus($, ctx);
      // Then what an earlier turn or session could not classify.
      if (await classifyWaiting($, ctx)) await refreshStatus($, ctx);
    }).catch(error => warn($, error));
    return next(e);
  });

  on('command.run', { command: 'arbiter' }, async ($, e) => {
    if (!await platformReady($)) return { text: UNSUPPORTED() };
    await syncGlobalSwitch($);
    const answer = await handleCourt($, e), said = async text => ({ text: await editorOnly($) ? asMarkdown(text) : text });
    if (answer) return typeof answer.text === 'string' ? { ...answer, ...await said(answer.text) } : answer;
    const command = e.args.trim();
    if (!['', 'status', 'verify', 'cleanup'].includes(command)) return said(t('settings.help'));
    try {
      let surfaces = null;
      if (command === 'status') try { surfaces = await $.session.surfaces(); } catch { /* Plain text reads everywhere. */ }
      const markdown = Array.isArray(surfaces) && (!surfaces.length || surfaces.some(surface => surface !== 'terminal'));
      const report = await summary($, command === 'cleanup', markdown);
      return markdown ? { text: report } : await said(report);
    } catch { await warn($); return { text: 'Agent Arbiter: ledger unavailable; no integrity result can be reported.' }; }
  });
};
