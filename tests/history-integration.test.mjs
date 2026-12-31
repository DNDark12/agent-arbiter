import test from 'node:test';
import assert from 'node:assert/strict';
import {sessionTimeline} from '../plugins/agent-arbiter/hooks/history.js';
import {setTimeout as delay} from 'node:timers/promises';
import {backgroundCommands} from '../plugins/agent-arbiter/hooks/notes.js';
import {world} from './fixtures.mjs';
import {observationContext} from '../plugins/agent-arbiter/hooks/context.js';
import {emit,readProject} from '../plugins/agent-arbiter/hooks/events.js';
import {historyCheckRows,toolUseRows} from '../plugins/agent-arbiter/hooks/history-view.js';
import {bandSnapshot,refreshStatus} from '../plugins/agent-arbiter/hooks/status.js';
import {saveProjectSettings} from '../plugins/agent-arbiter/hooks/project-rules.js';
import {checklistOf} from '../plugins/agent-arbiter/hooks/checklist.js';
import {resetDiscipline} from '../plugins/agent-arbiter/hooks/discipline.js';

async function eventually(read, expected) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const actual = await read();
    try { assert.deepEqual(actual, expected); return; }
    catch (error) { if (attempt === 99) throw error; }
    await delay(10);
  }
}

async function clearSession(hooks, $, cwd, previous, next, swap) {
  const pass = async event => event;
  await hooks.get('classic.SessionEnd')?.($,{reason:'clear',session_id:previous,cwd},pass);
  swap(next);
  await hooks.get('classic.SessionStart')?.($,{source:'clear',session_id:next,cwd},pass);
}

test('a call that left something running has no outcome until that is reported, whatever started it',async t=>{
  const {register}=await import('../plugins/agent-arbiter/hooks/register.js'),{$}=await world(t),ctx=await observationContext($),hooks=new Map();
  $.ui={...$.ui,invalidate(){}};register((...args)=>{hooks.set(args[0],args.at(-1));return {catch(){}};},{language:'en'});
  await emit($,ctx,null,'spawn.result','child',{childAgentId:'child',status:'started'});
  const started={bash:['Bash',{backgroundTaskId:'bash-1'}],agent:['Agent',{status:'async_launched',agentId:'agent-1',isAsync:true}],flow:['Workflow',{status:'async_launched',taskId:'flow-1',runId:'wf_1'}],
    plain:['Bash',{stdout:'',stderr:'',interrupted:false}]};
  const run=name=>hooks.get('tool.call')($,{tool:started[name][0],tool_use_id:'call-'+name,agentId:'child',command:'npm test'},async()=>({result:started[name][1]}));
  const told=(id,status,kind='task-notification')=>hooks.get('prompt.submit')($,{origin:{kind},text:`<task-notification>\n<task-id>${id}</task-id>\n<status>${status}</status>\n</task-notification>`},async e=>e);
  const show=async()=>Object.fromEntries(sessionTimeline((await readProject($,ctx)).events,ctx.projectId,ctx.sessionId).agents[0].tools.map(({tool,count,open,unnamed,names,...ends})=>
    [tool,Object.fromEntries(Object.entries(ends).filter(([,value])=>value))]));
  for(const name of ['bash','agent','flow','plain'])await run(name);
  assert.deepEqual(await show(),{Bash:{ok:1,background:1},Agent:{background:1},Workflow:{background:1}});
  await told('bash-1','completed','peer');assert.equal((await show()).Bash.background,1,'only a native report counts');
  await told('bash-1','failed');await told('agent-1','completed');await told('flow-1','killed');
  await eventually(show,{Bash:{ok:1,failed:1},Agent:{ok:1},Workflow:{stopped:1}});
  // A resumed Agent can return the same task ID. Its predecessor keeps its own outcome.
  started.resume=['Agent',{status:'async_launched',agentId:'agent-1',isAsync:true}];
  await run('resume');assert.deepEqual((await show()).Agent,{ok:1,background:1});
  await told('agent-1','failed');await eventually(async () => (await show()).Agent,{ok:1,failed:1});
  // A resumed Agent can finish before its new launch reply arrives.
  await hooks.get('tool.call')($,{tool:'Agent',tool_use_id:'call-fast-resume',agentId:'child',resume:{agentId:'agent-1'}},async()=>{
    await told('agent-1','stopped');
    return {result:started.resume[1]};
  });
  await eventually(async () => (await show()).Agent,{ok:1,failed:1,stopped:1});
  // The report can come before the call returns.
  await told('bash-2','completed');started.quick=['Bash',{backgroundTaskId:'bash-2'}];await run('quick');await eventually(async () => (await show()).Bash,{ok:2,failed:1});
  const h=new Proxy({},{get:(_,type)=>props=>({type,props})}),words=node=>Array.isArray(node)?node.flatMap(words):typeof node==='string'?[node]:words(node?.props?.children ?? []);
  assert.ok(words(toolUseRows(h,[{tool:'Bash',count:2,ok:0,failed:0,denied:0,stopped:1,background:1,open:0,unnamed:0,names:[]}])).join('|').includes('1 stopped|1 left running, no result yet'));
});

test('a late background notification cannot recreate purged history', async t => {
  const {register} = await import('../plugins/agent-arbiter/hooks/register.js');
  const {purgeData} = await import('../plugins/agent-arbiter/hooks/panel-actions.js');
  const {$} = await world(t);
  const ctx = await observationContext($);
  const hooks = new Map();
  $.ui = {...$.ui, invalidate() {}, ask: async (_, choices) => choices.at(-1)};
  register((...args) => { hooks.set(args[0], args.at(-1)); return {catch() {}}; }, {language: 'en'});
  await hooks.get('tool.call')($, {tool: 'Bash', tool_use_id: 'purged-call', command: 'npm test'},
    async () => ({result: {backgroundTaskId: 'purged-task'}}));
  assert.equal((await purgeData($, ctx)).deleted, true);

  const notify = () => hooks.get('prompt.submit')($, {
    origin: {kind: 'task-notification'},
    text: '<task-notification>\n<task-id>purged-task</task-id>\n<status>failed</status>\n</task-notification>',
  }, async event => event);
  await notify();
  assert.deepEqual((await readProject($, ctx)).events, []);

  await hooks.get('tool.call')($, {tool: 'Bash', tool_use_id: 'new-call', command: 'npm test'},
    async () => ({result: {exitCode: 0}}));
  const fresh = (await readProject($, ctx)).events;
  assert.ok(fresh.some(event => event.kind === 'tool.result' && event.data.toolCallId === 'new-call'));
  await notify();
  assert.deepEqual((await readProject($, ctx)).events, fresh);
});

test('a background command that ends after Arbiter was turned off leaves the band and writes nothing', async t => {
  const {register} = await import('../plugins/agent-arbiter/hooks/register.js');
  const {$, command} = await world(t), ctx = await observationContext($), hooks = new Map();
  $.ui = {...$.ui, invalidate() {}};
  register((...args) => { hooks.set(args[0], args.at(-1)); return {catch() {}}; }, {language: 'en'});
  await hooks.get('tool.call')($, {tool: 'Bash', tool_use_id: 'off-call', command: 'sleep 1'}, async () => ({result: {backgroundTaskId: 'off-task'}}));
  assert.equal(backgroundCommands(ctx).length, 1);
  await command('mode off');
  const before = (await readProject($, ctx)).events.length;
  await hooks.get('prompt.submit')($, {origin: {kind: 'task-notification'}, text: '<task-notification>\n<task-id>off-task</task-id>\n<status>completed</status>\n</task-notification>'}, async event => event);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(backgroundCommands(ctx).length, 0);
  assert.equal((await readProject($, ctx)).events.length, before);
});

test('a background command stays visible after clear and a reported final status closes the original call',async t=>{
  const {register}=await import('../plugins/agent-arbiter/hooks/register.js');
  const {$}=await world(t),hooks=new Map();
  let session='before-clear';
  $.session.id=async()=>session;$.session.version=async()=>({version:'2.1.358'});$.session.model=async()=>null;
  $.command={register:async()=>{}};
  $.ui={...$.ui,invalidate(){}};
  register((...args)=>{hooks.set(args[0],args.at(-1));return {catch(){}};},{language:'en'});
  const prior=await observationContext($);
  await hooks.get('tool.call')($,{tool:'Bash',tool_use_id:'clear-call',command:'npm test'},async()=>({result:{backgroundTaskId:'left-running'}}));
  await clearSession(hooks,$,prior.root,session,'after-clear',id=>{session=id;});
  const current=await observationContext($);
  assert.deepEqual(backgroundCommands(current).map(job=>job.id),['left-running']);
  assert.equal(backgroundCommands(current,Date.now()+60*60*1000)[0].uncertain,true);
  assert.equal(backgroundCommands({...current,sessionId:'other-thread'}).length,0);
  await hooks.get('tool.call')($,{tool:'TaskOutput',task_id:'left-running',tool_use_id:'read-status'},async()=>({result:{task:{id:'left-running',status:'completed'}}}));
  assert.equal(backgroundCommands(current).length,0);
  const outcomes=async()=>(await readProject($,prior)).events.filter(event=>event.kind==='tool.background').map(event=>[event.sessionId,event.data.toolCallId,event.data.status]);
  await eventually(outcomes,[['before-clear','clear-call','completed']]);
});

test('clearing an idle session does not borrow a background command from another session',async t=>{
  const {register}=await import('../plugins/agent-arbiter/hooks/register.js');
  const {$}=await world(t),hooks=new Map();
  let session='working-session';
  $.session.id=async()=>session;$.session.version=async()=>({version:'2.1.358'});$.session.model=async()=>null;
  $.command={register:async()=>{}};
  $.ui={...$.ui,invalidate(){}};
  register((...args)=>{hooks.set(args[0],args.at(-1));return {catch(){}};},{language:'en'});
  const prior=await observationContext($);
  await hooks.get('tool.call')($,{tool:'Bash',tool_use_id:'other-call',command:'npm test'},async()=>({result:{backgroundTaskId:'other-job'}}));
  session='idle-session';
  await clearSession(hooks,$,prior.root,session,'cleared-idle-session',id=>{session=id;});
  await hooks.get('session.start')($,{source:'clear'},async event=>event);
  assert.deepEqual(backgroundCommands(await observationContext($)),[]);
  assert.deepEqual(backgroundCommands(prior).map(job=>job.id),['other-job']);
});

// A plugin with its hooks on a fake host whose session can be swapped, as /clear does.
async function hooked(t,first='first') {
  const {register}=await import('../plugins/agent-arbiter/hooks/register.js'),{$,command}=await world(t),hooks=new Map(),state={session:first};
  // Arbiter's own files are not to be changed, so the project must not be the folder it is installed in.
  $.plugin.root='/nowhere/agent-arbiter';
  $.session.id=async()=>state.session;$.session.version=async()=>({version:'2.1.358'});$.session.model=async()=>null;$.command={register:async()=>{}};$.ui={...$.ui,invalidate(){}};
  register((...args)=>{hooks.set(args[0],args.at(-1));return {catch(){}};},{language:'en'});
  const pass=async event=>event,call=(event,answer=async()=>({result:{exitCode:0}}))=>hooks.get('tool.call')($,event,answer);
  return {$,command,hooks,state,call,clear:(next,cwd)=>clearSession(hooks,$,cwd,state.session,next,id=>{state.session=id;}),
    end:(id,cwd)=>hooks.get('classic.SessionEnd')($,{reason:'clear',session_id:id,cwd},pass),begin:(id,cwd)=>hooks.get('classic.SessionStart')($,{source:'clear',session_id:id,cwd},pass)};
}

test('what still runs goes on after /clear, wherever Claude stands by then',async t=>{
  const {$,state,call,clear,hooks}=await hooked(t),prior=await observationContext($);
  await call({tool:'Bash',tool_use_id:'server',command:'npm run dev'},async()=>({result:{backgroundTaskId:'server-1'}}));
  await call({tool:'Workflow',tool_use_id:'flow',name:'x'},async()=>({result:{status:'async_launched',taskId:'flow-1'}}));
  await emit($,prior,null,'spawn.request','a',{spawnAttemptId:'a',agentType:'helper',task:'t'});await emit($,prior,null,'spawn.result','a',{spawnAttemptId:'a',childAgentId:'agent-1',status:'started'});
  // The end is told from the folder Claude moved to, the start from the one it was opened in.
  await hooks.get('classic.SessionEnd')($,{reason:'clear',session_id:'first',cwd:prior.root+'/packages/api'},async event=>event);state.session='second';
  await hooks.get('classic.SessionStart')($,{source:'clear',session_id:'second',cwd:prior.root},async event=>event);
  const current=await observationContext($);assert.deepEqual(backgroundCommands(current).map(job=>job.id),['server-1']);
  await refreshStatus($,current);assert.deepEqual(bandSnapshot(current).agents.map(agent=>[agent.agentId,agent.status]),[['agent-1','running']]);
  await hooks.get('prompt.submit')($,{origin:{kind:'task-notification'},text:'<task-notification>\n<task-id>flow-1</task-id>\n<status>completed</status>\n</task-notification>'},async event=>event);
  await eventually(async()=>(await readProject($,prior)).events.filter(event=>event.kind==='tool.background').map(event=>[event.sessionId,event.data.toolCallId]),[['first','flow']]);
  // Seen running a moment ago, it is not one whose state nobody knows.
  const old=Date.now;t.after(()=>{Date.now=old;});Date.now=()=>old()+40*60*1000;
  assert.equal(backgroundCommands(current)[0].uncertain,true);
  await call({tool:'TaskOutput',task_id:'server-1',tool_use_id:'look'},async()=>({result:{task:{id:'server-1',status:'running'}}}));
  assert.equal(backgroundCommands(current)[0].uncertain,false);Date.now=old;
  await clear('third',prior.root);assert.deepEqual(backgroundCommands(await observationContext($)).map(job=>job.id),['server-1']);
});

test('a session that starts long after another was cleared is not taken for the one that follows it',async t=>{
  let ahead=0;const real=Date.now;t.mock.method(Date,'now',()=>real()+ahead);
  for(const [seconds,carried] of [[9,['dev']],[11,[]]]){
    ahead=0;const {$,state,call,end,begin}=await hooked(t),{root}=await observationContext($);
    await call({tool:'Bash',tool_use_id:'dev',command:'npm run dev'},async()=>({result:{backgroundTaskId:'dev'}}));
    await end('first',root);ahead=seconds*1000;state.session='next';await begin('next',root);
    assert.deepEqual(backgroundCommands(await observationContext($)).map(job=>job.id),carried,seconds+' seconds');
  }
});

test('a check in a longer command shows the numbers it printed, and those that tell nothing are one row',async t=>{
  const {$,call}=await hooked(t),ctx=await observationContext($);let number=0;
  const run=(command,stdout,more={})=>call({tool:'Bash',tool_use_id:'c'+ ++number,command},async()=>({result:{stdout,stderr:'',interrupted:false,...more}}));
  await run('node --test tests/a.mjs 2>&1 | tail -5','ℹ pass 96\nℹ fail 0\n');
  await run('cd x; npm test | tail','ℹ pass 9\nℹ fail 2\n');
  await run('cd x && npm run lint','done');
  await run('npm test | grep pass','ℹ pass 7\n');
  await run('npm test | tail -1','1 passed in 2.0s\n',{backgroundTaskId:'later'});
  for(let i=0;i<5;i++)await run('pytest | head -1','collected');
  const {checks,agents}=sessionTimeline((await readProject($,ctx)).events,ctx.projectId,ctx.sessionId);
  assert.deepEqual(checks.map(row=>[row.kind,row.outcome,row.reason,row.attempts]).sort(),[['lint','passed','chained',1],['test','failed','printed',1],['test','passed','printed',1],['test','unknown','background',1],['test','unknown','compound',5],['test','unknown','printed',1]]);
  const h=new Proxy({},{get:(_,type)=>props=>({type,props})}),words=node=>Array.isArray(node)?node.flatMap(words):typeof node==='string'?[node]:words(node?.props?.children ?? []);
  const shown=words(historyCheckRows(h,checks,agents)).join('|');
  assert.match(shown,/node --test · Passed\|[^|]*\|96 passed, 0 failed, as printed/);assert.match(shown,/npm test · Failed\|[^|]*\|9 passed, 2 failed/);assert.match(shown,/5 (?:runs|attempts)/);
});

test('the list of the desktop app is the list of the session',async t=>{
  const {$,call}=await hooked(t),ctx=await observationContext($),app='mcp__ccd_turn__',ok=async()=>({text:'Plan shown'});let number=0;
  await saveProjectSettings($,ctx,{checklist:true});
  const plan=(event,answer=ok,agentId)=>call({tool:app+'update_plan',tool_use_id:'p'+ ++number,...event,...(agentId&&{agentId})},answer);
  const list=async()=>checklistOf((await readProject($,ctx)).events,ctx.sessionId).tasks.map(task=>task.label+' '+task.status);
  await plan({advance:true});assert.deepEqual(await list(),[]);
  await plan({intro:'x',scope:'first_task',items:['A','B','C','D'].map((content,index)=>({content,status:index?'pending':'in_progress'}))});
  await plan({advance:true});assert.deepEqual(await list(),['A completed','B in_progress','C pending','D pending']);
  await plan({done:[2],start:4});assert.deepEqual(await list(),['A completed','B completed','C pending','D in_progress']);
  // One that was refused, and one of a helper, change nothing.
  await plan({items:[]},async()=>({isError:true,text:'no'}));await plan({items:[{content:'other',status:'pending'}]},ok,'helper');
  assert.equal((await list()).length,4);
  await plan({items:[{content:'C',status:'in_progress'},{content:'E',status:'pending'}]});assert.deepEqual(await list(),['C in_progress','E pending']);
  await call({tool:app+'wrap_up',tool_use_id:'w',recap:'done'},ok);assert.deepEqual(await list(),['C completed','E completed']);
});

test('sessions cleared at the same time are not taken for one another',async t=>{
  const {$,state,call,end,begin}=await hooked(t),{root}=await observationContext($);
  await call({tool:'Bash',tool_use_id:'one',command:'npm run dev'},async()=>({result:{backgroundTaskId:'one'}}));
  state.session='other';await call({tool:'Bash',tool_use_id:'two',command:'npm run dev'},async()=>({result:{backgroundTaskId:'two'}}));
  await end('first',root);await end('other',root);
  for(const next of ['next-a','next-b']){state.session=next;await begin(next,root);assert.deepEqual(backgroundCommands(await observationContext($)),[],next);}
});

test('a second break of a rule locks the helper, and neither a restart nor /clear lets it go',async t=>{
  const {$,call,clear,state}=await hooked(t),ctx=await observationContext($);
  await saveProjectSettings($,ctx,{mode:'enforce',rules:[{id:'user:s',action:'file.write',target:'secrets/**',effect:'deny'}]});
  let number=0;const write=(path,agentId='helper')=>call({tool:'Write',file_path:ctx.root+'/'+path,agentId,tool_use_id:'w'+ ++number});
  // One after the other, through the hook itself: the agent has read the first refusal.
  assert.match((await write('secrets/a')).deny,/point penalty/);
  // The process starts anew: what it knew is only in the records.
  resetDiscipline();
  assert.match((await write('secrets/b')).deny,/now locked/);assert.match((await write('src/a')).deny,/is locked/);
  await clear('second',ctx.root);
  assert.equal(state.session,'second');assert.match((await write('src/a')).deny,/is locked/,'after /clear');
  assert.equal((await write('src/a','another')).deny,undefined);
  // A penalty from before counts too.
  assert.match((await write('secrets/a','late')).deny,/point penalty/);await clear('third',ctx.root);assert.match((await write('secrets/b','late')).deny,/now locked/);
});

test('a call recorded by 1.7.14 and seen again after the update is no conflict',async t=>{
  const {$}=await world(t),ctx=await observationContext($),old={tool:'Bash',toolCallId:'c',command:'git [arguments redacted]',inputHash:'x'};
  await emit($,ctx,null,'tool.request','c',old);
  const later=await import('../plugins/agent-arbiter/hooks/events.js?later');
  await later.emit($,ctx,null,'tool.request','c',{...old,names:['git']});
  assert.deepEqual((await readProject($,ctx)).events.map(event=>event.kind),['tool.request']);
  await assert.rejects(later.emit($,ctx,null,'tool.request','c',{...old,inputHash:'y',names:['git']}),/conflict/);
});

test('a task started before the plugin was loaded again still gets its outcome', async t => {
  const {$} = await world(t), ctx = await observationContext($);
  $.ui = {...$.ui, invalidate() {}};
  const loaded = async version => {
    const {register} = await import('../plugins/agent-arbiter/hooks/register.js?' + version), hooks = new Map();
    register((...args) => { hooks.set(args[0], args.at(-1)); return {catch() {}}; }, {language: 'en'});
    return hooks;
  };
  await (await loaded('before')).get('tool.call')($, {tool: 'Bash', tool_use_id: 'across', command: 'npm test'}, async () => ({result: {backgroundTaskId: 'across-1'}}));
  const event = {origin: {kind: 'task-notification'}, text: '<task-notification>\n<task-id>across-1</task-id>\n<status>completed</status>\n</task-notification>'};
  const after = await loaded('after');
  await after.get('prompt.submit')($, event, async e => e);
  const outcomes = async () => (await readProject($, ctx)).events.filter(item => item.kind === 'tool.background').map(item => [item.data.toolCallId, item.data.status]);
  await eventually(outcomes, [['across', 'completed']]);
  await assert.rejects(after.get('prompt.submit')($, event, async () => { throw new Error('host'); }), /host/);
});

test('switching Arbiter on again reaches a session opened while it was off, and Monitor commands are checked', async t => {
  const {register} = await import('../plugins/agent-arbiter/hooks/register.js');
  const {setMasterEnabled, courtDisabled} = await import('../plugins/agent-arbiter/hooks/control-state.js');
  t.after(() => setMasterEnabled(true));
  const {$, command} = await world(t), hooks = new Map();
  $.ui = {...$.ui, invalidate() {}, ask: async (_, options) => options.at(-1)};
  $.config = {list: async () => [{key: 'agent-arbiter.enabled', value: true}]};
  register((...args) => { hooks.set(args[0], args.at(-1)); return {catch() {}}; }, {language: 'en', enabled: false});
  assert.equal(courtDisabled(), true);
  await hooks.get('session.start')($, {}, async () => ({}));
  assert.equal(courtDisabled(), false);
  await command('mode enforce');
  let ran = false;
  const result = await hooks.get('tool.call')($, {tool: 'Monitor', tool_use_id: 'watch', command: 'rm -rf /srv/data'}, async () => { ran = true; return {result: {}}; });
  assert.ok(result.deny); assert.equal(ran, false);
});

test('TaskStop closes the background command without scanning history or waiting for the project lock', async t => {
  const {register} = await import('../plugins/agent-arbiter/hooks/register.js');
  const {$, root} = await world(t);
  $.session.id = async () => root;
  const ctx = await observationContext($), hooks = new Map();
  $.ui = {...$.ui, invalidate() {}};
  register((...args) => { hooks.set(args[0], args.at(-1)); return {catch() {}}; }, {language: 'en'});
  const list = $.fs.list, processRun = $.process.run;
  let scans = 0, locks = 0;
  $.fs.list = async path => {
    if (/\/events\/[^/]+\/\d{4}-\d{2}$/.test(path)) scans++;
    return list(path);
  };
  $.process.run = async args => {
    if (args.some(arg => arg.endsWith('/preferences.json.lock'))) locks++;
    return processRun(args);
  };
  await hooks.get('tool.call')($, {tool: 'Bash', tool_use_id: 'background-start', command: 'sleep 2'},
    async () => ({result: {backgroundTaskId: 'stoppable'}}));
  assert.equal(backgroundCommands(ctx).length, 1);
  assert.equal(backgroundCommands({...ctx, sessionId: 'another-session'}).length, 0);
  const stop = reply => hooks.get('tool.call')($, {tool: 'TaskStop', tool_use_id: crypto.randomUUID(), task_id: 'stoppable'}, async () => reply);
  await stop({result: 'not found', isError: true});
  assert.equal(backgroundCommands(ctx).length, 1);
  await stop({result: 'stopped'});
  assert.equal(backgroundCommands(ctx).length, 0);
  assert.equal(scans, 0);
  assert.equal(locks, 0);
  await eventually(async () => (await readProject($, ctx)).events.filter(event => event.kind === 'tool.background')
    .map(({data}) => [data.task, data.status]), [['stoppable', 'stopped']]);
});

test('a turn that was running when the data was deleted is not saved, whatever it did since', async t => {
  const {register} = await import('../plugins/agent-arbiter/hooks/register.js');
  const {purgeData} = await import('../plugins/agent-arbiter/hooks/panel-actions.js');
  const {$} = await world(t);
  const ctx = await observationContext($), hooks = new Map();
  $.ui = {...$.ui, invalidate() {}, ask: async (_, choices) => choices.at(-1)};
  register((...args) => { hooks.set(args[0], args.at(-1)); return {catch() {}}; }, {language: 'en'});
  let started = 0;
  const start = agentId => hooks.get('turn.start')($, {turnId: 'start-' + ++started, text: '', ...(agentId && {agentId})}, async event => event);
  const prompt = async (event = {}) => { await hooks.get('prompt.submit')($, {text: 'Go on.', ...event}, async sent => sent); if (!event.turnId) await start(); };
  const call = (id, agentId) => hooks.get('tool.call')($, {tool: 'Read', tool_use_id: id, file_path: ctx.root + '/a', ...(agentId && {agentId})}, async () => ({result: 'x'}));
  const complete = (turnId, agentId) => hooks.get('turn.complete')($, {turnId, reason: 'answer', durationMs: 5, ...(agentId && {agentId})}, async event => event);
  const turns = async () => (await readProject($, ctx)).events.filter(event => event.kind === 'turn.complete').map(event => event.data.turnId);
  await prompt(); await call('before'); await start('child'); await call('agent-before', 'child');
  assert.equal((await purgeData($, ctx)).deleted, true);
  await call('after-1'); await call('after-2'); await call('agent-after', 'child');
  // Typed over the turn that runs, it starts no other.
  await prompt({turnId: 'start-1'});
  await complete('old'); await complete('old-agent', 'child');
  assert.deepEqual(await turns(), []);
  await prompt(); await call('next'); await complete('new');
  await start('child'); await call('agent-next', 'child'); await complete('new-agent', 'child');
  assert.deepEqual((await turns()).sort(), ['new', 'new-agent']);
  // Whatever started it, a turn that begins after the deletion is saved.
  for (const [id, event] of [['meta', {isMeta: true}], ['command', {command: 'fix', text: '/fix'}], ['notice', {origin: {kind: 'task-notification'}, text: '<task-notification>\n<task-id>zz</task-id>\n<status>completed</status>\n</task-notification>'}]]) {
    assert.equal((await purgeData($, ctx)).deleted, true);
    await prompt(event); await call('call-' + id); await complete(id);
    assert.deepEqual(await turns(), [id]);
  }
  assert.equal((await purgeData($, ctx)).deleted, true);
  await start('late'); await call('call-late', 'late'); await complete('late-agent', 'late');
  assert.deepEqual(await turns(), ['late-agent'], 'an agent that starts after it');
});

test('a background command stays with its session when the session moves to another folder',async t=>{
  const {register}=await import('../plugins/agent-arbiter/hooks/register.js');
  for(const nested of [true,false]){
    const {$,root}=await world(t),hooks=new Map();
    const at=root+'/packages/web';await $.fs.write(at+'/a.txt','x');
    $.session.id=async()=>root;$.session.version=async()=>({version:'2.1.358'});$.session.model=async()=>null;
    // nested: another folder of the same repository. Otherwise another project.
    if(nested)$.session.repo=async()=>({root});
    $.ui={...$.ui,invalidate(){}};
    register((...args)=>{hooks.set(args[0],args.at(-1));return {catch(){}};},{language:'en'});
    const first=await observationContext($);
    await hooks.get('tool.call')($,{tool:'Bash',tool_use_id:'job',command:'npm run dev',run_in_background:true},async()=>({result:{backgroundTaskId:'moved-job'}}));
    $.session.root=async()=>at;
    const second=await observationContext($);
    assert.notEqual(second.checkoutId,first.checkoutId);
    assert.deepEqual(backgroundCommands(second).map(job=>job.id),['moved-job']);
    await hooks.get('prompt.submit')($,{origin:{kind:'task-notification'},text:'<task-notification>\n<task-id>moved-job</task-id>\n<status>completed</status>\n</task-notification>'},async event=>event);
    for(const ctx of [first,second])assert.equal(backgroundCommands(ctx).length,0);
    // Its end is recorded where it was started.
    await eventually(async()=>(await readProject($,first)).events.filter(event=>event.kind==='tool.background').map(event=>[event.data.toolCallId,event.data.status]),[['job','completed']]);
  }
});

test('every check of a longer command is in the history, each with what is known of it',async t=>{
  const {$,call}=await hooked(t),ctx=await observationContext($);
  await call({tool:'Bash',tool_use_id:'both',command:'npm run lint; npm test'},async()=>({isError:true,result:'Error: Exit code 1\nℹ pass 3\nℹ fail 2'}));
  await call({tool:'Bash',tool_use_id:'two',command:'go test ./...; npm test'},async()=>({result:{stdout:'FAIL\nℹ pass 3\nℹ fail 0',stderr:'',interrupted:false}}));
  const {checks}=sessionTimeline((await readProject($,ctx)).events,ctx.projectId,ctx.sessionId);
  assert.deepEqual(checks.map(row=>row.label+' '+row.outcome).sort(),['go test, npm test unknown','npm run lint unknown','npm test failed']);
});

test('a script that is not there is no passed test, in the history and in what the judge is told',async t=>{
  const {$,call}=await hooked(t),ctx=await observationContext($),ok=async()=>({result:{stdout:'',stderr:'',interrupted:false}});
  await call({tool:'Bash',tool_use_id:'missing',command:'npm run test --if-present'},ok);
  await call({tool:'Bash',tool_use_id:'chain',command:'cd app && npm run lint && npm run test --if-present'},ok);
  const {checks}=sessionTimeline((await readProject($,ctx)).events,ctx.projectId,ctx.sessionId);
  assert.deepEqual(checks.map(row=>[row.label,row.outcome,row.reason].join(' ')).sort(),['npm run lint passed chained','npm run test unknown notRun','npm run test unknown notRun']);
});

test('the list of the desktop app keeps its places, whatever a task is called',async t=>{
  const {$,call}=await hooked(t),ctx=await observationContext($),app='mcp__ccd_turn__',ok=async()=>({text:'Plan shown'});let number=0;
  await saveProjectSettings($,ctx,{checklist:true});
  const plan=event=>call({tool:app+'update_plan',tool_use_id:'q'+ ++number,...event},ok),list=async()=>checklistOf((await readProject($,ctx)).events,ctx.sessionId).tasks.map(task=>task.label.slice(0,3)+' '+task.status);
  await plan({items:[{content:'old',status:'in_progress'},{content:'low',status:'pending'}]});
  await plan({items:[{content:'new'+'x'.repeat(600),status:'in_progress'},{content:'',status:'pending'},{content:'end',status:'later'}]});
  assert.deepEqual(await list(),['new in_progress','… pending','end pending']);
  await plan({start:3});assert.deepEqual(await list(),['new completed','… pending','end in_progress']);
  // Sent at the same time, they count in the order the app answered them.
  let answered;const first=new Promise(resolve=>{answered=resolve;});
  await Promise.all([call({tool:app+'update_plan',tool_use_id:'q-both',advance:true},async()=>{await first;return ok();}),
    call({tool:app+'update_plan',tool_use_id:'q-new',items:['n0','n1','n2'].map((content,index)=>({content,status:index?'pending':'in_progress'}))},async()=>{answered();return ok();})]);
  assert.deepEqual(await list(),['n0 completed','n1 in_progress','n2 pending']);
  await plan({items:[{content:'A',status:'completed'},{content:'B',status:'skipped'},{content:'C',status:'failed'},{content:'D',status:'in_progress'}]});
  await call({tool:app+'wrap_up',tool_use_id:'w2',recap:'x'},ok);assert.deepEqual(await list(),['A completed','B skipped','C failed','D completed']);
});

test('/arbiter status still reports when the surfaces cannot be listed',async t=>{
  const h=await hooked(t),status=surfaces=>{h.$.session.surfaces=surfaces;
    return h.hooks.get('command.run')(h.$,{command:'arbiter',args:'status',origin:{kind:'composer'}}).then(answer=>answer.text);};
  for(const [name,surfaces] of [['missing',undefined],['throws',()=>{throw new Error('no surfaces');}],['rejects',async()=>{throw new Error('no surfaces');}],['no list',async()=>null],['terminal',async()=>['terminal']]])
    assert.match(await status(surfaces),/^Agent Arbiter · \w+\nEvents: \d+; /,name);
  for(const surfaces of [[],['desktop'],['terminal','desktop']])assert.match(await status(async()=>surfaces),/\| Metric \| Count \|/,String(surfaces));
});

// A helper that broke a rule twice and is locked, in a session that then goes on by /clear.
async function lockedOver(t){
  const h=await hooked(t),ctx=await observationContext(h.$);let number=0;
  await saveProjectSettings(h.$,ctx,{mode:'enforce',rules:[{id:'user:s',action:'file.write',target:'secrets/**',effect:'deny'}]});
  const write=path=>h.call({tool:'Write',file_path:ctx.root+'/'+path,agentId:'helper',tool_use_id:'w'+ ++number});
  await write('secrets/a');await write('secrets/b');assert.match((await write('src/a')).deny,/is locked/);
  return {...h,ctx,write,arbiter:args=>h.hooks.get('command.run')(h.$,{command:'arbiter',args,origin:{kind:'composer'}})};
}
test('a purge that deletes nothing leaves the lock of a helper from before /clear in force',async t=>{
  const {$,ctx,state,hooks,call,write,arbiter}=await lockedOver(t),fs=await import('node:fs/promises');
  await clearSession(hooks,$,ctx.root,state.session,'second',id=>{state.session=id;});
  assert.match((await write('src/a')).deny,/is locked/);let sent=0;
  const report=()=>call({tool:'SubagentHandback',message:'final',agentId:'helper',tool_use_id:'f'+ ++sent});assert.equal((await report()).deny,undefined);
  const lock=`${ctx.archiveRoot}/projects/${ctx.projectId}/preferences.json.lock`;$.ui.ask=async(_,choices)=>choices.at(-1);
  await fs.writeFile(lock,'another-session');assert.doesNotMatch((await arbiter('purge')).text,/^Deleted/);await fs.rm(lock,{force:true});
  assert.match((await write('src/a')).deny,/is locked/);assert.ok((await report()).deny,'nor may it report once more');
  assert.match((await arbiter('purge')).text,/^Deleted/);assert.equal((await write('src/a')).deny,undefined,'its records are gone');
});

test('a locked helper gives its final report once, also over /clear',async t=>{
  const {$,ctx,state,hooks,call}=await lockedOver(t);let number=0;
  const report=async()=>(await call({tool:'SubagentHandback',message:'final',agentId:'helper',tool_use_id:'r'+ ++number})).deny===undefined;
  assert.deepEqual([await report(),await report()],[true,false]);
  await clearSession(hooks,$,ctx.root,state.session,'second',id=>{state.session=id;});
  assert.equal(await report(),false);
});

test('who a helper is, and that it is held, stays known over /clear',async()=>{
  const discipline=await import('../plugins/agent-arbiter/hooks/discipline.js'),old={sessionId:'one',projectId:'p'},now={sessionId:'two',projectId:'p'},none={bindings:new Map()};
  discipline.resetDiscipline();discipline.rememberCitizen(old,'helper',{name:'reviewer'});discipline.rejectReplacement(old,'held');
  assert.equal(discipline.citizenOf(none,now,'helper'),null);assert.equal(discipline.replacementHeld(none,now,'held'),false);
  discipline.continueSession('two','one');
  assert.equal(discipline.citizenOf(none,now,'helper').name,'reviewer');assert.equal(discipline.replacementHeld(none,now,'held'),true);
  // Records that were deleted take that with them, but not which session goes on from which.
  discipline.forgetDiscipline();assert.equal(discipline.replacementHeld(none,now,'held'),false);assert.deepEqual(discipline.sessionsOf('two'),['two','one']);
  discipline.resetDiscipline();
});

test('sounds follow what the person last chose in the settings of Claude Code',async t=>{
  const {$,hooks}=await hooked(t),{setSounds,soundsEnabled}=await import('../plugins/agent-arbiter/hooks/status.js');t.after(()=>setSounds(true));
  for(const value of [false,true]){
    $.config={list:async()=>[{key:'agent-arbiter.sounds',kind:'boolean',value,isLocked:false}]};
    await hooks.get('command.run')($,{command:'arbiter',args:'status',origin:{kind:'composer'}});assert.equal(soundsEnabled(),value);
  }
});
