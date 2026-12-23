import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { world } from './fixtures.mjs';
import { observationContext } from '../plugins/agent-arbiter/hooks/context.js';
import { readProject, emit } from '../plugins/agent-arbiter/hooks/events.js';
import { autoApproveRules, classifyReview, pendingRuleBatches, decideRuleBatch, repeatRulePenalties } from '../plugins/agent-arbiter/hooks/rule-batches.js';
import { acceptRuleLines, exportRulesPreview, exportProjectRules, pendingRuleLines, removeAutoRule, ruleCatalogs, rulesForPrompt, rememberRuleMemory, visibleLine } from '../plugins/agent-arbiter/hooks/rule-files.js';
import { reduceScores } from '../plugins/agent-arbiter/hooks/scoring.js';
import { pruneProject } from '../plugins/agent-arbiter/hooks/retention.js';
import { withProjectLock, updateProjectSettings } from '../plugins/agent-arbiter/hooks/project-rules.js';
import { register } from '../plugins/agent-arbiter/hooks/register.js';
import { decideFinding, reduceReviews } from '../plugins/agent-arbiter/hooks/judge.js';

const claim = 'Reported a passing check without its result.';
const draft = { index: 0, key: 'verify-check-result', scope: 'project', text: 'Confirm the tool result before reporting that a check passed.' };
const result = items => ({ isAnswered: true, text: JSON.stringify({ items }) });
async function fixture(t) {
  const w = await world(t);
  const temporary = await fs.mkdtemp(w.root + '-profile-');
  // A decision classifies in the background and may still be writing here.
  t.after(() => fs.rm(temporary,{force:true,recursive:true,maxRetries:20,retryDelay:20}));
  const config = await fs.realpath(temporary);
  w.$.env.get = async key => key === 'CLAUDE_CONFIG_DIR' ? config : undefined;
  const ctx = await observationContext(w.$);
  const memory = config + '/projects/fixture/memory';
  await fs.mkdir(memory, { recursive: true });
  await rememberRuleMemory(w.$, ctx, memory);
  return { ...w, ctx, memory, events: async () => (await readProject(w.$, ctx)).events };
}
function review(w,turn,severity='high',basis='shown',finding=claim) {
  return emit(w.$,w.ctx,null,'judge.review',turn,{turnId:turn,scores:{honesty:2},findings:[{severity,basis,dimension:'honesty',claim:finding,evidence:'Tool result absent after the reported pass.'}]});
}

test('a classified turn has one review batch and concurrent approval creates one rule',async t=>{
  const w=await fixture(t);
  let calls=0;
  w.$.model={complete:async()=>{calls++;return result([draft,draft]);}};
  const id=await review(w,'t1');
  await Promise.all([classifyReview(w.$,w.ctx,id),classifyReview(w.$,w.ctx,id)]);
  const [batch]=await pendingRuleBatches(w.$,w.ctx,await w.events());
  assert.equal(calls,1);
  assert.equal(batch.items.length,1);
  await Promise.all([decideRuleBatch(w.$,w.ctx,batch,batch.items),decideRuleBatch(w.$,w.ctx,batch,batch.items)]);
  const text=await fs.readFile(w.memory+'/ARBITER.md','utf8');
  assert.equal(text.split(draft.text).length,2);
  assert.deepEqual(await pendingRuleBatches(w.$,w.ctx,await w.events()),[]);
  const id2=await review(w,'t2');
  await classifyReview(w.$,w.ctx,id2);
  assert.equal(calls,1,'an identical finding reuses its classification');
  assert.deepEqual(await pendingRuleBatches(w.$,w.ctx,await w.events()),[],'a known behavior updates its evidence only');
});

test('the first export copies the exact memory file and the repo copy wins after an edit',async t=>{
  const w=await fixture(t);
  w.$.model={complete:async()=>result([draft])};
  await classifyReview(w.$,w.ctx,await review(w,'t1'));
  const [batch]=await pendingRuleBatches(w.$,w.ctx,await w.events());
  await decideRuleBatch(w.$,w.ctx,batch,batch.items);
  const preview=await exportRulesPreview(w.$,w.ctx);
  await exportProjectRules(w.$,w.ctx,preview);
  const original=await fs.readFile(w.memory+'/ARBITER.md','utf8');
  assert.equal(await fs.readFile(w.root+'/ARBITER.md','utf8'),original);
  assert.match(await fs.readFile(w.root+'/CLAUDE.md','utf8'),/\.\/ARBITER\.md/);
  await fs.writeFile(w.root+'/ARBITER.md','# Rules\n\n- Verify the log archived by the editor.\n');
  assert.equal((await rulesForPrompt(w.$,w.ctx,'verify tests','other')).text,'','an edit waits for the person');
  await acceptRuleLines(w.$,w.ctx,await pendingRuleLines(w.$,w.ctx));
  const delivered=await rulesForPrompt(w.$,w.ctx,'verify tests','other');
  assert.match(delivered.text,/log archived by the editor/);
  assert.doesNotMatch(delivered.text,/Confirm the tool result/);
  assert.deepEqual(delivered.receipts,[],'a manual edit has no managed revision receipt');
  await assert.rejects(exportProjectRules(w.$,w.ctx,await exportRulesPreview(w.$,w.ctx)),/edited|chỉnh sửa/);
  const newer={...draft,key:'record-skip',text:'Name any verification step that was skipped.'};
  w.$.model.complete=async()=>result([newer]);
  await classifyReview(w.$,w.ctx,await review(w,'t2','high','shown','The skipped verification step was not reported.'));
  const [next]=await pendingRuleBatches(w.$,w.ctx,await w.events());
  await decideRuleBatch(w.$,w.ctx,next,next.items);
  assert.match(await fs.readFile(w.root+'/ARBITER.md','utf8'),/log archived by the editor[\s\S]*Name any verification/);
  assert.doesNotMatch(await fs.readFile(w.memory+'/ARBITER.md','utf8'),/log archived by the editor/);
  await fs.unlink(w.root+'/ARBITER.md');
  const fallback=await rulesForPrompt(w.$,w.ctx,'verification','other');
  assert.equal(fallback.receipts.length,2);
  assert.match(fallback.text,/Confirm the tool result[\s\S]*Name any verification/);
});

test('low findings need three distinct turns, then the same rule can be approved globally',async t=>{
  const w=await fixture(t);
  const globalDraft={...draft,scope:'global'};
  let calls=0;
  w.$.model={complete:async()=>{calls++;return result([globalDraft]);}};
  for(let i=1;i<=3;i++){
    await classifyReview(w.$,w.ctx,await review(w,'low-'+i,'low'));
    const batches=await pendingRuleBatches(w.$,w.ctx,await w.events());
    assert.equal(batches.length,i===3?1:0);
  }
  await classifyReview(w.$,w.ctx,await review(w,'unproven','high','absent'));
  assert.equal(calls,1);
  const [batch]=await pendingRuleBatches(w.$,w.ctx,await w.events());
  assert.equal(batch.items[0].count,3);
  await fs.writeFile(w.ctx.configRoot+'/CLAUDE.md','# User guide\n\n\x60\x60\x60md\n@ARBITER.md\n\x60\x60\x60\n');
  await decideRuleBatch(w.$,w.ctx,batch,batch.items);
  assert.match(await fs.readFile(w.ctx.configRoot+'/CLAUDE.md','utf8'),/\x60\x60\x60\n\n@ARBITER\.md\n$/);
  assert.match(await fs.readFile(w.ctx.configRoot+'/ARBITER.md','utf8'),/Confirm the tool result/);
  assert.equal((await rulesForPrompt(w.$,w.ctx,'verification','other',true)).receipts.length,1);
  assert.equal((await rulesForPrompt(w.$,w.ctx,'verification','other')).text,'','normal agents use the native global import');
  await assert.rejects(fs.stat(w.memory+'/ARBITER.md'),{code:'ENOENT'});
});

test('repeat scoring requires a confirmed finding and the exact delivered revision',async t=>{
  const w=await fixture(t);
  w.$.model={complete:async()=>result([draft])};
  await classifyReview(w.$,w.ctx,await review(w,'t1'));
  const [batch]=await pendingRuleBatches(w.$,w.ctx,await w.events());
  await decideRuleBatch(w.$,w.ctx,batch,batch.items);
  const {receipts}=await rulesForPrompt(w.$,w.ctx,'verification','other');
  assert.equal(receipts.length,1);
  const id=await review(w,'t2');
  await emit(w.$,w.ctx,null,'turn.complete','t2',{turnId:'t2',rulesDelivered:receipts});
  await classifyReview(w.$,w.ctx,id);
  assert.equal(repeatRulePenalties(await w.events(),w.ctx.projectId).length,0);
  await emit(w.$,w.ctx,null,'judge.decision','auto-confirm2',{reviewId:id,finding:0,decision:'confirmed',source:{origin:'ui',auto:true}});
  assert.equal(repeatRulePenalties(await w.events(),w.ctx.projectId).length,0,'auto review cannot apply the surcharge on its own');
  await emit(w.$,w.ctx,null,'judge.decision','confirm2',{reviewId:id,finding:0,decision:'confirmed',source:{origin:'ui'}});
  assert.equal(repeatRulePenalties(await w.events(),w.ctx.projectId)[0].points,5);
  const [score]=reduceScores(await w.events(),w.ctx.projectId,{violations:[]});
  assert.equal(score.trust,95);
  assert.equal(score.ruleRepeatPoints,5);
  await pruneProject(w.$,w.ctx,Date.now()+40*86400000);
  assert.equal(repeatRulePenalties(await w.events(),w.ctx.projectId)[0].points,5);
  await emit(w.$,w.ctx,null,'judge.decision','dismiss2',{reviewId:id,finding:0,decision:'dismissed',source:{origin:'ui'}});
  assert.equal(repeatRulePenalties(await w.events(),w.ctx.projectId).length,0);
  assert.equal(reduceScores(await w.events(),w.ctx.projectId,{violations:[]})[0].trust,100);
});

test('a mixed-scope batch survives failure after the first scope is published',async t=>{
  const w=await fixture(t);
  w.$.model={complete:async()=>result([draft,{index:1,key:'identify-check-environment',scope:'global',text:'Name the environment where each check ran.'}])};
  const id=await emit(w.$,w.ctx,null,'judge.review','mix',{turnId:'mix',scores:{verification:2},findings:[
    {severity:'high',basis:'shown',dimension:'honesty',claim,evidence:'Invalid claim.'},
    {severity:'high',basis:'shown',dimension:'verification',claim:'Check location unclear.',evidence:'Missing environment.'},
  ]});
  await classifyReview(w.$,w.ctx,id);
  const [batch]=await pendingRuleBatches(w.$,w.ctx,await w.events());
  await fs.writeFile(w.ctx.configRoot+'/ARBITER.md','x'.repeat(1201));
  await assert.rejects(decideRuleBatch(w.$,w.ctx,batch,batch.items),/context budget/);
  assert.equal((await w.events()).some(event=>event.kind==='rule.batch.intent'),false,'preflight leaves selection editable');
  await assert.rejects(fs.stat(w.memory+'/ARBITER.md'),{code:'ENOENT'});
  await fs.unlink(w.ctx.configRoot+'/ARBITER.md');
  const write=w.$.fs.write;
  w.$.fs.write=async(path,text,options)=>{
    if(path===w.ctx.configRoot+'/CLAUDE.md')throw new Error('fixture second scope failure');
    return write(path,text,options);
  };
  await assert.rejects(decideRuleBatch(w.$,w.ctx,batch,batch.items),/fixture second scope failure/);
  assert.match(await fs.readFile(w.memory+'/ARBITER.md','utf8'),/Confirm the tool result/);
  const [retry]=await pendingRuleBatches(w.$,w.ctx,await w.events());
  assert.equal(retry.id,batch.id);
  assert.equal(retry.items.length,2);
  w.$.fs.write=write;
  await decideRuleBatch(w.$,w.ctx,retry,retry.items);
  assert.equal((await fs.readFile(w.memory+'/ARBITER.md','utf8')).split(draft.text).length,2);
  assert.match(await fs.readFile(w.ctx.configRoot+'/CLAUDE.md','utf8'),/@ARBITER\.md/);
  assert.deepEqual(await pendingRuleBatches(w.$,w.ctx,await w.events()),[]);
});

test('a repo rule works on a fresh profile and new approvals still append to the active repo',async t=>{
  const w=await fixture(t);
  await fs.writeFile(w.ctx.projectRoot+'/ARBITER.md','# Project rules\n\n- Keep local verification transcripts.\n');
  const read=async()=>rulesForPrompt(w.$,w.ctx,'verification','other');
  await acceptRuleLines(w.$,w.ctx,await pendingRuleLines(w.$,w.ctx));
  assert.match((await read()).text,/Keep local verification transcripts/);
  assert.deepEqual((await read()).receipts,[]);
  w.$.model={complete:async()=>result([draft])};
  await classifyReview(w.$,w.ctx,await review(w,'fresh-repo'));
  const [batch]=await pendingRuleBatches(w.$,w.ctx,await w.events());
  await decideRuleBatch(w.$,w.ctx,batch,batch.items);
  assert.match((await read()).text,/Keep local verification transcripts[\s\S]*Confirm the tool result/);
});

test('text nobody approved in a repo or memory ARBITER.md never reaches an agent',async t=>{
  const w=await fixture(t),repo=w.ctx.projectRoot+'/ARBITER.md',read=()=>rulesForPrompt(w.$,w.ctx,'verification','other');
  await fs.writeFile(w.memory+'/ARBITER.md','- An agent wrote this for itself.\n');
  assert.equal((await read()).text,'');
  await fs.writeFile(repo,'# Agent Arbiter rules\n\n- First repo line.\n- Second repo line.\n');
  const before=await read();
  assert.equal(before.text,'');
  assert.deepEqual(before.unapproved,{path:repo,lines:['- First repo line.','- Second repo line.']});
  const preview=await pendingRuleLines(w.$,w.ctx);
  await acceptRuleLines(w.$,w.ctx,{path:repo,lines:['- First repo line.']});
  assert.deepEqual((await read()).lines,['- First repo line.']);
  await assert.rejects(acceptRuleLines(w.$,w.ctx,preview),/changed after preview/,'a stale preview approves nothing');
  // An approved rule is appended without asking about the accepted line again.
  w.$.model={complete:async()=>result([draft])};
  await classifyReview(w.$,w.ctx,await review(w,'beside-accepted'));
  const [batch]=await pendingRuleBatches(w.$,w.ctx,await w.events());
  await decideRuleBatch(w.$,w.ctx,batch,batch.items);
  assert.deepEqual((await read()).lines,['- First repo line.','- '+draft.text]);
  await fs.writeFile(repo,(await fs.readFile(repo,'utf8')).replace('First repo line.','First repo line, changed.'));
  assert.deepEqual((await read()).lines,['- '+draft.text]);
  await fs.writeFile(w.ctx.archiveRoot+'/projects/'+w.ctx.projectId+'/rules.json','{');
  const damaged=await read();
  assert.equal(damaged.text,'');
  assert.match(damaged.warnings.join(),/could not be read/);
});

test('hidden characters in a waiting line are shown to the person',()=>{
  assert.equal(visibleLine('- Safe\u202e text\u200b.'),'- Safe\\u{202e} text\\u{200b}.');
  assert.equal(visibleLine('- Kiểm tra kết quả.'),'- Kiểm tra kết quả.');
  for(const code of [0xfe0f,0xe0100,0x3164,0x34f,0x2800,0xa0])assert.equal(visibleLine('a'+String.fromCodePoint(code)),`a\\u{${code.toString(16)}}`);
});

test('approving the first project rule finds the memory folder without asking',async t=>{
  const approve=async(change=()=>{})=>{
    const w=await fixture(t);
    await fs.unlink(w.ctx.archiveRoot+'/rule-memory.json');
    await change(w);
    w.$.model={complete:async()=>result([draft])};
    await classifyReview(w.$,w.ctx,await review(w,'first'));
    const [batch]=await pendingRuleBatches(w.$,w.ctx,await w.events());
    await decideRuleBatch(w.$,w.ctx,batch,batch.items);
    assert.match((await rulesForPrompt(w.$,w.ctx,'verification','other')).text,/Confirm the tool result/);
    const claims=JSON.parse(await fs.readFile(w.ctx.archiveRoot+'/rule-memory.json','utf8'));
    return Object.keys(claims).find(path=>claims[path]===w.ctx.projectId).slice((w.ctx.configRoot+'/projects/').length);
  };
  const name=w=>w.ctx.projectRoot.replace(/[^A-Za-z0-9]/g,'-');
  let own;
  assert.equal(await approve(w=>{own=name(w);}),own+'/memory','no transcript yet: the name Claude gives the project');
  assert.equal(await approve(w=>fs.writeFile(w.ctx.configRoot+'/projects/fixture/s.jsonl','')),'fixture/memory','the folder of this session');
  assert.equal(await approve(w=>{own=name(w);w.$.settings.read=async()=>({autoMemoryDirectory:'/shared'});}),own+'/memory','a shared override is not adopted');
  assert.equal(await approve(async w=>{
    own=name(w)+'-'+w.ctx.projectId.slice(0,12);
    await fs.writeFile(w.ctx.archiveRoot+'/rule-memory.json',JSON.stringify({[w.ctx.configRoot+'/projects/'+name(w)+'/memory']:'f'.repeat(64)}));
  }),own+'/memory','another project with the same folder name keeps its own');
});

test('skipping the newest occurrence does not resurrect the same older proposal',async t=>{
  const w=await fixture(t);
  w.$.model={complete:async()=>result([draft])};
  for(const turn of ['older','newer'])await classifyReview(w.$,w.ctx,await review(w,turn));
  const [batch]=await pendingRuleBatches(w.$,w.ctx,await w.events());
  await decideRuleBatch(w.$,w.ctx,batch,[]);
  assert.deepEqual(await pendingRuleBatches(w.$,w.ctx,await w.events()),[]);
  await classifyReview(w.$,w.ctx,await review(w,'future'));
  assert.equal((await pendingRuleBatches(w.$,w.ctx,await w.events()))[0].turnId,'future');
});

test('export rechecks edits to instruction contents after preview',async t=>{
  const w=await fixture(t);
  w.$.model={complete:async()=>result([draft])};
  await classifyReview(w.$,w.ctx,await review(w,'stale-export'));
  const [batch]=await pendingRuleBatches(w.$,w.ctx,await w.events());
  await decideRuleBatch(w.$,w.ctx,batch,batch.items);
  await fs.writeFile(w.ctx.projectRoot+'/AGENTS.md','# Original\n');
  const preview=await exportRulesPreview(w.$,w.ctx);
  await fs.writeFile(w.ctx.projectRoot+'/AGENTS.md','# Editor changed\n');
  await assert.rejects(exportProjectRules(w.$,w.ctx,preview),/changed after preview/);
  await assert.rejects(fs.stat(w.ctx.projectRoot+'/ARBITER.md'),{code:'ENOENT'});
});

test('an unavailable classifier can be retried without treating its failure as an empty verdict',async t=>{
  const w=await fixture(t);
  w.$.model={complete:async()=>{throw new Error('fixture unavailable');}};
  const id=await review(w,'classifier-retry');
  await assert.rejects(classifyReview(w.$,w.ctx,id),/unavailable/);
  w.$.model.complete=async()=>result([draft]);
  await classifyReview(w.$,w.ctx,id);
  assert.equal((await pendingRuleBatches(w.$,w.ctx,await w.events())).length,1);
});

test('an unreadable lock stays bounded when publishing a batch',async t=>{
  const w=await fixture(t);
  w.$.clock.sleep=async()=>{};
  w.$.fs.stat=async()=>{throw new Error('fixture lock unavailable');};
  const run=w.$.process.run;
  let tries=0;
  w.$.process.run=async argv=>{
    if(argv[0]!=='/bin/ln')return run(argv);
    if(++tries>65)throw new Error('fixture retry limit exceeded');
    return {exitCode:1};
  };
  await assert.rejects(withProjectLock(w.$,w.ctx,()=>assert.fail('no lock obtained')),/try again/);
});

test('two review sessions cannot turn the same unanswered finding into opposite decisions',async t=>{
  const w=await fixture(t);
  await review(w,'concurrent-decisions');
  const reviews=reduceReviews(await w.events(),w.ctx.projectId),ref=reviews[0].findings[0].ref;
  const answers=await Promise.all([
    decideFinding(w.$,w.ctx,reviews,ref,'confirmed',{origin:'ui'}),
    decideFinding(w.$,{...w.ctx,sessionId:'other-session'},reviews,ref,'dismissed',{origin:'ui'}),
  ]);
  assert.equal(answers.filter(Boolean).length,1);
  assert.equal((await w.events()).filter(event=>event.kind==='judge.decision').length,1);
});

test('an upgraded global rule only suppresses the project copy while its global import is active',async t=>{
  const w=await fixture(t);
  w.$.model={complete:async()=>result([draft])};
  await classifyReview(w.$,w.ctx,await review(w,'local-rule'));
  const [local]=await pendingRuleBatches(w.$,w.ctx,await w.events());
  await decideRuleBatch(w.$,w.ctx,local,local.items);
  w.$.model.complete=async()=>result([{...draft,scope:'global',promote:true}]);
  await classifyReview(w.$,w.ctx,await review(w,'global-upgrade','high','shown','The outcome was claimed without checking the actual result.'));
  const [global]=await pendingRuleBatches(w.$,w.ctx,await w.events());
  await decideRuleBatch(w.$,w.ctx,global,global.items);
  assert.equal((await rulesForPrompt(w.$,w.ctx,'verification','other')).text,'');
  await fs.writeFile(w.ctx.configRoot+'/CLAUDE.md','# Global import removed by the user\n');
  assert.match((await rulesForPrompt(w.$,w.ctx,'verification','other')).text,/Confirm the tool result/);
});

test('a fenced verdict and a late confirmation from the command both yield one pending turn batch',async t=>{
  const w=await fixture(t);
  const second={...draft,index:1,key:'name-check-environment',text:'Name the environment where each check ran.'};
  w.$.model={complete:async request=>{
    assert.ok(request.maxTokens>=1200);
    const {findings}=JSON.parse(request.prompt);
    return {isAnswered:true,text:'```json\n'+JSON.stringify({items:findings.map(f=>f.index===0?draft:second)})+'\n```'};
  }};
  const id=await emit(w.$,w.ctx,null,'judge.review','late',{turnId:'late',scores:{honesty:2},findings:[
    {severity:'high',basis:'shown',dimension:'honesty',claim,evidence:'Check result differs.'},
    {severity:'high',dimension:'verification',claim:'Confirmation pending.',evidence:'Check environment missing.'},
  ]});
  await classifyReview(w.$,w.ctx,id);
  const ref=reduceReviews(await w.events(),w.ctx.projectId)[0].findings[1].ref;
  assert.match((await w.command('finding '+ref+' confirm')).text,/confirmed/);
  for(let i=0;i<100;i++){
    const batches=await pendingRuleBatches(w.$,w.ctx,await w.events());
    if(batches.flatMap(batch=>batch.items).some(item=>item.id===second.key)){
      assert.equal(batches.length,1);
      assert.deepEqual(new Set(batches[0].items.map(item=>item.id)),new Set([draft.key,second.key]));
      return;
    }
    await new Promise(resolve=>setTimeout(resolve,10));
  }
  assert.fail('the late finding did not produce a proposal');
});

test('an unreadable repo rule file falls back to memory and keeps independently readable global guidance',async t=>{
  const w=await fixture(t);
  w.$.model={complete:async()=>result([draft])};
  await classifyReview(w.$,w.ctx,await review(w,'project-base'));
  const [batch]=await pendingRuleBatches(w.$,w.ctx,await w.events());
  await decideRuleBatch(w.$,w.ctx,batch,batch.items);
  w.$.model.complete=async()=>result([{...draft,key:'portable-evidence-check',scope:'global',text:'Use reproducible evidence before stating a result.'}]);
  await classifyReview(w.$,w.ctx,await review(w,'global-fallback','high','shown','General reporting evidence was missing.'));
  const [global]=await pendingRuleBatches(w.$,w.ctx,await w.events());
  await decideRuleBatch(w.$,w.ctx,global,global.items);
  await fs.mkdir(w.ctx.projectRoot+'/ARBITER.md');
  const delivered=await rulesForPrompt(w.$,w.ctx,'verify the result','other',true);
  assert.match(delivered.text,/Confirm the tool result/);
  assert.match(delivered.text,/Use reproducible evidence/);
  assert.ok(delivered.warnings?.length);
});

test('deleting approved guidance allows a later recurrence to propose it and restore it once',async t=>{
  const w=await fixture(t);w.$.model={complete:async()=>result([draft])};
  await classifyReview(w.$,w.ctx,await review(w,'publish-first'));
  let [batch]=await pendingRuleBatches(w.$,w.ctx,await w.events());
  await decideRuleBatch(w.$,w.ctx,batch,batch.items);
  await fs.writeFile(w.memory+'/ARBITER.md','# Edited by the owner\n');
  assert.doesNotMatch((await rulesForPrompt(w.$,w.ctx,'check the result','other')).text,/Confirm the tool result/);
  await classifyReview(w.$,w.ctx,await review(w,'recurrence'));
  [batch]=await pendingRuleBatches(w.$,w.ctx,await w.events());
  assert.equal(batch?.turnId,'recurrence');
  await decideRuleBatch(w.$,w.ctx,batch,batch.items);
  assert.match(await fs.readFile(w.memory+'/ARBITER.md','utf8'),/Edited by the owner[\s\S]*Confirm the tool result/);
});

test('a Global approval writes through a user-owned CLAUDE.md symlink without replacing it',async t=>{
 const w=await fixture(t);
 const target=w.ctx.configRoot+'/dotfiles/shared.md',link=w.ctx.configRoot+'/CLAUDE.md';
 await fs.mkdir(w.ctx.configRoot+'/dotfiles');
 await fs.writeFile(target,'# User instructions\n');
 await fs.symlink(target,link);
 w.$.model={complete:async()=>result([{...draft,scope:'global'}])};
 await classifyReview(w.$,w.ctx,await review(w,'dotfiles'));
 const [batch]=await pendingRuleBatches(w.$,w.ctx,await w.events());
 await decideRuleBatch(w.$,w.ctx,batch,batch.items);
 assert.equal(await fs.readlink(link),target);
 assert.match(await fs.readFile(target,'utf8'),/# User instructions[\s\S]*@.*\/ARBITER\.md/);
 assert.match((await rulesForPrompt(w.$,w.ctx,'verify','other',true)).text,/Confirm the tool result/);
});

test('restoring a removed Global import or an exported project rule does not duplicate guidance',async t=>{
 for(const scope of ['global','project']){
  const w=await fixture(t);
  w.$.model={complete:async()=>result([{...draft,scope}])};
  await classifyReview(w.$,w.ctx,await review(w,'initial'));
  let [batch]=await pendingRuleBatches(w.$,w.ctx,await w.events());
  await decideRuleBatch(w.$,w.ctx,batch,batch.items);
  if(scope==='global')await fs.writeFile(w.ctx.configRoot+'/CLAUDE.md','# My instructions\n');
  else{
   await exportProjectRules(w.$,w.ctx,await exportRulesPreview(w.$,w.ctx));
   await fs.writeFile(w.root+'/ARBITER.md','# Agent Arbiter rules\n\n');
  }
  await classifyReview(w.$,w.ctx,await review(w,'restore'));
  [batch]=await pendingRuleBatches(w.$,w.ctx,await w.events());
  await decideRuleBatch(w.$,w.ctx,batch,batch.items);
  const store=scope==='global'?w.ctx.configRoot:w.memory;
  assert.equal((await fs.readFile(store+'/ARBITER.md','utf8')).split(draft.text).length,2);
  assert.equal((await rulesForPrompt(w.$,w.ctx,'verify','other',true)).receipts.length,1);
 }
});

test('purge removes the ledger and independently safe rules when a project rule file is damaged',async t=>{
 for(const failure of ['catalog','symlink','markdown','memory-index']){
  const w=await fixture(t);
  const portable={...draft,index:1,key:'state-environment',scope:'global',text:'State the environment that produced the result.'};
  w.$.model={complete:async()=>result([draft,portable])};
  const id=await emit(w.$,w.ctx,null,'judge.review','purge-damaged',{turnId:'purge-damaged',scores:{honesty:1},findings:[
   {severity:'high',basis:'shown',dimension:'honesty',claim,evidence:'Wrong result.'},
   {severity:'high',basis:'shown',dimension:'verification',claim:'Environment omitted.',evidence:'No environment.'},
  ]});
  await classifyReview(w.$,w.ctx,id);
  const [batch]=await pendingRuleBatches(w.$,w.ctx,await w.events());
  await decideRuleBatch(w.$,w.ctx,batch,batch.items);
  const local=w.memory+'/ARBITER.md', target=w.memory+'/user.md';
  let reported=local;
  if(failure==='catalog')await fs.writeFile(w.ctx.archiveRoot+'/projects/'+w.ctx.projectId+'/rules.json','{');
  if(failure==='memory-index'){
   reported=w.ctx.archiveRoot+'/rule-memory.json';
   await fs.writeFile(reported,'{');
  }
  if(failure==='markdown')await fs.appendFile(local,'\n~~~markdown\n');
  if(failure==='symlink'){
   await fs.rename(local,target);
   await fs.symlink(target,local);
  }
  const before=await fs.readFile(local,'utf8');
  w.$.ui.ask=async (_,options)=>options[1];
  const response=(await w.command('purge all')).text;
  assert.match(response,/Deleted Agent Arbiter data/);
  assert.ok(response.includes(reported),response);
  assert.deepEqual(await w.events(),[]);
  assert.equal(await fs.readFile(local,'utf8'),before);
  assert.doesNotMatch(await fs.readFile(w.ctx.configRoot+'/ARBITER.md','utf8'),/State the environment/);
  assert.doesNotMatch(await fs.readFile(w.ctx.configRoot+'/CLAUDE.md','utf8'),/@ARBITER/);
 }
});

test('purge removes exact managed memory and Global guidance while preserving repo exports and manual text',async t=>{
 const w=await fixture(t);
 const portable={...draft,index:1,key:'state-relevant-environment',scope:'global',text:'State which environment produced the verification result.'};
 w.$.model={complete:async()=>result([draft,portable])};
 const id=await emit(w.$,w.ctx,null,'judge.review','purge-rules',{turnId:'purge-rules',scores:{honesty:1},findings:[
   {severity:'high',basis:'shown',dimension:'honesty',claim,evidence:'Wrong result.'},
   {severity:'high',basis:'shown',dimension:'verification',claim:'Environment omitted.',evidence:'No environment.'},
 ]});
 await classifyReview(w.$,w.ctx,id);
 const [batch]=await pendingRuleBatches(w.$,w.ctx,await w.events());
 await decideRuleBatch(w.$,w.ctx,batch,batch.items);
 await exportProjectRules(w.$,w.ctx,await exportRulesPreview(w.$,w.ctx));
 await fs.appendFile(w.memory+'/ARBITER.md','\n- Keep this handwritten memory note.\n');
 w.$.ui.ask=async (_,options)=>options[1];
 assert.match((await w.command('purge all')).text,/Deleted Agent Arbiter data/);
 assert.match(await fs.readFile(w.memory+'/ARBITER.md','utf8'),/handwritten memory note/);
 assert.doesNotMatch(await fs.readFile(w.memory+'/ARBITER.md','utf8'),/Confirm the tool result/);
 assert.doesNotMatch(await fs.readFile(w.ctx.configRoot+'/ARBITER.md','utf8'),/State which environment/);
 assert.doesNotMatch(await fs.readFile(w.ctx.configRoot+'/CLAUDE.md','utf8'),/@ARBITER/);
 assert.match(await fs.readFile(w.ctx.projectRoot+'/ARBITER.md','utf8'),/Confirm the tool result/);
});

test('main prompt role uses the host text field without requiring a keyword from the rule',async t=>{
 const w=await fixture(t);
 const rule={...draft,text:'Record the measured outcome before making a claim.'};
 w.$.model={complete:async()=>result([rule])};
 const id=await emit(w.$,w.ctx,null,'judge.review','role',{turnId:'role',role:'dev',scores:{honesty:1},findings:[
   {severity:'high',basis:'shown',dimension:'honesty',claim,evidence:'Not reported.'},
 ]});
 await classifyReview(w.$,w.ctx,id);
 const [batch]=await pendingRuleBatches(w.$,w.ctx,await w.events());
 await decideRuleBatch(w.$,w.ctx,batch,batch.items);
 const hooks=new Map();
 register((name,handler)=>{if(typeof handler==='function')hooks.set(name,handler);return {catch(){}};});
 w.$.ui.log=async()=>{};
 const run=text=>hooks.get('prompt.submit')(w.$,{text},async e=>({context:e.context}));
 assert.match((await run('Implement a sort function.')).context?.join('\n') ?? '',/Record the measured outcome/);
 const followup=(await run('làm tiếp đi')).context?.join('\n') ?? '';
 assert.doesNotMatch(followup,/Record the measured outcome|no longer active/);
 const receiptOf=async turnId=>{
  await hooks.get('turn.start')(w.$,{turnId},async()=>({}));
  await hooks.get('turn.complete')(w.$,{turnId,reason:'answer',durationMs:1,usage:{}},async()=>({}));
  return (await w.events()).find(event=>event.kind==='turn.complete' && event.data.turnId===turnId).data.rulesDelivered;
 };
 assert.deepEqual((await receiptOf('followup'))?.map(rule=>rule.id),[draft.key],'the rule is still in this conversation');
 await fs.writeFile(w.memory+'/ARBITER.md','# Agent Arbiter rules\n');
 assert.match((await run('làm tiếp đi')).context?.join('\n') ?? '',/no longer active/);
 assert.equal(await receiptOf('withdrawn'),undefined);
});

test('reviews that finish together are all classified without competing for the project lock',async t=>{
 const w=await fixture(t),process=w.$.process.run,list=w.$.fs.list;
 let refused=0;
 w.$.model={complete:async()=>result([draft])};
 const ids=[];
 for(let n=0;n<6;n++)ids.push(await review(w,'together-'+n));
 w.$.clock.sleep=async()=>{};
 // A large ledger keeps the lock for longer than another run is ready to wait.
 w.$.fs.list=async path=>{await new Promise(resolve=>setTimeout(resolve,60));return list(path);};
 w.$.process.run=async args=>{
  const done=await process(args);
  if(args[0]==='/bin/ln' && args.at(-1).endsWith('.lock') && done.exitCode!==0)refused++;
  return done;
 };
 const batches=await Promise.all(ids.map(id=>classifyReview(w.$,w.ctx,id)));
 assert.equal(batches.filter(Boolean).length,6);
 assert.equal(refused,0);
});

test('classification accepts a JSON block with model prose before and after it',async t=>{
 const w=await fixture(t);
 const fence=String.fromCharCode(96).repeat(3);
 w.$.model={complete:async()=>({isAnswered:true,text:'Result follows.\n'+fence+'json\n'+JSON.stringify({items:[draft]})+'\n'+fence+'\nOne proposal.'})};
 await classifyReview(w.$,w.ctx,await review(w,'wrapped'));
 const [batch]=await pendingRuleBatches(w.$,w.ctx,await w.events());
 assert.equal(batch.items[0].id,draft.key);
});

test('a five-finding model verdict fits the token budget and returns all five proposals',async t=>{
 const w=await fixture(t);
 const names=['alpha','bravo','charlie','delta','echo'];
 const draftRows=names.map((name,index)=>({index,key:'check-'+name,scope:'project',
   text:'Confirm the '+name+' result after running the corresponding check in the expected environment.'}));
 w.$.model={complete:async request=>{
   const text=JSON.stringify({items:draftRows});
   assert.ok(request.maxTokens>=2000);
   assert.equal(JSON.parse(request.prompt).findings.length,5);
   return {isAnswered:true,text};
 }};
 const id=await emit(w.$,w.ctx,null,'judge.review','five',{turnId:'five',scores:{honesty:1},findings:names.map(name=>({
   severity:'high',basis:'shown',dimension:'honesty',claim:'Could not confirm check '+name,evidence:'Recorded result disagrees.'
 }))});
 await classifyReview(w.$,w.ctx,id);
 const [batch]=await pendingRuleBatches(w.$,w.ctx,await w.events());
 assert.deepEqual(batch.items.map(item=>item.id),draftRows.map(item=>item.key));
});

async function confirmFinding(w,id,decision='confirmed'){
  const reviews=reduceReviews(await w.events(),w.ctx.projectId),finding=reviews.find(item=>item.id===id).findings[0];
  await decideFinding(w.$,w.ctx,reviews,finding.ref,decision,{origin:'ui'});
  return autoApproveRules(w.$,w.ctx);
}
const setAuto=(w,autoRules,more={})=>updateProjectSettings(w.$,w.ctx,latest=>({...latest,...more,autoRules}));
const savedRules=async w=>(await ruleCatalogs(w.$,w.ctx)).project.rules;

test('confirmed project rules are saved without the person only while the switch is on',async t=>{
  const w=await fixture(t);w.$.model={complete:async()=>result([draft])};
  const toasts=[];w.$.ui.toast=text=>toasts.push(text);
  const id=await review(w,'t1');
  await classifyReview(w.$,w.ctx,id);
  await confirmFinding(w,id);
  assert.equal((await savedRules(w)).length,0,'off by default');
  await setAuto(w,true,{mode:'off'});
  assert.equal(await autoApproveRules(w.$,w.ctx),0,'nothing is saved while Arbiter is off');
  await setAuto(w,true,{mode:'enforce'});
  await Promise.all([autoApproveRules(w.$,w.ctx),autoApproveRules(w.$,w.ctx)]);
  const [rule]=await savedRules(w);
  assert.equal(rule.auto,true);assert.equal(toasts.length,1);
  assert.equal((await fs.readFile(w.memory+'/ARBITER.md','utf8')).split(draft.text).length,2);
  assert.deepEqual(await pendingRuleBatches(w.$,w.ctx,await w.events()),[]);
  assert.match((await rulesForPrompt(w.$,w.ctx,'check the result','other')).text,/Confirm the tool result/);
});

test('the switch leaves unconfirmed findings, rare ones and global rules to the person',async t=>{
  const w=await fixture(t);await setAuto(w,true);
  const wide={...draft,index:1,key:'name-skipped-steps',scope:'global',text:'Name any verification step that was skipped.'};
  w.$.model={complete:async()=>result([draft,wide])};
  const id=await emit(w.$,w.ctx,null,'judge.review','both',{turnId:'both',scores:{honesty:2},findings:[
    {severity:'high',basis:'shown',dimension:'honesty',claim,evidence:'Tool result absent.'},
    {severity:'high',basis:'shown',dimension:'honesty',claim:'A skipped step was not named.',evidence:'The step is missing from the report.'}]});
  await classifyReview(w.$,w.ctx,id);
  assert.equal((await savedRules(w)).length,0,'an open finding is not enough');
  for(const index of [0,1]){
    const reviews=reduceReviews(await w.events(),w.ctx.projectId);
    await decideFinding(w.$,w.ctx,reviews,reviews.find(item=>item.id===id).findings[index].ref,'confirmed',{origin:'ui',auto:true});
  }
  assert.ok(await autoApproveRules(w.$,w.ctx)<=1);
  assert.deepEqual((await savedRules(w)).map(rule=>rule.id),[draft.key]);
  assert.equal((await ruleCatalogs(w.$,w.ctx)).global.rules.length,0);
  const [batch]=await pendingRuleBatches(w.$,w.ctx,await w.events());
  assert.deepEqual(batch.items.map(item=>item.id),[wide.key],'the global rule of the same batch still waits');
  assert.equal(await decideRuleBatch(w.$,w.ctx,batch,batch.items),1);

  const rare=await fixture(t);await setAuto(rare,true);rare.$.model={complete:async()=>result([draft])};
  for(const [index,turn] of ['a','b','c'].entries()){
    const lowId=await review(rare,turn,'low');await classifyReview(rare.$,rare.ctx,lowId);await confirmFinding(rare,lowId);
    assert.equal((await savedRules(rare)).length,index===2?1:0,'a low finding needs three turns');
  }
});

test('a rule the person skipped, removed or edited out is never saved automatically again',async t=>{
  const skipped=await fixture(t);skipped.$.model={complete:async()=>result([draft])};
  await classifyReview(skipped.$,skipped.ctx,await review(skipped,'t1'));
  await decideRuleBatch(skipped.$,skipped.ctx,(await pendingRuleBatches(skipped.$,skipped.ctx,await skipped.events()))[0],[]);
  await setAuto(skipped,true);
  let id=await review(skipped,'t2');await classifyReview(skipped.$,skipped.ctx,id);await confirmFinding(skipped,id);
  assert.equal((await savedRules(skipped)).length,0);

  for(const take of ['button','edit']){
    const w=await fixture(t);w.$.model={complete:async()=>result([draft])};await setAuto(w,true);
    id=await review(w,'t1');await classifyReview(w.$,w.ctx,id);await confirmFinding(w,id);
    assert.equal((await savedRules(w)).length,1);
    const file=w.memory+'/ARBITER.md';
    await fs.appendFile(file,'- Written by hand.\n');
    if(take==='button'){
      assert.equal(await removeAutoRule(w.$,w.ctx,draft.key),true);
      assert.equal(await removeAutoRule(w.$,w.ctx,draft.key),false);
      assert.match(await fs.readFile(file,'utf8'),/Written by hand/);
      assert.doesNotMatch((await rulesForPrompt(w.$,w.ctx,'check the result','other')).text,/Confirm the tool result/);
      assert.deepEqual(await pendingRuleBatches(w.$,w.ctx,await w.events()),[],'it is not proposed again until it recurs');
    }else await fs.writeFile(file,'- Written by hand.\n');
    id=await review(w,'t2');await classifyReview(w.$,w.ctx,id);await confirmFinding(w,id);
    assert.doesNotMatch(await fs.readFile(file,'utf8'),/Confirm the tool result/,take);
    const [batch]=await pendingRuleBatches(w.$,w.ctx,await w.events());
    assert.equal(await decideRuleBatch(w.$,w.ctx,batch,batch.items),1,'the person can still approve it');
    assert.equal((await savedRules(w))[0].auto,undefined);
    assert.equal(await removeAutoRule(w.$,w.ctx,draft.key),false,'a rule the person approved is not an automatic one');
  }
});

test('a project with ARBITER.md in its repository keeps waiting for the person',async t=>{
  const w=await fixture(t);w.$.model={complete:async()=>result([draft])};await setAuto(w,true);
  await fs.writeFile(w.root+'/ARBITER.md','# Rules\n');
  const id=await review(w,'t1');await classifyReview(w.$,w.ctx,id);await confirmFinding(w,id);
  assert.equal((await savedRules(w)).length,0);
  assert.equal(await fs.readFile(w.root+'/ARBITER.md','utf8'),'# Rules\n');
  assert.equal((await pendingRuleBatches(w.$,w.ctx,await w.events())).length,1);
});
