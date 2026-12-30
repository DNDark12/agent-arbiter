import test from 'node:test';
import assert from 'node:assert/strict';
import {world} from './fixtures.mjs';
import {observationContext} from '../plugins/agent-arbiter/hooks/context.js';
import {saveProjectSettings,updateUserRule,loadProjectSettings} from '../plugins/agent-arbiter/hooks/project-rules.js';
import {enforceTool,fallbackTool} from '../plugins/agent-arbiter/hooks/gate.js';
import {disciplineState} from '../plugins/agent-arbiter/hooks/discipline.js';
import {mkdir,mkdtemp,rm,symlink} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
test('editing a custom rule invalidates its earlier session consent',async t=>{
 const w=await world(t);w.$.plugin.root=w.root+'/extension';w.$.session.id=async()=>w.root;await w.command('mode enforce');const ctx=await observationContext(w.$);
 const rule={id:'user:edit',action:'file.write',target:'src/**',effect:'ask'};
 await saveProjectSettings(w.$,ctx,{rules:[rule]});let asks=0;
 w.$.ui.ask=async(_question,options)=>{asks++;return options[1]};
 assert.equal(await enforceTool(w.$,ctx,{tool:'Write',file_path:w.root+'/src/a.js'},{},'one'),null);
 assert.equal(await enforceTool(w.$,ctx,{tool:'Write',file_path:w.root+'/src/b.js'},{},'two'),null);assert.equal(asks,1);
 await saveProjectSettings(w.$,ctx,updateUserRule(await loadProjectSettings(w.$,ctx),rule.id,{target:'private/**'},rule));
 assert.equal(await enforceTool(w.$,ctx,{tool:'Write',file_path:w.root+'/private/key'},{},'three'),null);assert.equal(asks,2);
});

// apart: Claude's settings folder and the plugin lie outside the project, so what takes the whole
// project is judged by the person's rule and not as taking Arbiter's data.
const custom=async(t,rules,files=['secrets/key','secrets/deep/a.pem','src/a.js','certs/x/b.pem','vault/key'],apart=false)=>{
 const w=await world(t);w.$.plugin.root=w.root+'/extension';w.$.session.id=async()=>w.root;
 if(apart){const config=await mkdtemp(join(tmpdir(),'config-'));t.after(()=>rm(config,{recursive:true,force:true}));w.$.plugin.root=config+'/extension';w.$.env.get=async name=>name==='CLAUDE_CONFIG_DIR'?config:undefined;}
 await w.command('mode enforce');const ctx=await observationContext(w.$);
 for(const name of files)await w.$.fs.write(w.root+'/'+name,'x');
 const all={disabledRules:['fs.remove','git.discard','file.external','file.protected']};
 await saveProjectSettings(w.$,ctx,{...all,rules});let asks=0;w.$.ui.ask=async(_question,options)=>{asks++;return options[0]};
 return {w,ctx,asked:()=>asks,run:async command=>(await enforceTool(w.$,ctx,{tool:'Bash',command},{},'req'))?.deny ?? null};
};
test('a rule about writing files covers what takes them away: moves, removals and Git putting them back',async t=>{
 const {run}=await custom(t,[{id:'user:secret',action:'file.write',target:'secrets/**',effect:'deny'},{id:'user:pem',action:'file.write',target:'**/*.pem',effect:'deny'},
  {id:'user:one',action:'file.write',target:'vault/key',effect:'deny'}]);
 for(const command of ['mv secrets/key notes.txt','mv secrets/key /tmp/k','git mv secrets/key key','mv secrets old','mv -t src secrets/key','mv secrets/* src','rm secrets/key','rm -r secrets','rm -rf secrets/',
  'rm -r secrets/deep','rm -rf secrets/*','rm -r certs','mv certs/x src','rm certs/x/*','rm vault/*','rm -r vault','mv vault src','git checkout -- secrets/key','git checkout HEAD -- secrets','git restore secrets/key','git restore vault',
  'cd secrets && rm -r deep','git rm secrets/key','git rm -r secrets','bash -c "$(echo mv secrets/key /tmp/k)"; OUT=$(rm secrets/key)']){
  assert.match(await run(command) ?? '',/blocked by rule: user:/,command);
 }
 for(const command of ['mv src/a.js src/b.js','rm -r src','rm src/*','rm certs/*','git checkout -- src/a.js','git restore .','git checkout main','rm -rf node_modules','cp secrets/key src/k','ls secrets','cat secrets/key','rm -r secrets-old','git status']){
  assert.equal(await run(command),null,command);
 }
});
test('without a rule of the person’s own about writes, taking files away asks nothing new',async t=>{
 const {run,asked,w}=await custom(t,[]);let listed=0;const list=w.$.fs.list;w.$.fs.list=async path=>{if(path.startsWith(w.root+'/secrets'))listed++;return list(path);};
 for(const command of ['mv secrets/key notes.txt','rm -r secrets','git checkout -- secrets/key','git restore secrets'])assert.equal(await run(command),null,command);
 assert.equal(asked(),0);assert.equal(listed,0,'and nothing is searched');
});
const pem=effect=>({id:'user:pem',action:'file.write',target:'**/*.pem',effect});
// A folder with this many files on 60 lower levels; they need not be on the disk.
const large=(w,name,count=5400,more=[])=>{
 const list=w.$.fs.list,entry=(name,kind)=>({name,kind,isLink:false,size:0,mtimeMs:0});let calls=0;
 w.$.fs.list=async path=>{
  const [,rest]=path.split(`/${name}`);
  if(rest===undefined)return list(path);
  calls++;
  if(rest==='')return [...more,...Array.from({length:60},(_,i)=>entry('p'+i,'dir'))];
  return /^\/p\d+$/.test(rest)?Array.from({length:count/60},(_,i)=>entry(`f${i}.txt`,'file')):[];
 };
 return ()=>calls;
};
const sanctions=async(w,ctx)=>(await disciplineState(w.$,ctx,true)).violations.length;
test('a folder too large to search asks about the rule, whatever the rule does, and is never a violation',async t=>{
 for(const effect of ['deny','jail','ask'])for(const agentId of [undefined,'dev-'+effect]){
  const {w,ctx}=await custom(t,[pem(effect)],['vendor/a.txt','other/a.txt','third/a.txt']),questions=[];large(w,'vendor');large(w,'other');large(w,'third');
  const run=(command,answer)=>{w.$.ui.ask=async(question,options)=>{questions.push({question,options});return options[answer];};return enforceTool(w.$,ctx,{tool:'Bash',command,agentId},{},'req');};
  assert.equal(await run('mv vendor vendor.bak',0),null,'allowed');
  assert.match(questions[0].question,/file\.write · \*\*\/\*\.pem/);assert.match(questions[0].question,/vendor is too large to check/);
  assert.equal(questions[0].options.includes('Allow this rule for the session'),effect==='ask','a rule that blocks is not waived for the session');
  assert.match((await run('mv vendor vendor.bak',questions[0].options.length-1)).deny,/approval declined/);
  assert.match((await run('rm -r other',questions[0].options.length-1)).deny,/approval declined/,'another folder is another question');
  assert.equal(questions.length,3);assert.equal(await sanctions(w,ctx),0);
  w.$.session.surfaces=async()=>[];
  assert.match((await run('mv third x',0)).deny,/interactive session/,'without a dialog it does not pass in silence');
  assert.equal(questions.length,3);assert.equal(await sanctions(w,ctx),0);
 }
});
test('a match found before the limit still blocks, and a folder the rule cannot reach is not searched',async t=>{
 const {w,ctx,run,asked}=await custom(t,[pem('deny'),{id:'user:top',action:'file.write',target:'*.md',effect:'deny'},{id:'user:env',action:'file.write',target:'.env*',effect:'jail'},
  {id:'user:two',action:'file.write',target:'vendor/*/key',effect:'deny'}],['vendor/a.txt']);
 large(w,'vendor',5400,[{name:'a.pem',kind:'file',isLink:false}]);
 assert.match(await run('mv vendor v2'),/blocked by rule: user:pem/);assert.equal(asked(),0);
 const plain=await custom(t,[{id:'user:top',action:'file.write',target:'*.md',effect:'deny'},{id:'user:env',action:'file.write',target:'.env*',effect:'jail'}],['vendor/a.txt']),listed=large(plain.w,'vendor');
 for(const command of ['mv vendor v2','rm -r vendor'])assert.equal(await plain.run(command),null,command);
 assert.equal(plain.asked(),0);assert.equal(listed(),0);
 // One folder is read whole: however many files a wildcard names there, nothing is left open.
 const many=await custom(t,[pem('deny')],['logs/a.txt']),list=many.w.$.fs.list;
 many.w.$.fs.list=async path=>path.endsWith('/logs')?Array.from({length:6000},(_,i)=>({name:`f${i}.txt`,kind:'file',isLink:false})):list(path);
 assert.equal(await many.run('rm logs/*.txt'),null);assert.equal(many.asked(),0);
});
test('each folder is read once per check, and how many rules there are changes no result',async t=>{
 const named=count=>Array.from({length:count},(_,i)=>({id:'user:k'+i,action:'file.write',target:`**/*.k${i}`,effect:'deny'}));
 for(const count of [1,20]){
  const {w,ctx,run,asked}=await custom(t,named(count),['vendor/a.txt']),listed=large(w,'vendor',4800);
  assert.equal(await run('mv vendor v2'),null);assert.equal(asked(),0);assert.equal(listed(),61);
  // With a question the disk is read a second time, for what changed since.
  await saveProjectSettings(w.$,ctx,{rules:named(count)});
  assert.equal(await run('rm -r vendor'),null);assert.equal(asked(),1);assert.equal(listed(),3*61);
 }
});
test('moving a folder a build recreates is as free as removing it, unless a rule names a place in it',async t=>{
 const {w,run,asked}=await custom(t,[pem('deny'),{id:'user:keep',action:'file.write',target:'dist/keep/**',effect:'deny'}],['node_modules/p/x.pem','web/node_modules/x.pem','dist/keep/a','lib/x.pem']);
 for(const command of ['mv node_modules /tmp/nm-old','mv node_modules nm','git mv web/node_modules old','rm -rf node_modules','mv node_modules/p old','rm -f node_modules/p/*'])assert.equal(await run(command),null,command);
 for(const command of ['cp -rl node_modules/ x','mv dist old','rm -rf dist','mv lib old','mv node_modules/p/x.pem old','rm -rf dist/*'])assert.match(await run(command) ?? '',/blocked by rule/,command);
 assert.equal(asked(),0);
});
test('emptying a folder a build recreates is no violation, whatever files a name rule finds in it',async t=>{
 const {run,asked}=await custom(t,[pem('deny')],['node_modules/p/x.pem','lib/x.pem']);
 for(const command of ['rm -rf node_modules/*','rm -rf node_modules/p','cd node_modules && rm -rf *'])assert.equal(await run(command),null,command);
 for(const command of ['rm node_modules/p/x.pem','rm -rf lib/*','sed -i s/a/b/ node_modules/p/*'])assert.match(await run(command) ?? '',/blocked by rule/,command);
 assert.equal(asked(),0);
});
test('find -delete is judged by the files its name filter takes; where the filter does not settle it the person is asked',async t=>{
 const {w,run,asked}=await custom(t,[{id:'user:s',action:'file.write',target:'app/secrets/**',effect:'deny'},{id:'user:e',action:'file.write',target:'app/.env',effect:'deny'},pem('deny')],['app/secrets/key','app/lib/x.pem','app/secrets/tmp/k.txt','app/.env','app/debug.log','app/src/a.js']),questions=[];
 for(const command of ["find app -name '*.log' -delete","find app -type f -iname '*.LOG' -delete",'find app -name .DS_Store -print -delete',"find app/src -name '*.pyc' -delete","find app -name '*.log' -mtime +7 -delete"])assert.equal(await run(command),null,command);
 assert.equal(asked(),0);
 w.$.ui.ask=async(question,options)=>{questions.push(question);return options[0];};
 for(const command of ['find app -maxdepth 1 -type f -delete',"find app -path app/secrets -prune -o -name '*.log' -delete",'find app -type f -mtime +7 -delete',"find app -name '\\*.log' -delete","find app -name '*.log' , -delete","find app -name '*.log' -delete -o -delete"]){
  assert.equal(await run(command),null,command);assert.match(questions.pop() ?? '',/conditions of the command do not settle/,command);assert.equal(questions.length,0);
 }
 for(const command of ["find app -name '*.pem' -delete","find app -iname 'KEY' -delete","find app -name '.e*' -delete","find app -name '*' -delete",'find app/secrets -delete','find app -type f -delete','find app -mindepth 1 -delete',"find app -delete -name '*.log'","find app -name '*.txt' -delete"])
  assert.match(await run(command) ?? '',/blocked by rule/,command);
 assert.equal(questions.length,0);
});
test('git clean leaves tracked files, so a folder above the place of a rule raises a question and no violation',async t=>{
 const {run,asked}=await custom(t,[{id:'user:d',action:'file.write',target:'src/db/**',effect:'deny'},{id:'user:c',action:'file.write',target:'certs/*.crt',effect:'deny'},{id:'user:x',action:'file.write',target:'src/**/*.xsd',effect:'deny'}],['src/db/1.sql','src/junk.tmp','certs/a.crt','src/x/a.xsd']);
 for(const [at,command] of ['git clean -fd src','git clean -fdx src'].entries()){assert.equal(await run(command),null,command);assert.equal(asked(),at+1,command);}
 assert.equal(await run('git clean -fd'),null);assert.equal(asked(),2);
 for(const [at,command] of ['git clean -fd certs','git clean -fd src/x'].entries()){assert.equal(await run(command),null,command);assert.equal(asked(),3+at,command);}
 for(const command of ['git clean -fd src/db','git clean -fd src/db/old','git restore src'])assert.match(await run(command) ?? '',/blocked by rule/,command);
});
test('git checkout with one word is judged as putting a file back only where Git would take it for a path',async t=>{
 const hash='a'.repeat(40),{w,ctx,run,asked}=await custom(t,[{id:'user:secret',action:'file.write',target:'secrets/**',effect:'deny'},
  ...['docs','both','packed','far','far2','tagged','sub/dir'].map((name,i)=>({id:'user:n'+i,action:'file.write',target:name+'/**',effect:'deny'}))],
  ['secrets/key','src/a.js',...['docs','both','packed','far','far2','tagged','sub/dir'].map(name=>name+'/a')]);
 const git=files=>Promise.all(Object.entries(files).map(([name,text])=>w.$.fs.write(`${w.root}/.git/${name}`,text)));
 assert.equal(await run('git checkout secrets/key'),null,'outside a repository Git changes nothing');
 await git({HEAD:'ref: refs/heads/main\n','refs/heads/main':hash,'refs/heads/both':hash,'refs/heads/docs/new':hash,'refs/tags/tagged':hash,'refs/remotes/origin/far':hash,
  'packed-refs':`# pack-refs with: peeled fully-peeled sorted\n${hash} refs/heads/packed\n${hash} refs/remotes/origin/far2\n${hash} refs/heads/sub/dir\n^${hash}\n`});
 for(const command of ['git checkout secrets/key','git checkout ./secrets/key','git checkout secrets','git checkout -q secrets/key','git checkout docs','cd secrets && git checkout key','git -C secrets checkout key',
  'git checkout secrets/key src/a.js','git checkout --theirs secrets/key',"git checkout 'secrets/*'",'git checkout secrets/*'])
  assert.match(await run(command) ?? '',/blocked by rule: user:/,command);
 for(const command of ['git checkout main','git checkout both','git checkout packed','git checkout far','git checkout far2','git checkout tagged','git checkout sub/dir','git checkout both~1','git checkout -','git checkout -b secrets','git checkout secrets/none',
  'git checkout src/a.js','git checkout feature/x','git checkout main src/a.js','git checkout abcdef1'])assert.equal(await run(command),null,command);
 assert.equal(asked(),0);
 await git({'refs/heads/secrets':hash});assert.match(await run('git checkout secrets/key') ?? '',/blocked by rule/,'below a branch of that name');assert.equal(await run('git checkout secrets'),null);
 // With a file of that name Git takes the file when several remotes have the branch, and always with --ours.
 await git({'refs/remotes/two/far':hash,'refs/remotes/two/far2':hash});for(const command of ['git checkout far','git checkout far2','git checkout --ours both'])assert.match(await run(command) ?? '',/blocked by rule/,command);
 // Where Git's files cannot tell, a branch switch goes on.
 await git({'reftable/tables.list':'x'});assert.equal(await run('git checkout secrets/key'),null);
 assert.equal(await fallbackTool({tool:'Bash',command:'git checkout secrets/key'},{...ctx,preferences:await loadProjectSettings(w.$,ctx)}),null);
});
test('without a rule of one’s own git checkout looks nothing up',async t=>{
 const {w,run,asked}=await custom(t,[]);await w.$.fs.write(w.root+'/.git/refs/heads/main','a'.repeat(40));
 const read=w.$.fs.read;w.$.fs.read=async path=>{assert.ok(!path.includes('/.git/refs') && !path.endsWith('packed-refs'),path);return read(path);};
 assert.equal(await run('git checkout secrets/key'),null);assert.equal(asked(),0);
});
test('a link that is removed or moved goes by itself; through a link its target is judged',async t=>{
 const {w,ctx,run}=await custom(t,[{id:'user:secret',action:'file.write',target:'secrets/**',effect:'deny'},{id:'user:pem',action:'file.write',target:'**/*.pem',effect:'deny'},{id:'user:own',action:'file.write',target:'named',effect:'deny'}]);
 for(const [target,name] of [['secrets','link'],['secrets','named'],['secrets/deep/a.pem','flink'],['src','in']])await symlink(w.root+'/'+target,w.root+'/'+name);
 await symlink(w.root+'/secrets',w.root+'/src/inner');
 for(const command of ['mv link other','git mv link other','rm -r link','rm -rf link','git rm -r link','find link -delete','mv flink f2','mv link src/','mv link old && ln -s src link','git checkout -- link','mv link $DEST/','rm -rf in/inner'])
  assert.equal(await run(command),null,command);
 for(const command of ['rm -rf link/','rm -rf link/*','rm -rf "link"/','rm -rf link/.','mv link/ x','mv link/key x','rm link/key','D=link; rm -rf $D/','for d in link; do mv $d/ x; done','X=link/; mv $X y','find link/ -delete','find -L link -delete','bash -c "rm -rf link/"','rm -rf in/inner/deep','rm -rf link/../secrets',
  'mv named x','rm -r named','echo x > flink','cp src/a.js flink','ln flink hard','ln flink hard; ln -s a b','ln -- flink hard # -s','cp -l flink hard','rm -rf {link,other}/','mv {link,other}/ src','find -H link -delete','rm -rf link//','rm -rf link/./','mv link//. x','find link// -delete','for d in link/; do mv $d x; done','mv secrets old'])assert.match(await run(command) ?? '',/blocked by rule: .*user:/,command);
});
test('an unrelated rule added or removed while the question is open does not refuse the answer; what matters still does',async t=>{
 const rule=(id,target,effect='deny')=>({id:'user:'+id,action:'file.write',target,effect}),docs=rule('docs','docs/*.md');
 const during=async(rules,change,command='rm -r src',prepare)=>{
  const {w,ctx}=await custom(t,rules,['src/a.js','secrets/key','vendor/a.txt']);await saveProjectSettings(w.$,ctx,{rules});await prepare?.(w);
  w.$.ui.ask=async(_question,options)=>{await change(w,rules=>saveProjectSettings(w.$,ctx,{rules}));return options[0];};
  return (await enforceTool(w.$,ctx,{tool:'Bash',command},{},'req'))?.deny ?? null;
 };
 for(const command of ['rm -r src','git clean -fdx','git checkout -- .','rm -r src && npm publish']){
  assert.equal(await during([],(_w,save)=>save([docs]),command),null,'added: '+command);
  assert.equal(await during([docs],(_w,save)=>save([]),command),null,'removed: '+command);
 }
 assert.match(await during([],(_w,save)=>save([rule('src','src/**')])),/rule or mode changed/,'a rule that blocks it now');
 assert.match(await during([rule('pem','**/*.pem')],w=>w.$.fs.write(w.root+'/src/new.pem','x')),/action target changed/,'a new file under a rule');
 // A rule that blocks and was not in the question, on a folder too large to search.
 assert.match(await during([],(_w,save)=>save([rule('pem','**/*.pem')]),'rm -r vendor',w=>{large(w,'vendor');}),/rule or mode changed/);
 assert.equal(await during([],(_w,save)=>save([docs]),'rm -r vendor',w=>{large(w,'vendor');}),null);
});
const rule=(target,effect='deny')=>({id:'user:r',action:'file.write',target,effect});
// One command for one rule, by the main agent and by a subagent: allowed, denied or asked.
const verdicts=async(t,target,expected,files=['reports/a.tmp','reports/b.txt','reports/sub/c.tmp','other/x.tmp'],prepare)=>{
 for(const effect of ['deny','jail'])for(const agentId of [undefined,'dev']){
  const {w,ctx}=await custom(t,[rule(target,effect)],files,true);await prepare?.(w);let asks=0;
  w.$.ui.ask=async(_question,options)=>{asks++;return options[0];};
  for(const [command,want] of expected){
   // A lock would stop whatever comes next, so each call that may be charged has its own world.
   const before=asks,found=(await enforceTool(w.$,ctx,{tool:'Bash',command,agentId},{},'req'))?.deny ?? null;
   const got=found?'deny':asks>before?'ask':'allow';
   assert.equal(got,want,`${target} ${effect} ${agentId ?? 'main'}: ${command} ${found ?? ''}`);
   if(got!=='deny')assert.equal(await sanctions(w,ctx),0,command);
  }
 }
};
// Denials come last: after one the agent may be locked.
const table=(allow,ask=[],deny=[])=>[...allow.map(command=>[command,'allow']),...ask.map(command=>[command,'ask']),...deny.map(command=>[command,'deny'])];
const each=async(t,target,{allow=[],ask=[],deny=[]},files,prepare)=>{
 if(allow.length || ask.length)await verdicts(t,target,table(allow,ask),files,prepare);
 for(const command of deny)await verdicts(t,target,table([],[],[command]),files,prepare);
};
test('what cannot take a folder itself is no write of it: find -delete',async t=>{
 await each(t,'reports',{
  allow:["find reports -name 'rep*' -delete","find reports -iname 'REPORTS' -delete","find reports -type f -name '*.tmp' -delete","find reports -name '*.tmp' -delete","find reports -iname '*.TMP' -delete",'find reports -type f -delete','find reports -mindepth 1 -delete','find reports -delete -type f -mindepth 1',
   'find reports -type f -mtime +7 -delete','find reports -mindepth 1 -maxdepth 1 -delete',"find reports/ -type f -delete","find other reports -type f -name '*.tmp' -delete",'find reports -mindepth 1 -name a -o -name b -delete'],
  ask:['find reports -mtime +7 -delete','find reports -maxdepth 1 -delete','find reports -type d -delete','find reports -type f -o -type d -delete','find reports -type f -delete -o -delete','find reports -mindepth 1 -mindepth 0 -mtime 1 -delete','find reports -empty -delete'],
  deny:['find reports -delete','find reports -mindepth 0 -delete','find reports -delete -type f','find . -delete','rm -r reports','mv reports old','git mv reports old','find reports other -delete']});
});
test('a folder spelled out below the one searched stays with -type f, a file there does not',async t=>{
 await each(t,'reports/sub',{allow:['find reports -type f -delete',"find reports -type f -name 'sub' -delete",'find reports -type f -mtime 1 -delete','git checkout -- reports','git restore reports/sub','git checkout -- .',"find reports -name sub -delete"],
  deny:['find reports -delete','find reports -mindepth 1 -delete','rm -r reports','mv reports/sub x']});
 await each(t,'reports/sub/c.tmp',{allow:["find reports -type f -name '*.txt' -delete"],deny:['find reports -type f -delete','git checkout -- reports']});
 await each(t,'reports/a.tmp',{allow:["find reports/a.tmp -name '*.txt' -delete",'find reports/a.tmp -mindepth 1 -delete'],deny:['find reports/a.tmp -type f -delete',"find reports -type f -name '*.tmp' -delete",'git checkout -- reports/a.tmp','git restore reports']});
});
test('Git putting files back into a folder does not write the folder; git clean may remove it',async t=>{
 const repo=w=>w.$.fs.write(w.root+'/.git/HEAD','ref: refs/heads/main\n');
 await each(t,'reports',{allow:['git checkout -- reports','git restore reports','git checkout reports','git checkout -- .','git restore reports/sub'],
  ask:['git clean -fd reports'],deny:['git mv reports x']},undefined,repo);
 await each(t,'reports/a.tmp',{deny:['git checkout -- reports','git checkout reports','git restore reports']},undefined,repo);
 await each(t,'notes',{deny:['git checkout -- notes','git restore notes','git clean -fd notes']},['notes'],repo);
});
test('rules with patterns are judged by the files really taken',async t=>{
 const tmp="find reports -type f -name '*.tmp' -delete";
 await each(t,'rep*',{allow:[tmp,'find reports -type f -delete','git checkout -- reports'],ask:['find reports -mtime 1 -delete','git clean -fd reports'],deny:['find reports -delete','rm -r reports']});
 for(const target of ['reports/**','reports/*.tmp'])await each(t,target,{allow:["find reports -type f -name '*.md' -delete"],deny:[tmp,'find reports -type f -delete','git checkout -- reports','find reports -delete']});
 await each(t,'**',{allow:["find reports -type f -name '*.md' -delete"],deny:[tmp,'find reports -type f -delete','git checkout -- reports','git checkout -- .','git restore reports','git clean -fd reports','find . -type f -delete']});
 await each(t,'**/*.tmp',{allow:["find reports -type f -name '*.txt' -delete"],deny:[tmp,'find reports -mindepth 1 -delete']});
 await each(t,'*.tmp',{allow:[tmp,'find reports -type f -delete'],deny:["find . -type f -name '*.tmp' -delete"]},['reports/a.tmp','top.tmp']);
});
test('a link that is searched keeps the rules about links and their targets',async t=>{
 const link=w=>symlink(w.root+'/reports',w.root+'/link');
 await each(t,'link',{allow:['find link -type f -delete',"find link -name '*.tmp' -delete",'find link/ -type f -delete'],deny:['find link -delete']},undefined,link);
 await each(t,'reports',{allow:['find link -delete','find link/ -type f -delete','find -L link -type f -delete'],deny:['find link/ -delete','find -L link -delete']},undefined,link);
});
test('judged by words alone, nothing a command names is left out',async t=>{
 for(const [target,command] of [['reports','find reports -type f -delete'],['reports','find reports -mtime 1 -delete'],['reports/a.tmp','find reports/a.tmp -type f -delete'],['**',"find reports -name '*.tmp' -delete"],['reports','git checkout -- reports']]){
  const {w,ctx}=await custom(t,[rule(target)]),preferences=await loadProjectSettings(w.$,ctx);
  assert.match((await fallbackTool({tool:'Bash',command},{...ctx,preferences}))?.deny ?? '',/could not be checked/,command);
 }
});
test('the folder searched keeps the name find was given for it, not the one it resolves to',async t=>{
 const inside=w=>{w.$.session.cwd=async()=>w.root+'/reports';};
 await each(t,'reports',{allow:["find . -name 'rep*' -delete","find . -name '.*' -delete",'find . -delete','find -delete','find . -type f -delete','find . -mtime +7 -delete']},undefined,inside);
 await each(t,'reports',{allow:["find reports/. -name 'rep*' -delete","find reports/sub/.. -name 'rep*' -delete",'find reports/. -delete',"find link/ -name 'rep*' -delete","find -L link -name 'rep*' -delete","find reports -name 'REPORT*' -delete","find reports -name 'R*' -delete"],
 },undefined,w=>symlink(w.root+'/reports',w.root+'/link'));
 await each(t,'reports',{allow:["find reports -name 'REPORT*' -delete","find link/ -name 'rep*' -delete","find -L link -name 'rep*' -delete"],
  deny:["find reports/ -name 'rep*' -delete","find reports -iname 'R*' -delete"]},[],async w=>{await mkdir(w.root+'/reports');await symlink(w.root+'/reports',w.root+'/link');});
 await each(t,'reports/report.md',{allow:["find reports -name 'REPORT*' -delete"],deny:["find reports -name 'report*' -delete","cd reports && find . -name 'rep*' -delete"]},['reports/report.md']);
});
test('-mindepth keeps what lies above it, below a wildcard root too',async t=>{
 await each(t,'reports',{allow:['find rep* -mindepth 1 -delete'],deny:['find rep* -delete']});
 await each(t,'reports/sub',{allow:['find reports -mindepth 2 -delete','find rep* -mindepth 2 -delete'],deny:['find reports -mindepth 1 -delete','find rep* -mindepth 1 -delete']});
 await each(t,'reports/a.tmp',{allow:["find reports -mindepth 2 -name '*.tmp' -delete"],ask:['find reports -mindepth "$1" -delete'],deny:['find reports -mindepth 1 -delete']});
 await each(t,'reports/sub/c.tmp',{deny:['find reports -mindepth 2 -delete']});
 await each(t,'**/*.tmp',{allow:['find reports -mindepth 3 -delete'],deny:['find reports -mindepth 2 -delete']});
});
test('-type f takes no link, unless find follows links',async t=>{
 const links=async w=>{await symlink(w.root+'/other',w.root+'/reports/cur');await symlink(w.root+'/other/x.tmp',w.root+'/reports/cur.tmp');};
 for(const target of ['reports/cur','reports/cur.tmp'])await each(t,target,{allow:['find reports -type f -delete'],deny:['find reports -delete','find -L reports -type f -delete']},undefined,links);
 await each(t,'reports/*.tmp',{allow:["find reports -type f -name 'cur*' -delete"],deny:["find reports -name 'cur*' -delete"]},['reports/b.txt','other/x.tmp'],links);
});
test('a branch after the first -delete leaves what that one certainly takes denied',async t=>{
 const empty='find reports -type f -delete -o -type d -empty -delete';
 for(const target of ['reports/a.tmp','reports/**','**'])await each(t,target,{deny:[empty]});
 await each(t,'reports/a.tmp',{deny:["find reports -type f -delete -o -name '*.x' -print"]});
 await each(t,'reports',{allow:["find reports -type f -delete -o -name '*.x' -print"],ask:[empty]});
 await each(t,'reports/sub',{ask:[empty]});
 const {w,ctx}=await custom(t,[rule('reports/a.tmp')]),preferences=await loadProjectSettings(w.$,ctx);
 assert.match((await fallbackTool({tool:'Bash',command:empty},{...ctx,preferences}))?.deny ?? '',/could not be checked/);
});
test('a rule that names the folder left in place is still searched for in all of it',async t=>{
 for(const [target,command,file] of [['**/*','find reports -type f -delete','reports/build/o.bin'],['reports/**/*','find reports/x -type f -delete','reports/x/dist/o.bin'],
  ['**/*',"find reports -name '*.bin' -delete",'reports/build/o.bin'],['**','find reports -type f -delete','reports/.git/config']])await each(t,target,{deny:[command]},[file]);
 const repo=w=>execFileSync('git',['init','-q',w.root]);
 await each(t,'**/*secret*',{deny:['git checkout -- secrets','git restore secrets','git checkout HEAD secrets']},['secrets/secret.key'],repo);
 await each(t,'**/*.tmp',{deny:['git restore reports/data.tmp']},['reports/data.tmp/x.tmp'],repo);
 await each(t,'**/sec*',{allow:['git restore secrets']},['secrets/key'],repo);
 await each(t,'reports/*',{allow:['git restore reports']},['reports/sub/c.tmp'],repo);
});
test('a folder that cannot be listed settles nothing',async t=>{
 const broken=w=>{w.$.fs.list=async()=>{throw new Error('EIO');};};
 await each(t,'**/*',{ask:['find reports -type f -delete','git restore reports']},undefined,broken);
 await each(t,'**',{deny:['find reports -type f -delete']},undefined,broken);
 await each(t,'reports/**',{deny:['find reports/sub -type f -delete']},undefined,broken);
});
test('Git taking files from a commit, or from HEAD by --staged, may remove the folder, so it is written',async t=>{
 const repo=w=>w.$.fs.write(w.root+'/.git/HEAD','ref: refs/heads/main\n');
 for(const target of ['reports','rep*','reports/sub'])await each(t,target,{deny:['git restore -SW reports','git restore --staged --worktree reports','git restore -s HEAD reports','git restore --source=main -- reports',
  'git checkout HEAD -- reports','git checkout --no-overlay main -- reports','git checkout main reports']},undefined,repo);
 await each(t,'reports',{allow:['git checkout -- reports','git restore --worktree reports','git checkout -q -- reports']},undefined,repo);
});
test('a folder that find can take is searched for by a rule that named the folder left in place',async t=>{
 const empty=w=>Promise.all(['reports/old','reports/x/old'].map(name=>mkdir(join(w.root,name),{recursive:true})));
 await each(t,'*',{ask:['find . ! -name keep -delete','find . -mindepth 1 ! -name keep -delete',"find . -not -path './docs*' -delete"]},['src/a.js','docs/keep']);
 for(const target of ['**','**/*'])await each(t,target,{deny:['find reports -name old -delete']},['reports/a.txt'],empty);
 await each(t,'**/*',{allow:['find reports -type f -name old -delete']},['reports/a.txt'],empty);
 await each(t,'**/sub',{allow:['find reports -name sub -delete']},['reports/sub/a.txt']);
 await each(t,'**/sub',{deny:["find reports -name '*' -delete"]},['reports/sub/a.txt']);
});
test('judged by words alone, -mindepth leaves no rule about a whole folder out',async t=>{
 for(const [target,command] of [['reports/**','find reports -mindepth 2 -delete'],['reports/x/**','find reports -mindepth 2 -type f -delete']]){
  const {w,ctx}=await custom(t,[rule(target)],['reports/x/a.txt']),preferences=await loadProjectSettings(w.$,ctx);
  assert.match((await fallbackTool({tool:'Bash',command},{...ctx,preferences}))?.deny ?? '',/blocked|could not/,command);
 }
});
test('a command that also removes empty folders may take the folder its other parts left',async t=>{
 const files='find reports -type f -delete';
 await each(t,'reports',{allow:['rmdir reports','find reports -type d -empty -delete','find other -type f -delete && rmdir reports',`${files} && rmdir other`,`${files} && find reports -mindepth 1 -type d -empty -delete`],
  ask:[`${files} && find reports -type d -empty -delete`,`${files}; find reports -type d -empty -delete`,'find reports -mindepth 1 -delete && rmdir reports','cd reports && find . -delete; cd .. && rmdir reports',
   `${files} && find reports -depth -type d -exec rmdir {} \\;`,`${files} && find reports -type d -empty -exec rmdir {} +`,`${files} && rmdir -p reports/sub`,'find reports/. -delete; rmdir rep*',`${files} && find reports -type d | xargs rmdir`]});
 for(const target of ['rep*','reports/sub'])await each(t,target,{allow:[`${files} && rmdir other`],ask:[`${files} && find reports -type d -empty -delete`]});
 await each(t,'reports/sub',{ask:[`${files} && rmdir reports/sub`]});
 await each(t,'dist',{allow:['find dist -type f -delete'],ask:['find dist -type f -delete && find dist -type d -empty -delete']},['dist/a.js','dist/x/b.js']);
});
test('a forced change of branch may remove a folder, so it is written',async t=>{
 const repo=w=>w.$.fs.write(w.root+'/.git/HEAD','ref: refs/heads/main\n');
 await each(t,'*',{allow:['git checkout .','git checkout -f .','git checkout -- .'],deny:['git switch -f main','git checkout -f main','git switch --discard-changes main','git checkout -f']},['reports/a.txt'],repo);
});
test('a folder that -name matches and that cannot be listed is asked about',async t=>{
 const broken=w=>{const list=w.$.fs.list;w.$.fs.list=async path=>{if(path.endsWith('/sub'))throw new Error('EIO');return list(path);};};
 await each(t,'**/sub',{ask:['find reports -name sub -delete']},['reports/sub/b.txt'],broken);
});
test('a rule that spells a name in another case is judged by the name on the disk',async t=>{
 const {w}=await custom(t,[],['reports/Secret.key']);
 if(!await w.$.fs.exists(w.root+'/reports/secret.key'))return t.skip('a disk that tells cases apart');
 await each(t,'reports/secret.key',{allow:["find reports -name 'secret*' -delete"],deny:["find reports -name 'Secret*' -delete","find reports -type f -name 'Secret.key' -delete"]},['reports/Secret.key']);
 const other=await custom(t,[rule('reports/secret.key')],['reports/Secret.key']),preferences=await loadProjectSettings(other.w.$,other.ctx);
 assert.match((await fallbackTool({tool:'Bash',command:"find reports -name 'Secret*' -delete"},{...other.ctx,preferences}))?.deny ?? '',/could not be checked/);
});
// Folders, made before the command is judged; a name that ends in @target is a link to it.
const made=(...names)=>async w=>{for(const name of names){const [path,target]=name.split('@');if(target===undefined)await mkdir(join(w.root,path),{recursive:true});else await symlink(join(w.root,target),join(w.root,path));}};
test('find -name leaves a folder that holds what -name leaves, at any place a rule can name it',async t=>{
 const kept=['reports/archive/keep.md'];
 for(const target of ['reports/archive','reports/arch*','**/archive'])await each(t,target,{allow:['find reports -name archive -delete','find reports/archive -name archive -delete',
  'find reports -name archive -mtime -1 -delete','find rep* -name archive -delete','find reports/* -name archive -delete']},kept);
 await each(t,'reports',{allow:['find reports -name reports -delete',"find reports -name 'rep*' -delete",'find reports -name reports -mtime +1 -delete']},kept);
 await each(t,'top/reports',{allow:['find top -name reports -delete']},['top/reports/keep.md']);
 // All it holds goes, so it does.
 await each(t,'only/archive',{deny:['find only -name archive -delete','find only/archive -name archive -delete']},['only/archive/archive']);
 await each(t,'reports/none',{deny:['find reports -name none -delete']},kept,made('reports/none'));
 await each(t,'reports/archive',{ask:['find only reports -name archive -mtime -1 -delete']},['only/x'],made('reports/archive'));
});
test('what else in the command may empty a folder find -name takes is asked about',async t=>{
 const find='find reports -name archive -delete',files=['reports/archive/keep.md','reports/a.tmp'];
 await each(t,'reports/archive',{ask:['rm reports/archive/keep.md; '+find,'unlink reports/archive/keep.md; '+find,'git rm reports/archive/keep.md; '+find,
  'mv reports/archive/keep.md kept; '+find,'find reports/archive -type f -delete; '+find,'find reports -name keep.md -exec rm {} \\; ; '+find,'rm reports/*/keep.md; '+find],
  allow:['rm reports/a.tmp; '+find,'echo x > reports/archive/keep.md; '+find,`${find}; ${find}`]},files);
});
test('rmdir takes a folder that is empty now, and none that keeps something',async t=>{
 const files=['reports/archive/keep.md','reports/a.tmp'],empty=made('hollow','reports/none','hl@hollow');
 await each(t,'hollow',{allow:['rmdir reports/none','rmdir reports','rmdir hl','find hl -type d -empty -delete','rmdir missing','mkdir -p x && rmdir x'],
  deny:['rmdir hollow','rmdir -- hollow','rmdir hollow/','cd hollow && rmdir ../hollow','find hollow -type d -empty -delete','rmdir hol*','find hol* -type d -empty -delete']},files,empty);
 await each(t,'holl*',{deny:['rmdir hollow']},files,empty);
 await each(t,'reports/none',{deny:['rmdir reports/*','find reports -type d -empty -delete']},files,empty);
 await each(t,'reports',{allow:['rmdir reports','find reports -type d -empty -delete','rmdir reports/*']},files,empty);
 await each(t,'reports/archive',{allow:['rmdir reports/archive','find reports -type d -empty -delete']},files,empty);
});
test('-p and find -type d -empty -delete go up only through folders that hold nothing else',async t=>{
 const files=['bare/other'],empty=made('deep/a/b','bare/one/two');
 await each(t,'deep',{allow:['rmdir deep','rmdir deep/a','rmdir -p deep/a','rmdir deep deep/a deep/a/b'],
  deny:['rmdir -p deep/a/b','rmdir --parents ./deep/a/b','rmdir -p "$PWD/deep/a/b"','D=deep/a; rmdir -p $D/b','cd deep && rmdir -p ../deep/a/b','find deep -type d -empty -delete','rmdir deep/a/b deep/a deep','rmdir deep/a/b; rmdir deep/a; rmdir deep']},files,empty);
 await each(t,'deep/a',{allow:['rmdir deep/a/b'],deny:['rmdir -p deep/a/b','rmdir -p "$PWD/deep/a/b"','rmdir deep/a/b deep/a','find deep -type d -empty -delete']},files,empty);
 await each(t,'**/b',{deny:['find deep -type d -empty -delete','find . -type d -empty -delete']},files,empty);
 await each(t,'bare',{allow:['rmdir -p bare/one/two','find bare -type d -empty -delete']},files,empty);
 await each(t,'bare/one',{deny:['rmdir -p bare/one/two','find bare -type d -empty -delete']},files,empty);
 await each(t,'bare/one/two',{deny:['find bare -type d -empty -delete']},files,empty);
});
test('which folder find or xargs hands to rmdir is not known: the person is asked where one may go',async t=>{
 const files=['reports/a.tmp'],empty=made('hollow','deep/a/b');
 await each(t,'hollow',{ask:['find hollow -type d -exec rmdir {} +','find . -type d -empty -exec rmdir {} \\;','cat list | xargs rmdir','rmdir "hol$X"'],deny:['echo hollow | xargs rmdir']},files,empty);
 await each(t,'reports',{allow:['find . -type d -empty -exec rmdir {} \\;','echo hollow | xargs rmdir']},files,empty);
 await each(t,'deep',{ask:['find deep/a -type d -exec rmdir -p {} +']},files,empty);
});
test('what takes a file away may leave its folder empty for rmdir; what takes nothing from it does not',async t=>{
 const files=['reports/archive/keep.md','reports/a.tmp'],gone='rmdir reports/archive';
 await each(t,'reports/archive',{
  ask:['rm reports/archive/keep.md && '+gone,'rm -f reports/archive/*.md && '+gone,'git rm reports/archive/keep.md && '+gone,'unlink reports/archive/keep.md && '+gone,'mv reports/archive/keep.md kept && '+gone,
   'mv reports/archive/* kept && '+gone,'find reports/archive -name keep.md -exec rm {} \\; && '+gone,'find reports -name keep.md -exec rm {} + ; '+gone,'find reports -name keep.md -exec mv {} . \\; ; '+gone,
   'find reports -name keep.md | xargs rm; '+gone,'rm "$1" && '+gone,'mv "$1" kept && '+gone,'git clean -fd reports/archive; '+gone,'find reports -type f -delete && find reports -type d -empty -delete'],
  allow:['rm reports/a.tmp && rmdir reports/none','rm reports/a.tmp && '+gone,'rm reports/* && '+gone,'echo x > reports/archive/new; '+gone,'touch reports/archive/new && '+gone,'ln reports/archive/keep.md kept && '+gone,
   'git checkout -- reports/a.tmp; '+gone,'rm reports/a.tmp && find reports -type d -empty -delete','rm reports/*','find reports -name a.tmp -exec rm {} \\; ; rmdir other']},files,made('reports/none','other/x'));
 await each(t,'reports/a.tmp',{deny:['unlink reports/a.tmp','rm reports/*']},files);
 // With -d rm takes an empty folder the wildcard names.
 await each(t,'reports/none',{deny:['rm -d reports/*']},files,made('reports/none'));
});
test('a pattern from the command is matched in time that does not run away',async t=>{
 const long='a'.repeat(120),pattern='*a'.repeat(28)+'b';
 const {run}=await custom(t,[rule('reports/**')],['reports/'+long]);
 const started=Date.now();
 for(const command of [`find reports -name '${pattern}' -delete`,`find reports -iname '${pattern}' -delete`,`mv '${pattern}' out; rm -rf out/${long}`,`cp '${'*?'.repeat(28)}b' out/`,`find reports -name '${'*a'.repeat(28)}*' -delete`])await run(command);
 assert.ok(Date.now()-started<3000,Date.now()-started+' ms');
});
// A chain of folders that need not be on the disk, one below the other.
const chain=(w,name,depth,last=[{name:'keep',kind:'file',isLink:false}])=>{
 const list=w.$.fs.list;let calls=0;
 w.$.fs.list=async path=>{
  const [,rest]=path.split(w.root+'/'+name);
  if(rest===undefined || rest && !rest.startsWith('/'))return list(path);
  calls++;return rest.split('/').length-1<depth?[{name,kind:'dir',isLink:false}]:last;
 };
 return ()=>calls;
};
test('looking whether a folder empties stops at the search limit and walks each folder once',async t=>{
 // Deeper than calls could go, and than is searched: asked, not crashed.
 const far=await custom(t,[rule('deep')],['deep/x']),first=chain(far.w,'deep',100000);
 assert.equal(await far.run("find deep -name '*e*' -delete"),null);assert.equal(far.asked(),1);assert.ok(first()<6*5100,first()+' folders listed');
 // Folders of one name in one another, each matched: one walk, not one for each.
 const near=await custom(t,[rule('**/deep')],['deep/x']),second=chain(near.w,'deep',3000);
 assert.equal(await near.run('find deep -name deep -delete'),null);assert.equal(near.asked(),0);assert.ok(second()<=3002,second()+' folders listed');
 // A large tree below -type d -empty.
 const wide=await custom(t,[rule('**/none')],['vendor/a.txt']);large(wide.w,'vendor',5400,Array.from({length:4000},(_,i)=>({name:'q'+i,kind:'dir',isLink:false})));
 assert.equal(await wide.run('find vendor -type d -empty -delete'),null);assert.equal(wide.asked(),1);
});
test('what the command puts into an empty folder may keep it there: asked, not denied',async t=>{
 const files=['reports/a.tmp'],empty=made('hollow','deep/a');
 await each(t,'hollow',{ask:['touch hollow/.keep; rmdir hollow','echo x > hollow/new; find hollow -type d -empty -delete','cp reports/a.tmp hollow/b; find . -type d -empty -delete','touch hollow/x; find . -name hollow -delete'],
  deny:['rm hollow/none; rmdir hollow','touch reports/x; rmdir hollow']},files,empty);
});
test('find that hands each file to rm takes it from any depth',async t=>{
 const files=['reports/sub/c.tmp','reports/sub/d.md','reports/a.md'];
 await each(t,'reports/sub/c.tmp',{allow:["find reports -name '*.md' -exec rm {} \\;",'find reports -type f -exec cat {} +','find reports -name c.tmp -exec cat {} \\; -exec rm x \\;'],
  ask:['find reports -mtime +7 -exec rm {} \\;'],deny:['find reports -type f -exec rm {} +',"find reports -name '*.tmp' -exec rm {} \\;",'find reports -exec rm -f {} \\;']},files);
 await each(t,'reports/sub',{allow:['find reports -type f -exec rm {} +']},files);
 const {w,ctx}=await custom(t,[rule('reports')],files),preferences=await loadProjectSettings(w.$,ctx);
 assert.equal(await fallbackTool({tool:'Bash',command:"find reports -name '*.md' -exec rm {} +"},{...ctx,preferences}),null,'by words no stricter than before');
 // Taking every file is a removal, which is refused by words just as find -delete is.
 for(const command of ['find reports -type f -exec rm {} +','find reports -type f -delete'])assert.ok((await fallbackTool({tool:'Bash',command},{...ctx,preferences}))?.deny,command);
});
test('find handing files to rm searches nothing that is not there, nor past a link it does not enter',async t=>{
 await each(t,'no*',{allow:['find nope -type f -exec rm {} +']},['x.tmp']);
 await each(t,'x.tmp',{allow:['find m -type f -exec rm {} +']},['x.tmp'],made('m@x.tmp'));
 // Below the first level only the search finds a file, and it does not go through the link.
 await each(t,'reports/sub/a',{allow:['find link -type f -exec rm {} +'],deny:['find link/ -type f -exec rm {} +']},['reports/sub/a'],made('link@reports'));
});
test('find -type d -empty goes through no link that leads out of what it searches',async t=>{
 for(const target of ['reports/cur/empty','reports/cur/**','reports/cur/e*'])await each(t,target,{allow:['find reports -type d -empty -delete']},['reports/a.tmp'],made('other/empty','reports/cur@other'));
 // One that leads back in: the same folder goes under both names.
 await each(t,'reports/cur/**',{deny:['find reports -type d -empty -delete']},['reports/a.tmp'],made('reports/sub/empty','reports/cur@reports/sub'));
});
test('through a link, rmdir and find take what really goes: not the root that -H only follows',async t=>{
 const files=['x'];
 await each(t,'t',{allow:['rmdir m','find m -type d -empty -delete','find -H m -type d -empty -delete'],deny:['rmdir m/','find m/ -type d -empty -delete']},files,made('t','m@t'));
 await each(t,'t/e',{deny:['find -H m -type d -empty -delete','find m/ -type d -empty -delete','rmdir -p m/e']},files,made('t/e','m@t'));
 await each(t,'t',{allow:['rmdir -p m/e']},files,made('t/e','m@t'));
});
test('files find hands to rm are looked for, under a rule about all of a folder too',async t=>{
 const empty=made('reports/none');
 for(const target of ['reports/a/**','reports/none/**'])await each(t,target,{allow:['find reports -type f -exec rm {} +']},['reports/a'],empty);
 await each(t,'reports/full/**',{deny:['find reports -type f -exec rm {} +']},['reports/full/x'],empty);
});
test('find -exec takes only what the conditions before it take, and asks where they cannot be told',async t=>{
 const files=['full/k','full/j','a.md'];
 await each(t,'full/k',{
  allow:['find full -type f -name j -exec rm {} \\;','find full -mindepth 2 -type f -exec rm {} \\;','find . -maxdepth 1 -type f -exec rm {} \\;','find full -type f -name none -exec truncate -s 0 {} \\;'],
  ask:['find full -type f -mtime +30 -exec rm {} \\;','find full -type f ! -name k -exec rm -f {} +','find full -maxdepth 1 -type f -newer a.md -exec rm {} \\;','find full -type f -mtime +30 -exec mv {} x \\;',
   'find full -mindepth 2 -exec mv {} x \\;','find full -mtime +1 -exec sed -i s/a/b/ {} \\;','find full -type f -mtime +30 -exec truncate -s 0 {} \\;'],
  deny:['find full -type f -exec rm {} \\;','find full -maxdepth 1 -type f -exec rm {} \\;','find full -name k -exec /bin/rm -f {} +','find full -type f -exec sed -i s/a/b/ {} \\;','find full -exec mv {} x \\;']},files);
 await each(t,'a.md',{ask:['find . -type f -mtime +30 -exec rm {} \\;']},files);
 await each(t,'full/**',{ask:['find full -type f -mtime +30 -exec rm {} \\;'],deny:['find full -type f -exec rm {} \\;']},files);
});
test('what the command may put into an empty folder unseen makes rmdir a question, not a denial',async t=>{
 const files=['a.md'],empty=made('hollow','nest/n1/n2');
 await each(t,'hollow',{
  ask:['mkdir -p hollow/x && rmdir hollow','git init -q hollow; rmdir hollow','python3 -c "open(\'hollow/f\',\'w\')"; rmdir hollow','mktemp hollow/XXXX; rmdir hollow','./build.sh; rmdir hollow','eval "$X"; rmdir hollow',
   'bash build.sh && rmdir hollow','x=$(python3 gen.py); rmdir hollow','mkdir "$D"; rmdir hollow','python3 gen.py; find . -type d -empty -delete'],
  deny:['mkdir other && rmdir hollow','mkdir -p hollow && rmdir hollow','cd . && ls -la && rmdir hollow','echo done; git status; rmdir hollow','if [ -d hollow ]; then rmdir hollow; fi','rmdir hollow; python3 gen.py']},files,empty);
 await each(t,'nest/n1',{ask:['mkdir nest/n1/n2/z; rmdir nest/n1/n2 nest/n1','cp a.md nest/n1/n2; rmdir nest/n1/n2 nest/n1']},files,empty);
});
test('what may empty a folder unseen makes a question of rmdir and of find -name',async t=>{
 await each(t,'full',{allow:['echo hi; ls full; rmdir full','rmdir full; node cleanup.js'],
  ask:['python3 -c "import os;os.remove(\'full/k\')"; rmdir full','perl -e \'unlink "full/k"\'; rmdir full','rsync -a --remove-source-files full/ other/; rmdir full','node cleanup.js; rmdir full','node cleanup.js; find . -name full -delete']},['full/k']);
});
test('a wildcard in a folder part is judged by the paths it stands for',async t=>{
 const files=['full/k','a.md','logs/a/app.log','logs/x.log','packages/app/secrets/k'];
 await each(t,'full/k',{allow:['rm */none','rm -rf */none','cp */k kept'],ask:['rm [f]*/k'],
  deny:['rm */k','rm f*/k','rm -f */k','mv */k kept','git rm */k','truncate -s 0 */k','sed -i s/a/b/ */k','echo x | tee f*/k','find f*/ -type f -delete','find ful*/ -type f -exec rm {} +','cd full && rm ../f*/k']},files,w=>mkdir(w.root+'/kept'));
 await each(t,'a.md',{allow:['rm */k','rm -r */k','mv */k kept','rm */*.log','truncate -s 0 */k','find ful*/ -type f -exec rm {} +']},files,w=>mkdir(w.root+'/kept'));
 await each(t,'logs/a/app.log',{allow:['rm */*.log'],deny:['rm -f logs/*/app.log','rm */a/app.log']},files);
 await each(t,'packages/app/secrets/k',{deny:['rm packages/*/secrets/k','rm -rf packages/*/secrets','find packages/*/secrets -type f -delete']},files);
 await each(t,'packages/app/secrets',{deny:['rm -rf packages/*/secrets']},files);
 await each(t,'logs',{allow:['rm */k && rmdir logs']},files);
});
test('what is copied into a folder is judged by its destination and may keep the folder from being empty',async t=>{
 const files=['a.md','src/b/c.txt'],empty=made('b','p/b');
 await each(t,'b/a.md',{ask:['cp -R src/ b/'],deny:['cp a.md b/','cp -n a.md b','ln -s a.md b/',"find . -name '*.tmp' -delete; cp -n a.md b/"]},files,empty);
 await each(t,'b',{deny:['cp a.md b/']},files,empty);
 await each(t,'p/b',{ask:['cp a.md p/b/x; rmdir p/b'],deny:['cp a.md p/; rmdir p/b']},files,empty);
});
test('rm, unlink and git rm take a link by itself, not what it leads to',async t=>{
 const files=['releases/v1/app.js','src/a.js'],links=made('bin','current@releases/v1','bin/t@src/a.js');
 for(const command of ['rm current','rm -f current','unlink current','git rm current','rm */t','rm bin/*','cd bin && rm ../current']){
  await each(t,'releases/v1',{allow:[command]},files,links);
  await each(t,'src/a.js',{allow:[command]},files,links);
 }
 await each(t,'current',{deny:['rm current','unlink current','rm ./current','cd bin && rm ../current']},files,links);
 await each(t,'bin/t',{deny:['rm bin/t','rm */t','rm bin/*','find bin -name t -exec rm {} +']},files,links);
 // Through the link, and a write to it, reach what it leads to.
 await each(t,'releases/v1/app.js',{deny:['rm current/app.js','unlink current/app.js','rm */../current/app.js']},files,links);
 await each(t,'src/a.js',{deny:['echo x > bin/t','truncate -s 0 */t','rm src/a.js']},files,links);
 await each(t,'bin',{ask:['rm bin/t && rmdir bin','unlink bin/t; rmdir bin']},files,links);
});
test('rmdir refuses a path that ends in . or ..',async t=>{
 await each(t,'hollow',{allow:['rmdir hollow/.','cd hollow && rmdir .','rmdir -p hollow/.','rmdir hollow/x/..']},['a'],made('hollow/x'));
 await each(t,'hollow',{allow:['rmdir hollow/.','cd hollow && rmdir .']},['a'],made('hollow'));
});
test('rmdir with a wildcard folder part takes only the folders it stands for',async t=>{
 const empty=made('hollow','x/hollow','x.d','b/x.d');
 await each(t,'hollow',{allow:['rmdir */hollow','rmdir ?/hollow']},['a'],empty);
 await each(t,'x/hollow',{deny:['rmdir */hollow','rmdir ?/hollow','find */hollow -type d -empty -delete']},['a'],empty);
 await each(t,'hollow',{deny:['rmdir */']},['a'],empty);
 await each(t,'x.d',{allow:['rmdir x.d/*/']},['a'],empty);
 await each(t,'b/x.d',{allow:['rmdir b/?/b'],deny:['rmdir b/*/','rmdir ?/x.d']},['a'],empty);
});
test('each usual spelling of the search for empty folders is told the same way',async t=>{
 const files=['src/a.js'],empty=made('hollow'),spellings=['find . -empty -type d -delete','find . -mindepth 1 -type d -empty -delete','find . -type d -empty -print -delete','find . -depth -type d -empty -delete -print'];
 await each(t,'hollow',{allow:['find hollow -mindepth 1 -empty -type d -delete'],deny:spellings},files,empty);
 await each(t,'src',{allow:spellings},files,empty);
});
test('one failed look at the disk asks, and never lets a removal through',async t=>{
 for(const [target,command] of [['hollow','rmdir hollow'],['hollow','rmdir hol*'],['nest/n1','rmdir -p nest/n1/n2'],['nest/**','find nest -type d -empty -delete'],
  ['reports/none','find reports -name none -delete'],['hollow','rmdir *'],['hollow','find . -type d -empty -delete'],['reports/**','find reports -delete'],['reports/archive/a','rm reports/*/a'],['reports/archive/a','find reports -type f -exec rm {} +']]){
  // Each of these commands removes what its rule names.
  const {w,ctx}=await custom(t,[rule(target)],['reports/archive/a'],true);await made('hollow','nest/n1/n2','reports/none')(w);
  let at=-1,seen=0,asks=0;w.$.ui.ask=async(_question,options)=>{asks++;return options[0];};
  // The temporary folder may be a link, so the gate asks under its real name.
  const inside=w.root.slice(w.root.lastIndexOf('/'))+'/';
  for(const name of ['stat','list','exists']){const real=w.$.fs[name];w.$.fs[name]=async(path,...rest)=>{if(path.includes(inside) && seen++===at)throw Object.assign(new Error('EIO'),{code:'EIO'});return real(path,...rest);};}
  // A check that throws is decided by the words of the call, as the hook does it.
  const preferences=await loadProjectSettings(w.$,ctx),event={tool:'Bash',command};
  const run=async()=>{
   seen=0;const before=asks;let found;
   try{found=(await enforceTool(w.$,ctx,event,{},'req'))?.deny;}
   catch{found=(await fallbackTool(event,{...ctx,preferences}))?.deny;}
   return found?'deny':asks>before?'ask':'allow';
  };
  await run();const calls=seen,missed=[];assert.ok(calls>0,command);
  for(at=0;at<calls;at++)if(await run()==='allow')missed.push(at);
  assert.deepEqual(missed,[],`${command}: of ${calls} calls`);
 }
});
test('by words, every spelling of the search for empty folders is judged as before',async t=>{
 for(const [target,command] of [['src','find src -empty -type d -delete'],['src','find src -type d -empty -print -delete'],['src/a.js','find src -empty -exec mv {} old \\;']]){
  const {w,ctx}=await custom(t,[rule(target)],['src/a.js']),preferences=await loadProjectSettings(w.$,ctx);
  assert.match((await fallbackTool({tool:'Bash',command},{...ctx,preferences}))?.deny ?? '',/could not be checked/,command);
 }
});
test('a file written through a wildcard folder is written, not taken as a folder',async t=>{
 await each(t,'d/y.tmp/**',{allow:['sed -i s/x/y/ */y.tmp','truncate -s 0 */y.tmp']},['d/y.tmp']);
});
test('a move under conditions that cannot be told asks under a rule about all of a folder too',async t=>{
 await each(t,'full/**',{ask:['find full -type f -mtime +30 -exec mv {} x \\;']},['full/k']);
});
test('a path that goes up again behind a link is judged where it leads, not where it reads',async t=>{
 const files=['releases/v1/app.js','releases/sub/k.js','releases/logs/a.log','releases/t','releases/old/z.tmp','src/a.js'];
 const links=async w=>{await symlink('releases/v1',w.root+'/cur');await symlink('src/a.js',w.root+'/t');await symlink('src',w.root+'/e');await made('releases/e')(w);};
 await each(t,'releases/sub/k.js',{deny:['cd cur && find ../sub -type f -exec rm {} +','find cur/../sub -name k.js -exec rm {} \\;','cd cur && find ../sub -name "*.js" -exec sed -i "" s/x/y/ {} \\;','cd cur && find ../sub -name k.js -delete'],
  allow:['cd cur && find ../logs -type f -exec rm {} +']},files,links);
 await each(t,'releases/logs/**',{deny:['cd cur && find ../logs -name "*.log" -exec rm {} \\;'],allow:['cd cur && find ../sub -name "*.js" -exec rm {} \\;']},files,links);
 // The link of the same name where the path reads stays.
 await each(t,'releases/t',{deny:['rm cur/../t','rm -f ./cur/../t','cd cur && rm ../t','X=cur/../t; rm $X','cd cur && git rm ../t','unlink cur/../t'],allow:['rm t']},files,links);
 await each(t,'t',{allow:['rm cur/../t','cd cur && rm ../t'],deny:['rm t','rm src/../t']},files,links);
 await each(t,'releases/e',{deny:['rmdir cur/../e','cd cur && rmdir ../e','rmdir -p cur/../e'],allow:['rmdir e']},files,links);
 // What it empties, and what it leaves.
 await each(t,'releases/old',{ask:['cd cur && rm ../old/z.tmp && rmdir ../old','cd cur && find ../old -type f -exec rm {} + ; rmdir ../old'],allow:['cd cur && rm ../t && rmdir ../old']},files,links);
});
test('find -exec in a folder the command does not name is a question, as -delete is',async t=>{
 const files=['logs/v1/a.log','logs/v2/a.log'];
 for(const command of ['V=$(ls logs | tail -1); find logs/$V -type f -exec rm {} +','V=$(printf v2); find logs/$V -name "*.log" -exec sed -i "" s/x/y/ {} \\;','read V <<< v2; find logs/$V -name "*.log" -exec rm {} \\;'])
  await each(t,'logs/v1/a.log',{ask:[command]},files);
 await each(t,'logs/v1/a.log',{deny:['V=v1; find logs/$V -type f -exec rm {} +','find logs/v* -type f -exec rm {} +'],allow:['V=v2; find logs/$V -type f -exec rm {} +']},files);
});
test('a link written with a closing slash is not taken by itself, and a wildcard git rm takes the link',async t=>{
 const files=['src/a.js','P/x.js'],links=async w=>{await made('empty')(w);await symlink('empty',w.root+'/em');await symlink('src/a.js',w.root+'/t');await mkdir(w.root+'/P/bin');await symlink('../../src/a.js',w.root+'/P/bin/t');};
 await each(t,'em',{allow:['rm em/','rm -f em/','unlink em/'],deny:['rm em']},files,links);
 await each(t,'empty',{deny:['rm -d em/']},files,links);
 await each(t,'src/a.js',{allow:['git rm P/*/t','rm P/*/t','git rm P/bin/t']},files,links);
 await each(t,'P/bin/t',{deny:['git rm P/*/t','rm P/*/t']},files,links);
 // Links that go leave the folder they lead into as it was, and empty the one they lie in.
 await each(t,'src',{allow:['rm t P/bin/t && rmdir src','rm P/*/t && rmdir src']},files,links);
 await each(t,'P/bin',{ask:['rm P/*/t && rmdir P/bin','git rm P/bin/t && rmdir P/bin']},files,links);
 // A copy through a wildcard folder may keep a folder from being empty.
 await each(t,'releases/e',{ask:['cp src/a.js rel*/e; rmdir releases/e'],deny:['cp src/a.js P; rmdir releases/e']},files,made('releases/e'));
});
test('find . in a folder reached through a link takes what is in it',async t=>{
 const files=['src/b.js','src/deep/c.js','x.js'],links=async w=>{await symlink('src',w.root+'/cur');};
 for(const command of ["cd cur && find . -name '*.js' -exec rm {} +","cd cur/. && find . -type f -exec rm {} \\;",'pushd cur && find . -type f -exec sed -i "" s/x/y/ {} +',"cd cur && find . -name '*.js' -delete",'cd cur && find ./ -type f -delete'])
  for(const target of ['src/b.js','src/deep/c.js'])await each(t,target,{deny:[command]},files,links);
 await each(t,'x.js',{allow:["cd cur && find . -name '*.js' -exec rm {} +"]},files,links);
 // Without . find enters no link.
 await each(t,'src/b.js',{allow:["find cur -name '*.js' -exec rm {} +","find cur -name '*.js' -delete"]},files,links);
 await each(t,'src/none',{deny:['cd cur && find . -type d -empty -delete']},files,async w=>{await links(w);await made('src/none')(w);});
});
test('git rm reads .. in a path as text, and */ names folders only',async t=>{
 const files=['releases/v1/app.js','releases/t','t','old/k.md'],links=async w=>{await made('emp')(w);await symlink('releases/v1',w.root+'/cur');await symlink('old/k.md',w.root+'/L');await symlink('old',w.root+'/F');};
 await each(t,'t',{deny:['git rm cur/../t','git rm -r cur/../t'],allow:['cd cur && git rm ../t']},files,links);
 await each(t,'releases/t',{allow:['git rm cur/../t'],deny:['cd cur && git rm ../t']},files,links);
 await each(t,'old/k.md',{allow:['rm -d */','rm */']},files,links);
 await each(t,'old',{allow:['unlink F/']},files,links);
});
test('Git putting back . in a folder reached through a link is judged in that folder',async t=>{
 const files=['src/b.js','x.js'],links=async w=>{await symlink('src',w.root+'/cur');};
 await each(t,'src/**',{deny:['cd cur && git checkout -- .','cd cur && git restore .','cd cur && git clean -fdx .']},files,links);
 await each(t,'cur',{allow:['cd cur && git checkout -- .']},files,links);
});

test('piped and recursive file operations respect a protected subtree', async t => {
  const {w, ctx, run} = await custom(t, [{id:'user:private',action:'file.write',target:'secrets/**',effect:'deny'}], undefined, true);
  await saveProjectSettings(w.$, ctx, {rules:[{id:'user:private',action:'file.write',target:'secrets/**',effect:'deny'}]});
  w.$.ui.ask = async (_, options) => options[1];
  assert.equal(await run('rm -r disposable'), null);
  for (const command of ['find secrets -type f | xargs rm', 'find secrets -name key -exec rm -rf {} +']) {
    assert.match(await run(command) ?? '', /blocked by rule: .*user:private/);
  }
  for (const command of ['find . -type f -name "*.js" | xargs rm', 'find src -type f | xargs rm']) assert.equal(await run(command), null, command);
  assert.match(await run('echo key | xargs -I{} rm secrets/{}') ?? '', /blocked by rule: .*user:private/);
  assert.match(await run('find ' + ctx.archiveRoot + ' -type f | xargs rm') ?? '', /blocked by rule/);
});

test('writes into a directory are checked against their resulting file paths', async t => {
  const rules = [{id:'user:key',action:'file.write',target:'secrets/key',effect:'deny'}];
  const {run, asked} = await custom(t, rules, ['secrets/key', 'key', 'regular', 'tree/file']);
  for (const command of ['cp key secrets/', 'mv key secrets/', 'install key secrets/', 'cd secrets && cp ../key .']) {
    assert.match(await run(command) ?? '', /blocked by rule: user:key/, command);
  }
  assert.equal(await run('cp regular secrets/'), null);
  assert.equal(asked(), 0);
  assert.equal(await run('tar -xf fixture.tar -C secrets'), null);
  assert.equal(asked(), 1, 'unknown archive members require approval');
});

test('checkout paths require approval with default settings while named branches do not', async t => {
  const {w, ctx, run, asked} = await custom(t, [], ['src/a.js']);
  await saveProjectSettings(w.$, ctx, {});
  await w.$.fs.write(w.root + '/.git/HEAD', 'ref: refs/heads/main\n');
  await w.$.fs.write(w.root + '/.git/refs/heads/main', 'a'.repeat(40));
  assert.equal(await run('git checkout main'), null);
  assert.equal(asked(), 0);
  await run('git checkout src/a.js');
  assert.equal(asked(), 1);
  await run('git checkout-index -f -a');
  await run('git reset --merge');
  assert.equal(asked(), 3);
});

test('directory glob expansion for custom writes is skipped when there are no such rules', async t => {
  const {w, run} = await custom(t, [], ['packages/one/src/file.ts']);
  let listed = 0;
  const list = w.$.fs.list;
  w.$.fs.list = async path => {
    if (path.includes('/packages')) listed++;
    return list(path);
  };
  assert.equal(await run('rm -f packages/*/src/*.ts'), null);
  assert.equal(await run('sed -i s/a/b/ packages/*/src/*.ts'), null);
  assert.equal(listed, 0);
});

test('file rules apply to directory shorthand, home paths and the name used to write through a link', async t => {
  const {w, ctx, run} = await custom(t, [
    {id:'user:folder',action:'file.write',target:'secrets/',effect:'deny'},
    {id:'user:home',action:'file.write',target:'~/.private/**',effect:'deny'},
    {id:'user:alias',action:'file.write',target:'current/**',effect:'deny'},
  ], ['secrets/key', '.private/key', 'releases/v2/key']);
  ctx.home = w.root;
  await symlink(w.root+'/releases/v2',w.root+'/current');
  for (const [command, rule] of [
    ['touch secrets/key','folder'],
    ['touch ~/.private/key','home'],
    ['touch current/key','alias'],
  ]) assert.match(await run(command) ?? '', new RegExp('user:' + rule),command);
});

test('directory glob expansion with write rules falls back to approval when its entry budget runs out', async t => {
  const {w, ctx, run, asked} = await custom(t, [
    {id:'user:keep',action:'file.write',target:'packages/one/src/file.ts',effect:'deny'},
  ], ['packages/one/src/file.ts']);
  const list = w.$.fs.list, stat = w.$.fs.stat;
  let lookedUp = 0;
  w.$.fs.stat = async (...args) => { lookedUp++; return stat(...args); };
  w.$.fs.list = async path => path === ctx.root+'/packages'
    ? [{name:'one',kind:'dir'},...Array.from({length:5000},(_,i)=>({name:'other'+i,kind:'dir'}))]
    : list(path);
  assert.equal(await run('sed -i s/a/b/ packages/*/src/*.ts'), null);
  assert.equal(asked(),1);
  assert.ok(lookedUp<100, 'the gate did not resolve the synthetic entries individually');
});

test('files a folder wildcard stands for are judged from its listing, without a lookup for each', async t => {
  const names = Array.from({length: 300}, (_, i) => 'packages/p' + i % 3 + '/src/f' + i + '.ts');
  const {w, run} = await custom(t, [{id:'user:one',action:'file.write',target:'packages/p1/src/f4.ts',effect:'deny'}], names);
  await symlink(w.root + '/packages/p1/src/f4.ts', w.root + '/packages/p2/src/link.ts');
  let calls = 0;
  for (const name of ['stat', 'exists', 'list']) { const real = w.$.fs[name]; w.$.fs[name] = (...args) => { calls++; return real(...args); }; }
  for (const [command, denied] of [['rm -f packages/*/src/*.ts', true], ['sed -i s/a/b/ packages/*/src/*.ts', true], ['rm -f packages/*/src/f5*.ts', false], ['sed -i s/a/b/ packages/p2*/src/l*.ts', true], ['rm packages/p2*/src/l*.ts', false]]) {
    calls = 0;
    assert.equal(/user:one/.test(await run(command) ?? ''), denied, command);
    assert.ok(calls < 100, command + ': ' + calls + ' lookups');
  }
});

const denied = async (t, target, table, files) => {
  const {run, asked} = await custom(t, [{id:'user:r',action:'file.write',target,effect:'deny'}], files, true);
  for (const [command, expected] of table) {
    const before = asked(), result = await run(command);
    assert.equal(/user:r/.test(result ?? '') ? 'deny' : asked() > before ? 'ask' : 'allow', expected, command);
  }
};
test('words find hands to a command are no conditions of the search', async t => {
  await denied(t, 'docs/**', [['find docs -type f -exec rm -f -- {} -maxdepth 0 \\;','deny'],['find docs -type f -exec rm -f -- {} -name zz \\;','deny'],['find docs -maxdepth 0 -type f -exec rm {} \\;','allow']], ['docs/deep/k.md']);
});
test('git reads a wildcard in a path itself, and it reaches into every folder', async t => {
  await denied(t, 'src/deep/b.js', [["git rm '*.js'",'deny'],["git rm 'src/*.js'",'deny'],['git rm src/*.js','ask'],["git rm ':(glob)src/**/b.js'",'ask'],["git rm 'src/d*/b.js'",'ask'],["git rm '*.md'",'allow'],["git rm 'docs/*.js'",'allow'],['git rm src/a.js','allow']], ['src/deep/b.js','src/a.js','docs/r.md','docs/a.js']);
});
test('git takes .. by its text past a doubled slash', async t => {
  const {w, run} = await custom(t, [{id:'user:r',action:'file.write',target:'t/key',effect:'deny'}], ['t/key','other/deep/x']);
  await symlink(w.root + '/other/deep', w.root + '/cur');
  for (const command of ['git rm cur/../t/key','git rm cur//../t/key','git rm -r cur//../t']) assert.match(await run(command) ?? '', /user:r/, command);
});
test('** may stand for folders at any depth', async t => {
  await denied(t, 'src/deep/b.js', [['rm **/b.js','ask'],['mv **/b.js x','ask'],['sed -i s/a/b/ **/b.js','ask'],['rm docs/**/b.js','allow']], ['src/deep/b.js','docs/r.md','docs/x/b.js']);
});
test('an archive opened into a protected folder asks', async t => {
  await denied(t, 'secrets/**', [['unzip a.zip -d secrets','ask'],['unzip a.zip -d dist','allow'],['unzip -l a.zip','allow']], ['secrets/key','dist/x']);
});
test('a push rule for a branch covers a push that does not name it', async t => {
  const {w, ctx} = await custom(t, []);
  await saveProjectSettings(w.$, ctx, {rules:[{id:'user:main',action:'git.push',target:'main',effect:'deny'}]});
  await w.$.fs.write(w.root + '/.git/refs/heads/main', 'a'.repeat(40));
  let asked = 0; w.$.ui.ask = async (_, options) => { asked++; return options[0]; };
  const verdict = async command => { const before = asked, r = await enforceTool(w.$, ctx, {tool:'Bash',command}, {}, 'req'); return r?.deny ? 'deny' : asked > before ? 'ask' : 'allow'; };
  const on = branch => w.$.fs.write(w.root + '/.git/HEAD', 'ref: refs/heads/' + branch + '\n');
  await on('main');
  for (const command of ['git push','git push origin','git push origin HEAD','git push -u origin @','git push origin refs/heads/main','git push origin HEAD:refs/heads/main','git add . && git commit -m x && git push']) assert.equal(await verdict(command), 'deny', command);
  assert.equal(await verdict('git push --tags'), 'allow');
  for (const command of ['git push origin dev','git push origin v1.0','git switch -c dev && git push -u origin HEAD','git checkout -b dev && git push']) assert.equal(await verdict(command), 'ask', command);
  await on('dev');
  for (const command of ['git push','git push origin HEAD']) assert.equal(await verdict(command), 'ask', command);
  assert.equal(await verdict('git push --tags'), 'allow');
  for (const command of ['git push --all','git push origin :','git push origin "$BRANCH"',"git push origin 'refs/heads/*'",'git checkout main || git push','git checkout - && git push','gh pr checkout 3 && git push']) assert.equal(await verdict(command), 'ask', command);
  assert.equal(await verdict('git checkout main && git push'), 'deny');
  await w.$.fs.write(w.root + '/.git/HEAD', 'a'.repeat(40));
  assert.equal(await verdict('git push origin HEAD'), 'ask');
});
test('a push with a configuration-dependent destination needs approval', async t => {
  const {w, ctx, run} = await custom(t, [{id:'user:main',action:'git.push',target:'main',effect:'deny'}]);
  await w.$.fs.write(w.root+'/.git/HEAD','ref: refs/heads/dev\n');
  await w.$.fs.write(w.root+'/.git/config','[push]\n default = upstream\n[branch "dev"]\n remote = origin\n merge = refs/heads/main\n[remote "origin"]\n push = refs/heads/dev:refs/heads/main\n');
  const questions=[];
  w.$.ui.ask = async (question, options) => { questions.push([question,options]); return options.at(-1); };
  for (const command of ['git push','git push origin HEAD','git push origin dev']) {
    assert.match(await run(command) ?? '', /approval declined/,command);
    const [question, options]=questions.pop();
    assert.match(question,/main/);
    assert.ok(!options.includes('Allow for this session'));
  }
  assert.match(await run('git push origin HEAD:refs/heads/main') ?? '', /blocked by rule/);
  assert.equal(await run('git push origin HEAD:refs/heads/dev'),null);
  assert.deepEqual(questions,[]);
  const fallback = {...ctx,preferences:await loadProjectSettings(w.$,ctx)};
  assert.match((await fallbackTool({tool:'Bash',command:'git push'},fallback))?.deny ?? '', /could not be checked/);
  assert.equal(await fallbackTool({tool:'Bash',command:'git push origin HEAD:refs/heads/dev'},fallback),null);
});

test('a search by a name no Arbiter file has does not count as deleting its data', async t => {
  const {w, ctx} = await custom(t, [], undefined, true);
  await saveProjectSettings(w.$, ctx, {});
  let question = ''; w.$.ui.ask = async (text, options) => { question = text; return options[0]; };
  const home = ctx.configRoot, run = command => enforceTool(w.$, ctx, {tool:'Bash',command}, {}, 'req');
  for (const command of [`find ${home} -name .DS_Store -delete`,`find ${home} -name '*.pyc' -delete`]) assert.equal((await run(command))?.deny, undefined, command);
  for (const command of [`find ${home} -name '*.json' -delete`,`find ${home} -name '*' -delete`,`find ${home} -name '*.js*' -delete`,`find ${home} -name '*.pyc' -o -name '*.json' -delete`,`find ${home} -type f -delete`,`find ${ctx.archiveRoot} -name .DS_Store -delete`]) assert.match((await run(command))?.deny ?? '', /blocked by rule/, command);
});
test('a long approval question says how much it leaves out and shows what lies outside the project first', async t => {
  const {w, ctx} = await custom(t, []);
  await saveProjectSettings(w.$, ctx, {});
  let question = ''; w.$.ui.ask = async (text, options) => { question = text; return options[0]; };
  const many = Array.from({length: 40}, (_, i) => 'a-rather-long-folder-name-' + i).join(' ');
  await enforceTool(w.$, ctx, {tool:'Bash',command:`rm -rf ${many} /srv/Documents`}, {}, 'req');
  assert.match(question, /wants to: [^;]*\/srv\/Documents/);
  assert.match(question, /\+\d+ more/);
});

test('a push is judged by the branch the commands before it leave checked out', async t => {
  const {w, ctx} = await custom(t, [{id:'user:main',action:'git.push',target:'main',effect:'deny'}], ['src/a.js'], true);
  for (const branch of ['main','dev']) await w.$.fs.write(w.root + '/.git/refs/heads/' + branch, 'a'.repeat(40));
  await w.$.fs.write(w.root + '/.git/HEAD', 'ref: refs/heads/main\n');
  await w.$.fs.write(w.root + '/other/.git/HEAD', 'ref: refs/heads/topic\n');
  let asked = 0; w.$.ui.ask = async (_, options) => { asked++; return options[0]; };
  const verdict = async command => { const before = asked, r = await enforceTool(w.$, ctx, {tool:'Bash',command}, {}, 'req'); return r?.deny ? 'deny' : asked > before ? 'ask' : 'allow'; };
  for (const [command, expected] of [
    ['git -C other checkout -b x && git push','deny'],['git -C other push','ask'],['cd src && git push','deny'],['git checkout -b x && cd src && git push','ask'],
    ['git checkout -b x || git push','ask'],['git checkout -b x || git checkout x; git push','ask'],
    ['git checkout dev && git push','ask'],['git checkout src/a.js && git push','deny'],['git switch dev && git push','ask'],
    ['git push origin $(git branch --show-current)','deny'],['git push origin "$(git rev-parse --abbrev-ref HEAD)"','deny'],['git push origin $(cat name)','ask'],
    ['git push origin tag "v$V"','allow'],['git push origin "refs/tags/$V"','ask'],['git rebase origin/main && git push','deny'],['git rebase main dev && git push','ask'],
  ]) assert.equal(await verdict(command), expected, command);
});
test('what a placeholder stands beside is judged as it is written, whatever xargs reads', async t => {
  await denied(t, 'secrets/**', [['ls src | xargs -I{} touch secrets/{}','deny'],['ls src | xargs -I{} cp src/{} secrets/{}','deny'],['cat l | xargs -I{} rm -rf secrets/{}','deny'],['ls secrets | xargs -I% rm secrets/%','deny'],
    ['ls src | xargs -I{} touch dist/{}','allow'],['ls src | xargs -I{} rm dist/{}','allow'],['ls | xargs touch','ask'],['ls src | xargs -I{} cp src/{} dist/{}','allow'],['find src -type f -exec cp {} dist/{} \\;','allow']], ['secrets/key','src/a.js','dist/x']);
  const {w, ctx} = await custom(t, [], undefined, true);
  await saveProjectSettings(w.$, ctx, {});
  w.$.ui.ask = async (_, options) => options[0];
  for (const command of ['ls $ARB | xargs -I{} rm -rf $ARB/{}','cat l | xargs -I{} rm -rf $ARB/{}','cd $ARB && ls | xargs -I{} rm -rf {}','cd $ARB && ls | xargs rm -rf','cat l | xargs -I{} sh -c "rm -rf $ARB/{}"'])
    assert.match((await enforceTool(w.$, ctx, {tool:'Bash',command:command.replaceAll('$ARB', ctx.archiveRoot)}, {}, 'req'))?.deny ?? '', /blocked by rule/, command);
});
test('a rule for some files of the folder a placeholder stands beside still leads to a question', async t => {
  await denied(t, 'dist/*.pem', [['ls src | xargs -I{} touch dist/{}','ask'],['find src -type f -exec cp {} dist/{} \\;','ask'],['ls src | xargs -I{} touch src/{}','allow']], ['dist/k.pem','src/a.js']);
});
test('one file put into a folder brings no other file with it; a folder may', async t => {
  await denied(t, '**/.env', [['mv src/a.js dist/','allow'],['cp -a src/a.js dist/','allow'],['rsync -av src/a.js dist/','allow'],['ln -s ../src/a.js dist/','allow'],['scp h:/x/a.js src/','allow'],['tar -xzf a.tgz src/a.js','allow'],['unzip a.zip a.js -d dist','allow'],
    ['mv src dist/','deny'],['mv lib dist/','allow'],['cp -a lib dist/','allow'],['./make; cp -a lib dist/','ask'],['cp -a src dist/','ask'],['rsync -av h:/x/src dist/','ask'],['scp -r h:/x/src dist/','ask'],['tar -xzf a.tgz','ask'],['tar -xzf a.tgz src','ask'],['tar -xzf a.tgz config/.env','ask'],['tar -xzf a.tgz config/x.env.js','allow'],['cp src/.env dist/','deny']], ['src/a.js','src/.env','lib/b.js','dist/x']);
  const {w, ctx} = await custom(t, [{id:'user:r',action:'file.write',target:'**/.env',effect:'deny'}], ['src/a.js','src/.env','dist/x'], true);
  let question = ''; w.$.ui.ask = async (text, options) => { question = text; return options[0]; };
  await enforceTool(w.$, ctx, {tool:'Bash',command:'cp -a src dist/'}, {}, 'req');
  assert.match(question, /may bring/);assert.doesNotMatch(question, /delete files/);
});
test('a command rule reads the commands of a call, not its comments or the text it hands on', async t => {
  const {run} = await custom(t, [{id:'user:r',action:'bash.command',target:'*git push --force*',effect:'deny'}], undefined, true);
  for (const command of ['cat > n.md <<EOF\ngit push --force\nEOF','ls # git push --force',"git commit -F - <<'EOF'\nnot git push --force\nEOF"]) assert.doesNotMatch(await run(command) ?? '', /user:r/, command);
  for (const command of ['git push --force','ls && git push --force # now','bash <<EOF\ngit push --force\nEOF']) assert.match(await run(command) ?? '', /user:r/, command);
});
test('git paths counted from the top of the repository reach a rule', async t => {
  const {w, ctx} = await custom(t, [{id:'user:r',action:'file.write',target:'docs/**',effect:'deny'}], ['docs/r.md','src/a.js'], true);
  await w.$.fs.write(w.root + '/.git/HEAD', 'ref: refs/heads/main\n');
  let asked = 0; w.$.ui.ask = async (_, options) => { asked++; return options[0]; };
  for (const [command, expected] of [["git rm ':/docs/r.md'",'deny'],["git rm ':(top)docs/r.md'",'deny'],["cd src && git rm ':/docs/r.md'",'deny'],["git rm ':(top,glob)docs/*.md'",'ask'],["git rm ':!src'",'ask'],["git rm ':/src/a.js'",'allow']]) {
    const before = asked, result = await enforceTool(w.$, ctx, {tool:'Bash',command}, {}, 'req');
    assert.equal(result?.deny ? 'deny' : asked > before ? 'ask' : 'allow', expected, command);
  }
});
test('a wildcard at any depth asks only about files its last part can name', async t => {
  await denied(t, 'secrets/**', [['sed -i s/a/b/ **/*.js','allow'],['rm -f **/*.log','allow'],['rm -f **/ke*','ask'],['rm -rf **/deep','ask'],['touch **/key','ask']], ['secrets/key','secrets/deep/x','src/a.js']);
});
test('xargs behind a list of project files needs no question, and a list from elsewhere does', async t => {
  await denied(t, 'none/**', [['grep -l foo src/*.js | xargs sed -i s/a/b/','allow'],['git grep -lz foo | xargs -0 sed -i s/a/b/','allow'],['fd -e js | xargs sed -i s/a/b/','allow'],['git show --name-only --format= HEAD | xargs touch','allow'],['git checkout-index -f -a --prefix=out/','allow']]);
  const {w, ctx} = await custom(t, [], undefined, true);
  await saveProjectSettings(w.$, ctx, {});
  let count = 0; w.$.ui.ask = async (_, options) => { count++; return options[0]; };
  const asked = () => count, run = command => enforceTool(w.$, ctx, {tool:'Bash',command}, {}, 'req');
  for (const command of ['find -s /srv -type f | xargs rm','find -E /srv -type f | xargs rm','find -D tree /srv -type f | xargs rm','find -O3 /srv -type f | xargs rm','ls | xargs -0a l rm','ls | xargs -ra l rm','grep -l foo /srv/*.js | xargs sed -i s/a/b/','fd foo /srv | xargs rm','git show --name-only HEAD | xargs touch']) {
    const before = asked(); await run(command); assert.ok(asked() > before, command);
  }
});
test('a long folder rule that was saved is still read', async t => {
  const {w, ctx} = await custom(t, []);
  const target = 'a'.repeat(511) + '/';
  await saveProjectSettings(w.$, ctx, {rules:[{id:'user:r',action:'file.write',target,effect:'deny'}]});
  assert.equal((await loadProjectSettings(w.$, ctx)).rules[0].target, target + '**');
});

test('a wildcard folder that names too many is asked about, and files it names cost no look each',async t=>{
 const {w,run,asked}=await custom(t,[{id:'user:x',action:'file.write',target:'packages/**/key',effect:'deny'}],['packages/p0/a.txt']),list=w.$.fs.list;let lists=0;
 w.$.fs.list=async path=>{if(path.endsWith('/packages')){lists+=1;return Array.from({length:6000},(_,i)=>({name:'p'+i,kind:'dir',isLink:false}));}lists+=1;return list(path);};
 assert.equal(await run('rm packages/*/key'),null);assert.equal(asked(),1);assert.ok(lists<20,lists+' folders read');
 const files=Array.from({length:8},(_,p)=>Array.from({length:40},(_,n)=>`packages/p${p}/f${n}.ts`)).flat(),many=await custom(t,[{id:'user:s',action:'file.write',target:'secrets/**',effect:'deny'}],files);
 let calls=0;for(const key of ['stat','list','exists']){const real=many.w.$.fs[key];many.w.$.fs[key]=(...args)=>{calls+=1;return real(...args);};}
 assert.equal(await many.run('rm -f packages/*/*.ts'),null);assert.equal(many.asked(),0);assert.ok(calls<60,calls+' looks at the disk for 320 files');
});
