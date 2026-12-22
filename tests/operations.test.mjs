import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import {world} from './fixtures.mjs';
import {observationContext} from '../plugins/agent-arbiter/hooks/context.js';
import {enforceTool} from '../plugins/agent-arbiter/hooks/gate.js';
import {enforceSpawn} from '../plugins/agent-arbiter/hooks/spawn.js';
import {loadProjectSettings,saveProjectSettings} from '../plugins/agent-arbiter/hooks/project-rules.js';
import {emit,readProject} from '../plugins/agent-arbiter/hooks/events.js';
import {refreshStatus} from '../plugins/agent-arbiter/hooks/status.js';
import {setLanguage} from '../plugins/agent-arbiter/hooks/i18n.js';
import {mainCitizen} from '../plugins/agent-arbiter/hooks/citizens.js';
import {allProjectScoreRows} from '../plugins/agent-arbiter/hooks/scoring.js';
import * as discipline from '../plugins/agent-arbiter/hooks/discipline.js';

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
 assert.equal(await refreshStatus(w.$,ctx),'Arbiter: 1 detained · 0 to review');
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
 assert.match((await w.command('lessons')).text,new RegExp(`Experiment: runs taught ${taught} \\(violations [01], rate 0\\.0\\d\\) · runs held out ${held} \\(violations [01], rate`));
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
 assert.match(text,/^Agent Arbiter citizens across 2 project\(s\)/);
 assert.match(text,/developer@claude-sonnet-5-5 · role dev · trust 70 · runs 2 \(clean 1\) · fines 0 · detentions 1 · DETAINED/);
 assert.match(text,/tester@claude-sonnet-5-5 · role test-run · trust 100 · runs 1 \(clean 1\)/);
});

test('command replies follow the chosen language',async t=>{
 const {w}=await fresh(t);t.after(()=>setLanguage('en'));
 setLanguage('vi');
 assert.match((await w.command('docket')).text,/^Project này chưa có vi phạm nào\.$/);
 assert.match((await w.command('release all','sdk')).text,/^Cần người dùng gõ trực tiếp/);
 assert.match((await w.command('citizens')).text,/^Project này chưa có lần chạy agent nào\.$/);
 assert.match((await w.command('judge')).text,/^Thẩm phán: bật · model haiku/);
 setLanguage('en');
 assert.match((await w.command('docket')).text,/^No violations recorded/);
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
