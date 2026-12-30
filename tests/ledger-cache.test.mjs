import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { canonical, digest, publish, replay, readLedger } from '../plugins/agent-arbiter/hooks/ledger.js';
import * as events from '../plugins/agent-arbiter/hooks/events.js';
import { createSigner } from '../plugins/agent-arbiter/hooks/auth.js';
import { openStore } from '../plugins/agent-arbiter/hooks/ledger.js';
import { disciplineState, resetDiscipline, runRecord } from '../plugins/agent-arbiter/hooks/discipline.js';
import { bandSnapshot, forgetSnapshots, refreshStatus } from '../plugins/agent-arbiter/hooks/status.js';
import { pruneProject } from '../plugins/agent-arbiter/hooks/retention.js';
import { anotherSession, fastDigest, memoryDisk, memoryHost, quietDisk } from './memory-host.mjs';
const exec = promisify(execFile);
async function fixture(t) {
  const root = await fs.mkdtemp(join(tmpdir(), 'court-cache-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  let reads = 0;
  const stat = async path => { const s = await fs.lstat(path); return {kind:s.isDirectory()?'dir':s.isFile()?'file':'other',isLink:s.isSymbolicLink(),size:s.size,mtimeMs:s.mtimeMs,ctimeMs:s.ctimeMs,ino:s.ino,realPath:path}; };
  const $ = {fs:{stat,read:async path=>{reads++;return fs.readFile(path,'utf8');},write:async(path,text)=>{await fs.mkdir(dirname(path),{recursive:true});await fs.writeFile(path,text);},exists:async path=>{try{await fs.lstat(path);return true;}catch(e){if(e.code==='ENOENT')return false;throw e;}},list:async path=>(await Promise.all((await fs.readdir(path)).map(async name=>stat(join(path,name)).then(info=>[{name,...info}],error=>{if(error.code==='ENOENT')return [];throw error;})))).flat()},process:{run:async argv=>{try{return {exitCode:0,...await exec(argv[0],argv.slice(1))};}catch(e){if(typeof e.code!=='number')throw e;return {exitCode:e.code};}}}};
  const ctx = {dataRoot:root,projectId:'a'.repeat(64),sessionId:'first',checkoutId:'b'.repeat(64)};
  const directory = join(root,'events',ctx.projectId,'2026-11');
  async function append(index, overrides={}) {const item={schemaVersion:1,id:await digest(String(index)),projectId:ctx.projectId,sessionId:'writer-'+index,agentId:null,kind:'tool.request',occurredAt:index,data:{toolCallId:'call-'+index,tool:'Read'},...overrides};await publish($,directory,item,ctx.signer);return item;}
  return {$,ctx,directory,append,reads:()=>reads};
}

test('project cache reuses verified finals while discovering another session append and changed metadata',async t=>{
  const f=await fixture(t);const first=await f.append(1);
  assert.equal((await events.readProject(f.$,f.ctx)).events.length,1);
  const before=f.reads();await events.readProject(f.$,f.ctx);
  assert.equal(f.reads(),before,'unchanged finals must not be read or rehashed');
  const second=await f.append(2);const afterWrite=f.reads();
  assert.deepEqual((await events.readProject(f.$,{...f.ctx,sessionId:'reader-two'})).events.map(e=>e.id),[first.id,second.id]);
  assert.equal(f.reads()-afterWrite,1,'only the new final is verified');
  await fs.writeFile(join(f.directory,first.id+'.json'),'{broken');
  const changed=await events.readProject(f.$,f.ctx);
  assert.deepEqual(changed.events.map(e=>e.id),[second.id]);assert.equal(changed.invalid.length,1);
});

test('cache isolates signer and epoch and returns independent result objects',async t=>{
  const f=await fixture(t);const secret='1'.repeat(64),keyId=await digest(secret);
  f.ctx.signer=await createSigner(secret,keyId);f.ctx.anchor=keyId;await f.append(1);
  const first=await events.readProject(f.$,f.ctx);
  // Every reader gets the same event, so none can change it for the others; the list is its own.
  assert.throws(()=>{first.events[0].data.tool='mutated';},TypeError);first.events.pop();
  assert.equal((await events.readProject(f.$,f.ctx)).events[0].data.tool,'Read');
  const before=f.reads();await events.readProject(f.$,{...f.ctx,epoch:'new'});assert.ok(f.reads()>before);
  const other=await createSigner('2'.repeat(64),await digest('2'.repeat(64)));
  const rejected=await events.readProject(f.$,{...f.ctx,signer:other});
  assert.equal(rejected.events.length,0);assert.equal(rejected.invalid.length,1);
});

test('malformed final is quarantined with original bytes and report; later valid evidence remains readable',async t=>{
  const f=await fixture(t);const valid=await f.append(1);const bad='c'.repeat(64)+'.json';
  await fs.writeFile(join(f.directory,bad),'malformed evidence');
  const result=await events.readProject(f.$,f.ctx);
  assert.equal(result.events[0].id,valid.id);assert.equal(result.invalid.length,1);
  const issue=result.invalid[0];assert.ok(issue.quarantined);assert.equal(await fs.readFile(issue.quarantined,'utf8'),'malformed evidence');
  assert.equal(await f.$.fs.exists(join(f.directory,bad)),false);
  const report=JSON.parse(await fs.readFile(issue.report,'utf8'));assert.equal(report.source,join(f.directory,bad));assert.ok(report.reason);
  assert.equal((await events.readProject(f.$,f.ctx)).events.length,1);
});

test('explicit quarantine reports replay conflicts without deleting valid or unrelated files or following symlinks',async t=>{
  const f=await fixture(t);const first=await f.append(1);await f.append(2,{kind:'ledger.conflict',data:{targetId:first.id,rejectedHash:'d'.repeat(64)}});
  const outside=join(f.ctx.dataRoot,'outside');await fs.writeFile(outside,'untouched');
  const link='e'.repeat(64)+'.json';await fs.symlink(outside,join(f.directory,link));await fs.writeFile(join(f.directory,'notes.txt'),'notes');
  assert.equal(typeof events.quarantineProject,'function');
  const summary=await events.quarantineProject(f.$,f.ctx);
  assert.equal(summary.events,2);assert.ok(summary.conflicts.length);assert.ok(summary.issues.some(i=>i.name===link));
  assert.equal(await fs.readFile(outside,'utf8'),'untouched');assert.equal(await fs.readFile(join(f.directory,'notes.txt'),'utf8'),'notes');
  assert.equal((await fs.lstat(join(f.directory,link))).isSymbolicLink(),true);
  assert.deepEqual(replay((await events.readProject(f.$,f.ctx)).events).conflicts,summary.conflicts);
});


test('recovery summary retains prior automatic quarantine reports',async t=>{
  const f=await fixture(t);await f.append(1);const bad='c'.repeat(64)+'.json';
  await fs.writeFile(join(f.directory,bad),'bad prior record');
  const isolated=await events.readProject(f.$,f.ctx);
  const summary=await events.quarantineProject(f.$,f.ctx);
  assert.equal(summary.events,1);assert.ok(summary.paths.includes(isolated.invalid[0].quarantined));
  assert.ok(summary.issues.some(issue=>issue.source===join(f.directory,bad)));
});

test('quarantine refuses symlinked destination and leaves evidence in place',async t=>{
  const f=await fixture(t);await f.append(1);const bad='c'.repeat(64)+'.json';
  const outside=join(f.ctx.dataRoot,'outside');await fs.mkdir(outside);
  await fs.symlink(outside,join(f.ctx.dataRoot,'quarantine'));
  await fs.writeFile(join(f.directory,bad),'bad record');
  const read=await events.readProject(f.$,f.ctx);
  assert.equal(read.events.length,1);assert.match(read.invalid[0].quarantineError,/canonical/);
  assert.equal(await fs.readFile(join(f.directory,bad),'utf8'),'bad record');assert.deepEqual(await fs.readdir(outside),[]);
});

test('expired metadata lease rechecks content without trusting unchanged timestamps forever',async t=>{
  const f=await fixture(t);await f.append(1);await events.readProject(f.$,f.ctx);
  const before=f.reads(),now=Date.now;
  try{Date.now=()=>now()+30001;await events.readProject(f.$,f.ctx);}finally{Date.now=now;}
  assert.equal(f.reads()-before,1);
});

test('a long history is checked again in parts, and all of it comes round',async t=>{
  const f=await memoryLedger(t),now=Date.now;t.after(()=>{Date.now=now;});
  for(let index=0;index<700;index++)await f.file(index);
  assert.equal((await f.full()).length,700);assert.equal(f.count.reads,700);
  Date.now=()=>now()+31000;
  const rounds=[];
  for(let round=0;round<4;round++){const before=f.count.reads;assert.equal((await f.full()).length,700);rounds.push(f.count.reads-before);}
  assert.deepEqual(rounds,[256,256,188,0]);
  // A file that is another one now is read at once, however many wait.
  Date.now=()=>now()+70000;const path=await f.file(1);f.disk.put(path,'damaged');
  assert.equal((await f.full()).length,699);
});

test('a mark a crash left empty is made anew, and recording goes on',async t=>{
  const f=await fixture(t),path=`${f.ctx.dataRoot}/events/${f.ctx.projectId}/.mark`,at={...f.ctx,mark:undefined};
  const first=(await openStore(f.$,at)).mark;assert.ok(first);await fs.writeFile(path,'');
  const [one,two]=await Promise.all([openStore(f.$,at),openStore(f.$,at)]),kept=(await fs.readFile(path,'utf8')).trim();
  assert.ok(kept);assert.ok([one.mark,two.mark].includes(kept));assert.equal((await openStore(f.$,at)).mark,kept);
  await events.emit(f.$,{...at,mark:kept},null,'tool.request','x',{toolCallId:'x'});assert.equal((await events.readProject(f.$,at)).events.length,1);
});

test('authenticated invalid evidence remains invalid until explicit quarantine recovery',async t=>{
  const f=await fixture(t),secret='1'.repeat(64),anchor=await digest(secret);
  f.ctx.signer=await createSigner(secret,anchor);f.ctx.anchor=anchor;
  const item=await f.append(1),path=join(f.directory,item.id+'.json');
  await fs.writeFile(path,'invalid signed evidence');
  assert.equal((await events.readProject(f.$,f.ctx)).invalid.length,1);
  assert.equal((await events.readProject(f.$,f.ctx)).invalid.length,1);
  assert.equal(await fs.readFile(path,'utf8'),'invalid signed evidence');
  const recovered=await events.quarantineProject(f.$,f.ctx);
  assert.equal(recovered.paths.length,1);assert.equal(await f.$.fs.exists(path),false);
  assert.equal((await events.readProject(f.$,f.ctx)).invalid.length,0);
});


test('a ledger larger than the bounded cache retains its verified working set',async t=>{
  const f=await fixture(t);await fs.mkdir(f.directory,{recursive:true});
  for(let start=0;start<4097;start+=64){
    await Promise.all(Array.from({length:Math.min(64,4097-start)},async(_,offset)=>{
      const index=start+offset,id=index.toString(16).padStart(64,'0');
      const body=canonical({schemaVersion:1,id,projectId:f.ctx.projectId,sessionId:'writer',agentId:null,kind:'tool.request',occurredAt:index,data:{}});
      await fs.writeFile(join(f.directory,id+'.json'),canonical({id,body,sha256:await digest(body)}));
    }));
  }
  const cache=new Map();await readLedger(f.$,f.directory,null,cache);assert.equal(cache.size,4096);
  const before=f.reads();await readLedger(f.$,f.directory,null,cache);
  assert.equal(f.reads()-before,1,'overflow must not evict the whole cached working set');
  assert.equal((await events.readProject(f.$,f.ctx)).events.length,4097);
  const project=f.reads();await events.readProject(f.$,f.ctx);
  assert.equal(f.reads()-project,0,'a project scan reuses every verified record');
});

test('a read can ask for records verified more recently than the usual lease',async t=>{
  const f=await fixture(t);await f.append(1);await events.readProject(f.$,f.ctx);
  const before=f.reads();await events.readProject(f.$,f.ctx,false,60000);assert.equal(f.reads(),before);
  await events.readProject(f.$,f.ctx,false,0);assert.equal(f.reads()-before,1);
});

// A project on a disk in memory, with files written as another session leaves them.
async function memoryLedger(t,options){
  t.after(fastDigest());events.forgetCaches();
  const disk=memoryDisk(Date.now,options),$=memoryHost({root:'/work/p',config:'/home/c',disk}),count={reads:0,lists:0},{read,list}=$.fs;
  $.fs.read=async path=>{if(path.includes('/events/') && path.endsWith('.json'))count.reads++;return read(path);};
  $.fs.list=async path=>{if(/\/events\/.*\/\d{4}-\d{2}$/.test(path))count.lists++;return list(path);};
  const ctx=await openStore($,{dataRoot:'/home/c/data',projectId:'a'.repeat(64),sessionId:'s',checkoutId:'b'.repeat(64)});
  const file=async (index,occurredAt=Date.now())=>{
    const id=await digest('r'+index),body=canonical({schemaVersion:1,id,projectId:ctx.projectId,sessionId:'writer',agentId:null,kind:'tool.request',occurredAt,data:{index}});
    const path=`${ctx.dataRoot}/events/${ctx.projectId}/${new Date(occurredAt).toISOString().slice(0,7)}/${id}.json`;
    disk.put(path,canonical({id,body,sha256:await digest(body)}));return path;
  };
  const write=(index,session=events,who=ctx)=>session.emit($,who,null,'tool.request','w'+index,{toolCallId:'w'+index});
  // Until every look a reader asked for is done.
  const settle=async(session=events,who=ctx)=>{while(await session.projectRound(who)!==null);};
  return {disk,$,ctx,count,file,write,settle,
    shared:async()=>(await events.readProjectShared($,ctx)).events,full:async()=>(await events.readProject($,ctx)).events};
}

test('a project of more than 12,000 records is read once, and records that were pruned make room',async t=>{
  const f=await memoryLedger(t),old=[];
  for(let index=0;index<12300;index++)old.push(await f.file(index,Date.now()-40*24*60*60*1000+index));
  assert.equal((await f.full()).length,12300);assert.equal(f.count.reads,12300);
  assert.equal((await f.full()).length,12300);assert.equal(f.count.reads,12300,'nothing is read and hashed again');
  for(const path of old)f.disk.files.delete(path);
  for(let index=0;index<200;index++)await f.file('new'+index);
  assert.equal((await f.full()).length,200);const before=f.count.reads;
  assert.equal((await f.full()).length,200);assert.equal(f.count.reads,before);
});

test('one bound holds for all projects: gone files leave, and the project read longest ago gives way',async t=>{
  const f=await fixture(t),cache=events.recordCache(4),read=async(name,ids)=>{
    const {months,room}=cache.project(name,'/'+name);if(!months.has('m'))months.set('m',new Map());
    const directory=join(f.ctx.dataRoot,name),before=f.reads();
    for(const index of ids)await publish(f.$,directory,{schemaVersion:1,id:await digest(name+index),projectId:f.ctx.projectId,sessionId:'s',agentId:null,kind:'tool.request',occurredAt:index,data:{}});
    const written=f.reads();const {events:list}=await readLedger(f.$,directory,null,months.get('m'),{room});assert.ok(before<=written);
    return [list.length,f.reads()-written];
  };
  assert.deepEqual(await read('one',[1,2]),[2,2]);assert.deepEqual(await read('two',[1,2]),[2,2]);assert.equal(cache.count(),4);
  // Gone, whoever removed it.
  const gone=join(f.ctx.dataRoot,'one',await digest('one1')+'.json');await fs.rm(gone);
  assert.deepEqual(await read('one',[]),[1,0]);assert.equal(cache.count(),3);
  // A third project takes the place of the one read longest ago, and only of that one.
  assert.deepEqual(await read('three',[1,2]),[2,2]);assert.equal(cache.count(),3);
  assert.deepEqual(await read('one',[]),[1,0]);
  // Larger than the bound: what fits stays, and is not replaced by what does not.
  assert.deepEqual(await read('big',[1,2,3,4,5,6]),[6,6]);assert.equal(cache.count(),4);assert.deepEqual(await read('big',[]),[6,2]);
  await fs.rm(join(f.ctx.dataRoot,'big'),{recursive:true});assert.deepEqual(await read('big',[]),[0,0]);assert.equal(cache.count(),0);
});

test('a record this process writes shows at once, and one listing follows however many were written',async t=>{
  const f=await memoryLedger(t),other=await (await anotherSession(t))('events.js');let drawn=0,wake=[];
  f.$.ui.invalidate=()=>{drawn++;};f.$.clock.sleep=()=>new Promise(resolve=>wake.push(resolve));
  const look=async()=>{while(events.projectRound(f.ctx)!==null){for(const resolve of wake.splice(0))resolve();await new Promise(setImmediate);}};
  await f.write(1);assert.equal((await f.shared()).length,1);
  const lists=f.count.lists,reads=f.count.reads;
  for(let index=2;index<6;index++){await f.write(index);assert.equal((await f.shared()).length,index);}
  await Promise.all([6,7,8].map(index=>f.write(index)));
  const shown=await f.shared();assert.equal(shown.length,8);
  // Two private-part reads for each write are its own check; none is a scan.
  assert.equal(f.count.lists,lists);assert.equal(f.count.reads,reads);assert.equal(wake.length,1);
  const scan=events.sharedProjectScan(f.$,f.ctx);await look();
  assert.equal(f.count.lists,lists+1);assert.equal(drawn,0,'nothing else was written, so nothing is drawn');
  assert.equal(events.sharedProjectScan(f.$,f.ctx),scan,'and nothing is counted again');
  assert.deepEqual(shown,await f.full(),'the same as a full read');
  // What another session wrote or removed shows after the next record.
  await f.write(9,other);await f.write(10);assert.ok((await f.shared()).some(event=>event.data.toolCallId==='w10'));
  await look();assert.equal(drawn,1);assert.deepEqual(await f.shared(),await f.full());assert.equal((await f.shared()).length,10);
  await f.$.process.run(['/bin/rm','-f',[...f.disk.files.keys()].find(path=>path.includes('/events/') && path.endsWith('.json'))]);
  await f.write(11);await f.shared();await look();assert.equal(drawn,2);assert.deepEqual(await f.shared(),await f.full());assert.equal((await f.shared()).length,10);
  // Written by both at once: read while the look is under way, so another one follows.
  await f.write(12);await f.shared();const {list}=f.$.fs;
  f.$.fs.list=async path=>{const found=await list(path);if(/\d{4}-\d{2}$/.test(path)){f.$.fs.list=list;await f.write(13,other);await f.write(14);assert.ok((await f.shared()).some(event=>event.data.toolCallId==='w14'));}return found;};
  for(const resolve of wake.splice(0))resolve();while(!wake.length)await new Promise(setImmediate);
  assert.ok((await f.shared()).some(event=>event.data.toolCallId==='w14'),'the end of the look keeps what was written during it');
  await look();assert.deepEqual(await f.shared(),await f.full());assert.equal((await f.shared()).length,13);
  // A look that ends between the last record and the next read says nothing of what came after it.
  await f.write(15);await f.shared();await f.write(16);await look();await f.write(17,other);await f.shared();await look();
  assert.deepEqual(await f.shared(),await f.full());assert.equal((await f.shared()).length,16);
  // Nobody writes and nobody looks: nothing is left to do.
  await look();const calls=f.disk.state.calls;await quietDisk(f.disk);assert.equal(f.disk.state.calls,calls);assert.equal(wake.length,0);assert.equal(events.projectRound(f.ctx),null);
});

test('a release in another session while this one writes shows by itself, and the gate goes by its own reading',async t=>{
  const other=await anotherSession(t),elsewhere=await other('events.js'),{releaseViolations:release}=await other('discipline.js');
  for(const step of [0,1000]){
    resetDiscipline();forgetSnapshots();const f=await memoryLedger(t,{step}),{ctx,$}=f,wake=[],who={...ctx,sessionId:'other'};
    Object.assign(ctx,{root:'/work/p',projectRoot:'/work/p',configRoot:'/home/c',archiveRoot:ctx.dataRoot});
    $.clock.sleep=()=>new Promise(resolve=>wake.push(resolve));
    const lock=key=>elsewhere.emit($,who,'agent-1','discipline.violation',key,{ruleIds:['git.push'],reason:'x',sanction:'detain',toolCallId:key});
    const locked=async()=>runRecord(await disciplineState($,ctx),'other','agent-1').detained;
    // While the record of this session is linked into the folder.
    const during=async(index,work)=>{const {run}=$.process;$.process.run=async args=>{if(args[0]==='/bin/ln'){$.process.run=run;await work();}return run(args);};await f.write(index);$.process.run=run;};
    const look=async()=>{for(let turn=0;turn<20 || events.projectRound(ctx)!==null;turn++){for(const resolve of wake.splice(0))resolve();await new Promise(setImmediate);}};
    const first=await lock('a');await f.write(1);await refreshStatus($,ctx);assert.equal(bandSnapshot(ctx).detained,1);
    await during(2,()=>release($,who,[first],{kind:'ui',origin:'ui',id:'press'}));await refreshStatus($,ctx);
    assert.equal(bandSnapshot(ctx).detained,1,'not seen yet');assert.equal(await locked(),false,'the gate reads for itself');
    await look();assert.equal(bandSnapshot(ctx).detained,0,`step ${step}: drawn without another event`);assert.equal(await locked(),false);
    // What the gate has kept goes as soon as the band knows better.
    const second=await lock('b');resetDiscipline();assert.equal(await locked(),true);
    await release($,who,[second],{kind:'ui',origin:'ui',id:'press'});assert.equal(await locked(),true,'kept for a few seconds');
    await f.write(3);await refreshStatus($,ctx);await look();assert.equal(await locked(),false);
    const lists=f.count.lists;resetDiscipline();await Promise.all([1,2,3,4,5].map(locked));assert.equal(f.count.lists,lists+1,'calls at once share one reading');
  }
});

test('without a record of its own a session looks at the folders only, and lists them when they changed',async t=>{
  const now=Date.now;let ahead=0;Date.now=()=>now()+ahead;t.after(()=>{Date.now=now;});
  for(const step of [0,1000,2000]){
    const f=await memoryLedger(t,{step}),other=await (await anotherSession(t))('events.js');
    await f.write(1);ahead+=5000;await f.shared();const lists=f.count.lists;
    ahead+=1000;await f.shared();await f.settle();assert.equal(f.count.lists,lists,'unchanged');
    await f.write(2,other);ahead+=1000;assert.equal((await f.shared()).length,1);
    await f.settle();assert.equal((await f.shared()).length,2,`step ${step}`);
  }
});

test('a clock set back leaves no list that lasts until it has caught up',async t=>{
  const now=Date.now;let ahead=0;Date.now=()=>now()+ahead;t.after(()=>{Date.now=now;});
  const f=await memoryLedger(t),other=await (await anotherSession(t))('events.js');
  await f.write(1);await f.shared();ahead=-600000;await f.write(2,other);assert.equal((await f.shared()).length,2);
});

test('what the daily clean-up removed from an earlier month is gone from the shared list at once',async t=>{
  const f=await memoryLedger(t);
  for(let index=0;index<20;index++)await f.file(index,Date.now()-40*24*60*60*1000);
  await f.write(1);assert.equal((await f.shared()).length,21);
  assert.equal((await pruneProject(f.$,f.ctx)).removed,20);await f.write(2);assert.deepEqual(await f.shared(),await f.full());
});

test('nothing of a ledger that is deleted while a record is written is shown afterwards',async t=>{
  let step=0,reached=true,saves=0;
  for(;reached;step++){
    // Written under a context from before there was a mark: only the ledger itself tells.
    const f=await memoryLedger(t),{mark,...who}=f.ctx;assert.ok(mark);
    await f.write(1);await f.write(2);assert.equal((await f.shared()).length,2);reached=false;
    f.disk.interrupt(step,async()=>{reached=true;await f.$.process.run(['/bin/rm','-rf',`${f.ctx.dataRoot}/events/${f.ctx.projectId}`]);});
    const saved=await f.write(3,events,who).catch(()=>null);f.disk.state.pending=null;
    if(saved){assert.deepEqual(await f.shared(),await f.full(),`deleted before call ${step}`);saves++;}
  }
  assert.ok(saves>5,`${saves} of ${step} points tried saved the record`);
});

test('the shared lists of three sessions equal a full read once each has looked again',async t=>{
  const now=Date.now;t.after(()=>{Date.now=now;});
  const others=[await (await anotherSession(t))('events.js'),await (await anotherSession(t))('events.js')],sessions=[events,...others];
  const intact=value=>value===null || typeof value!=='object' || Object.isFrozen(value) && Object.values(value).every(intact);
  let joined=0,checked=0,shownAtOnce=0;
  for(let seed=1;seed<=90;seed++){
    let state=seed,ahead=0,next=0,late=false,back=false;Date.now=()=>now()+ahead;
    const chance=()=>(state=Math.imul(state^state>>>15,2246822519)+0x9e3779b9>>>0)/2**32,f=await memoryLedger(t,{step:[0,1,1000][seed%3]});
    for(const other of others)other.forgetCaches();
    const contexts=sessions.map((_,index)=>({...f.ctx,sessionId:'s'+index}));
    const write=index=>f.write(next++,sessions[index],contexts[index]),shared=async index=>(await sessions[index].readProjectShared(f.$,contexts[index])).events;
    const records=()=>[...f.disk.files.keys()].filter(path=>path.includes('/events/') && path.endsWith('.json')),any=()=>records()[Math.floor(chance()*records().length)];
    for(let step=0;step<30;step++){
      const what=chance(),who=Math.floor(chance()*3);
      if(what<0.35){
        const before=f.count.lists,shows=sessions[who]===events && await shared(0);await write(who);
        if(shows && f.count.lists===before)joined++;
        assert.ok((await shared(who)).some(event=>event.data.toolCallId==='w'+(next-1)),`seed ${seed}, step ${step}: its own record at once`);shownAtOnce++;
      }else if(what<0.6){
        // Several at once, and readers in between.
        const work=[who,who,Math.floor(chance()*3),Math.floor(chance()*3)].map(async index=>{await write(index);await shared(index);});
        for(let turn=chance()*40;turn>0;turn--)await Promise.resolve();
        if(chance()<0.5 && any())work.push(f.$.process.run(['/bin/rm','-f',any()]));await Promise.all(work);
      }else if(what<0.7){if(any())await f.$.process.run(['/bin/rm','-f',any()]);}
      // Changed in place: seen when the ledger is listed again.
      else if(what<0.75){if(any()){f.disk.put(any(),'{broken');late=true;}}
      else if(what<0.8){
        await f.$.process.run(['/bin/rm','-rf',`${f.ctx.dataRoot}/events/${f.ctx.projectId}`]);
        await assert.rejects(write(who),{code:'ARBITER_STORE_DELETED'});
        const {mark}=await openStore(f.$,{...f.ctx,mark:undefined});for(const context of contexts)context.mark=mark;f.ctx.mark=mark;
        await write(who);assert.equal((await shared(who)).length,1,`seed ${seed}: nothing deleted comes back`);
      }
      else if(what<0.9)ahead+=[900,2500,5000,31000][Math.floor(chance()*4)];
      else if(what<0.95){ahead-=Math.floor(chance()*20000);back=true;}
      else ahead+=31*24*60*60*1000;
      if(what>=0.8){for(const index of [0,1,2])if(late)sessions[index].invalidateProjectScan(contexts[index]);late=false;}
      if(late || chance()<0.4)continue;
      // The person looks, a moment passes, and what is drawn then is right.
      // After a clock set back a folder can have the time it had before: then the list goes by its age.
      for(const pause of back?[1000,5000]:[1000]){
        ahead+=pause;for(const index of [0,1,2])await shared(index);
        for(const index of [0,1,2])await f.settle(sessions[index],contexts[index]);
      }
      back=false;
      for(const index of [0,1,2]){
        const [shown,full]=[await shared(index),(await sessions[index].readProject(f.$,contexts[index])).events];
        assert.deepEqual(shown,full,`seed ${seed}, step ${step}, session ${index}`);assert.ok(shown.every(intact));checked++;
      }
    }
  }
  assert.ok(joined>150 && checked>3000 && shownAtOnce>500,`${joined} joined, ${checked} checked, ${shownAtOnce} at once`);
});

test('on real files the lists of three sessions equal a full read, whatever steps folder times come in',async t=>{
  const sessions=[events,await (await anotherSession(t))('events.js'),await (await anotherSession(t))('events.js')],now=Date.now;t.after(()=>{Date.now=now;});
  let checked=0;
  await Promise.all([1,2,3,4,5,6].map(async seed=>{
    const f=await fixture(t),step=[0,1,1000][seed%3],{stat,list}=f.$.fs,cut=info=>step?{...info,mtimeMs:Math.floor(info.mtimeMs/step)*step,ctimeMs:Math.floor(info.ctimeMs/step)*step}:info;
    let state=seed,next=0;const chance=()=>(state=Math.imul(state^state>>>15,2246822519)+0x9e3779b9>>>0)/2**32;
    f.$.fs.stat=async path=>cut(await stat(path));f.$.fs.list=async path=>(await list(path)).map(cut);
    // The pause is not waited for; what follows it is the same.
    f.$.clock={sleep:ms=>new Promise(resolve=>setTimeout(resolve,ms/200))};
    // A project folder of its own is a ledger of its own.
    f.ctx.projectId=await digest('project'+seed);
    const store=await openStore(f.$,f.ctx),contexts=sessions.map((_,index)=>({...store,sessionId:'s'+index}));
    const write=index=>sessions[index].emit(f.$,contexts[index],null,'tool.request','r'+next,{toolCallId:'r'+next++}),shared=async index=>(await sessions[index].readProjectShared(f.$,contexts[index])).events;
    const base=`${store.dataRoot}/events/${store.projectId}`,remove=async()=>{const months=(await fs.readdir(base)).filter(name=>/^\d{4}-\d{2}$/.test(name)),month=months[Math.floor(chance()*months.length)];
      const names=month?(await fs.readdir(join(base,month))).filter(name=>/^[a-f0-9]{64}\.json$/.test(name)):[];if(names.length)await fs.rm(join(base,month,names[Math.floor(chance()*names.length)]),{force:true});};
    // As another session leaves it in the folder of an earlier month.
    const earlier=async()=>{const occurredAt=now()-40*24*60*60*1000;await publish(f.$,`${base}/${new Date(occurredAt).toISOString().slice(0,7)}`,{schemaVersion:1,id:await digest('old'+seed+next++),projectId:store.projectId,sessionId:'old',agentId:null,kind:'turn.complete',occurredAt,data:{}});};
    for(let turn=0;turn<16;turn++){
      const work=Array.from({length:1+Math.floor(chance()*5)},async()=>{
        const what=chance(),who=Math.floor(chance()*3);await new Promise(resolve=>setTimeout(resolve,chance()*12));
        if(what<0.65){await write(who);await shared(who);}else if(what<0.8)await remove();else if(what<0.95)await earlier();
        else await pruneProject(f.$,contexts[0]);
      });
      await Promise.all(work);
      // Each session writes and is looked at once more, and what follows from that is awaited.
      for(const index of [0,1,2])await write(index);
      for(const index of [0,1,2])await shared(index);
      for(const index of [0,1,2])while(await sessions[index].projectRound(contexts[index])!==null);
      for(const index of [0,1,2]){assert.deepEqual(await shared(index),(await sessions[index].readProject(f.$,contexts[index])).events,`seed ${seed}, turn ${turn}, session ${index}`);checked++;}
    }
  }));
  assert.equal(checked,288);
});
