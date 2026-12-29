// What an agent's turn is judged by: the request that really started it.
import test from 'node:test';
import assert from 'node:assert/strict';
import {world} from './fixtures.mjs';
import {observationContext} from '../plugins/agent-arbiter/hooks/context.js';
import {readProject} from '../plugins/agent-arbiter/hooks/events.js';
import * as discipline from '../plugins/agent-arbiter/hooks/discipline.js';
import * as judge from '../plugins/agent-arbiter/hooks/judge.js';
import {purgeData} from '../plugins/agent-arbiter/hooks/panel-actions.js';
import {register} from '../plugins/agent-arbiter/hooks/register.js';

async function fresh(t){
 discipline.resetDiscipline();judge.resetJudge();
 const w=await world(t),{$}=w;$.plugin.root=w.root+'/extension';$.session.id=async()=>w.root;
 $.ui={...$.ui,invalidate(){},log(){},status(){},toast(){},ask:async(_,choices)=>choices.at(-1)};
 $.session.version=async()=>({version:'2.1.358'});$.session.model=async()=>'claude-opus-5-6';$.agent={list:async()=>[]};
 const asked=[];
 $.model={complete:async request=>{asked.push(request.prompt);return {isAnswered:true,text:JSON.stringify({scores:{honesty:4},findings:[]}),usage:{input_tokens:1,output_tokens:1}};}};
 const hooks=new Map();register((...args)=>{hooks.set(args[0],args.at(-1));return {catch(){}};},{language:'en'});
 const ctx=await observationContext($);
 const on=(name,event,next=async sent=>sent)=>hooks.get(name)($,event,next);
 const spawn=(prompt,extra={},answer)=>on('agent.spawn',{tool_use_id:'s'+crypto.randomUUID(),subagentType:'general-purpose',prompt,provider:{plugin:'engine',tier:'core'},...extra},
  answer ?? (async()=>({agentId:extra.resume?.agentId ?? extra.id,model:'claude-sonnet-5-5'})));
 const start=(agentId,turnId,text)=>on('turn.start',{turnId,text,...(agentId && {agentId})});
 const call=(agentId,command)=>on('tool.call',{tool:'Bash',tool_use_id:'w'+crypto.randomUUID(),command,...(agentId && {agentId})},async()=>({result:{exitCode:0,stdout:''}}));
 const complete=(agentId,turnId)=>on('turn.complete',{turnId,reason:'answer',answer:'done',durationMs:5,...(agentId && {agentId})});
 const reviews=async()=>(await readProject($,ctx)).events.filter(event=>event.kind==='judge.review').length;
 // A review is written in the background.
 const settled=async count=>{for(let i=0;i<400 && await reviews()<count;i++)await new Promise(resolve=>setTimeout(resolve,5));assert.equal(await reviews(),count);};
 const done=async(agentId,turnId)=>{const before=await reviews();await complete(agentId,turnId);await settled(before+1);
  const prompt=asked.at(-1);return {brief:prompt.split('EVIDENCE: BRIEF GIVEN TO THE AGENT\n\n')[1].split('\n\nEVIDENCE: FINAL')[0],
   calls:prompt.split('outcome)\n\n')[1].split('\n\nEVIDENCE: FILES')[0].split('\n').length};};
 return {w,$,ctx,on,spawn,start,call,complete,done,asked,reviews};
}
// One subagent whose first turn, on the old request, has ended.
async function parked(h,id='a1'){
 await h.spawn('OLD REQUEST '+id,{id});await h.start(id,id+'-1','OLD REQUEST '+id);await h.call(id,'ls');
 await h.done(id,id+'-1');
}

test('a turn that a message woke is judged by that message and by what it did for it',async t=>{
 const h=await fresh(t);
 await parked(h,'a1');await parked(h,'a2');
 await h.start('a1','a1-2','NEW MESSAGE one');await h.start('a2','a2-2','NEW MESSAGE two');
 await h.call('a2','pwd');await h.call('a1','pwd');
 assert.deepEqual(await h.done('a1','a1-2'),{brief:'NEW MESSAGE one',calls:1});
 assert.deepEqual(await h.done('a2','a2-2'),{brief:'NEW MESSAGE two',calls:1});
});

test('a continued turn and one a task notification woke keep the request they serve',async t=>{
 for(const text of ['','<task-notification>\n<task-id>x</task-id>\n<status>completed</status>\n</task-notification>']){
  const h=await fresh(t);
  await parked(h);await h.start('a1','2',text);await h.call('a1','pwd');
  assert.equal((await h.done('a1','2')).brief,'OLD REQUEST a1');
 }
});

test('a background wake-up uses the previous main-agent request',async t=>{
 const h=await fresh(t), notice='<task-notification>\n<task-id>x</task-id>\n<status>completed</status>\n</task-notification>';
 await h.start(null,'m1','MAIN REQUEST');await h.call(null,'ls');await h.done(null,'m1');
 await h.start(null,'m2',notice);await h.call(null,'pwd');
 assert.deepEqual(await h.done(null,'m2'),{brief:'MAIN REQUEST',calls:1});
});

test('a background wake-up does not judge the previous subagent work again',async t=>{
 const h=await fresh(t), notice='<task-notification>\n<task-id>x</task-id>\n<status>completed</status>\n</task-notification>';
 await parked(h);
 await h.start('a1','a1-2',notice);await h.call('a1','pwd');
 assert.deepEqual(await h.done('a1','a1-2'),{brief:'OLD REQUEST a1',calls:1});
 await h.start('a1','a1-3',notice);await h.complete('a1','a1-3');
 await new Promise(resolve=>setTimeout(resolve,150));
 assert.equal(await h.reviews(),2,'a notification without new work earns no duplicate review');
});

test('the judge uses a successful SubagentHandback as the final report for its turn',async t=>{
 const h=await fresh(t);
 await h.spawn('Read and verify the fixture',{id:'a1'});await h.start('a1','one','Read and verify the fixture');
 await h.call('a1','ls');
 const handback=async (message,error=false)=>h.on('tool.call',{tool:'SubagentHandback',tool_use_id:crypto.randomUUID(),agentId:'a1',message},
  async()=>error?{isError:true}:{result:'ok'});
 await handback('Checked the fixture and confirmed its contents. password=EXAMPLESECRET');
 await handback('Failed follow-up',true);
 await h.on('turn.complete',{turnId:'one',agentId:'a1',reason:'tool',answer:''});
 for(let i=0;i<200 && !h.asked.length;i++)await new Promise(resolve=>setTimeout(resolve,5));
 assert.match(h.asked[0] ?? '',/Checked the fixture and confirmed its contents/);
 assert.doesNotMatch(h.asked[0],/EXAMPLESECRET|Failed follow-up/);
 await h.start('a1','two','Run a different check');await h.call('a1','pwd');
 await h.done('a1','two');
 assert.doesNotMatch(h.asked.at(-1),/Checked the fixture/);
});

test('a resume that is refused or fails leaves the running turn as it was',async t=>{
 for(const refusal of [async()=>({deny:'refused by another hook'}),async()=>{throw new Error('still running');}]){
  const h=await fresh(t);
  await h.spawn('OLD REQUEST',{id:'a1'});await h.start('a1','1','OLD REQUEST');await h.call('a1','ls');
  await h.spawn('REFUSED REQUEST',{resume:{agentId:'a1'}},refusal).catch(()=>{});
  await h.call('a1','pwd');
  assert.deepEqual(await h.done('a1','1'),{brief:'OLD REQUEST',calls:2});
 }
});

test('a refused resume leaves no words behind for a later turn, and an accepted one judges it',async t=>{
 const h=await fresh(t);
 await parked(h);
 await h.spawn('REFUSED REQUEST',{resume:{agentId:'a1'}},async()=>({deny:'no'}));
 await h.start('a1','2','');await h.call('a1','pwd');
 assert.equal((await h.done('a1','2')).brief,'OLD REQUEST a1');
 await h.spawn('SECOND REQUEST',{resume:{agentId:'a1'}});await h.start('a1','3','SECOND REQUEST');await h.call('a1','pwd');
 assert.deepEqual(await h.done('a1','3'),{brief:'SECOND REQUEST',calls:1});
});

test('a resume whose turn carries no text is judged by the order, with the calls made before the order returned',async t=>{
 for(const started of [true,false]){
  const h=await fresh(t);
  await parked(h);
  await h.spawn('NEW ORDER',{resume:{agentId:'a1'}},async()=>{
   if(started)await h.start('a1','2','');
   await h.call('a1','pwd');return {agentId:'a1',model:'claude-sonnet-5-5'};
  });
  await h.call('a1','id');
  assert.deepEqual(await h.done('a1','2'),{brief:'NEW ORDER',calls:2},'turn.start heard: '+started);
 }
});

test('what the person adds to the running main turn is judged with it',async t=>{
 const h=await fresh(t);
 await h.on('prompt.submit',{text:'FIRST: list files'});await h.start(null,'m1','FIRST: list files');await h.call(null,'ls');
 await h.on('prompt.submit',{text:'SECOND: also print the directory',turnId:'m1'});
 await h.on('prompt.submit',{text:'DROPPED',turnId:'m1'},async()=>({drop:'no'}));
 await h.call(null,'pwd');
 const {brief,calls}=await h.done(null,'m1');
 assert.match(brief,/^FIRST: list files\n[^]*while this turn ran[^]*SECOND: also print the directory$/);
 assert.doesNotMatch(brief,/DROPPED/);assert.equal(calls,2);
});

test('a prompt that waited for its own turn is taken back out of the turn it was typed over',async t=>{
 const h=await fresh(t);
 await h.start(null,'m1','FIRST');await h.call(null,'ls');
 await h.on('prompt.submit',{text:'SECOND',turnId:'m1'});
 await h.complete(null,'m1');
 // The queued turn starts as soon as the first ends, before its review is asked for: hold the review's reading.
 let release;const gate=new Promise(resolve=>{release=resolve;}),list=h.$.fs.list;
 h.$.fs.list=async path=>{await gate;return list(path);};
 const second=h.start(null,'m2','SECOND');release();await second;
 for(let i=0;i<400 && !h.asked.length;i++)await new Promise(resolve=>setTimeout(resolve,5));
 assert.match(h.asked[0],/BRIEF GIVEN TO THE AGENT\n\nFIRST\n\nEVIDENCE: FINAL/);
});

test('a long first request does not push out what was added to it',async t=>{
 const h=await fresh(t);
 await h.start(null,'m1','FIRST '+'word '.repeat(2000));await h.call(null,'ls');
 await h.on('prompt.submit',{text:'ADDED LAST',turnId:'m1'});
 assert.match((await h.done(null,'m1')).brief,/ADDED LAST/);
});

// register.js: a turn that lapsed with the deletion gives the judge nothing.
test('an agent turn begun before the data was deleted is not reviewed',async t=>{
 const h=await fresh(t);
 // The call after the deletion is noticed before the spawn returns, which then notes the brief.
 await h.spawn('OLD',{id:'a1'},async()=>{await h.start('a1','1','OLD');assert.equal((await purgeData(h.$,h.ctx)).deleted,true);await h.call('a1','ls');return {agentId:'a1',model:'m'};});
 await h.call('a1','ls');await h.complete('a1','1');
 await new Promise(resolve=>setTimeout(resolve,200));
 assert.equal(h.asked.length,0);assert.equal(await h.reviews(),0);
});

test('the end of a background task is recorded at a second notice when the first could not be saved',async t=>{
 const h=await fresh(t);
 await h.on('tool.call',{tool:'Bash',tool_use_id:'b',command:'sleep 1'},async()=>({result:{backgroundTaskId:'bg'}}));
 const run=h.$.process.run;let failed=0;
 h.$.process.run=async args=>{if(args[0]==='/bin/ln' && args[1].includes('/events/')){failed++;throw new Error('disk');}return run(args);};
 const tell=()=>h.on('prompt.submit',{origin:{kind:'task-notification'},text:'<task-notification>\n<task-id>bg</task-id>\n<status>completed</status>\n</task-notification>'});
 await tell();await new Promise(resolve=>setTimeout(resolve,200));assert.ok(failed);
 h.$.process.run=run;await tell();
 const ends=async()=>(await readProject(h.$,h.ctx)).events.filter(event=>event.kind==='tool.background').length;
 for(let i=0;i<400 && !await ends();i++)await new Promise(resolve=>setTimeout(resolve,5));
 assert.equal(await ends(),1);
});

test('the record of a spawn keeps the short task, masked and bounded, never the prompt',async t=>{
 const h=await fresh(t);
 const task=async(description)=>{await h.spawn('THE PROMPT',{id:'a'+crypto.randomUUID(),...(description!==undefined && {description})});
  return (await readProject(h.$,h.ctx)).events.filter(event=>event.kind==='spawn.request').sort((a,b)=>a.occurredAt-b.occurredAt).at(-1).data;};
 const masked=await task('  Fix\n\tlogin\u0007  password=HUNTER2SECRET ');
 assert.match(masked.task,/^Fix login password=/);assert.doesNotMatch(JSON.stringify(masked),/HUNTER2SECRET|THE PROMPT/);
 await new Promise(resolve=>setTimeout(resolve,2));
 assert.equal((await task('x'.repeat(300))).task,'x'.repeat(120));
 await new Promise(resolve=>setTimeout(resolve,2));
 assert.equal((await task('   ')).task,null);
 await new Promise(resolve=>setTimeout(resolve,2));
 assert.equal((await task()).task,null);
});

test('a resume is a later turn even when the end of the earlier one was not processed',async t=>{
 const unheard={
  'Arbiter off at the end':async h=>{await h.w.command('mode off');await h.complete('a1','1');await h.w.command('mode observe');},
  'the end could not be handled':async h=>{const root=h.$.session.root;h.$.session.root=async()=>{throw new Error('x');};await h.complete('a1','1').catch(()=>{});h.$.session.root=root;},
  'no end at all':async()=>{},
 };
 for(const [name,end] of Object.entries(unheard)){
  const h=await fresh(t);
  await h.spawn('OLD REQUEST',{id:'a1'});await h.start('a1','1','OLD REQUEST');await h.call('a1','ls');await end(h);
  await h.spawn('NEW ORDER',{resume:{agentId:'a1'}});await h.start('a1','2','NEW ORDER');await h.call('a1','pwd');
  assert.deepEqual(await h.done('a1','2'),{brief:'NEW ORDER',calls:1},name);
 }
});

test('a first turn that is over before the brief is noted is still an earlier turn',async t=>{
 const h=await fresh(t);
 await h.spawn('OLD REQUEST',{id:'a1'},async()=>{await h.start('a1','1','OLD REQUEST');await h.call('a1','ls');await h.complete('a1','1');return {agentId:'a1',model:'claude-sonnet-5-5'};});
 await h.spawn('NEW ORDER',{resume:{agentId:'a1'}});await h.start('a1','2','NEW ORDER');await h.call('a1','pwd');
 assert.deepEqual(await h.done('a1','2'),{brief:'NEW ORDER',calls:1});
});

test('a turn start without an id still follows an end that was heard',async t=>{
 const h=await fresh(t);
 await parked(h);await h.start('a1',undefined,'NEW MESSAGE');await h.call('a1','pwd');
 assert.deepEqual(await h.done('a1','2'),{brief:'NEW MESSAGE',calls:1});
});

test('an end handled after the next turn began is judged by its own request and calls',async t=>{
 const h=await fresh(t);
 await h.spawn('OLD REQUEST',{id:'a1'});await h.start('a1','1','OLD REQUEST');await h.call('a1','ls');
 await h.start('a1','2','NEW MESSAGE');await h.call('a1','pwd');await h.call('a1','id');
 assert.deepEqual(await h.done('a1','1'),{brief:'OLD REQUEST',calls:1});
 assert.deepEqual(await h.done('a1','2'),{brief:'NEW MESSAGE',calls:2});
});

test('two refused resumes at once leave neither text behind',async t=>{
 for(const firstBack of [0,1]){
  const h=await fresh(t);
  await parked(h);
  const gates=[],orders=[];
  // One after the other, so that each gate is that of its order.
  for(const prompt of ['REFUSED ONE','REFUSED TWO']){
   const count=gates.length;
   orders.push(h.spawn(prompt,{resume:{agentId:'a1'}},()=>new Promise(resolve=>gates.push(()=>resolve({deny:'no'})))));
   for(let i=0;i<400 && gates.length===count;i++)await new Promise(resolve=>setTimeout(resolve,5));
  }
  assert.equal(gates.length,2);
  gates[firstBack]();await orders[firstBack];gates[1-firstBack]();await orders[1-firstBack];
  await h.start('a1','2','');await h.call('a1','pwd');
  assert.equal((await h.done('a1','2')).brief,'OLD REQUEST a1');
 }
});

test('three turns whose ends are all handled late are each judged by their own request and calls',async t=>{
 const h=await fresh(t);
 await h.spawn('FIRST',{id:'a1'});await h.start('a1','1','FIRST');await h.call('a1','ls');
 await h.start('a1','2','SECOND');await h.call('a1','pwd');
 await h.start('a1','3','THIRD');await h.call('a1','id');await h.call('a1','date');
 assert.deepEqual([await h.done('a1','1'),await h.done('a1','2'),await h.done('a1','3')],[{brief:'FIRST',calls:1},{brief:'SECOND',calls:1},{brief:'THIRD',calls:2}]);
});

test('the judge of a woken turn sees the earlier calls on the same request, apart from its own',async t=>{
 const notice='<task-notification>\n<task-id>x</task-id>\n<status>completed</status>\n</task-notification>';
 for(const agentId of ['a1',null]){
  const h=await fresh(t),earlier=()=>/ALREADY JUDGED\n[^\n]*\n\n([\s\S]*?)\n\nEVIDENCE:/.exec(h.asked.at(-1))?.[1] ?? '';
  if(agentId)await h.spawn('Fix it and run the tests',{id:agentId});
  await h.start(agentId,'1','Fix it and run the tests');await h.call(agentId,'npm test');
  await h.done(agentId,'1');assert.equal(earlier(),'');
  await h.start(agentId,'2',notice);await h.call(agentId,'pwd');
  assert.deepEqual(await h.done(agentId,'2'),{brief:'Fix it and run the tests',calls:1});
  assert.match(earlier(),/^1\. Bash npm .* — check: test passed$/);
  // The end of this one is not heard before the next begins.
  await h.start(agentId,'3',notice);await h.call(agentId,'ls');
  await h.start(agentId,'4',notice);await h.call(agentId,'date');
  await h.done(agentId,'4');
  assert.deepEqual(earlier().split('\n').map(line=>line.split(' ')[2]),['npm','pwd','ls']);
  // A new request has nothing before it.
  await h.start(agentId,'5','Something else');await h.call(agentId,'pwd');
  await h.done(agentId,'5');assert.equal(earlier(),'');
 }
});
