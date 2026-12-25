import test from 'node:test';
import assert from 'node:assert/strict';
import {world} from './fixtures.mjs';
import {observationContext} from '../plugins/agent-arbiter/hooks/context.js';
import {saveProjectSettings,updateUserRule,loadProjectSettings} from '../plugins/agent-arbiter/hooks/project-rules.js';
import {enforceTool,fallbackTool} from '../plugins/agent-arbiter/hooks/gate.js';
import {disciplineState} from '../plugins/agent-arbiter/hooks/discipline.js';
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

const custom=async(t,rules,files=['secrets/key','secrets/deep/a.pem','src/a.js','certs/x/b.pem','vault/key'])=>{
 const w=await world(t);w.$.plugin.root=w.root+'/extension';w.$.session.id=async()=>w.root;await w.command('mode enforce');const ctx=await observationContext(w.$);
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
 const {symlink}=await import('node:fs/promises');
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
