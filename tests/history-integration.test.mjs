import test from 'node:test';
import assert from 'node:assert/strict';
import {sessionTimeline} from '../plugins/agent-arbiter/hooks/history.js';
import {setTimeout as delay} from 'node:timers/promises';
import {backgroundCommands} from '../plugins/agent-arbiter/hooks/notes.js';
import {world} from './fixtures.mjs';
import {observationContext} from '../plugins/agent-arbiter/hooks/context.js';
import {emit,readProject} from '../plugins/agent-arbiter/hooks/events.js';
import {toolUseRows} from '../plugins/agent-arbiter/hooks/history-view.js';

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
