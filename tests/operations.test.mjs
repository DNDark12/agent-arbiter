import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import {world} from './fixtures.mjs';
import {observationContext} from '../plugins/agent-arbiter/hooks/context.js';
import {enforceTool} from '../plugins/agent-arbiter/hooks/gate.js';
import {enforceSpawn} from '../plugins/agent-arbiter/hooks/spawn.js';
import {loadProjectSettings,saveProjectSettings,updateProjectSettings} from '../plugins/agent-arbiter/hooks/project-rules.js';
import {emit,readProject} from '../plugins/agent-arbiter/hooks/events.js';
import {refreshStatus} from '../plugins/agent-arbiter/hooks/status.js';
import {setLanguage} from '../plugins/agent-arbiter/hooks/i18n.js';
import {mainCitizen} from '../plugins/agent-arbiter/hooks/citizens.js';
import {currentEnforcement,setMasterEnabled} from '../plugins/agent-arbiter/hooks/controls.js';
import {allProjectScoreRows} from '../plugins/agent-arbiter/hooks/scoring.js';
import {register} from '../plugins/agent-arbiter/hooks/register.js';
import {backgroundCommands,startBackgroundCommand} from '../plugins/agent-arbiter/hooks/notes.js';
import * as discipline from '../plugins/agent-arbiter/hooks/discipline.js';
import {anotherSession} from './memory-host.mjs';

const identity=(name='developer',model='claude-sonnet-5-5')=>({id:'c'.repeat(64),name,source:'userSettings',provider:null,
 definitionHash:'d'.repeat(64),resolvedModel:model,engineVersion:'2.1.325'});
async function fresh(t,rules=[{id:'user:secret',action:'file.write',target:'secrets/**',effect:'jail'}]){
 discipline.resetDiscipline();
 const w=await world(t);w.$.plugin.root=w.root+'/extension';w.$.session.id=async()=>w.root;await w.command('mode enforce');
 const ctx=await observationContext(w.$);
 await saveProjectSettings(w.$,ctx,{...await loadProjectSettings(w.$,ctx),rules});
 w.status=[];w.$.ui.status=text=>{w.status.push(text);};w.$.ui.ask=async()=> 'Deny';
 return {w,ctx};
}

test('the status line shows detained agents and clears when released',async t=>{
 const {w,ctx}=await fresh(t);
 assert.equal(await refreshStatus(w.$,ctx),null);assert.equal(w.status.at(-1),undefined);
 discipline.rememberCitizen(ctx,'dev-1',identity());
 await enforceTool(w.$,ctx,{tool:'Write',file_path:w.root+'/secrets/a',agentId:'dev-1',tool_use_id:'t1'},{},'r');
 assert.equal(await refreshStatus(w.$,ctx),'Arbiter: 1 locked · 0 waiting');
 await w.command('release all');
 assert.equal(w.status.at(-1),undefined);
 await w.command('mode off');
 assert.equal(await refreshStatus(w.$,ctx),null,'nothing shows while the project is off');
 // A broken status call never breaks anything.
 w.$.ui.status=()=>{throw Error('no surface')};assert.equal(await refreshStatus(w.$,ctx),null);
});

test('purge asks first, deletes only this project, or every project with all; only a person can purge',async t=>{
 const {w,ctx}=await fresh(t);
 await enforceTool(w.$,ctx,{tool:'Write',file_path:w.root+'/secrets/a',tool_use_id:'t1'},{},'r');
 const other=w.root+'/other';await fs.mkdir(other);w.$.session.root=async()=>other;
 const otherCtx=await observationContext(w.$);await saveProjectSettings(w.$,otherCtx,{mode:'observe'});
 w.$.session.root=async()=>w.root;
 const exists=p=>fs.access(p).then(()=>true,()=>false);
 assert.match((await w.command('purge','sdk')).text,/Human composer/);
 w.$.ui.ask=async()=> 'Cancel';
 assert.match((await w.command('purge')).text,/Nothing was deleted/);
 assert.ok(await exists(`${ctx.archiveRoot}/events/${ctx.projectId}`));
 let asked;w.$.ui.ask=async(question,options)=>{asked=question;return options[1];};
 await updateProjectSettings(w.$,ctx,latest=>({...latest,autoReviews:false}));assert.ok(await exists(`${ctx.archiveRoot}/projects/${ctx.projectId}/auto-reviews.json`));
 await updateProjectSettings(w.$,ctx,latest=>({...latest,autoReviews:true}));
 assert.match((await w.command('purge')).text,/^Deleted Agent Arbiter data for this project\./);
 assert.match(asked,/cannot be undone/);
 assert.equal(await exists(`${ctx.archiveRoot}/events/${ctx.projectId}`),false);
 assert.equal(await exists(`${ctx.archiveRoot}/projects/${ctx.projectId}`),false);
 assert.equal((await loadProjectSettings(w.$,otherCtx)).mode,'observe','another project is untouched');
 assert.equal((await readProject(w.$,ctx)).events.length,0);
 assert.match((await w.command('docket')).text,/No violations recorded/);
 assert.match((await w.command('purge everything')).text,/^Usage:/);
 assert.match((await w.command('purge all')).text,/every project/);
 assert.equal(await exists(`${ctx.configRoot}/plugins/data/agent-arbiter`),false);
});

test('purge after the emergency stop keeps the Gate off until explicitly re-enabled',async t=>{
 const {w,ctx}=await fresh(t);
 t.after(()=>w.command('mode observe'));
 assert.match((await w.command('off')).text,/Off/);
 w.$.ui.ask=async(_question,options)=>options[1];
 assert.match((await w.command('purge')).text,/^Deleted/);
 assert.equal((await currentEnforcement(w.$,ctx)).mode,'off');
 await w.command('mode enforce');
 assert.equal((await currentEnforcement(w.$,ctx)).mode,'enforce');
});

test('changing the project mode reports when the global switch keeps Arbiter off',async t=>{
 const {w,ctx}=await fresh(t);
 setMasterEnabled(false);t.after(()=>setMasterEnabled(true));
 assert.match((await w.command('mode enforce')).text,/disabled globally/i);
 assert.equal((await loadProjectSettings(w.$,ctx)).mode,'enforce');
 assert.equal((await currentEnforcement(w.$,ctx)).mode,'off');
});

test('an already open session reads the global switch before applying the Gate',async t=>{
 const {w}=await fresh(t),hooks=new Map();
 t.after(()=>setMasterEnabled(true));
 let enabled=false;
 w.$.config={list:async()=>[{key:'agent-arbiter.enabled',value:enabled}]};
 register((name,handler)=>{if(typeof handler==='function')hooks.set(name,handler);return {catch(){}};},{enabled:false});
 const call=id=>hooks.get('tool.call')(w.$,{tool:'Write',file_path:w.root+'/secrets/a',tool_use_id:id},async()=>({result:'fixture'}));
 assert.equal((await call('off')).result,'fixture');
 enabled=true;
 assert.ok((await call('on')).deny);
 enabled=false;
 assert.equal((await call('off-again')).result,'fixture');
});

test('the lesson experiment holds lessons back from about one run in five and reports both groups',async t=>{
 const {w,ctx}=await fresh(t,[{id:'user:secret',action:'file.write',target:'secrets/**',effect:'deny'}]);
 discipline.rememberCitizen(ctx,'dev-0',identity());
 await enforceTool(w.$,ctx,{tool:'Write',file_path:w.root+'/secrets/a',agentId:'dev-0',tool_use_id:'t0'},{},'r');
 assert.match((await w.command('lessons experiment on','sdk')).text,/Human composer/);
 assert.match((await w.command('lessons experiment on')).text,/Lesson experiment on/);
 let taught=0,held=0;
 for(let n=0;n<60;n++){
  const policy=await enforceSpawn(w.$,ctx,{subagentType:'developer',prompt:'Build it.',tool_use_id:'spawn-'+n},identity('developer',null));
  if(policy.lessonsHeldOut){held++;assert.equal(policy.input.prompt,'Build it.');}
  else{taught++;assert.match(policy.input.prompt,/Agent Arbiter lessons/);}
  await emit(w.$,ctx,null,'spawn.result','run-'+n,{status:'started',childAgentId:'child-'+n,citizen:identity(),lessonExperiment:policy.lessonExperiment,
   ...(policy.lessonsHeldOut?{lessonsHeldOut:true}:{lessons:policy.lessons})});
 }
 assert.ok(held>=5 && held<=20,`held ${held} of 60`);
 discipline.rememberCitizen(ctx,'child-1',identity());
 await enforceTool(w.$,ctx,{tool:'Write',file_path:w.root+'/secrets/b',agentId:'child-1',tool_use_id:'t1'},{},'r');
 assert.match((await w.command('lessons')).text,new RegExp(`Experiment: runs with lessons ${taught} \\(violations [01], rate 0\\.0\\d\\) · runs without lessons ${held} \\(violations [01], rate`));
 await w.command('lessons experiment off');
 assert.equal((await enforceSpawn(w.$,ctx,{subagentType:'developer',prompt:'Build it.',tool_use_id:'spawn-0'},identity('developer',null))).lessonsHeldOut,undefined);
});

test('citizens all merges scores per agent type and model across projects',async t=>{
 const {w,ctx}=await fresh(t);
 await emit(w.$,ctx,null,'spawn.result','a1',{status:'started',childAgentId:'a1',citizen:identity()});
 const other=w.root+'/other';await fs.mkdir(other);w.$.session.root=async()=>other;w.$.session.id=async()=>'s2';
 const otherCtx=await observationContext(w.$);
 await saveProjectSettings(w.$,otherCtx,{rules:[{id:'user:secret',action:'file.write',target:'secrets/**',effect:'jail'}]});
 await emit(w.$,otherCtx,null,'spawn.result','b1',{status:'started',childAgentId:'b1',citizen:identity()});
 await emit(w.$,otherCtx,null,'spawn.result','b2',{status:'started',childAgentId:'b2',citizen:identity('tester')});
 discipline.rememberCitizen(otherCtx,'b1',identity());
 await enforceTool(w.$,otherCtx,{tool:'Write',file_path:other+'/secrets/x',agentId:'b1',tool_use_id:'tb'},{},'r');
 const text=(await w.command('citizens all')).text;
 assert.match(text,/^Agent Arbiter scores across 2 project\(s\)/);
 assert.match(text,/developer@claude-sonnet-5-5 · role dev · trust 70 · runs 2 \(1 clean\) · penalized 0× · locked 1× · LOCKED/);
 assert.match(text,/tester@claude-sonnet-5-5 · role test-run · trust 100 · runs 1 \(1 clean\)/);
});

test('command replies follow the chosen language',async t=>{
 const {w}=await fresh(t);t.after(()=>setLanguage('en'));
 setLanguage('vi');
 assert.match((await w.command('docket')).text,/^Project này chưa có vi phạm nào\.$/);
 assert.match((await w.command('release all','sdk')).text,/^Cần người dùng gõ trực tiếp/);
 assert.match((await w.command('citizens')).text,/^Project này chưa ghi nhận lượt chạy agent nào\.$/);
 assert.match((await w.command('judge')).text,/^Chấm điểm lượt chạy: bật · model haiku/);
 setLanguage('en');
 assert.match((await w.command('docket')).text,/^No violations recorded/);
});

test('a mode command says which mode this project is in now, and quarantine says what it set aside',async t=>{
 const {w,ctx}=await fresh(t);t.after(()=>setLanguage('en'));
 const modes={'mode observe':['observe','Mode for this project: Observe.','Chế độ của Project: Chỉ ghi nhận.'],
  'mode enforce':['enforce','Mode for this project: Enforce.','Chế độ của Project: Đang bảo vệ.'],
  off:['off','Mode for this project: Off.','Chế độ của Project: Tắt.'],'mode off':['off','Mode for this project: Off.','Chế độ của Project: Tắt.']};
 for(const [args,[mode,...answers]] of Object.entries(modes))for(const [index,language] of ['en','vi'].entries()){
  setLanguage(language);
  assert.equal((await w.command(args)).text,answers[index]);
  assert.equal((await loadProjectSettings(w.$,ctx)).mode,mode);
 }
 setLanguage('en');
 assert.equal((await w.command('quarantine')).text,'Isolated 0 corrupt record(s); 0 unresolved conflict(s).');
 const month=`${ctx.dataRoot}/events/${ctx.projectId}/2026-12`;await fs.mkdir(month,{recursive:true});
 await fs.writeFile(`${month}/${'c'.repeat(64)}.json`,'damaged');
 const [said,folder,...rest]=(await w.command('quarantine')).text.split('\n');
 assert.equal(said,'Isolated 1 corrupt record(s); 0 unresolved conflict(s).');
 assert.deepEqual([(await fs.readdir(folder)).some(name=>name.startsWith('c'.repeat(64))),rest],[true,[]]);
});

test('all-project main scores total usage and keep role and difficulty groups distinct',async t=>{
 const {w,ctx}=await fresh(t);
 const model='claude-sonnet-5-5';
 async function record(project,turnId,role,difficulty,score){
  await emit(w.$,project,null,'turn.complete',turnId,{turnId,model,durationMs:100,usage:{input_tokens:15,output_tokens:10}});
  await emit(w.$,project,null,'judge.review',turnId,{
   turnId,citizen:mainCitizen(model),role,difficulty,scores:{completeness:score},findings:[],
  });
 }
 await record(ctx,'turn-1','dev','easy',4);
 await record(ctx,'turn-2','review','hard',3);
 const other=w.root+'/other-main';
 await fs.mkdir(other);
 w.$.session.root=async()=>other;
 w.$.session.id=async()=>'session-2';
 const otherCtx=await observationContext(w.$);
 await record(otherCtx,'turn-1','dev','easy',2);
 await record(otherCtx,'turn-2','dev','hard',5);
 await emit(w.$,otherCtx,null,'spawn.result','same-name',{
  status:'started',childAgentId:'other-agent',citizen:identity('main-agent',model),
 });
 const total=await allProjectScoreRows(w.$,otherCtx);
 assert.equal(total.projects,2);
 const main=total.rows.find(row=>row.kind==='main');
 assert.equal(main.runs,4);
 assert.equal(main.inputTokens,60);
 assert.equal(main.outputTokens,40);
 assert.equal(main.durationMs,400);
 assert.deepEqual(main.qualityGroups.map(({role,difficulty,reviews,quality})=>[role,difficulty,reviews,quality]),[
  ['dev','easy',2,60],['dev','hard',1,100],['review','hard',1,60],
 ]);
 assert.equal(total.rows.find(row=>row.kind==='subagent').runs,1);
});

test('lesson experiment rates exclude taught runs recorded outside the experiment', async()=>{
 const {experimentResults}=await import('../plugins/agent-arbiter/hooks/lessons.js');
 const spawn=(id,data)=>({projectId:'p',sessionId:'s',kind:'spawn.result',data:{status:'started',childAgentId:id,...data}});
 const events=[spawn('before',{lessons:['fixture']}),spawn('in',{lessonExperiment:true,lessons:['fixture']}),
   spawn('control',{lessonExperiment:true,lessonsHeldOut:true}),spawn('after',{lessons:['fixture']})];
 const reported=experimentResults(events,'p',{violations:[{sessionId:'s',agentId:'before',status:'active'}]});
 assert.deepEqual([reported.taught,reported.held,reported.taughtViolations],[1,1,0]);
});

test('purge in Observe also deletes what this project kept in the hardened store, and only that',async t=>{
 const {w,ctx}=await fresh(t),root=ctx.configRoot+'/plugins/data/agent-arbiter',other='b'.repeat(64),exists=p=>fs.access(p).then(()=>true,()=>false);
 assert.equal(ctx.dataRoot,ctx.archiveRoot);
 const stores=[root+'/v1',root+'/v2/'+'1'.repeat(64),root+'/v2/'+'2'.repeat(64)],kept=[root+'/security/key-1.hex'];
 for(const store of stores)for(const kind of ['events','quarantine','reservations'])for(const id of [ctx.projectId,other]){
  await fs.mkdir(`${store}/${kind}/${id}/2026-12`,{recursive:true});await fs.writeFile(`${store}/${kind}/${id}/2026-12/x.json`,'{}');if(id===other)kept.push(`${store}/${kind}/${id}/2026-12/x.json`);
 }
 await fs.mkdir(root+'/security',{recursive:true});await fs.writeFile(kept[0],'k');
 let asked;w.$.ui.ask=async(question,options)=>{asked=question;return options[1];};
 assert.match((await w.command('purge')).text,/^Deleted/);assert.match(asked,/hardened/);
 for(const store of stores)for(const kind of ['events','quarantine','reservations'])assert.equal(await exists(`${store}/${kind}/${ctx.projectId}`),false,store.slice(root.length)+' '+kind);
 for(const path of kept)assert.ok(await exists(path),path);
});

test('purge deletes nothing when the hardened store cannot be listed',async t=>{
 const {w,ctx}=await fresh(t);await emit(w.$,ctx,null,'session.start','one',{});await fs.mkdir(ctx.configRoot+'/plugins/data/agent-arbiter/v2',{recursive:true});
 const list=w.$.fs.list;w.$.fs.list=async path=>{if(path.endsWith('/v2'))throw Error('EIO');return list(path);};w.$.ui.ask=async(_question,options)=>options[1];
 assert.doesNotMatch((await w.command('purge')).text,/^Deleted/);w.$.fs.list=list;assert.equal((await readProject(w.$,ctx)).events.length,1);
});

test('purge never deletes through a link, wherever one stands in for a folder of Arbiter',async t=>{
 const anchor='1'.repeat(64),exists=p=>fs.access(p).then(()=>true,()=>false);
 const places=(id,all)=>[...(all?['v1/library','v1/events/'+'2'.repeat(64)+'/2026-11']:[]),'v1/events/'+id+'/2026-12','v2/'+anchor+'/quarantine/'+id+'/2026-12','','v1','v1/events','v1/quarantine','v1/reservations','v1/projects','v1/events/'+id,'v1/projects/'+id,'v2','v2/'+anchor,'v2/'+anchor+'/events','v2/'+anchor+'/quarantine','v2/'+anchor+'/quarantine/'+id];
 for(const all of [false,true])for(const [index,place] of places('x',all).entries()){
  const {w,ctx}=await fresh(t),root=ctx.configRoot+'/plugins/data/agent-arbiter',id=ctx.projectId;await emit(w.$,ctx,null,'session.start','one',{});
  for(const store of ['v1','v2/'+anchor])for(const kind of ['events','quarantine','reservations']){await fs.mkdir(`${root}/${store}/${kind}/${id}/2026-12`,{recursive:true});await fs.writeFile(`${root}/${store}/${kind}/${id}/2026-12/x.json`,'{}');}
  for(const more of ['v1/library','v1/events/'+'2'.repeat(64)+'/2026-11']){await fs.mkdir(`${root}/${more}`,{recursive:true});await fs.writeFile(`${root}/${more}/x.json`,'[]');}
  // The folder and what it holds now lie elsewhere, with a file beside them that Arbiter never made.
  const path=[root,places(id,all)[index]].filter(Boolean).join('/'),outside=w.root+'/outside';await fs.rename(path,outside);await fs.symlink(outside,path);
  await fs.writeFile(outside+'/mine.txt','keep');const before=(await fs.readdir(outside,{recursive:true})).sort();
  w.$.ui.ask=async(_question,options)=>options[1];
  const said=(await w.command(all?'purge all':'purge')).text;
  assert.doesNotMatch(said,/^Deleted/,place);assert.ok(said.includes(path),said);
  assert.deepEqual((await fs.readdir(outside,{recursive:true})).sort(),before,`${place}: nothing behind the link changes`);
  assert.ok(await exists(`${root}/v1/events/${id}`),`${place}: nothing else is deleted either`);
 }
});

test('a folder that becomes a link while the deletion runs is not followed',async t=>{
 const {w,ctx}=await fresh(t),root=ctx.configRoot+'/plugins/data/agent-arbiter';await emit(w.$,ctx,null,'session.start','one',{});
 const outside=w.root+'/outside';await fs.mkdir(`${outside}/${ctx.projectId}`,{recursive:true});await fs.writeFile(`${outside}/${ctx.projectId}/mine.txt`,'keep');
 const run=w.$.process.run;let swapped=false;w.$.ui.ask=async(_question,options)=>options[1];
 w.$.process.run=async(args,options)=>{if(!swapped && args.some(arg=>String(arg).endsWith('/events')||String(arg).includes('/events/'))){swapped=true;await fs.rename(root+'/v1/events',root+'/v1/moved');await fs.symlink(outside,root+'/v1/events');}return run(args,options);};
 assert.doesNotMatch((await w.command('purge')).text,/^Deleted/);assert.ok(swapped);
 assert.equal(await fs.readFile(`${outside}/${ctx.projectId}/mine.txt`,'utf8'),'keep');
});

test('data kept behind a link the person made above the Arbiter folder is still deleted',async t=>{
 const {w,ctx}=await fresh(t);await emit(w.$,ctx,null,'session.start','one',{});
 await fs.rename(ctx.configRoot+'/plugins',w.root+'/elsewhere');await fs.symlink(w.root+'/elsewhere',ctx.configRoot+'/plugins');w.$.ui.ask=async(_question,options)=>options[1];
 assert.match((await w.command('purge')).text,/^Deleted/);assert.deepEqual(await fs.readdir(w.root+'/elsewhere/data/agent-arbiter/v1/events').catch(()=>[]),[]);
});

test('/arbiter off holds for this project only once it is saved',async t=>{
 const {w,ctx}=await fresh(t);
 t.after(()=>w.command('mode observe'));
 const other={...ctx,projectId:'a'.repeat(64)};await saveProjectSettings(w.$,other,{mode:'enforce'});
 for(const command of ['off','mode off']){
  await w.command('mode enforce');await w.command(command);
  assert.equal((await currentEnforcement(w.$,ctx)).mode,'off');
  assert.equal((await currentEnforcement(w.$,other)).mode,'enforce');
  // Another session turns this project on again: only the file tells.
  await saveProjectSettings(w.$,ctx,{mode:'enforce'});
  assert.equal((await currentEnforcement(w.$,ctx)).mode,'enforce');
 }
});

test('a purge in a project that is off leaves only that project off, until its mode is saved again',async t=>{
 for(const [command,purge] of [['mode off','purge'],['off','purge'],['off','purge all']]){
  const {w,ctx}=await fresh(t),other={...ctx,projectId:'c'.repeat(64)},mode=async at=>(await currentEnforcement(w.$,at)).mode;
  await w.command('mode enforce');await w.command(command);
  w.$.ui.ask=async(_question,options)=>options[1];
  assert.match((await w.command(purge)).text,/^Deleted/);
  await saveProjectSettings(w.$,other,{mode:'enforce'});
  assert.equal(await mode(ctx),'off');assert.equal(await mode(other),'enforce');
  // Another setting keeps it off; a mode another session saved counts, and then nothing is remembered.
  await updateProjectSettings(w.$,ctx,latest=>({...latest,judge:false}));
  assert.equal(await mode(ctx),'off');
  await saveProjectSettings(w.$,ctx,{mode:'enforce'});
  assert.equal(await mode(ctx),'enforce');
  assert.match((await w.command('purge')).text,/^Deleted/);
  assert.equal(await mode(ctx),'enforce');
 }
});

test('projects that were off are off in later sessions too after a purge, and nothing else of them is left',async t=>{
 for(const [purge,said] of [['purge',/stays off here/],['purge all',/stays off in projects where it was off \(2\)[^]*stays off in 3 project/]]){
  const {w,ctx}=await fresh(t),all=purge==='purge all',projects=ctx.archiveRoot+'/projects/';
  const at=letter=>({...ctx,projectId:letter.repeat(64)}),second=at('c'),third=at('d');
  await emit(w.$,ctx,null,'turn.complete','r',{turnId:'r'});await emit(w.$,second,null,'turn.complete','r',{turnId:'r'});
  for(const other of [second,third])await saveProjectSettings(w.$,other,{mode:other===second?'off':'observe',judge:false});
  await updateProjectSettings(w.$,ctx,latest=>({...latest,mode:'off',judge:false,autoReviews:false}));
  w.$.ui.ask=async(_question,options)=>options[1];
  assert.match((await w.command(purge)).text,said);
  const {loadProjectSettings:loadLater}=await (await anotherSession(t))('project-rules.js');
  const later=async other=>{const {mode,judge}=await loadLater(w.$,other);return mode+' '+judge;};
  assert.deepEqual([await later(ctx),await later(second),await later(third)],['off false','off false',(all?'enforce':'observe')+' false']);
  assert.equal((await loadLater(w.$,ctx)).autoReviews,false);
  assert.equal((await loadProjectSettings(w.$,second)).mode,'off');
  assert.equal(await fs.readFile(projects+ctx.projectId+'/preferences.json','utf8'),'{"mode":"off","judge":false,"autoReviews":false}\n');
  assert.deepEqual(await fs.readdir(projects+ctx.projectId),['preferences.json']);
  if(all){
   assert.deepEqual((await fs.readdir(projects)).sort(),[ctx,second,third].map(at=>at.projectId).sort());assert.deepEqual(await fs.readdir(ctx.archiveRoot),['projects']);
   assert.deepEqual(await fs.readdir(projects+second.projectId),['preferences.json']);
  }else assert.equal((await loadProjectSettings(w.$,second)).judge,false,'another project keeps its settings');
  // Turned on again, a purge leaves nothing.
  for(const other of [ctx,second,third])await saveProjectSettings(w.$,other,{mode:'enforce',judge:true,autoReviews:true});
  assert.doesNotMatch((await w.command('purge all')).text,/stays off/);
  await assert.rejects(fs.access(ctx.archiveRoot));
 }
});

test('a purge that fails halfway leaves every project that was off as it was',async t=>{
 const {w,ctx}=await fresh(t),second={...ctx,projectId:'c'.repeat(64)};
 for(const other of [ctx,second])await saveProjectSettings(w.$,other,{mode:'off'});
 w.$.ui.ask=async(_question,options)=>options[1];
 const run=w.$.process.run;
 for(let stop=1,done=false;!done;stop+=1){
  let removals=0;
  w.$.process.run=async(argv,...rest)=>argv[3]==='sh' && ++removals===stop?{exitCode:1,stdout:'',stderr:''}:run(argv,...rest);
  done=/^Deleted/.test((await w.command('purge all')).text);w.$.process.run=run;
  const {loadProjectSettings:loadLater}=await (await anotherSession(t))('project-rules.js');
  for(const other of [ctx,second])for(const load of [loadProjectSettings,loadLater])assert.equal((await load(w.$,other)).mode,'off','removal '+stop);
  assert.ok(stop<30);
 }
});

test('off holds in this session when a purge fails after the settings are gone',async t=>{
 const {w,ctx}=await fresh(t);await saveProjectSettings(w.$,ctx,{mode:'off'});await emit(w.$,ctx,null,'session.start','one',{});
 w.$.ui.ask=async(_question,options)=>options[1];
 const run=w.$.process.run,saved=`${ctx.archiveRoot}/projects/${ctx.projectId}/preferences.json`;let lost=false;
 w.$.process.run=async(argv,...rest)=>{
  // Something else takes the file away, and the disk takes no new one.
  if(argv[0]==='/bin/mv' && argv.at(-1)===saved){lost=true;await fs.rm(saved);return {exitCode:1,stdout:'',stderr:''};}
  return run(argv,...rest);
 };
 assert.doesNotMatch((await w.command('purge')).text,/^Deleted/);w.$.process.run=run;
 assert.ok(lost);await assert.rejects(fs.access(saved));
 assert.equal((await loadProjectSettings(w.$,ctx)).mode,'off');
});

test('clearing away empty folders after a purge does not go through a link',async t=>{
 const {w,ctx}=await fresh(t),root=ctx.configRoot+'/plugins/data/agent-arbiter',outside=w.root+'/outside';await emit(w.$,ctx,null,'session.start','one',{});
 await fs.mkdir(outside+'/events',{recursive:true});await fs.mkdir(outside+'/projects',{recursive:true});
 w.$.ui.ask=async(_question,options)=>options[1];
 const run=w.$.process.run;let swapped=false;
 w.$.process.run=async(argv,...rest)=>{
  if(argv[3]==='prune'){swapped=true;await fs.rm(root+'/v1',{recursive:true,force:true});await fs.symlink(outside,root+'/v1');}
  return run(argv,...rest);
 };
 assert.match((await w.command('purge all')).text,/^Deleted/);assert.ok(swapped);
 assert.deepEqual((await fs.readdir(outside)).sort(),['events','projects']);
});

test('off is remembered from a purge only until the project speaks for itself',async t=>{
 const {w,ctx}=await fresh(t),second={...ctx,projectId:'c'.repeat(64)};await saveProjectSettings(w.$,second,{mode:'off'});
 w.$.ui.ask=async(_question,options)=>options[1];
 assert.match((await w.command('purge all')).text,/stays off/);
 // Another session turns it on there and deletes its data: this one has no say in it any more.
 const later=await anotherSession(t),{saveProjectSettings:saveLater,loadProjectSettings:loadLater}=await later('project-rules.js'),{purgeData:purgeLater}=await later('panel-actions.js');
 await saveLater(w.$,second,{mode:'enforce'});assert.ok((await purgeLater(w.$,second)).deleted);
 assert.doesNotMatch((await w.command('purge all')).text,/stays off/);
 assert.equal((await loadLater(w.$,second)).mode,'enforce');assert.equal((await loadProjectSettings(w.$,second)).mode,'enforce');
});

test('a purge that stops after the history is gone says so, in the language of the person',async t=>{
 const {w,ctx}=await fresh(t);t.after(()=>setLanguage('en'));await emit(w.$,ctx,null,'turn.complete','r',{turnId:'r'});await saveProjectSettings(w.$,ctx,{mode:'off'});
 w.$.ui.ask=async(_question,options)=>options[1];const run=w.$.process.run;
 w.$.process.run=async(argv,...rest)=>argv[0]==='/bin/mv' && argv.at(-1).endsWith('/preferences.json')?{exitCode:1,stdout:'',stderr:''}:run(argv,...rest);
 setLanguage('vi');const {text}=await w.command('purge');w.$.process.run=run;
 assert.match(text,/dừng giữa chừng/);assert.doesNotMatch(text,/Could not/);await assert.rejects(fs.access(`${ctx.archiveRoot}/events/${ctx.projectId}`));
});

test('a purge deletes nothing while it cannot read whether a project is off',async t=>{
 const {w,ctx}=await fresh(t),second={...ctx,projectId:'c'.repeat(64)},path=at=>`${ctx.archiveRoot}/projects/${at.projectId}/preferences.json`;
 await emit(w.$,ctx,null,'turn.complete','r',{turnId:'r'});
 for(const other of [ctx,second])await saveProjectSettings(w.$,other,{mode:'off'});
 w.$.ui.ask=async(_question,options)=>options[1];
 const {read,exists}=w.$.fs,failing=async(call,at,command)=>{
  w.$.fs[call]=async(file,...rest)=>{if(file===path(at))throw Object.assign(new Error('EIO: i/o error'),{code:'EIO'});return (call==='read'?read:exists)(file,...rest);};
  try{return (await w.command(command)).text;}finally{Object.assign(w.$.fs,{read,exists});}
 };
 for(const call of ['read','exists'])for(const [at,command] of [[second,'purge all'],[ctx,'purge all'],[ctx,'purge']]){
  const text=await failing(call,at,command);
  assert.ok(text.includes(path(at)) && /could not be read/.test(text) && !/^Deleted/.test(text),text);
  const {loadProjectSettings:loadLater}=await (await anotherSession(t))('project-rules.js');
  for(const other of [ctx,second])assert.equal((await loadLater(w.$,other)).mode,'off',`${call} ${command}`);
  assert.equal((await readProject(w.$,ctx)).events.length,1);
 }
 // A project that is deleted along with nothing else does not wait for another one.
 assert.match(await failing('read',second,'purge'),/^Deleted/);
 // Damaged for good, a file does not stand in the way: the Gate went by the defaults there too.
 await fs.writeFile(path(second),'not JSON');
 assert.match((await w.command('purge all')).text,/^Deleted/);
 assert.equal((await loadProjectSettings(w.$,ctx)).mode,'off');
});

test('a project turned off while a purge of all waits for its locks stays off',async t=>{
 const {w,ctx}=await fresh(t),late={...ctx,projectId:'e'.repeat(64)},run=w.$.process.run;
 w.$.ui.ask=async(_question,options)=>options[1];
 const {saveProjectSettings:saveElsewhere,loadProjectSettings:loadLater}=await (await anotherSession(t))('project-rules.js');
 let waited=false;
 w.$.process.run=async(argv,...rest)=>{if(!waited && argv[0]==='/bin/ln'){waited=true;await saveElsewhere(w.$,late,{mode:'off'});await emit(w.$,late,null,'turn.complete','late',{turnId:'late'});}return run(argv,...rest);};
 const {text}=await w.command('purge all');
 assert.match(text,/^Deleted[^]*\(1\)/);assert.ok(waited);
 // It came before anything was deleted, so it is one of all.
 assert.doesNotMatch(text,/left in place/);assert.equal((await readProject(w.$,late)).events.length,0);
 assert.equal((await loadLater(w.$,late)).mode,'off');assert.equal((await loadLater(w.$,ctx)).mode,'enforce');
});

test('purge all keeps a new project that is turned off after deletion begins',async t=>{
 const {w,ctx}=await fresh(t),late={...ctx,projectId:'e'.repeat(64)};
 const working={...ctx,projectId:'f'.repeat(64),sessionId:'new-project'};
 const elsewhere=await anotherSession(t),settings=await elsewhere('project-rules.js');
 await emit(w.$,ctx,null,'turn.complete','old',{turnId:'old'});
 startBackgroundCommand(w.$,ctx,'old-job');
 w.$.ui.ask=async(_question,options)=>options[1];
 const run=w.$.process.run;
 let saved=false;
 w.$.process.run=async(argv,...rest)=>{
  if(!saved && argv[0]==='/bin/sh' && argv[3]==='sh'){
   saved=true;
   await settings.updateProjectSettings(w.$,late,latest=>({...latest,mode:'off',judge:false}));
   await emit(w.$,late,null,'turn.complete','new',{turnId:'new'});
   await settings.saveProjectSettings(w.$,working,{mode:'observe'});
   startBackgroundCommand(w.$,working,'new-job');
  }
  return run(argv,...rest);
 };
 const answer=await w.command('purge all');
 assert.ok(saved);
 assert.match(answer.text,/^Deleted/);
 assert.equal((await settings.loadProjectSettings(w.$,late)).mode,'off');
 assert.equal((await settings.loadProjectSettings(w.$,late)).judge,false);
 assert.deepEqual((await readProject(w.$,late)).events.map(event=>event.data.turnId),['new']);
 assert.equal((await readProject(w.$,ctx)).events.length,0);
 assert.match(answer.text,/Data left in place for projects that appeared during deletion \(2\)/);
 assert.deepEqual(backgroundCommands(ctx),[]);
 assert.deepEqual(backgroundCommands(working).map(job=>job.id),['new-job']);
});

test('a call that was under way when the person said no is asked about, not punished',async t=>{
 const {w,ctx}=await fresh(t,[{id:'user:ask',action:'file.write',target:'docs/**',effect:'ask'}]);
 const call=(id,arrival)=>enforceTool(w.$,ctx,{tool:'Write',file_path:w.root+'/docs/a',agentId:'dev-1',tool_use_id:id},{},'r'+id,arrival),early=discipline.beginDisciplineCall();
 let asked=0;w.$.ui.ask=async()=>{asked++;return 'Deny';};
 assert.ok((await call('1',discipline.beginDisciplineCall())).deny);assert.ok((await call('2',early)).deny);
 assert.equal(asked,2);assert.equal((await discipline.disciplineState(w.$,ctx,true)).violations.length,0);
 assert.ok((await call('3',discipline.beginDisciplineCall())).deny);
 assert.equal(asked,2);assert.equal((await discipline.disciplineState(w.$,ctx,true)).violations.length,1,'tried again after the answer');
});

test('a purge of every project stops when another session takes over the lock of one of them',async t=>{
 const {w,ctx}=await fresh(t),other={...ctx,projectId:'b'.repeat(64)},folder=ctx.archiveRoot+'/projects/'+other.projectId;
 await saveProjectSettings(w.$,other,{mode:'enforce'});await emit(w.$,ctx,null,'session.start','one',{});
 w.$.ui.ask=async(_question,options)=>options[1];
 const run=w.$.process.run;let taken=false;
 // Right after the first deletion, so that only the look at each lock can tell.
 w.$.process.run=async(argv,...rest)=>{const result=await run(argv,...rest);if(argv[0]==='/bin/sh' && !taken && await fs.access(folder+'/preferences.json.lock').then(()=>true,()=>false)){taken=true;await fs.rm(folder+'/preferences.json.lock',{force:true});await fs.writeFile(folder+'/preferences.json.lock','another-session');}return result;};
 const {text}=await w.command('purge all');w.$.process.run=run;
 assert.ok(taken);assert.doesNotMatch(text,/^Deleted/);assert.equal(await fs.readFile(folder+'/preferences.json.lock','utf8'),'another-session');
});
