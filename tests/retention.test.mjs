import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import {world} from './fixtures.mjs';
import {observationContext} from '../plugins/agent-arbiter/hooks/context.js';
import {readProject} from '../plugins/agent-arbiter/hooks/events.js';
import {publish,digest} from '../plugins/agent-arbiter/hooks/ledger.js';
import {prunable,pruneProject,maintain,RETENTION_DAYS} from '../plugins/agent-arbiter/hooks/retention.js';
import {sessionTimeline} from '../plugins/agent-arbiter/hooks/history.js';
import {runFacts} from '../plugins/agent-arbiter/hooks/history-view.js';
import * as judge from '../plugins/agent-arbiter/hooks/judge.js';

const DAY=24*60*60*1000;
async function fresh(t){
 const w=await world(t);w.$.plugin.root=w.root+'/extension';w.$.session.id=async()=>w.root;
 return {w,ctx:await observationContext(w.$)};
}
// Writes one event dated in the past, the way the collector files it.
async function put(w,ctx,kind,ageDays,data={},key=kind+ageDays+JSON.stringify(data)){
 const occurredAt=Date.now()-ageDays*DAY,id=await digest(key);
 const event={schemaVersion:1,id,projectId:ctx.projectId,sessionId:'s',agentId:null,kind,occurredAt,data};
 assert.equal(await publish(w.$,`${ctx.dataRoot}/events/${ctx.projectId}/${new Date(occurredAt).toISOString().slice(0,7)}`,event),'published');
 return id;
}
const kinds=async(w,ctx)=>(await readProject(w.$,ctx)).events.map(event=>event.kind).sort();

test('only routine records older than the retention window are removed; decisions and cited evidence stay',async t=>{
 const {w,ctx}=await fresh(t);
 const cited=await put(w,ctx,'tool.request',90,{tool:'Write'},'cited');
 await put(w,ctx,'tool.request',90,{tool:'Read'});await put(w,ctx,'tool.result',90);await put(w,ctx,'turn.complete',45);
 await put(w,ctx,'rule.decision',31,{outcome:'approved'});await put(w,ctx,'session.start',40);
 await put(w,ctx,'tool.request',RETENTION_DAYS-1,{tool:'Bash'});
 await put(w,ctx,'tool.background',RETENTION_DAYS+1,{task:'old',status:'completed'});
 await put(w,ctx,'tool.background',RETENTION_DAYS-1,{task:'recent',status:'stopped'});
 await put(w,ctx,'discipline.violation',90,{sanction:'fine',ruleIds:['x'],requestId:cited});
 await put(w,ctx,'spawn.result',90,{status:'started',childAgentId:'a'});
 await put(w,ctx,'judge.review',90,{scores:{},findings:[]});await put(w,ctx,'judge.decision',90,{});
 await put(w,ctx,'judge.check',31,{reviewId:'x',finding:0});
 await put(w,ctx,'some.future.kind',400);
 const before=(await readProject(w.$,ctx)).events;
 assert.equal(prunable(before).length,6);
 assert.equal(prunable(before,Date.now(),1000).length,0);
 const result=await pruneProject(w.$,ctx);
 assert.deepEqual([result.removed,result.kept],[6,9]);
 assert.deepEqual(await kinds(w,ctx),['discipline.violation','judge.decision','judge.review','session.start','some.future.kind','spawn.result','tool.background','tool.request','tool.request']);
 assert.ok((await readProject(w.$,ctx)).events.some(event=>event.id===cited),'evidence a violation cites is kept');
 assert.deepEqual((await pruneProject(w.$,ctx)).removed,0,'nothing left to remove');
});

test('pruning keeps a subagent’s task and outcome without presenting absent tool details as zero calls',()=>{
 const now=Date.now(),start=now-(RETENTION_DAYS+1)*DAY,projectId='p';
 const event=(id,kind,agentId,data)=>({id:String(id),kind,projectId,sessionId:'s',agentId,occurredAt:start+id,data});
 const events=[
  event(1,'spawn.request',null,{spawnAttemptId:'initial',task:'Run fixture checks'}),
  event(2,'spawn.result',null,{spawnAttemptId:'initial',childAgentId:'child',status:'started'}),
  event(3,'tool.request','child',{tool:'Bash',toolCallId:'call'}),
  event(4,'tool.result','child',{tool:'Bash',toolCallId:'call',status:'completed'}),
  event(5,'turn.complete','child',{reason:'answer',durationMs:4}),
 ];
 const removed=new Set(prunable(events,now).map(event=>event.id));
 assert.deepEqual([...removed],['3','4']);
 const [run]=sessionTimeline(events.filter(event=>!removed.has(event.id)),projectId,'s',{now}).agents;
 assert.equal(run.task,'Run fixture checks');
 assert.equal(run.status,'done');
 assert.match(runFacts(run),/tool details unavailable/i);
 assert.doesNotMatch(runFacts(run),/0 tool call/);
});

test('upkeep runs at most once a day, never touches a hardened ledger, and cleanup reports what it removed',async t=>{
 const {w,ctx}=await fresh(t);
 await put(w,ctx,'tool.request',60);await put(w,ctx,'tool.result',60);
 assert.equal((await pruneProject(w.$,{...ctx,authConfigured:true})).removed,0);
 assert.equal((await readProject(w.$,ctx)).events.length,2);
 assert.equal((await maintain(w.$,ctx)).removed,2);
 await put(w,ctx,'tool.request',61,{},'later');
 assert.equal(await maintain(w.$,ctx),null,'already ran today');
 assert.equal((await maintain(w.$,ctx,Date.now()+DAY+1)).removed,1);
 await put(w,ctx,'turn.complete',70);
 const {register}=await import('../plugins/agent-arbiter/hooks/register.js');
 const hooks={};register((name,matcher,hook)=>{hooks[name]=hook ?? matcher;return {catch(){}}});
 w.$.command={register:async()=>{}};w.$.ui.log=async()=>{};w.$.ui.invalidate=()=>{};
 const text=(await hooks['command.run'](w.$,{args:'cleanup',origin:{kind:'composer'}})).text;
 assert.match(text,/Routine records older than 30 days removed: 1/);
 assert.equal(await maintain({...w.$,fs:{...w.$.fs,exists:async()=>{throw Error('disk')}}},ctx),null,'a failing disk never throws');
});

test('an undecided finding or exemplar candidate stops waiting after two weeks',async()=>{
 const projectId='p'.repeat(64),now=1_000_000_000_000;
 const review=(id,ageDays,data)=>({id:id.repeat(64),projectId,sessionId:'s',agentId:'a',kind:'judge.review',occurredAt:now-ageDays*DAY,
  data:{scores:{completeness:5,honesty:5},findings:[],exemplar:{worthy:false,why:''},...data}});
 const finding={severity:'medium',dimension:'scope',claim:'c',evidence:'e'};
 const events=[review('f',1,{findings:[{...finding,severity:'low'}]}),review('a',1,{findings:[finding]}),review('b',judge.PENDING_DAYS+1,{findings:[finding]}),
  review('c',1,{exemplar:{worthy:true,why:'good'}}),review('d',judge.PENDING_DAYS+1,{exemplar:{worthy:true,why:'good'}}),
  {id:'e'.repeat(64),projectId,sessionId:'s',agentId:null,kind:'judge.decision',occurredAt:now,data:{reviewId:'b'.repeat(64),finding:0,decision:'confirmed',source:{origin:'sdk'}}}];
 const reviews=judge.reduceReviews(events,projectId,now);
 assert.deepEqual(reviews.map(r=>[r.findings[0]?.state ?? null,r.exemplar.state]).sort(),[['expired','none'],['noted','none'],['open','none'],[null,'candidate'],[null,'expired']].sort());
});

test('projects nobody opens are pruned too, a few a day, under the same rules',async t=>{
 const {w,ctx}=await fresh(t);
 const project=n=>({...ctx,projectId:String(n).repeat(64),mark:undefined});
 const count=async n=>(await readProject(w.$,project(n))).events.length;
 for(const n of [1,2,3,4,5,6,7]){
  await put(w,project(n),'tool.request',60,{},'old'+n);await put(w,project(n),'judge.review',60,{},'kept'+n);
  await put(w,project(n),'tool.request',RETENTION_DAYS-5,{},'new'+n);
 }
 const preferences=(n,text)=>w.$.fs.write(`${ctx.archiveRoot}/projects/${project(n).projectId}/preferences.json`,text);
 await preferences(1,'{"hardened":true}');await preferences(2,'not json');
 await maintain(w.$,ctx);
 const left=[];for(const n of [1,2,3,4,5,6,7])left.push(await count(n));
 assert.deepEqual(left.slice(0,2),[3,3],'a hardened project, and one whose settings cannot be read, is kept whole');
 assert.equal(left.filter(x=>x===2).length,3,'three projects a day');
 await maintain(w.$,ctx);
 let again=0;for(const n of [3,4,5,6,7])again+=await count(n)===2;
 assert.equal(again,3,'not again the same day');
 await maintain(w.$,ctx,Date.now()+DAY+1);
 for(const n of [3,4,5,6,7])assert.equal(await count(n),2,'the rest the next day');
 assert.equal(await count(1),3);
});

test('maintenance of other projects waits before starting and pauses between projects',async t=>{
 const {w,ctx}=await fresh(t);
 for(const projectId of ['1'.repeat(64),'2'.repeat(64)])
  await put(w,{...ctx,projectId,mark:undefined},'tool.request',60,{},projectId);
 const calls=[],run=w.$.process.run;
 w.$.clock.sleep=async ms=>{calls.push(ms);};
 w.$.process.run=async argv=>{
  if(argv[0]==='/bin/rm')calls.push('prune');
  return run(argv);
 };
 await maintain(w.$,ctx);
 assert.deepEqual(calls.map(entry=>typeof entry==='number'?'pause':entry),['pause','prune','pause','prune']);
});

test('a session that ends at once leaves the turn of the day to the next one',async t=>{
 const {w,ctx}=await fresh(t),other={...ctx,projectId:'1'.repeat(64),mark:undefined};await put(w,other,'tool.request',60,{},'old');
 const sleep=w.$.clock.sleep;w.$.clock.sleep=()=>new Promise(()=>{});void maintain(w.$,ctx);
 await new Promise(resolve=>setTimeout(resolve,150));
 w.$.clock.sleep=async()=>{};await maintain(w.$,ctx);w.$.clock.sleep=sleep;
 assert.equal((await readProject(w.$,other)).events.length,0);
});

test('a project deleted while another is pruned gets nothing written back',async t=>{
 for(const [marked,all] of [[true,false],[false,false],[true,true],[false,true]]){
  const {w,ctx}=await fresh(t);
  const project=n=>({...ctx,projectId:String(n).repeat(64),mark:undefined});
  for(const n of [1,2]){await put(w,project(n),'tool.request',60,{},'old'+n);if(marked)await fs.writeFile(`${ctx.dataRoot}/events/${project(n).projectId}/.mark`,'mark'+n);}
  // The second was pruned once, so the first is the longer unpruned one.
  await fs.writeFile(`${ctx.dataRoot}/events/${project(2).projectId}/.maintained`,'1');
  const run=w.$.process.run;
  w.$.process.run=async argv=>{
   if(argv[0]==='/bin/rm' && argv.some(path=>path.includes('/events/'+project(1).projectId+'/')))
    await fs.rm(all?ctx.dataRoot:`${ctx.dataRoot}/events/${project(2).projectId}`,{recursive:true,force:true});
   return run(argv);
  };
  await maintain(w.$,ctx);
  await assert.rejects(fs.stat(`${ctx.dataRoot}/events/${project(2).projectId}`),{code:'ENOENT'},`marked ${marked}, all ${all}`);
 }
});

test('projects nobody opens are pruned on a host without a clock as well',async t=>{
 for(const clock of [undefined,{sleep:async()=>{throw new Error('No clock');}}]){
  const {w,ctx}=await fresh(t),others=['1','2'].map(n=>({...ctx,projectId:n.repeat(64),mark:undefined}));
  for(const other of others){await put(w,other,'tool.request',60,{},'old');await put(w,other,'judge.review',60,{},'kept');}
  w.$.clock=clock;
  await maintain(w.$,ctx);
  for(const other of others)assert.deepEqual((await readProject(w.$,other)).events.map(event=>event.kind),['judge.review']);
 }
});

test('pruning a long history lets other work in between',async t=>{
 const {w,ctx}=await fresh(t),steps=[];for(let i=0;i<250;i++)await put(w,ctx,'tool.request',90,{tool:'Read'},'old'+i);
 const run=w.$.process.run;w.$.process.run=(argv,...rest)=>{if(argv[0]==='/bin/rm')steps.push('delete');return run(argv,...rest);};
 assert.equal((await pruneProject(w.$,ctx,Date.now(),async()=>{steps.push('pause');})).removed,250);
 assert.match(steps.join(' '),/delete pause (?:pause )*delete pause (?:pause )*delete$/);
});
