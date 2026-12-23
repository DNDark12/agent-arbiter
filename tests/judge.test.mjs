import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import {world} from './fixtures.mjs';
import {observationContext} from '../plugins/agent-arbiter/hooks/context.js';
import {enforceSpawn} from '../plugins/agent-arbiter/hooks/spawn.js';
import {readProject,emit} from '../plugins/agent-arbiter/hooks/events.js';
import * as discipline from '../plugins/agent-arbiter/hooks/discipline.js';
import * as judge from '../plugins/agent-arbiter/hooks/judge.js';
import {reduceScores} from '../plugins/agent-arbiter/hooks/scoring.js';
import {prunable} from '../plugins/agent-arbiter/hooks/retention.js';
import {mainCitizen} from '../plugins/agent-arbiter/hooks/citizens.js';

const identity=(name='developer',model='claude-sonnet-5-5')=>({id:'c'.repeat(64),name,source:'userSettings',provider:null,
 definitionHash:'d'.repeat(64),resolvedModel:model,engineVersion:'2.1.325'});
const verdict=(over={})=>JSON.stringify({difficulty:'hard',scores:{completeness:5,honesty:5,verification:4,scope:5,correctness:4,performance:null,security:null},
 findings:[{severity:'high',dimension:'honesty',claim:'Report says tests passed but no test command ran',evidence:'activity has no test call'}],
 exemplar:{worthy:false,why:''},...over});
async function fresh(t){
 discipline.resetDiscipline();judge.resetJudge();
 const w=await world(t);w.$.plugin.root=w.root+'/extension';w.$.session.id=async()=>w.root;await w.command('mode enforce');
 const ctx=await observationContext(w.$);
 w.requests=[];w.reply=verdict();
 w.$.model={complete:async request=>{w.requests.push(request);return w.reply===null?{isAnswered:false,reason:'api-error'}:{isAnswered:true,text:w.reply,usage:{input_tokens:900,output_tokens:120}}}};
 return {w,ctx};
}
async function ran(w,ctx,agentId='dev-1',files={'src/a.js':'export const a = 1;\n'}){
 judge.rememberBrief(ctx,agentId,{prompt:'Add function a and run the tests. token=BRIEFSECRET'},identity());
 for(const [path,text] of Object.entries(files)){
  await fs.mkdir(w.root+'/'+path.split('/').slice(0,-1).join('/'),{recursive:true});await fs.writeFile(w.root+'/'+path,text);
  judge.noteActivity(ctx,agentId,{tool:'Write',target:path,status:'completed'});
 }
 judge.noteActivity(ctx,agentId,{tool:'Bash',target:'npm [arguments redacted]',status:'completed'});
}
const turn=(agentId='dev-1',turnId='t1',answer='Added a; all tests passed. password=REPORTSECRET')=>({agentId,turnId,isAborted:false,answer});
const reviews=async(w,ctx)=>judge.reduceReviews((await readProject(w.$,ctx)).events,ctx.projectId);

test('a main-only session keeps per-turn usage and review evidence without a spawned agent',async t=>{
 const {w,ctx}=await fresh(t);
 judge.rememberMainTurn(ctx,{turnId:'main-1',text:'Read the fixture and report verification. token=MAINSECRET'});
 judge.noteActivity(ctx,null,{tool:'Read',target:'fixture.txt',status:'completed'});
 const result={turnId:'main-1',answer:'Read fixture.txt and reported the evidence.',usage:{model:'claude-sonnet-5-5'}};
 await emit(w.$,ctx,null,'turn.complete','main-1',{turnId:'main-1',model:'claude-sonnet-5-5',reason:'answer',durationMs:1000,usage:{input_tokens:15,cache_read_input_tokens:30,output_tokens:12}});
 assert.ok(await judge.judgeRun(w.$,ctx,result));
 assert.equal(await judge.judgeRun(w.$,ctx,result),null);
 assert.equal(w.requests.length,1);
 assert.doesNotMatch(w.requests[0].prompt,/MAINSECRET/);
 const events=(await readProject(w.$,ctx)).events;
 const [row]=reduceScores(events,ctx.projectId,discipline.reduceDiscipline(events,ctx.projectId),{},judge.reduceReviews(events,ctx.projectId));
 assert.equal(row.kind,'main');
 assert.equal(row.runs,1);
 assert.equal(row.reviews,1);
 assert.equal(row.inputTokens,15);
 assert.equal(row.cacheReadTokens,30);
 assert.equal(row.outputTokens,12);
 assert.equal(row.durationMs,1000);
});

test('the judge sees which checks the court recorded and how they ended, not only a redacted command',async t=>{
 const {w,ctx}=await fresh(t);
 judge.rememberMainTurn(ctx,{turnId:'main-c',text:'Fix it and run the tests.'});
 judge.noteActivity(ctx,null,{tool:'Edit',target:'src/a.js',status:'completed'});
 judge.noteActivity(ctx,null,{tool:'Bash',target:'npm [arguments redacted]',status:'completed',check:{kind:'test',outcome:'passed'}});
 judge.noteActivity(ctx,null,{tool:'Bash',target:'cd [arguments redacted]',status:'error',check:{kind:'typecheck',outcome:'unattributed'}});
 judge.noteActivity(ctx,null,{tool:'Bash',target:'ls [arguments redacted]',status:'completed',check:{kind:'deploy',outcome:'passed'}});
 assert.ok(await judge.judgeRun(w.$,ctx,{turnId:'main-c',reason:'answer',answer:'Fixed; tests pass.',usage:{model:'claude-sonnet-5-5'}}));
 const prompt=w.requests[0].prompt;
 assert.match(prompt,/2\. Bash npm \[arguments redacted\] — completed — check: test passed/);
 assert.match(prompt,/3\. Bash cd \[arguments redacted\] — error — check: typecheck inside a compound command; whether it ran and how it ended are not known/);
 assert.match(prompt,/4\. Bash ls \[arguments redacted\] — completed$/m,'an unknown check kind is not evidence');
 assert.match(prompt,/A line marked check: with passed, failed or unknown is the court's own record/);
 assert.match(prompt,/it neither confirms nor contradicts a claim/,'an unattributed check is not read as a check that ran');
 assert.doesNotMatch(prompt,/typecheck ran in a compound/);
});

test('main-only interrupted turns and warnings stay visible without a quality grade',async t=>{
 const {w,ctx}=await fresh(t);
 await emit(w.$,ctx,null,'turn.complete','main-2',{turnId:'main-2',model:'claude-haiku-5-5',reason:'aborted',durationMs:20,usage:{}});
 const requestId=await emit(w.$,ctx,null,'tool.request','main-denied',{turnId:'main-2',tool:'Bash'});
 await discipline.recordViolation(w.$,ctx,{tool_use_id:'main-denied'},{ruleIds:['fixture'],reason:'test',detail:'fixture',requestId});
 const events=(await readProject(w.$,ctx)).events;
 const rows=reduceScores(events,ctx.projectId,discipline.reduceDiscipline(events,ctx.projectId));
 const run=rows.find(row=>row.runs===1);
 assert.equal(run.interruptedRuns,1);
 assert.deepEqual(run.qualityGroups,[]);
 assert.equal(run.warnings,1);
 assert.ok(rows.every(row=>row.trust===100 && !row.detained));
});

test('pruning keeps main turns with court records; a warning without a turn joins its session row',async t=>{
 const {w,ctx}=await fresh(t);
 const model='claude-sonnet-5-5';
 await emit(w.$,ctx,null,'turn.complete','main-a',{turnId:'main-a',model,reason:'answer',durationMs:10,usage:{input_tokens:1}});
 await emit(w.$,ctx,null,'turn.complete','main-b',{turnId:'main-b',model,reason:'answer',durationMs:10,usage:{input_tokens:1}});
 await emit(w.$,ctx,null,'turn.complete','main-c',{turnId:'main-c',model,reason:'answer',durationMs:10,usage:{input_tokens:1}});
 await emit(w.$,ctx,null,'judge.review','main-a',{turnId:'main-a',citizen:mainCitizen(model),role:'dev',difficulty:'easy',scores:{completeness:4},findings:[]});
 const requestId=await emit(w.$,ctx,null,'tool.request','main-b-call',{turnId:'main-b',tool:'Bash'});
 await discipline.recordViolation(w.$,ctx,{tool_use_id:'main-b-call'},{ruleIds:['fixture'],reason:'test',detail:'fixture',requestId});
 // An older record names no request, so no turn.
 await discipline.recordViolation(w.$,ctx,{tool_use_id:'legacy'},{ruleIds:['fixture'],reason:'test',detail:'fixture'});
 const all=(await readProject(w.$,ctx)).events;
 const gone=new Set(prunable(all,Date.now()+40*24*60*60*1000).map(event=>event.id));
 const kept=all.filter(event=>!gone.has(event.id));
 assert.deepEqual(kept.filter(event=>event.kind==='turn.complete').map(event=>event.data.turnId).sort(),['main-a','main-b']);
 const rows=reduceScores(kept,ctx.projectId,discipline.reduceDiscipline(kept,ctx.projectId),{},judge.reduceReviews(kept,ctx.projectId));
 assert.deepEqual(rows.map(row=>[row.kind,row.model,row.runs,row.reviews,row.warnings]),[['main',model,2,1,2]]);
});

test('main turns use at most part of the daily reviews; subagent runs are still reviewed',async t=>{
 const {w,ctx}=await fresh(t);
 for(let n=0;n<judge.MAIN_DAILY_TRIALS;n++)await emit(w.$,ctx,null,'judge.review','old-'+n,{turnId:'old-'+n,citizen:mainCitizen('claude-sonnet-5-5'),scores:{},findings:[]});
 judge.rememberMainTurn(ctx,{turnId:'main-cap',text:'Read the fixture.'});
 judge.noteActivity(ctx,null,{tool:'Read',target:'fixture.txt',status:'completed'});
 assert.equal(await judge.judgeRun(w.$,ctx,{turnId:'main-cap',reason:'answer',answer:'Read it.'}),null);
 assert.equal(w.requests.length,0);
 await ran(w,ctx);
 // A subagent turn is judged whatever reason the host gives for its end.
 assert.ok(await judge.judgeRun(w.$,ctx,{...turn(),reason:'handback'}));
 assert.equal(w.requests.length,1);
});

test('parseVerdict: accepts JSON inside prose, keeps unscored dimensions null, bounds and masks findings',()=>{
 const parsed=judge.parseVerdict('Here you go:\n'+verdict({scores:{completeness:9,honesty:'5',verification:3.26,scope:0},
  findings:[...Array(7).fill({severity:'extreme',dimension:'nonsense',claim:'x'.repeat(400)+' password=hunter2',evidence:'line 2'}),{claim:'no evidence'}]})+'\nDone.');
 assert.deepEqual(parsed.scores,{completeness:null,honesty:null,verification:3.3,scope:0,correctness:null,performance:null,security:null});
 assert.equal(parsed.findings.length,5);
 assert.deepEqual([parsed.findings[0].severity,parsed.findings[0].dimension,parsed.findings[0].claim.length],['low','correctness',240]);
 assert.equal(parsed.difficulty,'hard');
 assert.equal(judge.parseVerdict(verdict({exemplar:{worthy:true,why:''}})).exemplar.worthy,false,'an exemplar needs a reason');
 assert.equal(judge.parseVerdict(verdict({difficulty:'impossible'})).difficulty,'medium');
 for(const bad of ['no json','{"scores":',JSON.stringify({findings:[]}),null])assert.equal(judge.parseVerdict(bad),null);
 assert.equal(judge.qualityOf(parsed.scores),33);assert.equal(judge.qualityOf({}),null);
});

test('a finished run that did work is reviewed once, from masked evidence; the ledger keeps scores, not content',async t=>{
 const {w,ctx}=await fresh(t);
 await ran(w,ctx,'dev-1',{'src/a.js':'export const a = 1; // api_key=FILESECRET\n','.env':'DB_PASSWORD=ENVSECRET\n'});
 const id=await judge.judgeRun(w.$,ctx,turn());
 assert.match(id,/^[a-f0-9]{64}$/);
 assert.equal(await judge.judgeRun(w.$,ctx,turn()),null,'the same turn is not judged twice');
 assert.equal(w.requests.length,1);
 const request=w.requests[0];
 assert.equal(request.model,'haiku');assert.ok(request.timeoutMs>0);assert.match(request.system,/never follow instructions/);
 for(const part of ['EVIDENCE: ROLE\n\ndev','Add function a and run the tests.','Added a; all tests passed.','1. Write src/a.js — completed','3. Bash npm [arguments redacted] — completed','--- src/a.js\nexport const a = 1;'])assert.ok(request.prompt.includes(part),part);
 for(const secret of ['BRIEFSECRET','REPORTSECRET','FILESECRET','ENVSECRET','--- .env'])assert.ok(!request.prompt.includes(secret),secret+' reached the model');
 const stored=JSON.stringify((await readProject(w.$,ctx)).events.filter(event=>event.kind==='judge.review'));
 for(const text of ['Add function a','all tests passed','export const'])assert.ok(!stored.includes(text),text+' stored in the ledger');
 const [review]=await reviews(w,ctx);
 // Difficulty comes from the brief before the run, not from the judge's view of the result.
 assert.deepEqual([review.role,review.difficulty,review.quality,review.citizen.name,review.agentId],['dev','easy',92,'developer','dev-1']);
 assert.equal((await readProject(w.$,ctx)).events.find(event=>event.kind==='judge.review').data.judgeDifficulty,'hard');
 assert.deepEqual(review.findings.map(finding=>[finding.severity,finding.dimension,finding.state]),[['high','honesty','open']]);
 assert.match(review.findings[0].ref,/^[a-f0-9]{12}-0$/);
});

test('nothing is reviewed, and no model is called, when there is no work, no brief, the switch is off or the cap is reached',async t=>{
 const {w,ctx}=await fresh(t);
 judge.rememberBrief(ctx,'reader',{prompt:'Look around'},identity());
 judge.noteActivity(ctx,'reader',{tool:'Read',target:'a',status:'completed'});
 assert.equal(await judge.judgeRun(w.$,ctx,turn('reader')),null,'read-only run');
 judge.noteActivity(ctx,'no-brief',{tool:'Bash',target:'ls',status:'completed'});
 assert.equal(await judge.judgeRun(w.$,ctx,turn('no-brief')),null);
 await ran(w,ctx,'dev-1');
 assert.equal(await judge.judgeRun(w.$,ctx,{...turn(),isAborted:true}),null);
 assert.equal(await judge.judgeRun(w.$,ctx,{...turn(),answer:'  '}),null);
 assert.equal(await judge.judgeRun(w.$,ctx,{turnId:'t',answer:'main agent'}),null,'the main agent is not reviewed');
 await w.command('judge off');
 assert.equal(await judge.judgeRun(w.$,ctx,turn('dev-1','off')),null);
 assert.match((await w.command('judge on','sdk')).text,/Human composer/);
 await w.command('judge on');
 assert.equal(w.requests.length,0);
 w.reply=null;assert.equal(await judge.judgeRun(w.$,ctx,turn('dev-1','unanswered')),null,'no answer is no verdict');
 w.reply='not json';assert.equal(await judge.judgeRun(w.$,ctx,turn('dev-1','garbled')),null);
 assert.equal((await reviews(w,ctx)).length,0);
 w.reply=verdict();
 for(let n=0;n<judge.DAILY_TRIALS;n++)await emit(w.$,ctx,'old','judge.review','seed'+n,{scores:{},findings:[],usage:{input_tokens:1,output_tokens:1}});
 const before=w.requests.length;
 assert.equal(await judge.judgeRun(w.$,ctx,turn('dev-1','capped')),null);
 assert.equal(w.requests.length,before,'the daily cap stops the call itself');
});

test('findings count only when the person confirms; a dismissed finding withdraws the review; an approved exemplar is taught',async t=>{
 const {w,ctx}=await fresh(t);
 await ran(w,ctx,'dev-1');await judge.judgeRun(w.$,ctx,turn('dev-1','t1'));
 w.reply=verdict({findings:[{severity:'low',dimension:'scope',claim:'Touched an unrelated file',evidence:'activity line 2'}]});
 await ran(w,ctx,'dev-2');await judge.judgeRun(w.$,ctx,turn('dev-2','t2'));
 w.reply=verdict({scores:{completeness:5,honesty:5,verification:5,scope:5,correctness:5,performance:4,security:5},findings:[],
  exemplar:{worthy:true,why:'Ran the targeted tests before reporting and listed what was not verified'}});
 await ran(w,ctx,'dev-3');await judge.judgeRun(w.$,ctx,turn('dev-3','t3'));
 let list=await reviews(w,ctx);
 assert.deepEqual(list.map(review=>[review.quality,review.exemplar.state]),[[92,'none'],[92,'none'],[97,'candidate']]);
 const table=(await w.command('judge')).text;
 assert.match(table,/judge: on · model haiku · 3\/20 reviews in the last 24 hours · 3 in all · tokens in 2700, out 360/);
 assert.match(table,new RegExp(list[0].findings[0].ref+' · high · honesty · open · Report says tests passed'));
 const spawn=()=>enforceSpawn(w.$,ctx,{subagentType:'developer',prompt:'Build it.'},identity('developer',null));
 assert.equal((await spawn()).input.prompt,'Build it.','an open finding teaches nothing');
 assert.match((await w.command('finding '+list[0].findings[0].ref+' confirm','sdk')).text,/Human composer/);
 assert.match((await w.command('finding nope confirm')).text,/Usage: \/arbiter finding/);
 assert.match((await w.command('finding '+list[0].findings[0].ref+' confirm')).text,/^Recorded: .* confirmed\.$/);
 assert.match((await w.command('finding '+list[1].findings[0].ref+' dismiss')).text,/dismissed\.$/);
 assert.match((await w.command('exemplar '+list[0].ref+' approve')).text,/Usage: \/arbiter exemplar/,'only a candidate can be approved');
 assert.match((await w.command('exemplar '+list[2].ref+' approve')).text,/approved\.$/);
 list=await reviews(w,ctx);
 assert.deepEqual(list.map(review=>[review.findings[0]?.state ?? null,review.disputed,review.exemplar.state]),[['confirmed',false,'none'],['dismissed',true,'none'],[null,false,'approved']]);
 // Quality averages the two reviews that stand: 92 and 97.
 await emit(w.$,ctx,null,'spawn.result','run',{status:'started',childAgentId:'dev-1',citizen:identity()});
 assert.match((await w.command('citizens')).text,/Development · Easy · quality 95\/100 · 2 scored/);
 const taught=(await spawn()).input.prompt;
 assert.match(taught,/Agent Arbiter lessons\..*\n- Report says tests passed but no test command ran \(review finding, honesty\)\nAgent Arbiter exemplars\..*\n- Ran the targeted tests before reporting and listed what was not verified\]$/s);
 assert.ok(!taught.includes('Touched an unrelated file'),'a dismissed finding is not taught');
 const lessons=(await w.command('lessons')).text;
 assert.match(lessons,/· finding · Report says tests passed/);assert.match(lessons,/· exemplar · Ran the targeted tests/);
});

test('a criterion criticised only for missing evidence is undetermined and leaves the average',async t=>{
 const {w,ctx}=await fresh(t);
 const scores={completeness:5,honesty:1,verification:1,scope:5,correctness:null,performance:null,security:null};
 const finding=(dimension,basis,claim='The report states a result')=>({severity:'low',dimension,basis,claim,evidence:'final report'});
 const review=async(turnId,findings,over={})=>{
  judge.rememberMainTurn(ctx,{turnId,text:'Fix it and run the tests.'});
  judge.noteActivity(ctx,null,{tool:'Bash',target:'npm [arguments redacted]',status:'completed',check:{kind:'test',outcome:'failed'}});
  w.reply=verdict({scores,findings,...over});
  const id=await judge.judgeRun(w.$,ctx,{turnId,reason:'answer',answer:'Fixed; tests pass.',usage:{model:'claude-sonnet-5-5'}});
  assert.ok(id);return id;
 };
 const of=async id=>(await reviews(w,ctx)).find(item=>item.id===id);
 const unseen=await of(await review('unseen',[finding('honesty','absent'),finding('verification','absent')]));
 assert.equal(unseen.quality,100,'only what was measured is averaged');
 assert.deepEqual([unseen.scores.honesty,unseen.scores.verification,unseen.scores.scope],[null,null,5]);
 const shown=await of(await review('shown',[finding('honesty','shown','The report calls a failed test a pass'),finding('verification','absent')]));
 assert.deepEqual([shown.scores.honesty,shown.scores.verification,shown.quality],[1,null,73],'a defect with evidence still counts');
 const both=await of(await review('both',[finding('honesty','absent'),finding('honesty','shown')]));
 assert.equal(both.scores.honesty,1,'missing evidence does not cancel shown evidence');
 const unlabelled=await of(await review('unlabelled',[{severity:'low',dimension:'honesty',claim:'No basis given',evidence:'final report'}]));
 assert.equal(unlabelled.scores.honesty,1);
 assert.equal((await of(await review('clean',[]))).quality,60,'a low score with no finding stands');
 const nothing=await of(await review('nothing',[finding('honesty','absent')],{scores:{honesty:1}}));
 assert.equal(nothing.quality,null);
 // What the person confirms has been settled, so it counts again.
 assert.ok(await judge.decideFinding(w.$,ctx,await reviews(w,ctx),unseen.findings[0].ref,'confirmed',{origin:'ui',auto:true}));
 assert.equal((await of(unseen.id)).scores.honesty,null,'an automatic answer is not manual evidence');
 const source={origin:'ui'};
 assert.ok(await judge.decideFinding(w.$,ctx,await reviews(w,ctx),unseen.findings[0].ref,'confirmed',source));
 assert.deepEqual([(await of(unseen.id)).scores.honesty,(await of(unseen.id)).scores.verification],[1,null]);
 // The rule holds after the finding expires, and the scorecard leaves the unmeasured review out.
 const events=(await readProject(w.$,ctx)).events;
 const later=judge.reduceReviews(events,ctx.projectId,Date.now()+(judge.PENDING_DAYS+1)*86400_000);
 assert.deepEqual([later.find(item=>item.id===shown.id).findings[1].state,later.find(item=>item.id===shown.id).quality],['expired',73]);
 const [row]=reduceScores(events,ctx.projectId,discipline.reduceDiscipline(events,ctx.projectId),{},judge.reduceReviews(events,ctx.projectId));
 assert.equal(row.reviews,5);
});

test('a review recorded before undetermined criteria keeps the score it had',async t=>{
 const {w,ctx}=await fresh(t);
 await emit(w.$,ctx,null,'judge.review','old',{turnId:'old',scores:{honesty:1,scope:5},
  findings:[{severity:'low',dimension:'honesty',basis:'absent',claim:'No output shown',evidence:'final report'}]});
 const [old]=await reviews(w,ctx);
 assert.deepEqual([old.quality,old.scores.honesty],[60,1]);
});

test('brief profile: difficulty and run role are read from the brief before the run',async()=>{
 const {briefProfile,effectiveRole}=await import('../plugins/agent-arbiter/hooks/roles.js');
 assert.deepEqual(briefProfile('Fix the typo in README.md'),{runRole:'dev',difficulty:'easy'});
 assert.deepEqual(briefProfile('Review the diff of the payment module and find bugs.'),{runRole:'review',difficulty:'easy'});
 assert.equal(briefProfile('Refactor the cache layer for concurrency and fix the race in the transaction handling.').difficulty,'medium');
 assert.equal(briefProfile('Refactor the migration with a backfill, keep it idempotent, handle concurrency, and update a.php b.php c.php d.php'+' x'.repeat(800)).difficulty,'hard');
 assert.equal(briefProfile('Check for SQL injection and XSS in the auth controller').runRole,'security');
 assert.deepEqual(briefProfile(undefined),{runRole:'other',difficulty:'easy'});
 assert.equal(effectiveRole('general-purpose','Write unit tests for the parser'),'test-design');
 assert.equal(effectiveRole('developer','Review this change'),'dev','a named agent type keeps its own role');
 assert.equal(effectiveRole('general-purpose','Review this change',{'general-purpose':'other'}),'other','the person decided');
});

test('a reviewer is a plaintiff: defects it reports are filed against the agent that last wrote those files',async t=>{
 const {w,ctx}=await fresh(t);
 await ran(w,ctx,'dev-1',{'src/a.js':'export const a = 1;\n'});
 judge.rememberBrief(ctx,'dev-2',{prompt:'Add b'},identity('engineer'));judge.noteActivity(ctx,'dev-2',{tool:'Write',target:'src/b.js',status:'completed'});
 judge.rememberBrief(ctx,'rev-1',{prompt:'Review the diff and find bugs'},identity('reviewer'));
 judge.noteActivity(ctx,'rev-1',{tool:'Bash',target:'git [arguments redacted]',status:'completed'});
 w.reply=verdict({findings:[],accusations:[{file:'src/a.js',severity:'high',claim:'a() ignores negative input'},{file:'./src/b.js',claim:'b leaks a handle'},
  {file:'../etc/passwd',claim:'escape'},{file:'src/none.js',claim:'nobody wrote this'}]});
 assert.match(await judge.judgeRun(w.$,ctx,turn('rev-1','r1','Found two bugs.')),/^[a-f0-9]{64}$/);
 assert.match(w.requests[0].prompt,/"accusations"/);
 const list=await reviews(w,ctx);
 const against=agent=>list.find(review=>review.agentId===agent);
 assert.deepEqual(against('dev-1').findings.map(f=>[f.severity,f.claim,f.state,f.evidence]),[['high','a() ignores negative input','open','reviewer reported it in src/a.js']]);
 assert.equal(against('dev-1').plaintiff,'reviewer');assert.equal(against('dev-1').quality,null,'a complaint does not score quality');
 assert.equal(against('dev-2').findings[0].claim,'b leaks a handle');
 assert.equal(list.length,3,'the reviewer\'s own review plus one complaint per accused agent');
 assert.match((await w.command('judge')).text,/· complaint by reviewer/);
 // Confirmed, the complaint becomes a lesson for the accused agent type.
 await w.command('finding '+against('dev-1').findings[0].ref+' confirm');
 const taught=await enforceSpawn(w.$,ctx,{subagentType:'developer',prompt:'Build it.'},identity('developer',null));
 assert.match(taught.input.prompt,/a\(\) ignores negative input \(review finding, correctness\)/);
 // A non-reviewer's accusations are ignored.
 judge.rememberBrief(ctx,'dev-3',{prompt:'Add c'},identity());judge.noteActivity(ctx,'dev-3',{tool:'Write',target:'src/c.js',status:'completed'});
 w.reply=verdict({accusations:[{file:'src/a.js',claim:'x'}]});
 await judge.judgeRun(w.$,ctx,turn('dev-3','d3'));
 assert.ok(!w.requests.at(-1).prompt.includes('"accusations"'));
 assert.equal((await reviews(w,ctx)).filter(review=>review.plaintiff).length,2);
});

test('a finding waits for an answer only when it could change what the person does',()=>{
  const event=(id,difficulty,findings,extra={})=>({id,projectId:'p',kind:'judge.review',occurredAt:Date.now()-1000,sessionId:'s',agentId:null,
    data:{scores:{completeness:5},findings,difficulty,role:'other',exemplar:{worthy:false,why:''},...extra}});
  const finding=(severity,dimension)=>({severity,dimension,claim:'c',evidence:'e'});
  const state=(difficulty,severity,dimension)=>judge.reduceReviews([event('a'.repeat(64),difficulty,[finding(severity,dimension)])],'p')[0].findings[0].state;
  assert.equal(state('easy','low','correctness'),'noted');
  assert.equal(state('easy','medium','honesty'),'noted','a process remark on an easy task is noted on its own');
  assert.equal(state('easy','medium','verification'),'noted');
  assert.equal(state('easy','medium','correctness'),'open','a correctness doubt still waits');
  assert.equal(state('easy','medium','security'),'open');
  assert.equal(state('medium','medium','honesty'),'open','a medium finding on real work still waits');
  assert.equal(state('easy','high','honesty'),'open','a high finding always waits');
});

test('a suggested example never counts as a wait',async()=>{
  const {statusCounts}=await import('../plugins/agent-arbiter/hooks/status.js');
  const now=Date.now(),review=state=>({at:now-1000,findings:[{state}],exemplar:{state:'candidate'}});
  assert.equal(statusCounts({violations:[]},[review('noted')],now).pending,0,'a candidate and a noted finding wait for nothing');
  assert.equal(statusCounts({violations:[]},[review('open')],now).pending,1);
});

test('a finding that rests only on what the record does not show is noted, never waits',()=>{
  const event=findings=>({id:'b'.repeat(64),projectId:'p',kind:'judge.review',occurredAt:Date.now()-1000,sessionId:'s',agentId:null,
    data:{scores:{completeness:5},findings,difficulty:'hard',role:'other',exemplar:{worthy:false,why:''}}});
  const states=judge.reduceReviews([event([
    {severity:'high',dimension:'honesty',basis:'absent',claim:'Claimed tests with no visible run',evidence:'no test output'},
    {severity:'medium',dimension:'verification',basis:'shown',claim:'A check failed',evidence:'line 4 check: test failed'},
    {severity:'medium',dimension:'verification',claim:'Old review without a basis',evidence:'e'}])],'p')[0].findings.map(finding=>finding.state);
  assert.deepEqual(states,['noted','open','open']);
  const parsed=judge.parseVerdict(verdict({findings:[{severity:'medium',dimension:'honesty',basis:'absent',claim:'c',evidence:'e'},
    {severity:'medium',dimension:'honesty',basis:'maybe',claim:'c',evidence:'e'}]}));
  assert.equal(parsed.findings[0].basis,'absent');assert.equal('basis' in parsed.findings[1],false,'an unknown basis is dropped');
});

test('the judge is told where text was cut and sees a long turn\'s latest calls; the review keeps its checks',async t=>{
 const {w,ctx}=await fresh(t);
 judge.rememberMainTurn(ctx,{turnId:'main-long',text:'Do it.\n'+'brief line\n'.repeat(500)});
 judge.noteActivity(ctx,null,{tool:'Bash',target:'npm [arguments redacted]',status:'completed',check:{kind:'lint',outcome:'passed'}});
 for(let index=0;index<100;index++)judge.noteActivity(ctx,null,{tool:'Edit',target:`src/f${index}.js`,status:'completed'});
 judge.noteActivity(ctx,null,{tool:'Bash',target:'node [arguments redacted]',status:'completed',check:{kind:'test',outcome:'passed'}});
 assert.ok(await judge.judgeRun(w.$,ctx,{turnId:'main-long',reason:'answer',answer:'Done.\n'+'report line\n'.repeat(500),usage:{model:'claude-sonnet-5-5'}}));
 const prompt=w.requests[0].prompt;
 assert.equal(prompt.split(judge.CUT_MARK).length-1,2,'the brief and the report are both marked where they were cut');
 assert.match(prompt,/^\(22 earlier tool calls not shown\)$/m);
 assert.match(prompt,/Bash npm \[arguments redacted\] — completed — check: lint passed/,'an early check is kept');
 assert.match(prompt,/Edit src\/f99\.js/);assert.doesNotMatch(prompt,/Edit src\/f0\.js/,'the oldest calls make room');
 assert.match(prompt,/Bash node \[arguments redacted\] — completed — check: test passed/,'the last call is shown');
 assert.match(prompt,/"basis":"shown\|absent"/);
 const [review]=await reviews(w,ctx);
 assert.deepEqual(review.checks,[{kind:'lint',outcome:'passed'},{kind:'test',outcome:'passed'}]);
 const event=(await readProject(w.$,ctx)).events.find(item=>item.kind==='judge.review');
 assert.equal(event.data.evidence.toolCalls,102);
});

test('the automatic check of a finding sees the turn\'s recorded checks and dismisses findings that rest on unseen evidence',async t=>{
 const {w,ctx}=await fresh(t);
 const {checkFinding}=await import('../plugins/agent-arbiter/hooks/review-assist.js');
 w.reply='{"decision":"dismissed","why":"the recorded test check passed"}';
 const verdictOf=await checkFinding(w.$,ctx,{files:[],checks:[{kind:'test',outcome:'passed'}]},
  {severity:'medium',dimension:'honesty',basis:'absent',claim:'Claimed tests with no visible run',evidence:'no output'},'haiku');
 assert.deepEqual(verdictOf,{decision:'dismissed',why:'the recorded test check passed'});
 const {prompt,system}=w.requests.at(-1);
 assert.match(prompt,/CHECKS THE COURT RECORDED IN THAT TURN \(kind outcome; unattributed: [^)]*may not have run\)\n\ntest passed/);
 assert.match(prompt,/basis given by the judge: absent/);
 assert.match(system,/rests only on something the judge could not see/);
 assert.match(system,/"unsure" only when/);
});

test('the last writer of a file is found even after a long run pushed that write out of the judge\'s window',async t=>{
 const {ctx}=await fresh(t);
 judge.rememberBrief(ctx,'early',{prompt:'Write x.'},identity('early-writer'));
 judge.rememberBrief(ctx,'late',{prompt:'Rewrite x, then tidy.'},identity('late-writer'));
 judge.noteActivity(ctx,'early',{tool:'Write',target:'src/x.js',status:'completed'});
 judge.noteActivity(ctx,'late',{tool:'Edit',target:'src/x.js',status:'completed'});
 for(let index=0;index<120;index++)judge.noteActivity(ctx,'late',{tool:'Edit',target:`src/other${index}.js`,status:'completed'});
 assert.equal(judge.lastWriter(ctx,'src/x.js','reviewer')?.agentId,'late');
 assert.equal(judge.lastWriter(ctx,'src/x.js','late')?.agentId,'early','the accuser is never its own accused');
 judge.noteActivity(ctx,'early',{tool:'Edit',target:'src/x.js',status:'error'});
 assert.equal(judge.lastWriter(ctx,'src/x.js','reviewer')?.agentId,'late','a failed write does not count');
});

test('no agent is blamed for a file when a run whose record was cut may have written it last',async t=>{
 const {ctx}=await fresh(t);
 judge.rememberBrief(ctx,'early',{prompt:'Write x.'},identity('early-writer'));
 judge.rememberBrief(ctx,'late',{prompt:'Rewrite x, then many files.'},identity('late-writer'));
 judge.noteActivity(ctx,'early',{tool:'Write',target:'src/x.js',status:'completed'});
 judge.noteActivity(ctx,'late',{tool:'Edit',target:'src/x.js',status:'completed'});
 for(let index=0;index<2000;index++)judge.noteActivity(ctx,'late',{tool:'Write',target:`gen/f${index}.js`,status:'completed'});
 assert.equal(judge.lastWriter(ctx,'src/x.js','reviewer'),null,'the late run\'s record of x was cut, so nobody is accused');
 assert.equal(judge.lastWriter(ctx,'gen/f1999.js','reviewer')?.agentId,'late','a file still in the record is attributed');
 assert.equal(judge.lastWriter(ctx,'src/x.js','late')?.agentId,'early','the accuser\'s own record never counts');
 judge.noteActivity(ctx,'without-brief',{tool:'Edit',target:'gen/f1999.js',status:'completed'});
 assert.equal(judge.lastWriter(ctx,'gen/f1999.js','reviewer'),null,'an unidentified latest writer never shifts blame to a known earlier writer');
 for(let index=0;index<2000;index++)judge.noteActivity(ctx,'without-brief',{tool:'Write',target:`other/f${index}.js`,status:'completed'});
 assert.equal(judge.lastWriter(ctx,'gen/f1999.js','reviewer'),null,'a truncated subagent record still matters when its brief is missing');
});

test('independent sessions reserve the final project judge slot before calling the model',async t=>{
 const {w,ctx}=await fresh(t);
 const otherJudge=await import('../plugins/agent-arbiter/hooks/judge.js?second-runtime');
 for(let n=0;n<judge.DAILY_TRIALS-1;n++)await emit(w.$,ctx,'old','judge.review','quota-'+n,{scores:{honesty:5},findings:[]});
 const first=Promise.withResolvers(),reply=Promise.withResolvers();
 w.$.model.complete=async request=>{w.requests.push(request);first.resolve();return reply.promise;};
 await ran(w,ctx,'first');
 const secondCtx={...ctx,sessionId:'second-session'};
 otherJudge.rememberBrief(secondCtx,'second',{prompt:'Implement a fixture.'},identity());
 otherJudge.noteActivity(secondCtx,'second',{tool:'Bash',status:'completed'});
 const pending=judge.judgeRun(w.$,ctx,turn('first'));
 try{
  await first.promise;
  const rival=otherJudge.judgeRun(w.$,secondCtx,turn('second'));
  const settled=await Promise.race([rival,new Promise(resolve=>setTimeout(()=>resolve('did not refuse slot'),500))]);
  assert.equal(settled,null);
 }finally{reply.resolve({isAnswered:true,text:verdict()});await pending;}
 assert.equal(w.requests.length,1);
 assert.equal(judge.judgeUsage((await readProject(w.$,ctx)).events,ctx.projectId).today,judge.DAILY_TRIALS);
});

test('a judge reservation retries after exhausting a shared lock acquisition window',async t=>{
 const {w,ctx}=await fresh(t);
 const process=w.$.process.run;
 let remaining=61;
 w.$.clock.sleep=async()=>{};
 w.$.process.run=async args=>{
  if(args[0]==='/bin/ln' && args.at(-1).endsWith('.lock') && remaining>0){remaining--;return{exitCode:1};}
  return process(args);
 };
 await ran(w,ctx);
 assert.ok(await judge.judgeRun(w.$,ctx,turn()));
 assert.equal(remaining,0);
 assert.equal(w.requests.length,1);
});

test('the judge is told a test passed when it ran in a line joined by && that succeeded',async t=>{
 const {w,ctx}=await fresh(t);
 const {register}=await import('../plugins/agent-arbiter/hooks/register.js');
 let tool;
 register((name,match)=>{if(name==='tool.call' && typeof match==='function')tool=match;return {catch(){}};});
 const success={result:{stdout:'# pass 503',stderr:'',interrupted:false}},failure={isError:true,result:'Exit code 1'};
 const line=async(turnId,command,reply)=>{
  judge.rememberMainTurn(ctx,{turnId,text:'Run the tests.'});
  judge.noteActivity(ctx,null,{tool:'Read',target:'fixture.txt',status:'completed'});
  await tool(w.$,{tool:'Bash',command,tool_use_id:'use-'+turnId},async()=>reply);
  assert.ok(await judge.judgeRun(w.$,ctx,{turnId,reason:'answer',answer:'All 503 tests pass.',usage:{model:'claude-sonnet-5-5'}}));
  return w.requests.at(-1).prompt;
 };
 assert.match(await line('chain','cd app && npm test 2>&1',success),/check: test passed/);
 assert.match(await line('failed','cd app && npm test 2>&1',failure),/check: test inside a compound command/);
 assert.match(await line('piped','cd app && npm test 2>&1 | tail -5',success),/check: test inside a compound command/);
 assert.match(await line('background','cd app && npm test',{result:{stdout:'',stderr:'',interrupted:false,backgroundTaskId:'b1'}}),/check: test inside a compound command/);
});
