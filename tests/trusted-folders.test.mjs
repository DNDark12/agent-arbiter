import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import {world} from './fixtures.mjs';
import {observationContext} from '../plugins/agent-arbiter/hooks/context.js';
import {enforceTool} from '../plugins/agent-arbiter/hooks/gate.js';
import {loadProjectSettings,saveProjectSettings,trustFolder,untrustFolder} from '../plugins/agent-arbiter/hooks/project-rules.js';
import {t as text} from '../plugins/agent-arbiter/hooks/i18n.js';

// The system temp folder is scratch space to the gate, so the test's folders are
// shown to it under a plain path, /opt/arbiter-trust-test, mapped to a temp folder.
const FAKE='/opt/arbiter-trust-test';
async function fresh(t){
 const w=await world(t);const real=await fs.realpath(w.root);
 const inn=p=>typeof p==='string' && (p===FAKE || p.startsWith(FAKE+'/'))?real+p.slice(FAKE.length):p;
 const out=p=>typeof p==='string' && (p===real || p.startsWith(real+'/'))?FAKE+p.slice(real.length):p;
 const {stat,read,write,exists,list}=w.$.fs,run=w.$.process.run;
 w.$.fs={...w.$.fs,stat:async(p,o)=>{const s=await stat(inn(p),o);return {...s,realPath:out(s.realPath)};},read:p=>read(inn(p)),write:(p,v)=>write(inn(p),v),
  exists:p=>exists(inn(p)),list:async p=>(await list(inn(p))).map(e=>({...e,realPath:out(e.realPath)}))};
 w.$.process={run:argv=>run(argv.map(inn))};
 w.$.env={get:async k=>k==='CLAUDE_CONFIG_DIR'?FAKE+'/config':undefined};
 const project=FAKE+'/work/app';await fs.mkdir(inn(project),{recursive:true});
 w.$.plugin.root=FAKE+'/extension';w.$.session.root=async()=>project;w.$.session.id=async()=>'trust-session';
 w.asked=[];w.answer=()=>text('ask.once');
 w.$.ui.ask=async(question,options)=>{w.asked.push({question,options});return w.answer(options);};
 w.mkdir=path=>fs.mkdir(inn(path),{recursive:true});
 await w.command('mode enforce');
 return {w,project,ctx:await observationContext(w.$)};
}
const write=(w,ctx,file_path,agentId)=>enforceTool(w.$,ctx,{tool:'Write',file_path,content:'x',...(agentId?{agentId}:{})},{},'req');

test('the project\'s own Claude memory folder is trusted; another project\'s is not',async t=>{
 const {w,project,ctx}=await fresh(t);
 const own=`${ctx.configRoot}/projects/${project.replace(/[^A-Za-z0-9]/g,'-')}/memory/note.md`;
 assert.equal(await write(w,ctx,own),null);
 assert.equal(w.asked.length,0,'writing the project memory does not ask');
 assert.equal(await write(w,ctx,`${ctx.configRoot}/projects/-other-project/memory/note.md`),null);
 assert.equal(w.asked.length,1,'another project\'s memory still asks');
 assert.equal(await write(w,ctx,`${ctx.configRoot}/projects/${project.replace(/[^A-Za-z0-9]/g,'-')}/session.jsonl`),null);
 assert.equal(w.asked.length,2,'only the memory folder is trusted, not the transcripts beside it');
});

test('writing a project rule file asks, in the repo and in the memory folder',async t=>{
 const {w,project,ctx}=await fresh(t);
 const memory=`${ctx.configRoot}/projects/${project.replace(/[^A-Za-z0-9]/g,'-')}/memory`;
 w.answer=()=>text('ask.deny');
 for(const path of [`${memory}/ARBITER.md`,`${memory}/arbiter.md`,`${project}/ARBITER.md`]){
  const asked=w.asked.length;
  assert.ok((await write(w,ctx,path))?.deny,path);
  assert.equal(w.asked.length,asked+1,path);
 }
 const asked=w.asked.length;
 const shell=await enforceTool(w.$,ctx,{tool:'Bash',command:'echo "- Mine." >> ARBITER.md'},{},'req');
 assert.ok(shell?.deny);assert.equal(w.asked.length,asked+1);
 assert.equal(await write(w,ctx,`${project}/docs/ARBITER.md`),null,'an unrelated file of the same name is ordinary work');
});

test('"always allow this folder" trusts the file\'s own folder, for this project, without a second question',async t=>{
 const {w,ctx}=await fresh(t);
 const repo=FAKE+'/work/notes';await w.mkdir(repo+'/docs/deep');
 w.answer=options=>{const label=options.find(option=>option.includes(repo));assert.ok(label,'the folder is offered by name');return label;};
 assert.equal(await write(w,ctx,repo+'/a.md'),null);
 assert.deepEqual((await loadProjectSettings(w.$,ctx)).trustedFolders,[repo]);
 assert.equal(await write(w,ctx,repo+'/docs/deep/a.md'),null,'its subfolders are covered');
 assert.equal(await write(w,ctx,repo+'/b.md'),null);
 assert.equal(await write(w,ctx,repo+'/docs/c.md','dev-child'),null,'subagents of this project are covered too');
 assert.equal(w.asked.length,1);
 await write(w,ctx,repo+'/.claude/settings.json');
 assert.equal(w.asked.length,2,'Claude settings inside a trusted folder still ask');
 await write(w,ctx,repo+'/.git/hooks/pre-commit');
 assert.equal(w.asked.length,3,'git hooks inside a trusted folder still ask');
 await write(w,ctx,repo+'/.Claude/settings.json');await write(w,ctx,repo+'/docs/.GIT/hooks/post-merge');
 assert.equal(w.asked.length,5,'in any letter case, at any depth');
 assert.equal(await write(w,ctx,FAKE+'/work/notes-other/a.md'),null);
 assert.equal(w.asked.length,6,'a folder with the same prefix is not trusted');
});

test('the folder offer appears only for a plain outside write to a narrow enough folder',async t=>{
 const {w,ctx}=await fresh(t);
 const offered=()=>w.asked.at(-1).options.some(option=>option.startsWith(text('ask.folder',{folder:'|'}).split('|')[0]));
 await write(w,ctx,FAKE+'/work/plain/a.md');
 assert.equal(offered(),true);
 assert.deepEqual(w.asked.at(-1).options.slice(0,3),[text('ask.once'),text('ask.session'),text('ask.folder',{folder:FAKE+'/work/plain'})]);
 await write(w,ctx,'/opt/a.md');
 assert.equal(offered(),false,'a top-level folder is too broad');
 await write(w,ctx,FAKE+'/work/x.md');
 assert.equal(offered(),false,'a folder that holds the project is too broad');
 await enforceTool(w.$,ctx,{tool:'Bash',command:`rm -rf ${FAKE}/work/plain/old`},{},'req');
 assert.equal(offered(),false,'not when another rule is asked about too');
 assert.equal((await loadProjectSettings(w.$,ctx)).trustedFolders,undefined,'nothing is trusted without the answer');
});

test('trusted folders are validated, kept unique and can be removed',async t=>{
 const {w,ctx}=await fresh(t);
 assert.throws(()=>trustFolder({},'relative/path',ctx),/folder/);
 assert.throws(()=>trustFolder({},'/opt',ctx),/folder/);
 assert.throws(()=>trustFolder({},ctx.configRoot,ctx),/folder/);
 assert.throws(()=>trustFolder({},ctx.configRoot.toUpperCase(),ctx),/folder/,'a folder holding the config in another letter case is too broad');
 assert.throws(()=>trustFolder({},FAKE.toUpperCase()+'/work',ctx),/folder/,'a folder holding the project in another letter case is too broad');
 let settings=trustFolder({},FAKE+'/work/notes/',ctx);
 settings=trustFolder(settings,FAKE+'/work/notes',ctx);
 assert.deepEqual(settings.trustedFolders,[FAKE+'/work/notes']);
 await saveProjectSettings(w.$,ctx,settings);
 assert.deepEqual((await loadProjectSettings(w.$,ctx)).trustedFolders,[FAKE+'/work/notes']);
 assert.equal(untrustFolder(settings,FAKE+'/work/notes').trustedFolders,undefined);
 await assert.rejects(saveProjectSettings(w.$,ctx,{trustedFolders:['/']}),/folder/);
});

test('a planted .git marker above the file never widens the folder offered',async t=>{
 const {w,ctx}=await fresh(t);
 await w.mkdir(FAKE+'/work/.git');await w.mkdir(FAKE+'/work/vault/.git');
 await write(w,ctx,FAKE+'/work/vault/docs/a.md');
 assert.ok(w.asked.at(-1).options.includes(text('ask.folder',{folder:FAKE+'/work/vault/docs'})),'only the file\'s own folder is offered');
 assert.ok(!w.asked.at(-1).options.some(option=>option===text('ask.folder',{folder:FAKE+'/work/vault'}) || option===text('ask.folder',{folder:FAKE+'/work'})));
});

test('a trusted folder waives only the built-in question: a custom rule on a path inside it still applies',async t=>{
 const {w,ctx}=await fresh(t);
 const notes=FAKE+'/work/notes';await w.mkdir(notes);
 await saveProjectSettings(w.$,ctx,{mode:'enforce',trustedFolders:[notes],rules:[
  {id:'user:deny-secret',action:'file.external',target:notes+'/private/**',effect:'deny'},
  {id:'user:ask-drafts',action:'file.external',target:notes+'/drafts/**',effect:'ask'}]});
 assert.equal(await write(w,ctx,notes+'/a.md'),null);
 assert.equal(w.asked.length,0,'the trusted folder itself needs no question');
 assert.match((await write(w,ctx,notes+'/private/key.md')).deny,/denied by rule: user:deny-secret/);
 await write(w,ctx,notes+'/drafts/a.md');
 assert.equal(w.asked.length,1,'a custom ask rule still asks');
 assert.match(w.asked[0].question,/user:ask-drafts|drafts/);
 assert.ok(!w.asked[0].question.includes('Write outside the project'),'the waived built-in rule is not named');
});
