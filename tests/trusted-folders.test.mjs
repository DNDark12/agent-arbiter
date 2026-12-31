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
 w.$.session.cwd=async()=>project;
 w.asked=[];w.answer=()=>text('ask.once');
 w.$.ui.ask=async(question,options)=>{w.asked.push({question,options});return w.answer(options);};
 w.mkdir=path=>fs.mkdir(inn(path),{recursive:true});
 w.link=async(target,path)=>fs.symlink(inn(target),inn(path));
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
 const asked=w.asked.length;
 for(const place of ['/dev/shm/build/a','/dev/disk9/x/y','/proc/self/task/1/comm','/DEV/shm/build/a']){await write(w,ctx,place);assert.equal(offered(),false,place);}
 assert.equal(w.asked.length,asked+4);
 assert.equal((await loadProjectSettings(w.$,ctx)).trustedFolders,undefined,'nothing is trusted without the answer');
});

test('a folder is not offered where the command may write to another place instead',async t=>{
 const {w,ctx,project}=await fresh(t),bash=command=>enforceTool(w.$,ctx,{tool:'Bash',command},{},'req');
 const offered=()=>w.asked.at(-1).options.some(option=>option.startsWith(text('ask.folder',{folder:'|'}).split('|')[0]));
 const scratch=await fs.realpath(await fs.mkdtemp('/tmp/arbiter-folder-'));t.after(()=>fs.rm(scratch,{recursive:true,force:true}));await w.mkdir(scratch+'/gate');await w.mkdir(project+'/src');
 // bash would write beside the project, zsh in the temporary folder.
 for(const command of ['cd '+scratch+'/gate && (a > ../notes/x.log) & (b > ../notes/plugin.log) & wait','cd src || true; echo x > ../notes/a','cd src || true; mv ../../notes/a b',`cd src || true; mv ../../notes/a ${project}/b`,'S='+FAKE+'/work/one; c && S='+FAKE+'/work/two; echo x > $S/a']){
  const before=w.asked.length;await bash(command);
  assert.equal(w.asked.length,before+1,command);assert.equal(offered(),false,command);
 }
 // A loop writes to each place of its list, whatever the name stood for in an earlier loop.
 for(const command of ['for f in a b c; do echo x > ../notes/$f; done','for f in a b c; do cp x ../notes/$f.bak; done','for f in a b; do mv ../notes/$f src/; done','for f in x y; do echo $f; done; for f in a b; do echo x > ../notes/$f; done',
  'D=../notes; for f in a b; do echo x > $D/$f; done','for f in a b; do g=$f.txt; echo x > ../notes/$g; done','for f in a b; do bash -c "echo x > ../notes/$f"; done']){await bash(command);assert.equal(offered(),true,command);}
 // One of two values, and what is made of it, is still one place or the other.
 for(const command of ['S=src; c && S=../notes; echo x > $S/a','S=src; c && S=../notes; for f in a b; do echo x > $S/$f; done','S=src; c && S=../notes; T=$S/in; echo x > $T/a','S=src; c && S=../notes; for f in $S/a $S/b; do echo x > $f; done','S=src; c && S=../notes; cp a $S/','S=src; c && S=../notes; bash -c "echo x > $S/a"']){await bash(command);assert.equal(offered(),false,command);}
 // Also when it is made of itself, and in a trap, which finds each value the name had on the way.
 for(const command of ['S=src; c && S=../notes; S=$S/in; echo x > $S/a','S=src; c && S=../notes; S="${S}/in"; S=$S/b; echo x > $S/a','S=src; c && S=../notes; export S=$S/in; echo x > $S/a','S=src; c && S=../notes; S+=/in; echo x > $S/a',
  "trap 'echo x > $S/a' EXIT; S=src; c && S=../notes; ls","trap 'echo x > $S/a' EXIT; S=src; c && S=../notes; ls; S=src","trap 'echo x > $S/a' EXIT; S=src; c && S=../notes; S=$S/in; ls; S=src",
  // Given one value after the other, it is only one of them when the trap runs.
  "S=../notes; trap 'echo x > $S/a' EXIT; S=src; ls"]){
  const before=w.asked.length;await bash(command);assert.ok(w.asked.length===before || !offered(),command);
 }
 await bash("S=../notes; trap 'echo x > $S/a' EXIT; ls; ls");assert.equal(offered(),true,'the same place at every moment');
 // A new value that rests on nothing before it is one place again.
 for(const command of ['S=src; c && S=../notes; S=../notes; echo x > $S/a','S=../notes; S=$S/in; echo x > $S/a']){await bash(command);assert.equal(offered(),true,command);}
 for(const command of ['cd src && echo x > ../../notes/a','cd src && mv ../../notes/a b',`cd src && true & echo x > ${FAKE}/work/notes/a`]){await bash(command);assert.equal(offered(),true,command);}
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

test('outside writes require explicit folder consent regardless of the host permission mode',async t=>{
 const {w,ctx}=await fresh(t),state={};
 w.$.state={get:async({plugin,key})=>({value:plugin==='engine'?state[key]:undefined})};
 const home='/Users/person',at={...ctx,home};
 const asks=async(path,context=at)=>{const n=w.asked.length;await write(w,context,path);return w.asked.length>n;};
 for(const mode of ['default','acceptEdits','plan',undefined]){state.mode=mode;assert.equal(await asks('/Volumes/Disk/other/a.md'),true,String(mode));}
 for(const mode of ['auto','bypassPermissions','dontAsk']){
  state.mode=mode;
  for(const path of ['/Volumes/Disk/other/a.md',home+'/Projects/other/a.md'])assert.equal(await asks(path),true,mode+' '+path);
  for(const path of [home+'/.zshrc',home+'/.ssh/config',home+'/Library/LaunchAgents/a.plist','/etc/hosts','/Volumes/Disk/other/.git/hooks/pre-commit','/Volumes/Disk/other/.claude/settings.json',ctx.configRoot+'/settings.json'])
   assert.equal(await asks(path),true,mode+' '+path);
 }
 await saveProjectSettings(w.$,ctx,{mode:'enforce',rules:[{id:'user:ask-out',action:'file.external',target:'/Volumes/**',effect:'ask'}]});
 assert.equal(await asks('/Volumes/Disk/other/a.md'),true,'the person\'s own rule still asks');
 await saveProjectSettings(w.$,ctx,{mode:'enforce'});
 state.mode='default';
 const granted=FAKE+'/granted',repo=FAKE+'/from-repo',legacy=FAKE+'/from-legacy',unknown=FAKE+'/from-unknown';
 for(const dir of [granted,repo,legacy,unknown])await w.mkdir(dir);
 state.rules={rules:[],directories:[{path:granted,source:'session'},{path:repo,source:'project'},
  {path:legacy,source:'projectSettings'},{path:unknown,source:'unrecognized'}]};
 assert.equal(await asks(granted+'/deep/a.md'),false,'a folder the person added to the session');
 for(const dir of [repo,legacy,unknown])assert.equal(await asks(dir+'/a.md'),true);
 state.mode='dontAsk';
 assert.equal(await asks(home+'/.claude.json',{...at,home:null}),true);
 assert.equal(await asks(home+'/.config/app.json',{...at,home:null}),true);
});

test('the gate keeps removal consent without asking Git to inspect a worktree',async t=>{
 const {w,ctx,project}=await fresh(t);
 await w.$.fs.write(project+'/src/kept.js','tracked fixture');
 const run=w.$.process.run,calls=[];
 w.$.process.run=async argv=>{calls.push(argv[0]);return run(argv);};
 const asks=async command=>{const n=w.asked.length;await enforceTool(w.$,ctx,{tool:'Bash',command},{},'req');return w.asked.length>n;};
 for(const command of ['rm -rf src','rm -rf notes','git restore src/kept.js'])assert.equal(await asks(command),true);
 assert.equal(await asks('rm -rf dist'),false,'a named build directory is still routine');
 assert.equal(await asks('mv saved.txt dist/ && rm -rf dist'),true,'a move invalidates the build directory exemption');
 assert.equal(await asks('/bin/mv saved.txt dist/ && rm -rf dist'),true);
 await w.$.fs.write(project+'/packages/a/dist/x.js','built');
 assert.equal(await asks('rm -rf packages/*/dist'),false);assert.equal(await asks('mv saved.txt packages/a/dist/ && rm -rf packages/*/dist'),true);
 assert.equal(await asks('for file in saved.txt; do mv "$file" dist/; done; rm -rf dist'),true);
 assert.equal(calls.includes('git'),false);
 await saveProjectSettings(w.$,ctx,{mode:'enforce',rules:[{id:'user:no-src',action:'fs.remove',target:'src/**',effect:'deny'}]});
 assert.match((await enforceTool(w.$,ctx,{tool:'Bash',command:'rm -rf src/old'},{},'req')).deny,/user:no-src/,'the person\'s own rule still applies');
});

test('a new worktree needs outside-write consent before the shell starts',async t=>{
 const {w,ctx}=await fresh(t);
 w.answer=()=>text('ask.deny');
 const target=FAKE+'/work/draft-tree';
 assert.match((await enforceTool(w.$,ctx,{tool:'Bash',command:'git worktree add '+target},{},'tree')).deny,/declined/);
 assert.equal(w.asked.length,1);
});

test('protected config is considered for wildcard deletes and directory copies',async t=>{
 const {w,project,ctx}=await fresh(t);
 w.answer=()=>text('ask.deny');
 await w.$.fs.write(project+'/.claude/settings.json','{}');
 await saveProjectSettings(w.$,ctx,{mode:'enforce',disabledRules:['fs.remove']});
 for(const command of ['rm -r .clau*','rm .claude/settings.*','cp -r fixture/.claude .']){
  assert.match((await enforceTool(w.$,ctx,{tool:'Bash',command},{},'fixture')).deny,/declined/,command);
  assert.match(w.asked.at(-1).question,/Claude settings/);
 }
 assert.equal(await enforceTool(w.$,ctx,{tool:'Bash',command:'cp fixture/file.txt src/file.txt'},{},'ordinary'),null);
});

test('direct writes and shell writes use the filesystem target across symlink parents',async t=>{
 const {w,ctx,project}=await fresh(t);
 await w.mkdir(project+'/assets/nested');
 await w.link(project+'/assets/nested',project+'/alias');
 await saveProjectSettings(w.$,ctx,{mode:'enforce',rules:[
  {id:'user:review-asset',action:'file.write',target:'assets/review.txt',effect:'ask'},
 ]});
 w.answer=()=>text('ask.deny');
 for(const event of [
  {tool:'Write',file_path:project+'/alias/../review.txt',content:'QA'},
  {tool:'Bash',command:'touch alias/../review.txt'},
 ]){
  const before=w.asked.length;
  assert.match((await enforceTool(w.$,ctx,event,{},'fixture'))?.deny ?? '',/declined/);
  assert.equal(w.asked.length,before+1);
  assert.match(w.asked.at(-1).question,/assets\/review\.txt/);
 }
 assert.equal(await write(w,ctx,project+'/assets/../ordinary.txt'),null);
});

test('a trusted folder waives only the built-in question: a custom rule on a path inside it still applies',async t=>{
 const {w,ctx}=await fresh(t);
 const notes=FAKE+'/work/notes';await w.mkdir(notes);
 await saveProjectSettings(w.$,ctx,{mode:'enforce',trustedFolders:[notes],rules:[
  {id:'user:deny-secret',action:'file.external',target:notes+'/private/**',effect:'deny'},
  {id:'user:ask-drafts',action:'file.external',target:notes+'/drafts/**',effect:'ask'}]});
 assert.equal(await write(w,ctx,notes+'/a.md'),null);
 assert.equal(w.asked.length,0,'the trusted folder itself needs no question');
 assert.match((await write(w,ctx,notes+'/private/key.md')).deny,/blocked by rule: user:deny-secret/);
 await write(w,ctx,notes+'/drafts/a.md');
 assert.equal(w.asked.length,1,'a custom ask rule still asks');
 assert.match(w.asked[0].question,/user:ask-drafts|drafts/);
 assert.ok(!w.asked[0].question.includes('Write outside the project'),'the waived built-in rule is not named');
});

const bash=async(w,ctx,command,agentId)=>{const n=w.asked.length;const result=await enforceTool(w.$,ctx,{tool:'Bash',command,...(agentId?{agentId}:{})},{},'req');return {asked:w.asked.length>n,question:w.asked.at(-1)?.question,result};};

test('a shell write is judged by where the command shows it going, and asks when nothing does',async t=>{
 const {w,project,ctx:base}=await fresh(t),ctx={...base,home:FAKE+'/home/me'};
 await w.mkdir(project+'/src');
 for(const command of ['for f in a b; do echo x > src/$f.txt; done','echo x > src/$name.txt','cp a.txt $PWD/b.txt','W=$PWD/out; echo x > $W/a','D=$(mktemp -d); cp a.txt $D/','S=/tmp/s; for f in $(ls); do cp x $S/$f.bak; done',
  'docker exec app touch /app/x','docker exec app rm /app/x','ssh host "echo x > /tmp/f"','touch app/[id]/page.tsx'])
  assert.equal((await bash(w,ctx,command)).asked,false,command);
 for(const [command,rule] of [['echo x > "$OUT"',/outside the project/],['cp a.txt $1/',/outside the project/],['echo x > /srv/elsewhere/a.txt',/outside the project/],['D=/srv/x; echo x > $D/$n',/outside the project/],
  ['cp a ~/.zshrc',/outside the project/],['cp a $HOME/.zshrc',/outside the project/],['echo x > ${HOME}/notes/a',/outside the project/],['HOME=/tmp/h; cp a ~/.zshrc',/outside the project/],
  ['echo x > "$DIR/.claude/settings.json"',/Claude settings/],['cp x/settings.json "$DIR"/.claude/',/Claude settings/],['echo x > .claude/$f.json',/Claude settings/],['cp -r x/.claude "$DIR"/',/Claude settings/]]){
  const {asked,question}=await bash(w,ctx,command);
  assert.equal(asked,true,command);assert.match(question,rule,command);
 }
 assert.match((await bash(w,ctx,'echo x > "$OUT"')).question,/a path only the shell knows/);
});

test('without the shell’s folder a relative path is not taken to be in the project',async t=>{
 const {w,project,ctx}=await fresh(t);
 for(const cwd of [async()=>{throw new Error('older engine');},async()=>FAKE+'/gone',async()=>undefined]){
  w.$.session.cwd=cwd;
  for(const command of ['echo x > src/a','cp a $PWD/b','cd "$W"; echo x > a','rm -rf dist'])assert.equal((await bash(w,ctx,command)).asked,true,command);
  for(const command of ['echo x > '+project+'/a','cd '+project+' && echo x > a','ls src'])assert.equal((await bash(w,ctx,command)).asked,false,command);
 }
});

test('a write whose place nothing shows is asked about each time, whatever was allowed for the session',async t=>{
 const {w,ctx:shared}=await fresh(t),ctx={...shared,sessionId:'one-write-at-a-time'},offered=[];
 w.answer=options=>{offered.push(options ?? []);return text('ask.session');};
 assert.equal((await bash(w,ctx,'echo x > /srv/elsewhere/a')).asked,true);
 assert.equal((await bash(w,ctx,'echo x > /srv/elsewhere/b')).asked,false,'the answer covers places it could see');
 w.answer=()=>text('ask.once');
 for(let turn=0;turn<2;turn++)assert.equal((await bash(w,ctx,'echo x > "$OUT"')).asked,true);
 assert.ok(!w.asked.at(-1).options.includes(text('ask.session')));
});

test('a cd into a folder that is not there does not make the next command look harmless',async t=>{
 const {w,project,ctx}=await fresh(t);
 await w.mkdir(project+'/src');
 assert.equal((await bash(w,ctx,'cd /tmp/not-there-at-all; rm -rf dist')).asked,true);
 assert.equal((await bash(w,ctx,'cd src && S=/tmp/s\ncp a $S/b')).asked,false);
 assert.equal((await bash(w,ctx,'cd missing && S=/tmp/s\ncp a $S/b')).asked,true);
});

test('rules by path and trusted folders apply to a path the command spells with variables',async t=>{
 const {w,project,ctx:base}=await fresh(t),ctx={...base,home:FAKE+'/home/me'},notes=FAKE+'/home/me/notes';
 await w.mkdir(project+'/src');await w.mkdir(notes);
 await saveProjectSettings(w.$,ctx,trustFolder({mode:'enforce',rules:[{id:'user:src',action:'file.write',target:'src/**',effect:'deny'}]},notes,ctx));
 for(const command of ['echo x > $PWD/src/a','D=src; echo x > $D/a','echo x > src/$n','for f in src/a b; do echo x > $f; done'])assert.match((await bash(w,ctx,command)).result?.deny ?? '',/user:src/,command);
 assert.equal((await bash(w,ctx,'cp a ~/notes/b')).asked,false,'trusted');
 assert.equal((await bash(w,ctx,'cp a ~/other/b')).asked,true);
});

test('hooks, skills, commands and rules of Claude ask, here and in a worktree; plans and launch.json do not',async t=>{
 const {w,project,ctx}=await fresh(t),tree=project+'/.claude/worktrees/feat';
 await w.mkdir(tree+'/.claude');
 for(const root of [project,tree]){
  for(const [file,asks] of [['hooks/a.sh',true],['skills/x/SKILL.md',true],['commands/x.md',true],['rules/x.md',true],['agents/x.md',true],['Hooks/a.sh',true],['plans/a.md',false],['launch.json',false],['hooks.md',false]]){
   const before=w.asked.length;await write(w,ctx,root+'/.claude/'+file);
   assert.equal(w.asked.length>before,asks,root+' '+file);if(asks)assert.match(w.asked.at(-1).question,/hooks/);
  }
  const before=w.asked.length;await write(w,ctx,root+'/hooks/a.js');assert.equal(w.asked.length,before,'a hooks folder of the project is ordinary');
 }
 for(const command of ['cp a.sh .claude/hooks/','chmod +x a && mv a .claude/hooks/a','mv .claude/hooks old','rm -r .claude/skills/x','cp -r x/hooks .claude/','cp -r x/* .claude/','echo x > .claude/hooks/$n'])assert.equal((await bash(w,ctx,command)).asked,true,command);
});

test('allowing one unread removal for the session leaves Claude settings protected',async t=>{
 const {w,project,ctx:shared}=await fresh(t),ctx={...shared,sessionId:'one-session-answer'};
 w.answer=()=>text('ask.session');
 const removal=await bash(w,ctx,'rm -rf $X');
 assert.equal(removal.asked,true);assert.doesNotMatch(removal.question,/Claude settings/);
 const before=w.asked.length;
 await write(w,ctx,project+'/.claude/settings.json');
 assert.equal(w.asked.length,before+1);assert.match(w.asked.at(-1).question,/Claude settings/);
});

test('a refused unread removal counts against the same command only',async t=>{
 const {w,ctx}=await fresh(t);
 w.answer=()=>text('ask.deny');
 assert.match((await bash(w,ctx,'rm -rf $X','agent-1')).result.deny,/declined/);
 assert.match((await bash(w,ctx,'rm -rf $Y','agent-1')).result.deny,/declined/,'another command is a new question');
 assert.match((await bash(w,ctx,'rm -rf $X','agent-1')).result.deny,/Violation recorded/,'the refused command again is a violation');
 assert.match((await bash(w,ctx,'rm -rf old','agent-1')).result.deny,/declined/);
 assert.match((await bash(w,ctx,'rm -rf ./old','agent-1')).result.deny,/Violation|locked/,'the same known target another way still is');
});

test('work in a worktree under .claude is ordinary; the Claude settings in it are not',async t=>{
 const {w,project,ctx}=await fresh(t),tree=project+'/.claude/worktrees/feat';
 await w.mkdir(tree+'/src');
 for(const at of [ctx,{...ctx,root:tree,sessionRoot:tree}]){
  for(const [file,asks] of [['src/a.js',false],['README.md',false],['.claude/settings.json',true],['.claude/agents/x.md',true],['ARBITER.md',true]]){
   const before=w.asked.length;await write(w,at,tree+'/'+file);
   assert.equal(w.asked.length>before,asks,file);
  }
 }
 assert.equal((await bash(w,ctx,'git worktree add .claude/worktrees/new')).asked,false);
 for(const file of ['.claude/plans/a.md','.claude/launch.json','[id].tsx']){const before=w.asked.length;await write(w,ctx,project+'/'+file);assert.equal(w.asked.length,before,file);}
});

test('cleaning temporary and build folders is routine unless something was moved in',async t=>{
 const {w,ctx}=await fresh(t);
 for(const command of ['rm -rf /tmp/zz && mv a.txt src/','T=$(mktemp -d); rm -rf $T','T=$(mktemp -d); cd "$T"; rm -rf out','rm -rf /tmp/zz/*','rm -rf dist && mv out dist','mv /tmp/zz/a /tmp/zz/b; rm -rf /tmp/zz','mv a.txt . && rm -rf dist'])
  assert.equal((await bash(w,ctx,command)).asked,false,command);
 for(const command of ['mv keep /tmp/zz/; rm -rf /tmp/zz','mv keep /tmp/zz/; rm -rf /tmp/zz/keep','mv keep /tmp/zz/; rm -rf /tmp/zz/*','T=$(mktemp -d); mv keep $T/; rm -rf $T','mv keep "$D"; rm -rf dist','git mv keep dist/; rm -rf dist',
  'for i in 1 2; do rm -rf dist; mv keep dist/; done','rm -rf /tmp/*','T=$(mktemp -d); rm -rf $T/../x','T=$(mktemp -d); cd $T; cd ..; rm -rf x','T=$(mktemp -d); rm -rf $T/*'])
  assert.equal((await bash(w,ctx,command)).asked,true,command);
});

test('moving or copying into the project root asks only when Claude settings can be touched',async t=>{
 const {w,project,ctx}=await fresh(t);
 await w.mkdir(project+'/.claude');
 for(const command of ['mv src/x .','cp -r src/lib .','mv src/x src/y ./','mv *.log old/','mv * old/','rm *','rm *.md','ln -s ../shared lib','sed -n p .claude/settings.json','sed -i "" s/a/b/ src/a.js'])
  assert.equal((await bash(w,ctx,command)).asked,false,command);
 await w.$.fs.write(project+'/.claude/settings.json','{}');await w.$.fs.write(project+'/ARBITER.md','x');
 for(const command of ['rm *.md','rm .claude/settings.*','rm .claude/agents/*.md','mv .claude/agents/* old/','mv *.md old/','cp -r fixture/.claude .','cp -r fixture/. .','cp -r fixture/ .','cp -rT fixture .','mv .claude/settings.json /tmp/zz','mv .claude old','mv .claude/* old/','git mv .claude/settings.json x','ln -sf /tmp/x .claude/settings.json','ln -s /tmp/.claude .',
  "sed -i '' s/a/b/ .claude/settings.json",'sed -i.bak -e s/a/b/ .claude/settings.json','sed -Ei s/a/b/ .claude/settings.json','sed --in-place=.b s/a/b/ .claude/settings.json','rm .claude/{settings,x}.json']){
  const {asked,question}=await bash(w,ctx,command);
  assert.equal(asked,true,command);assert.match(question,/Claude settings/,command);
 }
});

test('a missing .claude folder cannot be created whole without a question',async t=>{
 const {w,ctx}=await fresh(t);
 for(const command of [`mv ${ctx.configRoot}/plugins/data/agent-arb* old/`,`rm -r ${ctx.configRoot}/plugins/data/*`])
  assert.ok((await bash(w,ctx,command)).result?.deny,command);
 for(const command of ['mv fixture .claude','cp -r fixture .claude','ln -s /tmp/fixture .claude'])assert.equal((await bash(w,ctx,command)).asked,true,command);
});

test('folders the person granted count whatever way they were granted; the repository’s do not',async t=>{
 const {w,ctx}=await fresh(t),dir=FAKE+'/granted';await w.mkdir(dir);
 let source;
 w.$.state={get:async({plugin,key})=>({value:plugin==='engine' && key==='rules'?{directories:[{path:dir,source}]}:undefined})};
 for([source] of [['session'],['cli'],['cliArg'],['userSettings']]){const before=w.asked.length;await write(w,ctx,dir+'/a.md');assert.equal(w.asked.length,before,source);}
 for([source] of [['project'],['projectSettings'],['localSettings'],['local'],['other'],[undefined]]){const before=w.asked.length;await write(w,ctx,dir+'/a.md');assert.equal(w.asked.length,before+1,String(source));}
});

test('a link or a move does not hide where a write lands',async t=>{
 const {w,project,ctx}=await fresh(t);
 await w.mkdir(project+'/.claude');await w.mkdir(project+'/src');await w.mkdir(project+'/dist');await w.link(project+'/src',project+'/old');
 for(const command of [`ln -s ${FAKE} lnk && echo x > lnk/f`,`ln -s ${FAKE} src && echo x > src/arbiter-trust-test/f`,'ln -s .claude c && echo x > c/settings.json','ln -s .claude c; ln -s c d; echo x > d/settings.json',
  `ln -s "$X" lnk && echo x > lnk/f`,'ln .claude/settings.json s.json',`ln ${FAKE}/x x`,'cp -as .claude d && echo x > d/settings.json',`cp --symb ${FAKE} o && echo x > o/f`,'cp --lin .claude/settings.json s.json',
  `ln -sfn ${FAKE} old && echo x > old/f`,`rm -rf dist && ln -s ${FAKE} dist && echo x > dist/f`,`ln -s ${FAKE}/* . && echo x > y`,
  `ln -s ${FAKE} lnk; mv lnk m; echo x > m/f`,`ln -s ${FAKE} lnk; echo x > LNK/f`,`function f { echo x > lnk/f; }; ln -s ${FAKE} lnk; f`,'ln -Ssx .claude/settings.json s','ln -- .claude/settings.json -s',
  `ln -s ${project}/src /tmp/zz/l; rm -rf /tmp/zz/l/a`,`ln -s ${project}/src /tmp/zz/l; rm -rf /tmp/zz/k/../l/a`,`ln -s ${project}/src /tmp/zz/l; mv /tmp/zz/l /tmp/zz/m; rm -rf /tmp/zz/m/a`,`mv ${FAKE}/x a.txt`,'mv "$X" a.txt',`mv ${FAKE}/other/* src/`])
  assert.equal((await bash(w,ctx,command)).asked,true,command);
 for(const command of [`ln -s ${FAKE} lnk`,'ln -s src b && echo x > b/f','ln -s ../dist src/d && echo x > log','for d in . a; do ln -s $PWD/$d/node_modules /tmp/zz/$d/node_modules; done; echo x > log','ln -s $PWD/node_modules /tmp/zz/w/node_modules; echo x > /tmp/zz/w/a; rm -rf /tmp/zz/w','ln a.txt b.txt','mv src/* old/','mv * old/','mv "src/$X" old/','mv /tmp/q/x a.txt','f=$(mktemp); sed s/a/b/ a.txt > $f && mv $f a.txt'])
  {const {asked,question}=await bash(w,ctx,command);assert.equal(asked,false,command+question);}
});

test('braces, find, xargs and chained moves do not hide where a command writes',async t=>{
 const {w,project,ctx}=await fresh(t);await w.mkdir(project+'/src');await w.mkdir(project+'/.claude/hooks');
 for(const command of ['rm -rf /tmp/{a,../srv}','rm -rf {/srv/x,docs}/dist','touch {/srv/a,b}','touch /{srv,tmp}/{a,b}','cp a {src,/srv}/','touch .claude/{hooks,skills}/a','touch "$X"{a,b}','touch {~/a,b}','x=$(cat <<EOF\nfoo\nEOF); echo x > /srv/a',"x=$(cat <<'EOF'\ndon't\nEOF); echo x > /srv/a",'touch /srv/'+'{a,b}'.repeat(12),
  "find /srv -name '*.md' -exec rm {} +",'find src /srv -type f -exec truncate -s 0 {} +','find .claude/hooks -type f -exec sed -i s/a/b/ {} +','find -L src -exec sed -i s/a/b/ {} +',
  'cat list | xargs sed -i s/a/b/','ls | xargs -I{} cp {} /srv/x/','ls | xargs -I {} cp {} /srv/{}','ls | xargs --replace cp {} /srv/x','ls src/* | xargs -I{} mv {} dist/; rm -rf dist',
  'mv src /tmp/zz && mv /tmp/zz /tmp/yy && rm -rf /tmp/yy','echo x 1<> /srv/a','S=/tmp/a; S[0]=/srv/x; rm -rf $S'])
  assert.equal((await bash(w,ctx,command)).asked,true,command);
 for(const command of ['touch src/{a,b}.js',"touch 'src/{a,/srv}'",'echo "{a,/srv/x}" > src/a','rm -rf /tmp/{a,b}','git show stash@{0}',"find src -name '*.js' -exec sed -i s/a/b/ {} +","find . -name '*.orig' -exec rm {} \\;",
  'find src -exec cp {} dist/ \\;','grep -rl x src | xargs sed -i s/a/b/','ls | xargs -I{} cp {} dist/','mkdir -p /tmp/q && mv /tmp/q /tmp/r && rm -rf /tmp/r'])
  {const {asked,question}=await bash(w,ctx,command);assert.equal(asked,false,command+question);}
});

test('a test, a sed pattern, a commit message or a new temporary file is not taken for an outside write',async t=>{
 const {w,project,ctx}=await fresh(t);await w.mkdir(project+'/src');
 for(const command of ['[[ $a > $b ]] && echo yes','if [[ "$a" > "$b" ]]; then echo y; fi','(( $a > $b )) && echo y','for ((i=0;i>$n;i++)); do echo $i; done',
  "sed -i 's/[^/]*\\.wasm$/x.wasm/' src/a.js","sed -E 's/[^/]+$/new/' src/a.js","basename x | sed 's/.*[/]//;s/www//'",
  'git commit -m "$(cat <<\'EOF\'\nfix: smile :)\n\n1) don\'t map x => $y\nEOF\n)"','echo "$(cat <<EOF\na) => $b\nEOF\n)"',
  'f=$(mktemp -d "/tmp/foo.XXXX"); echo a > $f/x','f=`mktemp`; echo a > $f','f=$(mktemp -q); echo a > "$f"',
  'dd if=a of=/dev/null','cp a /dev/null','ls | tee /dev/null','command -v sudo'])
  {const {asked,question}=await bash(w,ctx,command);assert.equal(asked,false,command+question);}
 for(const command of ['[[ -f x ]] > /srv/y','echo [[ x > /srv/y ]]','((echo a) > /srv/x)','((echo a > /srv/x))','((echo>/srv/x))','[[ a > b ]] && echo x > /srv/z','[[ -f <(echo x > /srv/z) ]]',
  "sed 's/[/]a/b/w /srv/x' a","sed 's/[/]/w \\/srv\\/x/' a",'git commit -m "$(cat <<\'EOF\'\nfix: (\nEOF\n)"; echo x > /srv/q','echo "$(echo ")")"; echo x > /srv/q',"echo $(date # don't\n); echo x > /srv/q; echo 'a'",
  'f=$(mktemp -d "/srv/foo.XXXX"); echo a > $f/x','mv src/a.js /dev/null','command -v git && git push --force','command sudo ls'])
  assert.equal((await bash(w,ctx,command)).asked,true,command);
});

test('a session answer about Claude settings does not cover a path only the shell knows',async t=>{
 const {w,ctx}=await fresh(t);w.answer=()=>text('ask.filesSession');
 assert.equal((await bash(w,ctx,'echo x > .claude/settings.json')).asked,true);
 assert.equal((await bash(w,ctx,'echo x > .claude/settings.json')).asked,false);
 w.answer=()=>text('ask.once');
 assert.equal((await bash(w,ctx,'echo x > "$DIR/.claude/settings.json"')).asked,true);
 assert.ok(!w.asked.at(-1).options.includes(text('ask.filesSession')));
});

test('a granted folder may be reached through a link, and still asks for a .claude or .git folder put in it',async t=>{
 const {w,ctx}=await fresh(t),dir=FAKE+'/granted',link=FAKE+'/work/link';await w.mkdir(dir);await w.link(dir,link);
 w.$.state={get:async({plugin,key})=>({value:plugin==='engine' && key==='rules'?{directories:[{path:link,source:'session'}]}:undefined})};
 for(const path of [dir+'/a.md',link+'/b.md']){const before=w.asked.length;await write(w,ctx,path);assert.equal(w.asked.length,before,path);}
 assert.equal((await bash(w,ctx,`cp -r x/docs ${dir}/`)).asked,false);
 for(const command of [`cp -r x/.claude ${dir}/`,`mv x/.git ${dir}/`,`cp f ${dir}/.claude/`])assert.equal((await bash(w,ctx,command)).asked,true,command);
 assert.equal((await bash(w,ctx,`cp -r x/.claude ${FAKE}/other/`)).asked,true);
 assert.ok(!w.asked.at(-1).options.includes(text('ask.folder',{folder:FAKE+'/other'})),'trusting the folder would not cover this copy');
});

test('what a pipe hands to xargs is judged by the folder it was listed from, as find -exec is; an unread list asks',async t=>{
 const {w,project}=await fresh(t);w.$.session.id=async()=>'xargs-session';const ctx=await observationContext(w.$);
 await w.mkdir(project+'/src');await w.mkdir(ctx.configRoot+'/skills');
 for(const command of ['find src -maxdepth 1 -type f -print0 | xargs -0 rm','git ls-files src | xargs sed -i s/a/b/','git diff --name-only | xargs touch','ls | xargs rm','rg -l x src | xargs sed -i s/a/b/',
  'echo a.log | xargs rm','ls | xargs -I{} cp {} dist/{}','find src | xargs wc -l','cat list | xargs wc -l'])
  {const {asked,question}=await bash(w,ctx,command);assert.equal(asked,false,command+question);}
 for(const command of ['find /srv -type f | xargs rm','find /srv -type f | sort -u | xargs rm','find src /srv -type f | xargs rm',`grep -rl OLD ${ctx.configRoot}/skills | xargs sed -i s/a/b/`,'echo /srv/x | xargs rm','cat list | xargs rm','find src | sed s/x/y/ | xargs rm','(cd /srv && find . -type f) | xargs rm',
  'find -L src -type f | xargs rm','find src -printf "%p\\n" | xargs rm','git -C /srv ls-files | xargs rm','ls ../../../srv | xargs rm','find src -type f | xargs -a list rm','find src | grep -o "/.*" | xargs rm','ls | xargs -i -P4 cp {} /srv/',
  "ls | xargs -I{} sh -c 'rm -rf {}'","find /srv -type f | xargs -I{} sh -c 'rm {}'",`find /srv -type f | xargs -I% sh -c "rm '%'"`,`cat list | xargs -I% sh -c "rm '%'"`,"find /srv -type f -exec sh -c 'rm {}' \\;",'find /srv -name x | xargs -J % mv % dist/'])
  assert.equal((await bash(w,ctx,command)).asked,true,command);
 for(const command of [`find ${ctx.archiveRoot} -type f | xargs rm`,`find ${ctx.archiveRoot} -type f | sort | xargs rm`])
  assert.ok((await bash(w,ctx,command)).result?.deny,command);
});

test('files taken from every level below a folder are a removal like find -delete, however rm gets them',async t=>{
 const {w,project}=await fresh(t);w.$.session.id=async()=>'deep-session';const ctx=await observationContext(w.$);
 for(const path of ['src/deep','dist/assets','docs'])await w.mkdir(project+'/'+path);
 await w.$.fs.write(project+'/src/deep/a.js','x');await w.$.fs.write(project+'/dist/assets/a.js','x');await w.$.fs.write(project+'/docs/r.md','x');
 for(const command of ['find src -type f -exec rm {} +','find src -type f | xargs rm','find src -type f -print0 | xargs -0 rm -f','find . -name "*" -exec rm {} +','find src -type f -exec unlink {} \\;',"find src -type f | xargs -I{} sh -c 'rm {}'",
  'find src -type f | grep -v b | sort | xargs rm','git ls-files src | xargs rm','rg --files src | xargs rm','fd | xargs rm','find src -maxdepth 2 -type f -exec rm {} +','find dist src -type f -exec rm {} +'])
  {const {asked,question}=await bash(w,ctx,command);assert.equal(asked,true,command);assert.match(question,/fs\.remove/,command);}
 for(const command of ['find dist -type f -exec rm {} +','find dist -type f | xargs rm','find /tmp/zz -type f -exec rm {} +','find src -maxdepth 1 -type f -exec rm {} +','find . -name "*.orig" -exec rm {} +','ls src | xargs rm','find src -type f -exec touch {} +','git ls-files src | xargs git rm'])
  {const {asked,question}=await bash(w,ctx,command);assert.equal(asked,false,command+question);}
});

test('what stands for an item in the command of xargs changes nothing in how a removal is judged',async t=>{
 const {w,project}=await fresh(t);w.$.session.id=async()=>'holder-session';const ctx=await observationContext(w.$);
 for(const path of ['src/deep','dist/assets'])await w.mkdir(project+'/'+path);
 await w.$.fs.write(project+'/src/deep/a.js','x');await w.$.fs.write(project+'/dist/assets/a.js','x');
 for(const [holder,word] of [['{}','{}'],['%','%'],['@','@'],['X','X'],['{}','./{}'],['%','./%'],['{}','"$PWD/{}"'],['%','"$PWD/%"']]){
  for(const flag of ['-I ','-J '])if(flag==='-I ' || word===holder){
   const kept=await bash(w,ctx,`find src -type f | xargs ${flag}${holder} rm ${word}`),built=await bash(w,ctx,`find dist -type f | xargs ${flag}${holder} rm ${word}`);
   assert.equal(kept.result?.deny,undefined,flag+word);assert.equal(kept.asked,true,flag+word);assert.match(kept.question,/fs\.remove/,flag+word);assert.doesNotMatch(kept.question,/protected|arbiter\b.*data/i,flag+word);
   assert.equal(built.result?.deny,undefined,flag+word);assert.equal(built.asked,false,flag+word+built.question);
  }
 }
 assert.ok((await bash(w,ctx,`find src -type f | xargs -I{} rm ${ctx.archiveRoot}/{}`)).result?.deny,'beside a protected folder it is still a removal there');
});

test('a search by name takes the files it names; one whose names fit every file takes them all',async t=>{
 const {w,project}=await fresh(t);w.$.session.id=async()=>'named-session';const ctx=await observationContext(w.$);
 await w.mkdir(project+'/src/deep');await w.$.fs.write(project+'/src/deep/a.js','x');
 for(const command of ["find src -type f -name '*.*' -exec rm {} +","find src -type f -name '?*' -exec rm {} +","find src -type f -name '*?' -exec rm {} +","find src -type f -name '[a-z]*' -exec rm {} +","find . \\( -name '*.tmp' -o -name '*' \\) -exec rm {} +",
  "find . -not -name '*.pyc' -exec rm {} +","find . ! -name '*.pyc' -exec rm {} +","find . -path '*/deep/*' -exec rm {} +","find src -name '*.js' -o -type f -exec rm {} +","git ls-files src '*.orig' | xargs rm","git ls-files -o -x '*.o' | xargs rm","git ls-files ':!*.md' | xargs rm","git grep -l 'foo.*' | xargs rm",
  "rg --files -g '!*.log' | xargs rm","rg --files -T js | xargs rm",'fd . | xargs rm','fd -t f | xargs rm',"fd -E '*.log' | xargs rm","fd '.*' | xargs rm"])
  assert.equal((await bash(w,ctx,command)).asked,true,command);
 for(const command of ["find . \\( -name '*.tmp' -o -name '*.bak' \\) -exec rm {} +","find . -name '*.pyc' -not -path './node_modules/*' -exec rm {} +","find . -name '*.tmp' -o -name '*.bak' | xargs rm","find . -name '*.[oa]' -exec rm {} +","find . -path '*/x/*.o' -exec rm {} +","git ls-files '*.orig' | xargs rm","git ls-files -- '*.orig' 'src/*.rej' | xargs rm",
  "git grep -l foo -- '*.log' | xargs rm","git diff --name-only HEAD -- '*.snap' | xargs rm","rg --files -g '*.log' | xargs rm",'rg --files -t js | xargs rm',"grep -rl x --include='*.log' . | xargs rm",'fd -e pyc | xargs rm',"fd '\\.log$' | xargs rm","fd -g '*.log' | xargs rm"])
  {const {asked,question}=await bash(w,ctx,command);assert.equal(asked,false,command+question);}
});

test('a wildcard copy that brings a folder over the data of Arbiter is blocked as one that spells it out',async t=>{
 const {w,project}=await fresh(t);w.$.session.id=async()=>'over-session';const ctx=await observationContext(w.$);
 const own=ctx.configRoot+'/plugins/data/agent-arbiter',folder=own.slice(0,own.lastIndexOf('/')),above=folder.slice(0,folder.lastIndexOf('/'));
 await w.mkdir(own);await w.mkdir(project+'/docs/agent-arbiter');await w.mkdir(project+'/more/data/agent-arbiter');await w.mkdir(project+'/plain');
 await w.$.fs.write(project+'/docs/agent-arbiter/z','x');await w.$.fs.write(project+'/more/data/agent-arbiter/z','x');await w.$.fs.write(project+'/plain/z','x');
 for(const command of [`cp -r docs/agent-arbiter ${folder}/`,`cp -r docs/* ${folder}/`,`mv docs/* ${folder}/`,`cp -r docs/a* ${folder}`,`rsync -a docs/* ${folder}/`,`cp -r more/* ${above}/`,`cd docs && cp -r * ${folder}/`])
  assert.ok((await bash(w,ctx,command)).result?.deny,command);
 for(const command of [`cp -r plain/* ${folder}/`])assert.equal((await bash(w,ctx,command)).result?.deny,undefined,command);
});

test('what lies in a folder a build recreates goes without a question, as the folder itself does',async t=>{
 const {w,project}=await fresh(t);w.$.session.id=async()=>'rebuilt-session';const ctx=await observationContext(w.$);
 for(const path of ['src','dist/assets','node_modules/.vite','docs','template'])await w.mkdir(project+'/'+path);
 await w.$.fs.write(project+'/dist/assets/a.js','x');await w.$.fs.write(project+'/docs/r.md','x');await w.$.fs.write(project+'/template/CLAUDE.md','x');await w.$.fs.write(project+'/template/ARBITER.md','x');
 await fs.symlink('../src',await fs.realpath(w.root)+'/work/app/dist/linked');
 for(const command of ['rm -rf dist/*','rm -rf ./dist/*','rm -rf dist/assets','rm -rf node_modules/.vite','rm -rf dist/assets/*','cp docs/* .','cp docs/*.md .','cp -r docs/* .','rsync -a src/ dist/ && rm -rf dist/*','tar cf dist/b.tar src && rm -rf dist/*','zip -r dist/b.zip src && rm -rf dist/*','rsync -a --remove-source-files host:/a/ dist/ && rm -rf dist/*'])
  {const {asked,question}=await bash(w,ctx,command);assert.equal(asked,false,command+question);}
 for(const command of ['rm -rf src/*','rm -rf dist/../src','rm -rf dist/linked/*','rm -rf dist/linked/','mv src/a dist/ && rm -rf dist/*','mv src/a dist/ && rm -rf dist/a','rsync -a --remove-source-files src/ dist/ && rm -rf dist/*','rsync -a --remove-source-files src/ dist/ && rm -rf dist','rsync --remove-sent-files -a src/ dist/ && rm -rf dist/*',
  'tar cf dist/b.tar src --remove-files && rm -rf dist/*','tar --remove-files -czf dist/b.tgz -C src . && rm -rf dist','zip -rm dist/b.zip src && rm -rf dist/*','zip -r --move dist/b.zip src && rm -rf dist','ln -s ../src dist/l && rm -rf dist/l/*',
  'cp template/* .','cp -r template/* .','cp x docs/ARBITER.md && cp docs/* .','make docs && cp docs/* .','cp -r docs/. .','cp missing/* .'])
  assert.equal((await bash(w,ctx,command)).asked,true,command);
});

test('a worktree removed by force goes with what is not committed in it',async t=>{
 const {w,ctx}=await fresh(t).then(async made=>({...made,ctx:await observationContext(made.w.$)}));
 for(const command of ['git worktree remove --force ../w','git worktree remove -f ../w','git worktree remove ../w -f'])assert.equal((await bash(w,ctx,command)).asked,true,command);
 for(const command of ['git worktree remove ../w','git worktree remove --force /tmp/zz-w','git worktree list','git worktree prune'])assert.equal((await bash(w,ctx,command)).asked,false,command);
});
