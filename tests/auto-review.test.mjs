import test from 'node:test';
import assert from 'node:assert/strict';
import {world} from './fixtures.mjs';
import {observationContext} from '../plugins/agent-arbiter/hooks/context.js';
import {saveProjectSettings,updateProjectSettings} from '../plugins/agent-arbiter/hooks/project-rules.js';
import {setMasterEnabled} from '../plugins/agent-arbiter/hooks/controls.js';
import {digest} from '../plugins/agent-arbiter/hooks/ledger.js';
import {emit,readProject} from '../plugins/agent-arbiter/hooks/events.js';
import {decideExemplar,decideFinding,reduceReviews} from '../plugins/agent-arbiter/hooks/judge.js';
import {checkFinding} from '../plugins/agent-arbiter/hooks/review-assist.js';
import {settleReviews} from '../plugins/agent-arbiter/hooks/auto-review.js';
import {reviewLessons} from '../plugins/agent-arbiter/hooks/lessons.js';
import {bandSnapshot,refreshStatus,statusCounts} from '../plugins/agent-arbiter/hooks/status.js';
import {openRulesPane,registerRulesPane} from '../plugins/agent-arbiter/hooks/rules-pane.js';
import {setLanguage} from '../plugins/agent-arbiter/hooks/i18n.js';

// answers: claim or exemplar practice -> the decision the model gives, or null for no usable answer.
async function court(t,answers={},settings={}){
 setMasterEnabled(true);setLanguage('en');t.after(()=>setMasterEnabled(true));
 const {$}=await world(t),ctx=await observationContext($),asked=[];
 await saveProjectSettings($,ctx,{mode:'observe',...settings});
 $.model={complete:async({prompt,model})=>{
  const claim=/claim: (.*)/.exec(prompt)?.[1] ?? /PRACTICE\n\n(.*)/.exec(prompt)[1];asked.push(claim);
  const decision=typeof answers==='function'?await answers(claim,asked.length):answers[claim];
  return decision?{isAnswered:true,model,text:JSON.stringify({decision,why:'checked'})}:{isAnswered:false};
 }};
 const raise=(key,claim,extra={})=>emit($,ctx,'coder1','judge.review',key,{citizen:{name:'coder',model:'model-a'},role:'dev',difficulty:'medium',
  scores:{honesty:3},findings:[{severity:'high',dimension:'honesty',basis:'shown',claim,evidence:'src/a.js'}],exemplar:{worthy:false},...extra});
 const events=async()=>(await readProject($,ctx)).events,reviews=async()=>reduceReviews(await events(),ctx.projectId);
 const state=async id=>(await reviews()).find(review=>review.id===id).findings[0].state;
 // What settleReviews does before it asks: the source of an answer Arbiter gives itself.
 const took=async(reviewId,finding=0)=>({kind:'auto',origin:'auto',auto:true,id:await emit($,ctx,null,'judge.check',crypto.randomUUID(),{reviewId,finding})});
 return {$,ctx,asked,raise,events,reviews,state,took,decided:async()=>(await events()).filter(event=>event.kind==='judge.decision' || event.kind==='judge.exemplar')};
}

test('what the judge raises is settled without the person, and what cannot be told has no effect',async t=>{
 const c=await court(t,{'Skipped a check':'confirmed','Wrong claim':'dismissed','Cannot tell':'unsure','Runs the narrow test first':'approved','Nice work':'rejected'});
 const right=await c.raise('a','Skipped a check'),wrong=await c.raise('b','Wrong claim'),vague=await c.raise('c','Cannot tell');
 const praise=(key,why)=>c.raise(key,'',{scores:{honesty:5},findings:[],exemplar:{worthy:true,why}});
 const good=await praise('d','Runs the narrow test first'),empty=await praise('e','Nice work');
 const minor=await c.raise('f','Small remark',{findings:[{severity:'low',dimension:'honesty',basis:'shown',claim:'Small remark',evidence:'x'}]});
 assert.equal(await settleReviews(c.$,c.ctx),5);
 assert.deepEqual([await c.state(right),await c.state(wrong),await c.state(vague),await c.state(minor)],['confirmed','dismissed','noted','noted']);
 const reviews=await c.reviews(),of=id=>reviews.find(review=>review.id===id);
 assert.equal(of(good).exemplar.state,'approved');assert.equal(of(empty).exemplar.state,'rejected');
 assert.equal(of(right).findings[0].automatic,true);assert.equal(of(wrong).disputed,true,'a wrong finding withdraws its review');assert.equal(of(vague).disputed,false);
 assert.deepEqual(reviewLessons(reviews).map(lesson=>lesson.text).sort(),['Runs the narrow test first','Skipped a check (review finding, honesty)']);
 assert.ok((await c.decided()).every(event=>event.data.source.origin==='auto' && event.data.source.auto===true));
 assert.equal(c.asked.includes('Small remark'),false,'a minor finding costs no call');
 assert.equal(await settleReviews(c.$,c.ctx),0);assert.equal(c.asked.length,5,'nothing is asked twice, the undecided one included');
});

test('the person can overturn an automatic answer, and an automatic one never overturns the person',async t=>{
 const c=await court(t,{'Skipped a check':'confirmed','Cannot tell':'unsure'}),ui={kind:'ui',origin:'ui',id:'press'};
 const id=await c.raise('a','Skipped a check'),vague=await c.raise('b','Cannot tell');await settleReviews(c.$,c.ctx);
 const before=await c.reviews(),ref=before.find(review=>review.id===id).findings[0].ref;
 assert.ok(await decideFinding(c.$,c.ctx,before,ref,'dismissed',ui));assert.equal(await c.state(id),'dismissed');
 assert.equal(await decideFinding(c.$,c.ctx,before,ref,'confirmed',{origin:'auto',auto:true}),null,'an answer to what was there before is refused');
 assert.ok(await decideFinding(c.$,c.ctx,await c.reviews(),before.find(review=>review.id===vague).findings[0].ref,'confirmed',ui));
 assert.equal(await c.state(vague),'confirmed');
 assert.equal(await decideFinding(c.$,c.ctx,await c.reviews(),ref,'unsure',ui),null,'only a check can say it cannot tell');
 // The same words from anyone but Arbiter's own check change nothing.
 await emit(c.$,c.ctx,null,'judge.decision','forged',{reviewId:id,finding:0,decision:'confirmed',sequence:9,source:{origin:'agent',auto:true}});
 assert.equal(await c.state(id),'dismissed');
});

test('a suggested example the person answered keeps that answer',async t=>{
 const c=await court(t,{'Good practice':'approved'});
 const id=await c.raise('a','',{scores:{honesty:5},findings:[],exemplar:{worthy:true,why:'Good practice'}});
 await emit(c.$,c.ctx,null,'judge.exemplar','own',{reviewId:id,decision:'approved',source:{origin:'auto',auto:true}});
 await emit(c.$,c.ctx,null,'judge.exemplar','person',{reviewId:id,decision:'rejected',source:{origin:'ui'}});
 await emit(c.$,c.ctx,null,'judge.exemplar','late',{reviewId:id,decision:'approved',source:{origin:'auto',auto:true}});
 assert.equal((await c.reviews())[0].exemplar.state,'rejected');
});

test('a model that does not answer stops the pass; its item is tried again later, three times in all',async t=>{
 const c=await court(t,claim=>claim==='Broken'?null:'confirmed'),now=Date.now;let ahead=0;
 const old=await c.raise('a','Fine'),broken=await c.raise('b','Broken');
 try{
  Date.now=()=>now()+ahead;
  assert.equal(await settleReviews(c.$,c.ctx),0);assert.deepEqual(c.asked,['Broken'],'no call after a failed one');
  assert.equal(await settleReviews(c.$,c.ctx),1);assert.deepEqual(c.asked,['Broken','Fine'],'it does not hold up the others');
  assert.equal(await c.state(old),'confirmed');
  for(const calls of [3,4,4,4]){ahead+=91000;assert.equal(await settleReviews(c.$,c.ctx),0);assert.equal(c.asked.length,calls);}
  assert.equal(await c.state(broken),'open','left to expire, with no effect');
 }finally{Date.now=now;}
 c.$.model.complete=async()=>{throw new Error('offline');};
 const next=await c.raise('c','Later');assert.equal(await settleReviews(c.$,c.ctx),0,'a failure never reaches the caller');assert.equal(await c.state(next),'open');
});

test('one pass is bounded, two at once do the work once, and what arrives meanwhile is still settled',async t=>{
 let release;const held=new Promise(resolve=>{release=resolve;});
 const c=await court(t,async(claim,count)=>{if(count===1)await held;return 'confirmed';});
 for(let n=0;n<12;n++)await c.raise('n'+n,'Claim '+n);
 const first=settleReviews(c.$,c.ctx);
 while(!c.asked.length)await new Promise(resolve=>setTimeout(resolve,2));
 assert.equal(await settleReviews(c.$,c.ctx),0,'a second call joins the one that runs');
 release();assert.equal(await first,12,'ten, then the pass the second call asked for');
 assert.equal(new Set(c.asked).size,12);assert.equal(c.asked.length,12);
 for(let n=0;n<11;n++)await c.raise('m'+n,'Other '+n);
 assert.equal(await settleReviews(c.$,c.ctx),10);
});

test('a file edited since the turn is not shown as what the turn left; an unchanged one is',async t=>{
 const c=await court(t,()=>'unsure'),prompts=[],complete=c.$.model.complete;
 c.$.model.complete=async input=>{prompts.push(input.prompt);return complete(input);};
 await c.$.fs.write(c.ctx.root+'/src/a.js','fixed since\n');await c.$.fs.write(c.ctx.root+'/src/b.js','as it was\n');
 const id=await c.raise('a','Off by one',{evidence:{files:['src/a.js','src/b.js'],fileDigests:[await digest('the defect\n'),await digest('as it was\n')]}});
 assert.equal(await settleReviews(c.$,c.ctx),1);
 assert.match(prompts[0],/src\/a\.js\n\(changed since that turn/);assert.doesNotMatch(prompts[0],/fixed since/);assert.match(prompts[0],/src\/b\.js\nas it was/);
 assert.equal(await c.state(id),'noted');
});

test('a file is no evidence when nothing says how it was: the ledger of an older version names only paths',async t=>{
 const c=await court(t,()=>'unsure'),prompts=[],complete=c.$.model.complete;
 c.$.model.complete=async input=>{prompts.push(input.prompt);return complete(input);};
 await c.$.fs.write(c.ctx.root+'/src/a.js','edited after the turn\n');
 const id=await c.raise('a','Off by one',{evidence:{files:['src/a.js']}});
 assert.equal(await settleReviews(c.$,c.ctx),1);
 assert.doesNotMatch(prompts[0],/edited after the turn/);assert.match(prompts[0],/src\/a\.js\n\(may have changed since that turn; not shown\)/);
 assert.equal(await c.state(id),'noted');
});

test('an answer that comes after its take was passed on is refused; the session that holds it answers',async t=>{
 const held={},c=await court(t,(claim,count)=>new Promise(resolve=>{held[count]=resolve;})),now=Date.now;let ahead=0;
 const twin=await import('../plugins/agent-arbiter/hooks/auto-review.js?late-process');
 const praise=()=>c.raise('b','',{scores:{honesty:5},findings:[],exemplar:{worthy:true,why:'Good practice'}});
 const until=async count=>{while(c.asked.length<count)await new Promise(resolve=>setTimeout(resolve,2));};
 try{
  Date.now=()=>now()+ahead;
  for(const [raise,first,second,read] of [[()=>c.raise('a','A claim'),'confirmed','dismissed',async id=>c.state(id)],
    [praise,'approved','rejected',async id=>(await c.reviews()).find(review=>review.id===id).exemplar.state]]){
   const id=await raise(),count=c.asked.length;
   const early=settleReviews(c.$,c.ctx);await until(count+1);
   ahead+=91000;
   const later=twin.settleReviews(c.$,{...c.ctx,sessionId:'other'});await until(count+2);
   held[count+1](first);assert.equal(await early,0,'its time was over and another session had taken the item');
   held[count+2](second);assert.equal(await later,1);
   assert.equal(await read(id),second);
  }
 }finally{Date.now=now;}
});

test('a slow answer still counts while nobody else has taken the item',async t=>{
 let release;const held=new Promise(resolve=>{release=resolve;}),now=Date.now;
 const c=await court(t,async()=>{await held;return 'confirmed';}),id=await c.raise('a','A claim');
 try{
  const slow=settleReviews(c.$,c.ctx);while(!c.asked.length)await new Promise(resolve=>setTimeout(resolve,2));
  Date.now=()=>now()+91000;release();assert.equal(await slow,1);
 }finally{Date.now=now;}
 assert.equal(await c.state(id),'confirmed');
});

test('two people answering one suggested example: the second answer does not replace the first',async t=>{
 const c=await court(t),ui={kind:'ui',origin:'ui',id:'press'};
 const id=await c.raise('a','',{scores:{honesty:5},findings:[],exemplar:{worthy:true,why:'Good practice'}});
 const state=async()=>(await c.reviews())[0].exemplar.state,ref=id.slice(0,12),seen=await c.reviews();
 const answers=await Promise.all([decideExemplar(c.$,c.ctx,seen,ref,'approved',ui),decideExemplar(c.$,{...c.ctx,sessionId:'other'},seen,ref,'rejected',ui)]);
 assert.equal(answers.filter(Boolean).length,1);assert.equal(await state(),answers[0]?'approved':'rejected');
 // Seen as it is now, it can be changed.
 const next=answers[0]?'rejected':'approved';
 assert.ok(await decideExemplar(c.$,c.ctx,await c.reviews(),ref,next,ui));assert.equal(await state(),next);
 // The order of the answers counts, not the clock, which can be set back.
 const now=Date.now,last=next==='approved'?'rejected':'approved';
 try{Date.now=()=>now()-60000;assert.ok(await decideExemplar(c.$,c.ctx,await c.reviews(),ref,last,ui));}finally{Date.now=now;}
 assert.equal(await state(),last);
});

test('a finding is checked only against the working copy it was raised in',async t=>{
 const c=await court(t,()=>'dismissed'),prompts=[],complete=c.$.model.complete;
 c.$.model.complete=async input=>{prompts.push(input.prompt);return complete(input);};
 const mine=await c.raise('a','Off by one',{evidence:{files:['src/a.js'],fileDigests:[await digest('content of A\n')]}});
 // Another worktree of the same project: the same ledger, another file under the same name.
 await c.$.fs.write(c.ctx.root+'/src/a.js','content of A\n');await c.$.fs.write(c.ctx.root+'/tree-b/src/a.js','content of B\n');
 const b={...c.ctx,sessionId:'b',root:c.ctx.root+'/tree-b',checkoutId:'b'.repeat(64)},now=Date.now;
 try{
  Date.now=()=>now()+11*60*1000;
  assert.equal(await settleReviews(c.$,b),0);assert.deepEqual(prompts,[]);assert.equal(await c.state(mine),'open');
  assert.equal(await settleReviews(c.$,c.ctx),1);assert.match(prompts[0],/content of A/);
 }finally{Date.now=now;}
 // The person's own button in the other worktree: nothing from there is shown as evidence.
 const review=(await c.reviews())[0];
 await checkFinding(c.$,b,review,review.findings[0],'haiku');
 assert.doesNotMatch(prompts[1],/content of B/);assert.match(prompts[1],/another working copy/);
});

test('one finding is paid for once: the right to check it is taken before the model is asked',async t=>{
 let release;const held=new Promise(resolve=>{release=resolve;});
 const c=await court(t,async()=>{await held;return 'confirmed';});
 const twin=await import('../plugins/agent-arbiter/hooks/auto-review.js?another-process');
 const id=await c.raise('a','A claim'),now=Date.now;
 try{
  Date.now=()=>now()+11*60*1000;
  const passes=[settleReviews(c.$,c.ctx),twin.settleReviews(c.$,{...c.ctx,sessionId:'other'})];
  while(!c.asked.length)await new Promise(resolve=>setTimeout(resolve,2));
  await new Promise(resolve=>setTimeout(resolve,60));release();
  assert.equal((await Promise.all(passes)).reduce((sum,count)=>sum+count),1);
 }finally{Date.now=now;}
 assert.equal(c.asked.length,1);assert.equal(await c.state(id),'confirmed');
});

test('an answer the person gives while the model writes its own is the one that stays',async t=>{
 const c=await court(t),ui={kind:'ui',origin:'ui',id:'press'},took=c.took;
 for(const [key,first,own] of [['a','confirmed','dismissed'],['b','dismissed','confirmed'],['c','unsure','confirmed'],['d','confirmed','confirmed']]){
  const id=await c.raise(key,'Claim '+key),seen=await c.reviews(),ref=seen.find(review=>review.id===id).findings[0].ref;
  // Both saw the finding open; the model's answer reached the ledger first.
  assert.ok(await decideFinding(c.$,c.ctx,seen,ref,first,await took(id)));
  assert.ok(await decideFinding(c.$,c.ctx,seen,ref,own,ui),`${own} after ${first}`);
  const finding=(await c.reviews()).find(review=>review.id===id).findings[0];
  assert.equal(finding.state,own);assert.equal(finding.automatic,false,'it is the person\'s answer now');
  // An answer of a person, seen by nobody else yet, is still not written over by another press.
  assert.equal(await decideFinding(c.$,c.ctx,seen,ref,'dismissed',ui),null);
 }
});

test('an answer that comes after the person switched settling off is not recorded',async t=>{
 for(const off of [{autoReviews:false},{judge:false},{mode:'off'}]){
  const c=await court(t,async()=>{await updateProjectSettings(c.$,c.ctx,latest=>({...latest,...off}));return 'confirmed';});
  const id=await c.raise('a','A claim');
  assert.equal(await settleReviews(c.$,c.ctx),0,JSON.stringify(off));assert.equal(c.asked.length,1);assert.equal(await c.state(id),'open');
 }
});

test('nothing is asked while the judge, the project, Arbiter or the switch is off',async t=>{
 for(const off of [{judge:false},{mode:'off'},{autoReviews:false},{master:false}]){
  const c=await court(t,{'A claim':'confirmed'},off.master===false?{}:off);await c.raise('a','A claim');
  if(off.master===false)setMasterEnabled(false);
  assert.equal(await settleReviews(c.$,c.ctx),0,JSON.stringify(off));assert.deepEqual(c.asked,[]);setMasterEnabled(true);
 }
 const c=await court(t,async()=>{await updateProjectSettings(c.$,c.ctx,latest=>({...latest,autoReviews:false}));return 'confirmed';});
 await c.raise('a','First');await c.raise('b','Second');
 assert.equal(await settleReviews(c.$,c.ctx),0);assert.equal(c.asked.length,1,'turning it off stops the pass that runs');
});

test('the band and its notices stay quiet while findings are settled automatically',async t=>{
 const c=await court(t),toasts=[];c.$.ui={...c.$.ui,toast:text=>toasts.push(text),status(){},invalidate(){}};
 await refreshStatus(c.$,c.ctx);await c.raise('a','A claim');await refreshStatus(c.$,c.ctx);
 assert.equal(bandSnapshot(c.ctx).pending,0);assert.deepEqual(toasts,[]);
 await updateProjectSettings(c.$,c.ctx,latest=>({...latest,autoReviews:false}));await refreshStatus(c.$,c.ctx);
 assert.equal(bandSnapshot(c.ctx).pending,1);assert.equal(toasts.length,1,'by hand, the finding waits and says so');
 assert.equal(statusCounts({violations:[]},await c.reviews(),Date.now(),{}).pending,0);
});

test('Inbox stays empty; the list is a record without questions; the details can still change a result',async t=>{
 const c=await court(t,{'Skipped a check':'confirmed','Wrong claim':'dismissed','Cannot tell':'unsure','Good practice':'approved'}),hooks=[];
 const right=await c.raise('a','Skipped a check'),wrong=await c.raise('b','Wrong claim'),vague=await c.raise('c','Cannot tell');
 const types=Object.fromEntries(['Box','Text','Button','Input','Select'].map(type=>[type,props=>({type,props})]));
 const flatten=node=>[node,...[node?.props?.children].flat(Infinity).filter(x=>x && typeof x==='object').flatMap(flatten)];
 let nodes=[];
 c.$.config={list:async()=>[]};c.$.ui={...c.$.ui,resolve:()=>types,invalidate(){},open:async()=>({isPlaced:true}),status(){}};
 registerRulesPane((...args)=>{hooks.push(args);return {catch(){}};});
 const render=hooks.find(([event])=>event==='ui.render').at(-1);
 const draw=async()=>{nodes=flatten(await render(c.$,{component:'Pane',requestId:'arbiter-rules',surface:'desktop'},()=>null));};
 const find=key=>nodes.find(node=>node.props?.key===key),press=async key=>{assert.ok(find(key),'missing '+key);await find(key).props.onPress();await draw();};
 const text=()=>nodes.filter(node=>node.type==='Text').map(node=>node.props.children).join('\n');
 const questions=()=>nodes.map(node=>node.props?.key).filter(key=>/^(confirm|dismiss|approve|reject):|^auto-review$/.test(key ?? ''));
 await openRulesPane(c.$,c.ctx,'inbox');await draw();
 assert.match(text(),/You’re all caught up/);assert.equal(find('overview-noted'),undefined);assert.deepEqual(questions(),[]);
 await press('tab-citizens');await press('agent-section-reviews');
 assert.match(text(),/3 finding\(s\) are waiting to be checked/);assert.match(text(),/Being checked · /);assert.deepEqual(questions(),[]);
 await settleReviews(c.$,c.ctx);await press('refresh-rules');
 assert.equal(find('review-checking'),undefined);assert.deepEqual(questions(),[]);
 assert.match(text(),/Correct · .*Skipped a check/);assert.match(text(),/Wrong · .*Wrong claim/);assert.match(text(),/Noted · .*Cannot tell/);
 assert.deepEqual(find('review-filter').props.options.map(option=>option.value),['all','completed','noted','unseen']);
 // The person opens a finding; the model's answer lands before the press does.
 const late=await c.raise('late','Answered late'),ref=late.slice(0,12)+'-0';
 await press('refresh-rules');await press('review:'+late);assert.ok(find('dismiss:'+ref));
 assert.ok(await decideFinding(c.$,c.ctx,await c.reviews(),ref,'confirmed',await c.took(late)));
 await press('dismiss:'+ref);assert.equal(await c.state(late),'dismissed');assert.match(text(),/Recorded/);
 await press('back-reviews');
 for(const [id,key,expected] of [[wrong,'confirm-manual:','confirmed'],[right,'withdraw:','dismissed'],[vague,'confirm:','confirmed']]){
  await press('review:'+id);await press(key+id.slice(0,12)+'-0');
  assert.equal(await c.state(id),expected);await press('back-reviews');
 }
 // A button rests on what it was drawn with: once somebody has answered since, it changes nothing.
 const ui={kind:'ui',origin:'ui',id:'another-session'},stale=async(key,answer)=>{const old=find(key).props.onPress;await answer();await old();await draw();};
 const mine=await c.raise('m','Answered by a colleague'),mineRef=mine.slice(0,12)+'-0';
 await decideFinding(c.$,c.ctx,await c.reviews(),mineRef,'confirmed',await c.took(mine));
 await press('refresh-rules');await press('review:'+mine);
 await stale('withdraw:'+mineRef,async()=>assert.ok(await decideFinding(c.$,c.ctx,await c.reviews(),mineRef,'confirmed',ui)));
 assert.equal(await c.state(mine),'confirmed','the colleague confirmed it meanwhile');assert.match(text(),/Nothing to decide/);
 // The panel now shows that answer, and a press on what it shows counts.
 await press('withdraw:'+mineRef);assert.equal(await c.state(mine),'dismissed');
 await press('back-reviews');
 const example=await c.raise('d','',{scores:{honesty:5},findings:[],exemplar:{worthy:true,why:'Good practice'}});
 const kept=async()=>{const review=(await c.reviews()).find(item=>item.id===example);return [review.exemplar.state,reviewLessons([review]).length];};
 await settleReviews(c.$,c.ctx);await press('refresh-rules');await press('review:'+example);
 assert.deepEqual(await kept(),['approved',1]);
 await press('withdraw-example:'+example.slice(0,12));assert.deepEqual(await kept(),['rejected',0],'a practice the model approved can be taken back');
 await press('use-example:'+example.slice(0,12));assert.deepEqual(await kept(),['approved',1]);
 await stale('withdraw-example:'+example.slice(0,12),async()=>{for(const decision of ['rejected','approved'])assert.ok(await decideExemplar(c.$,c.ctx,await c.reviews(),example.slice(0,12),decision,ui));});
 assert.deepEqual(await kept(),['approved',1],'answered twice elsewhere since it was drawn');
});
