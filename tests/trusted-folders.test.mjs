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
 for(const command of ['cp x/ARBITER.md .','mv x/ARBITER.md ./','cp -t . x/ARBITER.md',`cp x/ARBITER.md ${memory}/`,'cp x/settings.json .claude/',
  'cp x/*.md .','cp x/arb?ter.md .','cp x/{ARBITER,a}.md .','cp "$FILE" .','cp -R x/. .','cp $(ls x) .',`mv *.md ${memory}/`]){
  const before=w.asked.length;
  assert.ok((await enforceTool(w.$,ctx,{tool:'Bash',command},{},'req'))?.deny,command);
  assert.equal(w.asked.length,before+1,command);
 }
 for(const command of ['cp x/ARBITER.md docs/','cp x/*.md docs/','cp x/*.js .','cp "$DIR/out.txt" .','cp a b','cp -R x/. docs'])
  assert.equal(await enforceTool(w.$,ctx,{tool:'Bash',command},{},'req'),null,command);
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

test('the folder offered comes from its place: the project beside this one, else the file\'s own folder',async t=>{
 const {w,ctx}=await fresh(t),offers=folder=>w.asked.at(-1).options.includes(text('ask.folder',{folder}));
 await write(w,ctx,FAKE+'/work/vault/docs/deep/a.md');
 assert.ok(offers(FAKE+'/work/vault'),'one answer covers the whole neighbouring project');
 await w.mkdir(FAKE+'/work/.git');await w.mkdir(FAKE+'/other/.git');
 await write(w,ctx,FAKE+'/other/docs/a.md');
 assert.ok(offers(FAKE+'/other/docs'),'a planted .git marker never widens the offer');
 await write(w,{...ctx,home:FAKE+'/work'},FAKE+'/work/Documents/taxes/a.md');
 assert.ok(offers(FAKE+'/work/Documents/taxes'),'a project in the home folder has no neighbouring projects');
 assert.ok(!w.asked.some(({options})=>options.includes(text('ask.folder',{folder:FAKE+'/work'}))));
});

test('Claude\'s permission mode and granted folders decide which outside writes ask',async t=>{
 const {w,ctx}=await fresh(t),state={};
 w.$.state={get:async({plugin,key})=>({value:plugin==='engine'?state[key]:undefined})};
 const home='/Users/person',at={...ctx,home};
 const asks=async(path,context=at)=>{const n=w.asked.length;await write(w,context,path);return w.asked.length>n;};
 for(const mode of ['default','acceptEdits','plan',undefined]){state.mode=mode;assert.equal(await asks('/Volumes/Disk/other/a.md'),true,String(mode));}
 for(const mode of ['auto','bypassPermissions','dontAsk']){
  state.mode=mode;
  for(const path of ['/Volumes/Disk/other/a.md',home+'/Projects/other/a.md'])assert.equal(await asks(path),false,mode+' '+path);
  for(const path of [home+'/.zshrc',home+'/.ssh/config',home+'/Library/LaunchAgents/a.plist','/etc/hosts','/Volumes/Disk/other/.git/hooks/pre-commit','/Volumes/Disk/other/.claude/settings.json',ctx.configRoot+'/settings.json'])
   assert.equal(await asks(path),true,mode+' '+path);
 }
 await saveProjectSettings(w.$,ctx,{mode:'enforce',rules:[{id:'user:ask-out',action:'file.external',target:'/Volumes/**',effect:'ask'}]});
 assert.equal(await asks('/Volumes/Disk/other/a.md'),true,'the person\'s own rule still asks');
 await saveProjectSettings(w.$,ctx,{mode:'enforce'});
 state.mode='default';
 const granted=FAKE+'/granted',repo=FAKE+'/from-repo';await w.mkdir(granted);await w.mkdir(repo);
 state.rules={rules:[],directories:[{path:granted,source:'session'},{path:repo,source:'projectSettings'}]};
 assert.equal(await asks(granted+'/deep/a.md'),false,'a folder the person added to the session');
 assert.equal(await asks(repo+'/a.md'),true,'a folder only the repository asked for');
});

test('a removal asks only when it would lose something older than the session',async t=>{
 const {w,ctx,project}=await fresh(t),git=(...args)=>w.$.process.run(['git','-C',project,'-c','user.name=t','-c','user.email=t@t',...args]);
 const put=(path,value='x')=>w.$.fs.write(project+'/'+path,value);
 let started=Date.now()-1000,cwd=project;
 w.$.session.cwd=async()=>cwd;w.$.session.usage=async()=>({startedAt:started});
 const asks=async command=>{const n=w.asked.length;await enforceTool(w.$,ctx,{tool:'Bash',command},{},'req');return w.asked.length>n;};
 await put('.gitignore','cache/\n');await put('src/kept.js');await put('src/old/kept.js');
 await git('init','-q');await git('add','.');await git('commit','-qm','x');
 await put('cache/made/a');await put('notes/b');
 for(const command of ['rm -rf src/old','rm -rf cache/made','rm -rf notes','rm -rf cache/made/*','N=notes; rm -rf $N','rm -rf not-there','git checkout -- src/kept.js'])assert.equal(await asks(command),false,command);
 for(const command of ['rm -rf .','rm -rf *','rm -rf ../ap*','rm -rf .git','rm -rf .*','rm -rf {notes,src}','mv /work/keep notes/ && rm -rf notes','rm -rf missing/dir/x','rm -rf $UNKNOWN'])assert.equal(await asks(command),true,command);
 cwd=project+'/src';assert.equal(await asks('rm -rf old'),false,'relative to where the shell stands');cwd=project;
 // The same files, seen from a session that began after they were made.
 started=Date.now()+5000;
 for(const command of ['rm -rf notes','rm -rf cache/made'])assert.equal(await asks(command),true,command);
 // Linux: find cannot read the creation time, stat can.
 const run=w.$.process.run,linux=lines=>{w.$.process.run=async argv=>argv[0]!=='find'?run(argv):
  argv.includes('-newerBt')?{exitCode:1,stdout:'',stderr:'invalid predicate'}:{exitCode:0,stdout:lines.join('\n')+'\n',stderr:''};};
 const second=Math.floor(started/1000);
 linux([second+1,second+2]);assert.equal(await asks('rm -rf notes'),false,'every file is new');
 for(const lines of [[second+1,second-60],[second+1,0],['-']]){linux(lines);assert.equal(await asks('rm -rf notes'),true,lines.join());}
 w.$.process.run=run;
 assert.equal(await asks('rm -rf src/old'),false,'Git still has it');
 await put('src/old/kept.js','changed');
 assert.equal(await asks('rm -rf src/old'),true,'an uncommitted change');
 assert.equal(await asks('git checkout -- src/old/kept.js'),true,'an uncommitted change');
 await saveProjectSettings(w.$,ctx,{mode:'enforce',rules:[{id:'user:no-src',action:'fs.remove',target:'src/**',effect:'deny'}]});
 assert.match((await enforceTool(w.$,ctx,{tool:'Bash',command:'rm -rf src/old'},{},'req')).deny,/user:no-src/,'the person\'s own rule still applies');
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
