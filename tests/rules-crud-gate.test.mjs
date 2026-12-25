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
  allow:["find reports -type f -name '*.tmp' -delete","find reports -name '*.tmp' -delete","find reports -iname '*.TMP' -delete",'find reports -type f -delete','find reports -mindepth 1 -delete','find reports -delete -type f -mindepth 1',
   'find reports -type f -mtime +7 -delete','find reports -mindepth 1 -maxdepth 1 -delete',"find reports/ -type f -delete","find other reports -type f -name '*.tmp' -delete",'find reports -mindepth 1 -name a -o -name b -delete'],
  ask:['find reports -mtime +7 -delete','find reports -maxdepth 1 -delete','find reports -type d -delete','find reports -type f -o -type d -delete','find reports -type f -delete -o -delete','find reports -mindepth 1 -mindepth 0 -mtime 1 -delete','find reports -empty -delete'],
  deny:['find reports -delete',"find reports -name 'rep*' -delete","find reports -iname 'REPORTS' -delete",'find reports -mindepth 0 -delete','find reports -delete -type f','find . -delete','rm -r reports','mv reports old','git mv reports old','find reports other -delete']});
});
test('a folder spelled out below the one searched stays with -type f, a file there does not',async t=>{
 await each(t,'reports/sub',{allow:['find reports -type f -delete',"find reports -type f -name 'sub' -delete",'find reports -type f -mtime 1 -delete','git checkout -- reports','git restore reports/sub','git checkout -- .'],
  deny:['find reports -delete','find reports -mindepth 1 -delete',"find reports -name sub -delete",'rm -r reports','mv reports/sub x']});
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
  deny:["find reports/ -name 'rep*' -delete","find reports -iname 'R*' -delete"]},undefined,w=>symlink(w.root+'/reports',w.root+'/link'));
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
