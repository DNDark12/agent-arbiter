import { world } from './fixtures.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { join } from 'node:path';
import { observing } from '../plugins/agent-arbiter/hooks/controls.js';

const grant={action:'git.commit',target:'main',environment:'local',scope:{kind:'session',id:'s'}};
const request={action:'git.commit',target:'main',environment:'local',requestedApproval:true};
test('human grant persists, is reused, and revocation removes authority',async t=>{
 const {command}=await world(t);
 const made=JSON.parse((await command('grant '+JSON.stringify(grant))).text);
 assert.ok(made.grantId);
 for(let i=0;i<2;i++)assert.equal(JSON.parse((await command('check '+JSON.stringify(request))).text).decision.outcome,'allow');
 await command('revoke '+made.grantId);
 assert.notEqual(JSON.parse((await command('check '+JSON.stringify(request))).text).decision.outcome,'allow');
});
test('plugin/SDK cannot forge grants, modes or law approvals',async t=>{
 const {command}=await world(t);
 for(const origin of ['plugin','sdk','scheduled-trigger','unclassified']){
  assert.match((await command('grant '+JSON.stringify(grant),origin)).text,/human/i);
  assert.match((await command('off',origin)).text,/human/i);
 }
});
test('UI Deny/dismiss/no answer never creates a grant',async t=>{
 const {$,command}=await world(t);
 for(const response of ['Deny','',null]){
  $.ui.ask=async()=>response;
  assert.equal(JSON.parse((await command('request '+JSON.stringify(grant))).text).granted,false);
 }
 $.ui.ask=async()=>{throw new Error('dismissed')};
 assert.equal(JSON.parse((await command('request '+JSON.stringify(grant))).text).granted,false);
 assert.deepEqual(JSON.parse((await command('grants')).text).grants,[]);
});
test('off stops collection even if mode persistence fails; failed enable does not claim success',async t=>{
 const {$,command}=await world(t);
 $.fs.write=async()=>{throw new Error('disk unavailable')};
 assert.match((await command('off')).text,/off/i);
 assert.equal(await observing($),false);
 assert.match((await command('mode enforce')).text,/failed|storage/i);
 assert.equal(await observing($),false);
});

test('approved project law wins over grants and source changes withdraw it until reapproved',async t=>{
 const {root,command}=await world(t);
 await fs.writeFile(join(root,'CLAUDE.md'),'Never push main');
 const input={path:'CLAUDE.md',rules:[{action:'git.push',target:'main',environment:'local',effect:'deny',group:'always-deny'}]};
 const approved=JSON.parse((await command('laws approve '+JSON.stringify(input))).text);
 assert.equal(approved.approved,true);
 const req={action:'git.push',target:'main',environment:'local',requestedApproval:true};
 await command('grant '+JSON.stringify(req));
 assert.equal(JSON.parse((await command('check '+JSON.stringify(req))).text).decision.reason,'always-denied');
 await fs.writeFile(join(root,'CLAUDE.md'),'Changed policy');
 const laws=JSON.parse((await command('laws')).text);
 assert.equal(laws.inactive.length,1);
 await fs.writeFile(join(root,'CLAUDE.md'),'Never push main');
 assert.equal(JSON.parse((await command('laws')).text).inactive.length,1);
 await command('laws approve '+JSON.stringify(input));
 assert.equal(JSON.parse((await command('laws')).text).inactive.length,0);
});
test('UI Allow persists a scoped ui grant; check previews link back to evidence',async t=>{
 const {command}=await world(t);
 assert.equal(JSON.parse((await command('request '+JSON.stringify(grant))).text).granted,true);
 const preview=JSON.parse((await command('check '+JSON.stringify(request))).text);
 assert.equal(preview.decision.outcome,'allow');
 assert.match(preview.evidenceId,/^[a-f0-9]{64}$/);
 const evidence=JSON.parse((await command('evidence '+preview.evidenceId)).text);
 assert.equal(evidence.kind,'policy.preview');
 assert.equal(evidence.data.evaluationOnly,true);
 assert.match(evidence.data.basis.lawVersion,/^[a-f0-9]{64}$/);
});

test('disputed authority ledger never produces allow',async t=>{
 const {$,root,command}=await world(t);
 await command('grant '+JSON.stringify(grant));
 const files=(await fs.readdir(root,{recursive:true})).filter(p=>p.endsWith('.json') && p.includes('/events/'));
 const events=await Promise.all(files.map(async p=>JSON.parse(JSON.parse(await fs.readFile(join(root,p),'utf8')).body)));
 const created=events.find(e=>e.kind==='grant.created');
 const {emit}=await import('../plugins/agent-arbiter/hooks/events.js');
 const {observationContext}=await import('../plugins/agent-arbiter/hooks/context.js');
 await emit($,await observationContext($),null,'ledger.conflict','fixture-conflict',{targetId:created.id,rejectedHash:'0'.repeat(64)});
 assert.match((await command('check '+JSON.stringify(request))).text,/integrity unavailable/i);
 const evidence=JSON.parse((await command('evidence '+created.id)).text);
 assert.equal(evidence.integrity.disputed,true);
 assert.equal(evidence.kind,'grant.created');
 assert.equal(await command('verify'),null);
});

test('consent arriving after grant expiry cannot create or report an active grant',async t=>{
 const {$,command}=await world(t);
 const originalNow=Date.now;
 $.ui.ask=async()=>{Date.now=()=>originalNow()+172800000;return 'Allow'};
 try {
  const answer=JSON.parse((await command('request '+JSON.stringify(grant))).text);
  assert.equal(answer.granted,false);
  assert.deepEqual(JSON.parse((await command('grants')).text).grants,[]);
 } finally {Date.now=originalNow;}
});
for(const [language,deny,allow,other,everyone] of [['en','Deny','Allow','Cho phép','all agents in scope'],['vi','Từ chối','Cho phép','Allow','mọi agent trong phạm vi']])
test(`the grant dialog in ${language}: only the allow button it shows creates a grant`,async t=>{
 const {setLanguage}=await import('../plugins/agent-arbiter/hooks/i18n.js');t.after(()=>setLanguage('en'));
 const {$,root,command}=await world(t),expiresAt=Date.now()+3600000;let seen;
 setLanguage(language);
 const answered=async answer=>{$.ui.ask=async(question,options)=>{seen={question,options};return answer();};
  return JSON.parse((await command('request '+JSON.stringify({...grant,expiresAt}))).text).granted;};
 for(const answer of [deny,'',null,undefined,other,allow+' '])assert.equal(await answered(()=>answer),false,String(answer));
 assert.equal(await answered(()=>{throw new Error('dismissed');}),false,'dismissed');
 assert.deepEqual(JSON.parse((await command('grants')).text).grants,[]);
 assert.equal(await answered(()=>allow),true);
 assert.deepEqual(seen.options,[deny,allow]);
 for(const part of ['git.commit','main','local',root,'session:s',everyone,new Date(expiresAt).toISOString()])assert.ok(seen.question.includes(part),part+' in '+seen.question);
 assert.doesNotMatch(seen.question,/[{}]|undefined/);
 assert.equal(JSON.parse((await command('grants')).text).grants.length,1);
});
test('replies of the hardened commands follow the chosen language and keep their command words',async t=>{
 const {setLanguage}=await import('../plugins/agent-arbiter/hooks/i18n.js');t.after(()=>setLanguage('en'));
 const {command}=await world(t),id='a'.repeat(64);
 const said={};
 for(const language of ['en','vi']){
  setLanguage(language);
  said[language]=[];
  for(const [args,origin] of [['help commands'],['help advanced'],['purge nothing'],['runtime nothing'],['evidence x'],['revoke x'],['record x'],['appeal x'],['appeal '+id],
   ['verdict {}'],['verdict {}','sdk'],['pardon '+id,'sdk'],['grant {}'],['grant nonsense'],['mode hardened {}']])said[language].push((await command(args,origin)).text);
 }
 assert.match(said.en[0],/^Usage: \/arbiter rules \| status/);assert.match(said.vi[0],/^Cách dùng: \/arbiter rules \| status/);
 assert.match(said.en[4],/^Expected exact event ID/);assert.match(said.vi[4],/^Cần nhập đúng mã sự kiện/);
 said.en.forEach((text,index)=>{assert.notEqual(text,said.vi[index]);assert.doesNotMatch(text+said.vi[index],/^(?:cmd|case)\.|\{\w+\}|undefined/);});
 const keywords=text=>text.replace(/<[^>]*>|\[(?:reason|lý-do)\]|^[^/]*/g,'');
 for(const index of [0,1])assert.equal(keywords(said.en[index]),keywords(said.vi[index]));
});

test('dismissing a finding withdraws the lesson already shared from it',async t=>{
 const {world}=await import('./fixtures.mjs'),w=await world(t);
 const {observationContext}=await import('../plugins/agent-arbiter/hooks/context.js'),{emit,readProject}=await import('../plugins/agent-arbiter/hooks/events.js');
 const {citizenSummary,resetDiscipline}=await import('../plugins/agent-arbiter/hooks/discipline.js'),{reduceReviews}=await import('../plugins/agent-arbiter/hooks/judge.js');
 const {openLibrary}=await import('../plugins/agent-arbiter/hooks/lessons.js');
 resetDiscipline();const ctx=await observationContext(w.$);
 const citizen=citizenSummary({id:'x',name:'dev',source:'userSettings',provider:null,definitionHash:'d'.repeat(64),resolvedModel:'m'});
 await emit(w.$,ctx,null,'judge.review','r',{turnId:'t',scoring:2,role:'dev',citizen,scores:{honesty:2},findings:[{severity:'high',dimension:'honesty',basis:'shown',claim:'Claimed',evidence:'e'}]});
 const ref=reduceReviews((await readProject(w.$,ctx)).events,ctx.projectId)[0].findings[0].ref;
 await w.command('finding '+ref+' confirm');await w.command('lessons share all');
 assert.equal((await openLibrary(w.$,ctx)).length,1);
 await w.command('finding '+ref+' dismiss');
 assert.equal((await openLibrary(w.$,ctx)).length,0);
});
