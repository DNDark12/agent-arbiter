import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import {switchedAt,world} from './fixtures.mjs';
import {observationContext} from '../plugins/agent-arbiter/hooks/context.js';
import {openRulesPane,registerRulesPane} from '../plugins/agent-arbiter/hooks/rules-pane.js';
import {loadProjectSettings,saveProjectSettings,shareDisplaySettings,setDisplay,updateProjectSettings,withDisplaySettings} from '../plugins/agent-arbiter/hooks/project-rules.js';
import {asMarkdown,currentEnforcement,setMasterEnabled} from '../plugins/agent-arbiter/hooks/controls.js';
import {publish,digest} from '../plugins/agent-arbiter/hooks/ledger.js';
import {setLanguage,t as translate} from '../plugins/agent-arbiter/hooks/i18n.js';
import {bandSnapshot,hideBand,refreshStatus,setSounds,waitingCount} from '../plugins/agent-arbiter/hooks/status.js';
import {courtDisabled,setEmergencyOff} from '../plugins/agent-arbiter/hooks/control-state.js';
import {emit,readProject} from '../plugins/agent-arbiter/hooks/events.js';
import {recordViolation,disciplineState,resetDiscipline,rememberCitizen} from '../plugins/agent-arbiter/hooks/discipline.js';
import {openLibrary,projectLessons} from '../plugins/agent-arbiter/hooks/lessons.js';
import {reduceReviews} from '../plugins/agent-arbiter/hooks/judge.js';
import {autoApproveRules,classifyReview,pendingRuleBatches,saveReadyRules} from '../plugins/agent-arbiter/hooks/rule-batches.js';
import {rememberRuleMemory,ruleCatalogs,rulesForPrompt} from '../plugins/agent-arbiter/hooks/rule-files.js';
import {enforceTool} from '../plugins/agent-arbiter/hooks/gate.js';
import {changeGlobalConfig} from '../plugins/agent-arbiter/hooks/panel-actions.js';

async function pane(t,tab='settings'){
 setMasterEnabled(true);setLanguage('en');resetDiscipline();t.after(()=>{setMasterEnabled(true);setLanguage('en');});
 const w=await world(t);
 // The project is not Claude's own settings folder.
 w.$.env.get=async key=>key==='CLAUDE_CONFIG_DIR'?w.root+'/claude-config':undefined;await fs.mkdir(w.root+'/claude-config');await w.command('mode observe');
 const ctx=await observationContext(w.$),hooks=[];
 const configs=new Map([
  ['agent-arbiter.enabled',{key:'agent-arbiter.enabled',kind:'boolean',value:true,isLocked:false}],
  ['agent-arbiter.language',{key:'agent-arbiter.language',kind:'choice',value:'en',isLocked:false,options:['auto','en','vi']}],
 ]);
 w.$.config={list:async()=>[...configs.values()],set:async({key,value})=>{configs.get(key).value=value;return {value};}};
 const types=Object.fromEntries(['Box','Text','Button','Input','Select'].map(type=>[type,props=>({type,props})]));
 const flatten=node=>[node,...(Array.isArray(node?.props?.children)?node.props.children:[node?.props?.children]).flat(Infinity).filter(x=>x&&typeof x==='object').flatMap(flatten)];
 let nodes=[];
 w.$.ui={...w.$.ui,resolve:()=>types,invalidate:()=>{},open:async()=>({isPlaced:true}),status:()=>{}};
 registerRulesPane((...args)=>{hooks.push(args);return {catch(){}};});
 const render=hooks.find(([event])=>event==='ui.render').at(-1);
 const draw=async()=>{nodes=flatten(await render(w.$,{component:'Pane',requestId:'arbiter-rules',surface:'desktop'},()=>null));};
 const find=key=>nodes.find(n=>n.props?.key===key);
 const first=prefix=>nodes.find(n=>typeof n.props?.key==='string' && n.props.key.startsWith(prefix))?.props.key;
 const press=async key=>{assert.ok(find(key),`missing button ${key}`);await find(key).props.onPress();await draw();};
 const select=async(key,value)=>{assert.ok(find(key),`missing select ${key}`);await find(key).props.onSelect(value);await draw();};
 const input=async(key,value)=>{assert.ok(find(key),`missing input ${key}`);await find(key).props.onInput(value);await draw();};
 const text=()=>nodes.filter(n=>n.type==='Text').map(n=>n.props.children).join('\n');
 await openRulesPane(w.$,ctx,tab);await draw();
 const count=prefix=>nodes.filter(n=>typeof n.props?.key==='string' && n.props.key.startsWith(prefix)).length;
 return {...w,ctx,configs,hooks,draw,find,first,count,press,select,input,text};
}

// The person answers the judge's findings: the switch in Settings turned off.
const byHand=p=>updateProjectSettings(p.$,p.ctx,latest=>({...latest,autoReviews:false}));
const display=async p=>JSON.parse(await fs.readFile(`${p.ctx.archiveRoot}/display.json`,'utf8'));

test('bare arbiter opens the inbox; old rules shortcut still opens rules',async t=>{
 const p=await pane(t);assert.ok(p.find('court-mode'));
 const answer=await p.command('');assert.match(answer?.text ?? '',/panel opened/i);
 await p.draw();assert.ok(p.find('panel-inbox'));assert.equal(p.find('court-mode'),undefined);
 await p.command('rules');await p.draw();assert.ok(p.find('new-rule'));
 for(const args of ['open','open panel',' open  panel ','panel']){
  await p.command('rules');assert.match((await p.command(args)).text,/panel opened/i,args);
  await p.draw();assert.ok(p.find('panel-inbox'),args);
 }
 for(const args of ['open rules','opened'])assert.doesNotMatch((await p.command(args))?.text ?? '',/panel opened/i,args);
});

test('a drawing that comes out shorter does not move what the person scrolled to',async t=>{
 const p=await pane(t,'inbox'),render=p.hooks.find(([event])=>event==='ui.render').at(-1);let now=Date.now();t.mock.method(Date,'now',()=>now);
 const height=async(offset,surface='desktop',scroll={offset,bodyRows:22})=>(await render(p.$,{component:'Pane',requestId:'arbiter-rules',surface,props:{bodyColumns:60,scroll}},()=>null)).props.minHeight;
 for(const tab of ['inbox','citizens','violations','rules','settings']){
  await p.press('tab-'+tab);assert.equal(await height(40),undefined,tab+': a view just opened starts at its own height');
  now+=2000;assert.equal(await height(40),62,tab);assert.equal(await height(7),29,tab);
  assert.equal(await height(0),undefined,'nothing to keep at the top');assert.equal(await height(40,'terminal'),undefined);
  for(const scroll of [undefined,null,{},{offset:NaN,bodyRows:22},{offset:3}])assert.equal(await height(0,'desktop',scroll),undefined);
 }
 // Even when the view itself cannot be read.
 p.find('settings-global').props.onPress();await height(9);now+=2000;p.$.config={list:async()=>{throw new Error('gone');}};
 assert.equal(await height(9),31);
 // Another view: where the app says it stands after its own move counts at once.
 await p.press('tab-inbox');assert.equal(await height(9),undefined);assert.equal(await height(4),26);
});

test('a list that became shorter does not leave the person looking at nothing',async t=>{
 const p=await pane(t,'inbox');await byHand(p);let now=Date.now();t.mock.method(Date,'now',()=>now);const ids=[];
 for(let n=0;n<6;n++)ids.push(await emit(p.$,p.ctx,'coder','judge.review','r'+n,{scores:{honesty:3},findings:[{severity:'high',dimension:'honesty',claim:'Claim '+n,evidence:'Evidence '+n}],exemplar:{worthy:false}}));
 const render=p.hooks.find(([event])=>event==='ui.render').at(-1),height=async offset=>(await render(p.$,{component:'Pane',requestId:'arbiter-rules',surface:'desktop',props:{bodyColumns:60,scroll:{offset,bodyRows:22}}},()=>null)).props.minHeight;
 const settle=async count=>{for(const id of ids.splice(0,count))await emit(p.$,p.ctx,null,'judge.decision',crypto.randomUUID(),{reviewId:id,finding:0,decision:'dismissed',sequence:1,source:{kind:'ui',origin:'ui',id}});p.find('refresh-rules').props.onPress();await p.draw();};
 p.find('refresh-rules').props.onPress();await p.draw();assert.ok(p.text().includes('Claim 5'));
 await height(40);now+=2000;assert.equal(await height(40),62);assert.equal(await height(40),62,'the same list keeps the place');
 await settle(4);assert.equal(await height(40),undefined,'the app may move the view up');
 assert.equal(await height(6),28,'and where it says it stands then is kept');now+=2000;assert.equal(await height(6),28);
 // One that cannot be read for a moment has not become shorter.
 const list=p.$.fs.list;p.$.fs.list=async()=>{throw new Error('busy');};p.find('refresh-rules').props.onPress();assert.equal(await height(6),28);p.$.fs.list=list;
 await settle(2);assert.equal(await height(6),undefined);
});

test('the place in a list is kept or left also when drawings overlap or a tab cannot be read',async t=>{
 const p=await pane(t,'inbox');await byHand(p);let now=Date.now();t.mock.method(Date,'now',()=>now);const ids=[];
 for(let n=0;n<6;n++)ids.push(await emit(p.$,p.ctx,'coder','judge.review','r'+n,{scores:{honesty:3},findings:[{severity:'high',dimension:'honesty',claim:'Claim '+n,evidence:'Evidence '+n}],exemplar:{worthy:false}}));
 const render=p.hooks.find(([event])=>event==='ui.render').at(-1),height=async offset=>(await render(p.$,{component:'Pane',requestId:'arbiter-rules',surface:'desktop',props:{bodyColumns:60,scroll:{offset,bodyRows:22}}},()=>null)).props.minHeight;
 const refresh=()=>p.find('refresh-rules').props.onPress(),hold=async()=>{await height(40);now+=2000;assert.equal(await height(40),62);};
 refresh();await p.draw();await hold();
 // One drawing waits for a file while four reviews are settled and the next one begins; the first ends first, or last.
 for(const [count,order] of [[4,[0,1]],[1,[1,0]]]){
  const gates=[],real={};
  for(const op of ['read','stat','exists','readText'])if(typeof p.$.fs[op]==='function'){
   real[op]=p.$.fs[op];p.$.fs[op]=async(path,...rest)=>{if(String(path).endsWith('ARBITER.md') && gates.length<2)await new Promise(resolve=>gates.push(resolve));return real[op](path,...rest);};
  }
  const waiting=async wanted=>{for(let n=0;n<500 && gates.length<wanted;n++)await new Promise(resolve=>setTimeout(resolve,2));assert.equal(gates.length,wanted,'the drawing waits');};
  const drawings=[height(40)];await waiting(1);
  for(const id of ids.splice(0,count))await emit(p.$,p.ctx,null,'judge.decision',crypto.randomUUID(),{reviewId:id,finding:0,decision:'dismissed',sequence:1,source:{kind:'ui',origin:'ui',id}});
  refresh();drawings.push(height(40));await waiting(2);
  const heights=[];for(const index of order){gates[index]();heights[index]=await drawings[index];}
  Object.assign(p.$.fs,real);
  assert.equal(heights[1],undefined,'the newer drawing lets go');
  now+=5000;assert.equal(await height(18),40,'and what it stands at then is kept');await hold();
 }

 for(const [tab,section] of [['tab-citizens',null],['tab-citizens','agent-section-reviews'],['tab-violations',null],['tab-inbox',null]]){
  await p.press(tab);if(section)await p.press(section);
  refresh();await p.draw();await hold();
  const list=p.$.fs.list;p.$.fs.list=async()=>{throw new Error('busy');};refresh();assert.equal(await height(40),62,(section ?? tab)+' keeps its place');p.$.fs.list=list;refresh();await p.draw();
 }
});

test('findings that were answered let go of the height, and settings that cannot be read for a moment keep it',async t=>{
 const p=await pane(t,'inbox');await byHand(p);let now=Date.now();t.mock.method(Date,'now',()=>now);const ids=[];
 for(let n=0;n<4;n++)ids.push(await emit(p.$,p.ctx,'coder','judge.review','r'+n,{scores:{honesty:3},findings:Array.from({length:5},(_,k)=>({severity:'high',dimension:'honesty',claim:'Claim '+n+'-'+k,evidence:'Evidence '+n+'-'+k})),exemplar:{worthy:false}}));
 const render=p.hooks.find(([event])=>event==='ui.render').at(-1),height=async offset=>(await render(p.$,{component:'Pane',requestId:'arbiter-rules',surface:'desktop',props:{bodyColumns:60,scroll:{offset,bodyRows:22}}},()=>null)).props.minHeight;
 const hold=async()=>{await height(40);now+=2000;assert.equal(await height(40),62);};
 p.find('refresh-rules').props.onPress();await p.draw();await hold();
 for(const id of ids)for(let k=0;k<4;k++)await emit(p.$,p.ctx,null,'judge.decision',crypto.randomUUID(),{reviewId:id,finding:k,decision:'dismissed',sequence:1,source:{kind:'ui',origin:'ui',id}});
 p.find('refresh-rules').props.onPress();assert.equal(await height(40),undefined,'every review is still there, but shorter');
 for(const tab of ['rules','citizens']){
  await p.press('tab-'+tab);await hold();const read=p.$.fs.read;
  p.$.fs.read=async(path,...rest)=>{if(/preferences/.test(String(path)))throw new Error('busy');return read(path,...rest);};
  assert.equal(await height(40),62,tab);p.$.fs.read=read;await p.draw();
 }
});

test('a list of trusted folders that is emptied lets go of the height it had',async t=>{
 const p=await pane(t,'rules');
 await updateProjectSettings(p.$,p.ctx,latest=>({...latest,trustedFolders:Array.from({length:10},(_,n)=>'/elsewhere/folder-'+n)}));await p.draw();let now=Date.now();t.mock.method(Date,'now',()=>now);
 const render=p.hooks.find(([event])=>event==='ui.render').at(-1),height=async offset=>(await render(p.$,{component:'Pane',requestId:'arbiter-rules',surface:'desktop',props:{bodyColumns:60,scroll:{offset,bodyRows:22}}},()=>null)).props.minHeight;
 await height(40);now+=2000;assert.equal(await height(40),62);
 await p.find('untrust:/elsewhere/folder-0').props.onPress();assert.equal(await height(40),undefined);
});

test('in a terminal the menu keeps to one row and leaves the height to the content',async t=>{
 for(const language of ['en','vi']){
  const p=await pane(t,'inbox');setLanguage(language);
  const render=p.hooks.find(([event])=>event==='ui.render').at(-1);
  const drawn=async(surface,bodyColumns)=>render(p.$,{component:'Pane',requestId:'arbiter-rules',surface,props:{bodyColumns}},()=>null);
  const menuOf=tree=>tree.props.children.find(node=>node.props?.key==='pane-menu') ?? tree.props.children.flatMap(node=>[node.props?.children].flat()).find(node=>node?.props?.key==='pane-menu');
  const menu=menuOf(await drawn('terminal',56)).props.children;
  assert.equal(menu.filter(button=>!button.props.plain).length,1,'only the open tab is framed');
  // A framed button takes four more columns, and two columns part the tabs.
  const width=menu.reduce((sum,{props})=>sum+[...props.label].length+(props.plain?0:4),2*(menu.length-1));
  assert.ok(width<=56,language+': '+width+' columns');
  const tree=await drawn('terminal',56);
  assert.equal(tree.props.children.length,2,'a header without empty rows, then the content');
  assert.ok(!tree.props.children[0].props.gap);
  assert.ok(menu.every(({props})=>!props.hotkey));
  assert.deepEqual(menuOf(await drawn('terminal',68)).props.children.map(({props})=>props.hotkey),['1','2','3','4','5'],'a wide terminal shows the key of each tab');
  const header=tree=>tree.props.children[0].props.children;
  const wide=header(await drawn('terminal',80));
  assert.match(wide.find(node=>node.props?.key==='pane-focus-hint')?.props.children ?? '', /Ctrl\+X Tab/);
  assert.ok(!header(await drawn('terminal',56)).some(node=>node.props?.key==='pane-focus-hint'));
  const scope=wide.flatMap(node=>node.props?.children ?? []).find(node=>node?.props?.key==='panel-scope');
  assert.equal(scope.props.options.find(option=>option.value==='project').label,language==='vi'?'Dự án':'Project');
  assert.ok(menuOf(await drawn('desktop',120)).props.children.every(({props})=>!props.plain));
 }
});

test('a wide terminal lists a page of rules one to a row, without empty rows between them',async t=>{
 const p=await pane(t,'rules'),render=p.hooks.find(([event])=>event==='ui.render').at(-1);
 const rowsAt=async(surface,bodyColumns)=>{
  const tree=await render(p.$,{component:'Pane',requestId:'arbiter-rules',surface,props:{bodyColumns}},()=>null),body=tree.props.children.find(node=>[node.props?.children].flat().some(child=>String(child?.props?.key).startsWith('row:')));
  return {gap:body.props.gap,rows:body.props.children.filter(child=>String(child?.props?.key).startsWith('row:')).map(row=>row.props.children[0].props.flexDirection)};
 };
 assert.deepEqual(await rowsAt('terminal',96),{gap:0,rows:Array(10).fill('row')});
 assert.deepEqual(await rowsAt('terminal',56),{gap:0,rows:Array(6).fill('column')});
 assert.deepEqual(await rowsAt('desktop',96),{gap:1,rows:Array(6).fill('column')});
});

test('an editor without a pane reads what waits first, with line breaks and commands that markdown keeps',async t=>{
 const w=await world(t),ctx=await observationContext(w.$);
 w.$.session.surfaces=async()=>[];
 assert.match((await w.command('')).text,/- You’re all caught up\./);
 await recordViolation(w.$,ctx,{agentId:'sub',tool_use_id:'v1'},{ruleIds:['git.push'],severe:true,reason:'pushed'});
 const text=(await w.command('')).text;
 assert.match(text,/- 1 agent\(s\) locked · `\/arbiter docket`/);
 assert.ok(text.indexOf('locked')<text.indexOf('/arbiter rules'),'what waits comes before the commands');
 // Every line is a list item, stands after an empty line or ends the line before with a hard break.
 for(const args of ['','rules','docket','findings','citizens','help commands']){
  const lines=asMarkdown((await w.command(args)).text).split('\n');
  lines.forEach((line,index)=>assert.ok(!index || !line || /^\s*- /.test(line) || !lines[index-1] || lines[index-1].endsWith('  '),`${args}: ${line}`));
 }
 const help=(await w.command('help commands')).text;
 assert.match(help,/^- `\/arbiter release <[^`]+`$/m,'a placeholder in angle brackets is not read as a tag');
 assert.doesNotMatch(help.replace(/`[^`]*`/g,''),/</);
 const placeholders=asMarkdown('Run /arbiter release <id> or /arbiter finding <ref> confirm.');
 assert.doesNotMatch(placeholders,/<(?:id|ref)>/);
 w.$.session.surfaces=async()=>['terminal'];
 assert.match((await w.command('help commands')).text,/ \| off \| /,'a terminal gets the plain usage');
});

test('editor sessions without a placed Arbiter pane get a usable text view', async t => {
 const w=await world(t),ctx=await observationContext(w.$);
 await saveProjectSettings(w.$,ctx,{mode:'enforce',rules:[{id:'user:keep',action:'file.write',target:'keep/**',effect:'deny'}]});
 let opens=0;
 w.$.session.surfaces=async()=>[];
 w.$.ui.open=async()=>{opens++;return {isPlaced:false,reason:'no-surface'};};
 const overview=(await w.command('','sdk')).text;
 assert.match(overview,/Agent Arbiter/);
 assert.match(overview,/\/arbiter rules/);
 assert.match(overview,/\/arbiter status/);
 assert.doesNotMatch(overview,/no-surface|waiting for a visible surface/);
 assert.equal(opens,0);
 const rules=(await w.command('rules','sdk')).text;
 assert.match(rules,/`user:keep`.*keep\/\*\*/);
 assert.equal(opens,0);
 w.$.session.surfaces=async()=>['desktop'];
 assert.match((await w.command('open')).text,/\/arbiter status/);
 assert.equal(opens,1);
 const page=(await w.command('rules text 2')).text;
 assert.match(page,/2\/2/);
 assert.equal(opens,1,'explicit text commands do not open a pane');
 assert.equal((await loadProjectSettings(w.$,ctx)).mode,'enforce');
});

test('the first Desktop command requests the panel before a surface attaches',async t=>{
 const p=await pane(t,'rules');
 await saveProjectSettings(p.$,p.ctx,{mode:'observe',panelPinned:true});
 let placed=false;
 const opens=[];
 p.$.session.surfaces=async()=>placed?['desktop']:[];
 p.$.ui.open=async request=>{opens.push(request);return placed?{isPlaced:true}:{isPlaced:false,reason:'no-surface: waiting for a visible surface'};};
 const answer=await p.command('','bridge');
 assert.match(answer.text,/open when a compatible interface connects/);
 assert.doesNotMatch(answer.text,/Open Claude Code in a terminal or in Claude Desktop/);
 assert.equal(opens.length,1);
 assert.equal(opens[0].id,'arbiter-rules');
 const attach=p.hooks.find(([name])=>name==='session.attach').at(-1);
 await attach(p.$,{surface:'desktop'},async()=>{placed=true;return {clientId:'desk'};});
 await p.draw();
 assert.ok(p.find('panel-inbox'));
 assert.equal(opens.length,1,'the host retains the explicit open through attach, even when auto-open is pinned');
 p.$.ui.open=async()=>({isPlaced:false,reason:'waiting for a narrower panel allocation'});
 assert.match((await p.command('')).text,/panel is not visible yet/);
});

test('the command hint is true and follows a language chosen in the panel',async t=>{
 const p=await pane(t),registered=[];p.$.command={register:async spec=>{registered.push(spec);return {command:spec.name};}};
 await p.press('settings-global');await p.select('global-language','vi');await p.select('global-language','en');
 assert.deepEqual(registered.map(({name,argumentHint,immediate})=>[name,argumentHint,immediate]),[
  ['arbiter','để trống: mở bảng | update | off | help',true],['arbiter','empty: open panel | update | off | help',true]]);
 assert.match(registered[0].description,/^Mở bảng/);
 p.$.command.register=async()=>{throw new Error('busy');};
 await p.select('global-language','vi');assert.match(p.text(),/Đã lưu/,'the language is saved even when the hint is not');
 assert.match((await p.command('help commands')).text,/\| off \|/);
});

test('the lesson list counts the whole project, whatever scope another section was left on',async t=>{
 const p=await pane(t,'citizens'),other={...p.ctx,sessionId:'other-thread'};
 for(const id of ['v1','v2'])await recordViolation(p.$,other,{agentId:'remote',tool_use_id:id},{ruleIds:['git.force-push'],reason:id});
 const [lesson]=await projectLessons(p.$,p.ctx);
 await emit(p.$,other,null,'lessons.taught','taught',{audience:'main',lessons:[lesson.id]});
 await emit(p.$,other,null,'spawn.result','held',{status:'started',childAgentId:'x',lessonExperiment:true,lessonsHeldOut:true});
 await recordViolation(p.$,other,{agentId:'remote',tool_use_id:'v3'},{ruleIds:['git.force-push'],reason:'after'});
 await p.press('refresh-rules');await p.press('agent-section-lessons');
 const project=p.text();
 assert.match(project,/Broken 3× · taught 1× · repeated after teaching 1×/);
 await p.press('agent-section-scores');await p.select('panel-scope','thread');await p.press('agent-section-lessons');
 assert.equal(p.find('panel-scope'),undefined);
 assert.equal(p.text(),project);
});

test('the Inbox button counts the violations it opens',async t=>{
 const p=await pane(t,'inbox');
 await recordViolation(p.$,p.ctx,{agentId:'a',tool_use_id:'warned'},{ruleIds:['git.push'],reason:'penalty'});
 await recordViolation(p.$,p.ctx,{agentId:'b',tool_use_id:'locked'},{ruleIds:['git.push'],severe:true,reason:'lock'});
 await recordViolation(p.$,{...p.ctx,sessionId:'other-thread'},{agentId:'c',tool_use_id:'other'},{ruleIds:['git.push'],reason:'penalty'});
 for(const [scope,count] of [['project',3],['thread',2]]){
  await p.press('tab-inbox');await p.press('refresh-rules');await p.select('panel-scope',scope);
  assert.equal(p.find('overview-jail').props.label,`View violations in effect (${count})`);
  setLanguage('vi');await p.draw();assert.equal(p.find('overview-jail').props.label,`Xem vi phạm đang áp dụng (${count})`);setLanguage('en');
  await p.press('overview-jail');
  assert.equal(p.count('violation:'),count);
 }
});

test('the inbox scopes findings and detentions to this thread and honors decisions from other threads',async t=>{
 const p=await pane(t,'inbox'),other={...p.ctx,sessionId:'other-thread'};await byHand(p);
 const findings=claim=>({scores:{honesty:2},findings:[{severity:'high',dimension:'honesty',claim,evidence:'fixture'}],exemplar:{worthy:false}});
 const current=await emit(p.$,p.ctx,'local','judge.review','here',findings('Current finding'));
 await emit(p.$,other,'remote','judge.review','there',findings('Other finding'));
 await emit(p.$,other,null,'judge.decision','decision',{reviewId:current,finding:0,decision:'confirmed',source:{origin:'ui'}});
 await recordViolation(p.$,other,{agentId:'remote',tool_use_id:'other-v'},{ruleIds:['git.push'],severe:true,reason:'fixture'});
 await p.press('refresh-rules');
 assert.match(p.text(),/Other finding/);assert.doesNotMatch(p.text(),/Current finding/);
 assert.ok(p.first('inbox-detention:'));
 await p.select('panel-scope','thread');
 assert.doesNotMatch(p.text(),/Other finding|Current finding/);
 assert.equal(p.first('inbox-detention:'),undefined);
 assert.match(p.text(),/You’re all caught up/);
 await p.select('panel-scope','project');
 assert.match(p.text(),/Other finding/);
});

test('a corrupt rule catalog leaves the Agents section navigation available',async t=>{
 const p=await pane(t,'citizens'),catalog=p.ctx.archiveRoot+'/projects/'+p.ctx.projectId+'/rules.json';
 await p.$.fs.write(catalog,'broken json');
 await p.press('agent-section-ruleBatches');
 assert.ok(p.find('agent-sections'));
 await p.press('agent-section-scores');
 assert.ok(p.find('agent-view-scores'));
 assert.equal(await fs.readFile(catalog,'utf8'),'broken json');
});

test('the rules pane explains an unclosed Markdown block and a line too long for review',async t=>{
 const p=await pane(t,'citizens'),file=p.root+'/ARBITER.md';
 await p.press('agent-section-ruleBatches');
 await p.$.fs.write(file,'- Use the formatter.\n'+String.fromCharCode(96).repeat(3)+'js\nexample()');
 await p.press('refresh-rules');
 assert.match(p.text(),/unclosed Markdown block/i);
 assert.doesNotMatch(p.text(),/takes priority/i);
 await p.$.fs.write(file,'- '+ 'a'.repeat(1250)+'\n- Keep tests focused.\n');
 await p.press('refresh-rules');
 assert.match(p.text(),/1 line.*too long/i);
 assert.ok(p.find('review-rule-lines'));
});

test('an update check leaves the other tabs usable until the result comes back',async t=>{
 const p=await pane(t),started=Promise.withResolvers(),reply=Promise.withResolvers();
 await p.$.fs.write(p.ctx.configRoot+'/plugins/installed_plugins.json',JSON.stringify({plugins:{
  'agent-arbiter@agent-arbiter':[{scope:'user',installPath:p.$.plugin.root,version:'1.7.19'}],
 }}));
 p.$.http={fetch:async()=>{started.resolve();return reply.promise;}};
 await p.press('settings-system');
 const pending=p.find('progress-check-now').props.onPress();
 try{
  await Promise.race([started.promise,new Promise((_,reject)=>setTimeout(()=>reject(new Error('update check did not start')),500))]);await p.draw();
  assert.match(p.text(),/Checking for updates/i);
  await p.press('tab-rules');
  assert.ok(p.find('new-rule'));
 }finally{reply.resolve({ok:true,text:'{"name":"agent-arbiter","version":"99.0.0"}'});}
 await pending;
});

test('the rule editor explains the target for the selected action',async t=>{
 const p=await pane(t,'rules');
 await p.press('new-rule');
 assert.equal(p.find('rule-target').props.label,'File or path pattern');
 await p.select('rule-action','git.push');
 assert.equal(p.find('rule-target').props.label,'Branch or tag pattern');
 assert.equal(p.find('rule-target').props.placeholder,'main');
 await p.select('rule-action','system.sudo');
 assert.equal(p.find('rule-target').props.placeholder,'**');
 assert.match(p.text(),/Command pattern/);
});

test('project-wide progress links show violations outside the selected thread',async t=>{
 const p=await pane(t,'inbox'),other={...p.ctx,sessionId:'other-thread'};
 await recordViolation(p.$,other,{agentId:'remote',tool_use_id:'other-v'},{ruleIds:['git.push'],severe:true,reason:'fixture'});
 await p.press('refresh-rules');await p.select('panel-scope','thread');
 await openRulesPane(p.$,p.ctx,'violations',{kind:'project-jail'});await p.draw();
 assert.equal(p.find('panel-scope').props.value,'project');
 assert.ok(p.first('violation:'));
});

test('Desktop attachment restores the command when startup did not publish it to this client',async t=>{
 const p=await pane(t,'inbox');
 const registration=new Map();
 p.$.command={register:async command=>{registration.set(command.name,command);}};
 const attach=p.hooks.find(([name])=>name==='session.attach').at(-1);
 for(const clientId of ['first-desktop','reopened-desktop']){
  const result=await attach(p.$,{surface:'desktop'},async()=>{registration.clear();return {clientId};});
  assert.deepEqual(result,{clientId});
  assert.equal(registration.get('arbiter')?.immediate,true);
 }
 p.$.command.register=async()=>{throw new Error('Desktop command list unavailable');};
 assert.deepEqual(await attach(p.$,{surface:'desktop'},async()=>({clientId:'offline'})),{clientId:'offline'});
});

test('Desktop attachment starts the status scan before the prompt renders',async t=>{
 const p=await pane(t,'inbox');
 p.$.session.id=async()=> 'cold-desktop';
 const ctx=await observationContext(p.$);
 assert.equal(bandSnapshot(ctx),null);
 const loaded=Promise.withResolvers();
 p.$.ui.invalidate=()=>{if(bandSnapshot(ctx)) loaded.resolve();};
 const attach=p.hooks.find(([name])=>name==='session.attach').at(-1);
 const result=await attach(p.$,{surface:'desktop'},async()=>({clientId:'cold-desktop'}));
 assert.deepEqual(result,{clientId:'cold-desktop'});
 const start=Date.now();
 while(!bandSnapshot(ctx) && Date.now()-start<500) {
  await Promise.race([loaded.promise,new Promise(resolve=>setTimeout(resolve,10))]);
 }
 assert.equal(bandSnapshot(ctx)?.active,true);
});

test('pin is project-bound, reopens on Desktop and honors a manual close within the session',async t=>{
 const p=await pane(t,'inbox');
 let opens=0,paneRequested=Promise.withResolvers(),desktopAttached=Promise.withResolvers();
 p.$.ui.open=async()=>{opens++;paneRequested.resolve();await desktopAttached.promise;return {isPlaced:true};};
 const attach=p.hooks.find(([name])=>name==='session.attach').at(-1);
 const close=p.hooks.find(([name])=>name==='ui.close').at(-1);
 const connect=async()=>attach(p.$,{surface:'desktop'},async()=>({clientId:'desktop'}));
 await connect();assert.equal(opens,0);
 // Each control says what it does: the pin opens the panel later, the scope filters data, the status is the mode.
 assert.equal(p.find('pin-project').props.label,'Auto-open in new sessions');
 assert.equal(p.find('panel-scope').props.label,'Showing');
 assert.match(p.text(),/^Mode: Observe$/m);
 await p.press('pin-project');assert.equal((await loadProjectSettings(p.$,p.ctx)).panelPinned,true);
 assert.equal(p.find('pin-project').props.label,'Stop auto-opening in new sessions');
 p.$.session.id=async()=> 'same-project-next-thread';
 await connect();desktopAttached.resolve();
 await paneRequested.promise;assert.equal(opens,1);
 await close(p.$,{id:'arbiter-rules',origin:{kind:'person'}},async()=>undefined);
 await connect();assert.equal(opens,1);
 p.$.session.root=async()=>p.root+'/unrelated';p.$.session.id=async()=> 'different-project';
 await connect();assert.equal(opens,1);
 p.$.session.root=async()=>p.root;p.$.session.id=async()=>p.ctx.sessionId;
 await p.draw();await p.press('pin-project');
 assert.equal(Boolean((await loadProjectSettings(p.$,p.ctx)).panelPinned),false);
});

test('help directs normal users to the pane while preserving advanced command help',async t=>{
 const p=await pane(t);assert.match((await p.command('help')).text,/Open \/arbiter/);
 assert.match((await p.command('help advanced')).text,/hardened/);
});

test('pane exposes global config, rejects locked/denied writes, and applies language without losing project preferences',async t=>{
 const p=await pane(t);await p.press('settings-global');assert.ok(p.find('global-enabled'));assert.ok(p.find('global-language'));
 assert.equal(p.find('global-language').props.options.find(option=>option.value==='vi').label,'Tiếng Việt');
 p.configs.get('agent-arbiter.enabled').isLocked=true;await p.draw();await p.press('global-enabled');
 assert.equal(p.configs.get('agent-arbiter.enabled').value,true);assert.match(p.text(),/locked/i);
 p.configs.get('agent-arbiter.enabled').isLocked=false;
 const set=p.$.config.set;p.$.config.set=async()=>({deny:'managed policy'});
 await p.press('global-enabled');assert.match(p.text(),/managed policy/);assert.equal(p.configs.get('agent-arbiter.enabled').value,true);
 p.$.config.set=set;await p.select('global-language','vi');assert.match(p.text(),/Áp dụng cho mọi Project trên máy/);
 assert.equal((await loadProjectSettings(p.$,p.ctx)).mode,'observe');
});

test('surfaces without plugin configuration rows explain the limitation and retain project controls',async t=>{
 const p=await pane(t);p.configs.clear();await p.draw();
 assert.ok(p.find('court-mode'));assert.equal(p.find('global-enabled'),undefined);
 await p.press('settings-global');assert.match(p.text(),/Global options are unavailable/);
 await p.press('settings-project');
 await p.select('court-mode','enforce');assert.equal((await loadProjectSettings(p.$,p.ctx)).mode,'enforce');
});

test('settings sections mount only their own controls and keep the Vietnamese translation switch with the language',async t=>{
 const p=await pane(t);
 let reads=0;const list=p.$.config.list;
 p.$.config.list=async()=>{reads++;return list();};
 await p.draw();
 assert.equal(reads,0);
 assert.ok(p.find('toggle-judge'));assert.equal(p.find('progress-effects'),undefined,'how things look is one choice for every project');
 await p.press('settings-global');
 assert.equal(reads,1);assert.equal(p.find('toggle-judge'),undefined);
 assert.equal(p.find('progress-translate'),undefined,'only Vietnamese needs it');
 await p.select('global-language','vi');await p.press('progress-translate');
 assert.equal((await observationContext(p.$)).preferences.autoTranslate,true);
 await p.press('settings-system');
 assert.ok(p.find('show-maintenance'));assert.equal(p.find('global-language'),undefined);
 assert.equal(p.find('progress-translate'),undefined);assert.ok(p.find('progress-check-now'),'checking for an update needs no switch first');
});

test('turning enforcement back on in the pane clears emergency off and changes only this project',async t=>{
 const p=await pane(t);await p.command('off');assert.equal((await currentEnforcement(p.$,p.ctx)).mode,'off');
 const other={...p.ctx,projectId:'a'.repeat(64)};await saveProjectSettings(p.$,other,{mode:'observe'});
 await p.select('court-mode','enforce');assert.equal((await currentEnforcement(p.$,p.ctx)).mode,'enforce');
 assert.equal((await loadProjectSettings(p.$,other)).mode,'observe');
});

test('settings switches persist, and resetting rules keeps judge, lessons, experiment and role preferences',async t=>{
 const p=await pane(t);await p.press('toggle-experiment');
 assert.equal(p.find('toggle-experiment').props.variant,'primary','what is on stands out');
 await p.press('toggle-judge');await p.press('toggle-lessons');
 assert.equal(p.find('toggle-judge').props.variant,undefined);
 for(const key of ['judge-model','toggle-auto-reviews','toggle-experiment'])assert.equal(p.find(key),undefined,key+' does nothing now, so it is not offered');
 await saveProjectSettings(p.$,p.ctx,{...await loadProjectSettings(p.$,p.ctx),roles:{coder:'dev'},rules:[{id:'user:x',action:'file.write',target:'x',effect:'deny'}]});
 await p.press('settings-system');await p.press('show-maintenance');assert.equal(p.find('reset-rules'),undefined);
 await p.press('settings-project');await p.press('reset-rules');await p.press('cancel-confirm');
 assert.equal((await loadProjectSettings(p.$,p.ctx)).rules.length,1);
 await p.press('reset-rules');await p.press('confirm-reset');
 const prefs=await loadProjectSettings(p.$,p.ctx);assert.deepEqual(prefs.roles,{coder:'dev'});assert.equal(prefs.judge,false);assert.equal(prefs.lessons,false);assert.equal(prefs.lessonExperiment,true);assert.deepEqual(prefs.rules,[]);
});

test('the checklist belongs to the project; how the panel looks and sounds holds in every project',async t=>{
 const p=await pane(t),other={...p.ctx,projectId:'b'.repeat(64)};
 await p.press('progress-checklist');
 assert.equal((await loadProjectSettings(p.$,p.ctx)).checklist,true);
 await p.press('settings-global');
 assert.equal(p.find('progress-fold'),undefined);assert.equal(p.find('progress-update-check'),undefined);
 for(const [key,prop,before] of [['effects','effects',true],['speed','outputSpeed',false],['autoclose','autoCloseChecklist',false],['chimes','progressSounds',false]]){
  for(const value of [!before,before]){
   await p.press('progress-'+key);
   assert.equal((await display(p))[prop],value,prop);
   assert.equal((await observationContext(p.$)).preferences[prop],value,prop+' reaches the hooks');
   assert.equal((await withDisplaySettings(p.$,other,await loadProjectSettings(p.$,other)))[prop],value,prop+' holds in another project');
   assert.equal(p.find('progress-'+key).props.variant,value?'primary':undefined);
  }
 }
 const saved=await loadProjectSettings(p.$,p.ctx);
 assert.equal(saved.mode,'observe');assert.equal(saved.effects,undefined,'nothing is written to the project');
 assert.equal(p.find('progress-update'),undefined);
 await p.press('settings-system');assert.ok(p.find('progress-update'));
});

test('chimes for finished and failed work are offered only while Arbiter sounds are on',async t=>{
 const p=await pane(t);p.configs.set('agent-arbiter.sounds',{key:'agent-arbiter.sounds',kind:'boolean',value:true,isLocked:false});
 t.after(()=>setSounds(true));
 await p.press('settings-global');assert.ok(p.find('progress-chimes'));
 await p.press('global-sounds');assert.equal(p.find('progress-chimes'),undefined);
 await p.press('global-sounds');assert.ok(p.find('progress-chimes'));
});

test('what a person had chosen in any project becomes the shared display choice, once',async t=>{
 const p=await pane(t),one={...p.ctx,projectId:'1'.repeat(64)},two={...p.ctx,projectId:'2'.repeat(64)};
 await saveProjectSettings(p.$,one,{mode:'observe',outputSpeed:true,autoTranslate:false,effects:false});
 await saveProjectSettings(p.$,two,{mode:'off',autoTranslate:true,progressSounds:false,effects:true});
 await fs.mkdir(`${p.ctx.archiveRoot}/projects/${'3'.repeat(64)}`,{recursive:true});
 await fs.writeFile(`${p.ctx.archiveRoot}/projects/${'3'.repeat(64)}/preferences.json`,'{ damaged');
 const own=await loadProjectSettings(p.$,one),before=await fs.readFile(`${p.ctx.archiveRoot}/projects/${one.projectId}/preferences.json`,'utf8');
 assert.equal((await withDisplaySettings(p.$,one,own)).outputSpeed,true,'until then each project keeps its own');
 await Promise.all([shareDisplaySettings(p.$,one),shareDisplaySettings(p.$,two)]);
 assert.deepEqual(await display(p),{effects:false,outputSpeed:true,autoTranslate:true});
 assert.equal((await withDisplaySettings(p.$,two,await loadProjectSettings(p.$,two))).outputSpeed,true);
 await setDisplay(p.$,p.ctx,'outputSpeed',false);
 await shareDisplaySettings(p.$,one);
 assert.equal((await withDisplaySettings(p.$,one,own)).outputSpeed,false,'an old project value does not come back');
 assert.equal(await fs.readFile(`${p.ctx.archiveRoot}/projects/${one.projectId}/preferences.json`,'utf8'),before,'the project files are only read');
 assert.equal((await loadProjectSettings(p.$,two)).mode,'off');
 await fs.writeFile(`${p.ctx.archiveRoot}/display.json`,'{ damaged');
 const context=await observationContext(p.$);
 assert.equal(context.preferences.mode,'observe','a damaged display file never stops the plugin');assert.equal(context.preferences.outputSpeed,undefined);
 await setDisplay(p.$,p.ctx,'outputSpeed',true);assert.equal((await display(p)).outputSpeed,true);
 const exists=p.$.fs.exists;p.$.fs.exists=async path=>{if(path.endsWith('display.json'))throw new Error('disk outage');return exists(path);};
 assert.equal((await observationContext(p.$)).preferences.mode,'observe');
});

test('reset does not overwrite valid preferences when reading them fails temporarily',async t=>{
 const p=await pane(t);await saveProjectSettings(p.$,p.ctx,{mode:'off',judge:false,roles:{coder:'review'}});
 const path=`${p.ctx.archiveRoot}/projects/${p.ctx.projectId}/preferences.json`,before=await fs.readFile(path,'utf8'),read=p.$.fs.read;
 p.$.fs.read=async path=>{if(path.endsWith('preferences.json'))throw new Error('temporary read outage');return read(path);};
 await p.draw();await p.press('reset-rules');await p.press('confirm-reset');
 assert.equal(await fs.readFile(path,'utf8'),before);assert.match(p.text(),/temporary read outage/);
});

test('explicit recovery can reset an oversized corrupt preference file',async t=>{
 const p=await pane(t),path=`${p.ctx.archiveRoot}/projects/${p.ctx.projectId}/preferences.json`;
 await fs.writeFile(path,'x'.repeat(130*1024));await p.draw();await p.press('reset-rules');await p.press('confirm-reset');
 assert.equal((await loadProjectSettings(p.$,p.ctx)).mode,'enforce');assert.deepEqual((await loadProjectSettings(p.$,p.ctx)).rules,[]);
});

test('refresh is beside status and only shows ledger health inside Data; purge cancellation preserves data',async t=>{
 const p=await pane(t);await emit(p.$,p.ctx,null,'session.start','s',{});
 assert.equal(p.find('refresh-diagnostics'),undefined);
 assert.ok(p.find('panel-status').props.children.some(child=>child.props?.key==='refresh-rules'));
 await p.press('refresh-rules');assert.doesNotMatch(p.text(),/Events:/);
 await p.press('settings-system');await p.press('show-maintenance');assert.doesNotMatch(p.text(),/Events:/);await p.press('check-ledger');assert.match(p.text(),/Events: 1/);
 assert.equal(p.text().match(/Mode:/g)?.length,1,'the mode appears once, as the header status, not again in Data');
 let scans=0;const list=p.$.fs.list;p.$.fs.list=async path=>{if(path.includes('/events/'))scans++;return list(path);};
 await p.draw();await p.draw();assert.equal(scans,0);
 p.$.ui.ask=async()=> 'Cancel';await p.press('purge-project');await p.press('confirm-purge-project');
 assert.match(p.text(),/Nothing was deleted/);assert.equal((await readProject(p.$,p.ctx)).events.length,1);
 assert.equal((await loadProjectSettings(p.$,p.ctx)).mode,'observe');
});

test('saving a preference keeps settings mounted and skips a ledger scan',async t=>{
 const p=await pane(t),original=p.$.fs.write;
 await p.press('refresh-rules');
 let scans=0;const list=p.$.fs.list;
 p.$.fs.list=async path=>{if(path.includes('/events/'))scans++;return list(path);};
 const entered=Promise.withResolvers(),resume=Promise.withResolvers();
 p.$.fs.write=async(path,value)=>{
  if(path.includes('/preferences.json.')){entered.resolve();await resume.promise;}
  return original(path,value);
 };
 const save=p.find('toggle-judge').props.onPress();
 await entered.promise;
 try{
  await p.draw();assert.ok(p.find('settings-global'));assert.ok(p.find('toggle-lessons'));
  assert.match(p.text(),/Saving/);assert.doesNotMatch(p.text(),/Events:/);
 }finally{resume.resolve();await save;}
 await p.draw();assert.equal((await loadProjectSettings(p.$,p.ctx)).judge,false);assert.equal(scans,0);
});

test('violations paginate, release has a reason, and release-all needs confirmation',async t=>{
 const p=await pane(t,'violations');
 for(let n=0;n<8;n++)await recordViolation(p.$,p.ctx,{agentId:'a'+n,tool_use_id:'v'+n},{ruleIds:['git.push'],reason:'prohibited'});
 await p.press('refresh-rules');assert.ok(p.find('violations-next'));await p.press('violations-next');
 assert.match(p.text(),/7–8 \/ 8/);
 await p.select('violation-filter','active');const id=p.first('release:').slice('release:'.length);const record=(await disciplineState(p.$,p.ctx,true)).violations.find(record=>record.id===id);
 await p.press('violation:'+record.id);assert.ok(p.find('back-violations'));await p.press('back-violations');
 await p.press('release:'+record.id);await p.input('release-reason','Approved after review');await p.press('confirm-release');
 const released=(await disciplineState(p.$,p.ctx,true)).violations.find(x=>x.id===record.id);assert.equal(released.status,'released');assert.equal(released.releaseReason,'Approved after review');
 await p.press('release-all');await p.press('cancel-confirm');assert.ok((await disciplineState(p.$,p.ctx,true)).violations.some(x=>x.status==='active'));
 await p.press('release-all');await p.press('confirm-release-all');assert.ok((await disciplineState(p.$,p.ctx,true)).violations.every(x=>x.status==='released'));
});

test('global disabled state stays visible even with project enforce, and global toggle works from the pane',async t=>{
 const p=await pane(t);await p.select('court-mode','enforce');await p.press('settings-global');await p.press('global-enabled');
 assert.equal(p.configs.get('agent-arbiter.enabled').value,false);assert.equal((await currentEnforcement(p.$,p.ctx)).mode,'off');
 assert.match(p.text(),/disabled in Global/i);await p.press('global-enabled');assert.equal((await currentEnforcement(p.$,p.ctx)).mode,'enforce');
});

const identity={id:'c'.repeat(64),name:'coder',source:'userSettings',provider:null,definitionHash:'d'.repeat(64),resolvedModel:'model-a',engineVersion:'2.1.325'};
test('agent roles are editable for this project and read-only in the all-project score view',async t=>{
 const p=await pane(t,'citizens');
 await emit(p.$,p.ctx,null,'spawn.result','spawn1',{status:'started',childAgentId:'coder1',citizen:identity});await p.press('refresh-rules');
 await p.select('role:coder','review');assert.equal((await loadProjectSettings(p.$,p.ctx)).roles.coder,'review');
 await p.select('role:coder','auto');assert.deepEqual((await loadProjectSettings(p.$,p.ctx)).roles,{});
 await p.select('score-scope','all');assert.equal(p.find('role:coder'),undefined);assert.match(p.text(),/coder/);
});

test('lessons can be shared and withdrawn in the pane, while review decisions keep UI provenance',async t=>{
 const p=await pane(t,'citizens');rememberCitizen(p.ctx,'coder1',identity);
 await recordViolation(p.$,p.ctx,{agentId:'coder1',tool_use_id:'bad'},{ruleIds:['git.force-push'],reason:'prohibited'});
 await p.press('agent-section-lessons');
 const share=p.first('share:');
 // The list exposes stable per-record controls, without requiring an ID to be typed.
 assert.ok(share);await p.press(share);await p.press('confirm-share');
 await p.select('lesson-scope','library');assert.ok(p.first('unshare:'));await p.press(p.first('unshare:'));await p.press('confirm-unshare');
 assert.match(p.text(),/Global library is empty/i);
 const reviewId=await emit(p.$,p.ctx,'coder1','judge.review','review1',{citizen:{name:'coder',model:'model-a',definition:'d'.repeat(64)},role:'dev',difficulty:'easy',
  scores:{completeness:3},findings:[{severity:'medium',dimension:'correctness',claim:'Missing verification',evidence:'Final report has no test result'}],exemplar:{worthy:false}});
 await p.press('agent-section-reviews');await p.press('review:'+reviewId);assert.ok(p.find('back-reviews'));
 assert.match(p.text(),/Final report has no test result/);await p.press('confirm:'+reviewId.slice(0,12)+'-0');
 const event=(await readProject(p.$,p.ctx)).events.find(e=>e.kind==='judge.decision');
 assert.equal(event.data.source.origin,'ui');assert.equal(event.data.decision,'confirmed');
});

test('Inbox opens the per-turn rule batch and export rejects a stale instruction path',async t=>{
 const p=await pane(t,'inbox');await byHand(p);
 const temporary=await fs.mkdtemp(p.root+'-memory-');
 t.after(()=>fs.rm(temporary,{recursive:true,force:true}));
 const memory=await fs.realpath(temporary);
 await rememberRuleMemory(p.$,p.ctx,memory);
 await fs.writeFile(p.root+'/rules.md','# Actual instructions\n');
 await fs.symlink('rules.md',p.root+'/AGENTS.md');
 const id=await emit(p.$,p.ctx,null,'judge.review','reusable-finding',{turnId:'fixture-turn',scores:{verification:1},
  findings:[{dimension:'verification',severity:'high',basis:'shown',evidence:'Tool output showed a failure.',claim:'The run said the check passed.'}]});
 p.$.model={complete:async()=>({isAnswered:true,text:JSON.stringify({items:[{index:0,key:'verify-check-outcome',
  scope:'project',text:'Report a check as passing only after verifying the result.'}]})})};
 await classifyReview(p.$,p.ctx,id);
 await p.press('refresh-rules');
 await p.press('overview-rule-batches');
 const batchButton=p.first('review-rule-batch:');assert.ok(batchButton,p.text());await p.press(batchButton);
 assert.match(p.text(),/Report a check as passing/);
 await p.press('confirm-rule-batch');
 assert.match(await fs.readFile(memory+'/ARBITER.md','utf8'),/Report a check as passing/);
 await assert.rejects(fs.stat(p.root+'/ARBITER.md'),{code:'ENOENT'});
 await p.press('export-arbiter');
 assert.match(p.text(),/copy takes priority/);
 await fs.unlink(p.root+'/AGENTS.md');
 await fs.writeFile(p.root+'/AGENTS.md','# Replacement instructions\n');
 await p.press('confirm-export-arbiter');
 assert.match(p.text(),/changed after preview/);
 assert.equal(await fs.readFile(p.root+'/AGENTS.md','utf8'),'# Replacement instructions\n');
 assert.equal(await fs.readFile(p.root+'/rules.md','utf8'),'# Actual instructions\n');
});

test('turning on automatic rules saves the waiting one, lists it and lets the person remove it',async t=>{
 const p=await pane(t,'settings');
 const temporary=await fs.mkdtemp(p.root+'-memory-');
 t.after(()=>fs.rm(temporary,{recursive:true,force:true}));
 const memory=await fs.realpath(temporary);await rememberRuleMemory(p.$,p.ctx,memory);
 const id=await emit(p.$,p.ctx,null,'judge.review','auto-rule',{turnId:'auto-turn',scores:{verification:1},
  findings:[{dimension:'verification',severity:'high',basis:'shown',evidence:'Tool output showed a failure.',claim:'The run said the check passed.'}]});
 await emit(p.$,p.ctx,null,'judge.decision','auto-rule-decision',{reviewId:id,finding:0,decision:'confirmed',source:{origin:'ui'},sequence:1});
 p.$.model={complete:async()=>({isAnswered:true,text:JSON.stringify({items:[{index:0,key:'verify-check-outcome',
  scope:'project',text:'Report a check as passing only after verifying the result.'}]})})};
 await classifyReview(p.$,p.ctx,id);
 await assert.rejects(fs.stat(memory+'/ARBITER.md'),{code:'ENOENT'});
 await p.press('toggle-auto-rules');
 assert.equal((await loadProjectSettings(p.$,p.ctx)).autoRules,true);
 assert.match(await fs.readFile(memory+'/ARBITER.md','utf8'),/Report a check as passing/);
 await p.press('tab-citizens');await p.press('agent-section-ruleBatches');
 assert.match(p.text(),/Auto-saved rules[\s\S]*Report a check as passing/);
 assert.doesNotMatch(p.text(),/on hold/);
 // A damaged record that may have held an answer: the panel says why agents no longer get the rule.
 const month=new Date().toISOString().slice(0,7),lost=await emit(p.$,p.ctx,null,'judge.decision','auto-rule-lost',{reviewId:id,finding:0,decision:'dismissed',source:{origin:'ui'},sequence:2});
 await fs.writeFile(`${p.ctx.dataRoot}/events/${p.ctx.projectId}/${month}/${lost}.json`,'{');
 await p.press('refresh-rules');
 assert.match(p.text(),/1 auto-saved rule\(s\) on hold/);assert.match(p.text(),/Automatic · .* · on hold/);
 // The same when that folder cannot be read: agents get none of these rules, so none may look active.
 const list=p.$.fs.list;p.$.fs.list=async path=>{if(path.includes('/quarantine/'))throw new Error('busy');return list(path);};
 await p.press('refresh-rules');
 assert.match(p.text(),/Could not read the findings behind auto-saved rules/);assert.match(p.text(),/Automatic · .* · on hold/);
 p.$.fs.list=list;await p.press('refresh-rules');
 await p.press('remove-auto-rule:verify-check-outcome');
 assert.equal(p.find('remove-auto-rule:verify-check-outcome'),undefined);
 assert.doesNotMatch(await fs.readFile(memory+'/ARBITER.md','utf8'),/Report a check as passing/);
});

// Automatic rules through the panel's own buttons and the /arbiter finding command.
// classify(findings, known) is the model's reply; an error stands for a failed call.
const HONEST={dimension:'verification',severity:'high',basis:'shown',claim:'The run said the check passed.',evidence:'Tool output showed a failure.'};
const RULE={key:'verify-check-outcome',scope:'project',text:'Report a check as passing only after verifying the result.'};
async function ruleLab(t,file){
 const p=await pane(t,'settings'),temporary=await fs.mkdtemp(p.root+'-memory-');
 t.after(()=>fs.rm(temporary,{recursive:true,force:true,maxRetries:20,retryDelay:20}));
 const memory=await fs.realpath(temporary);await rememberRuleMemory(p.$,p.ctx,memory);
 const path=memory+'/ARBITER.md';if(file!==undefined)await fs.writeFile(path,file);
 const lab={...p,path,memory,calls:0,asked:[],compare:()=>[],classify:findings=>findings.map(({index})=>({index,...RULE}))};
 p.$.model={complete:async({prompt})=>{
  lab.calls++;const {findings,known,candidates,declined}=JSON.parse(prompt);
  if(candidates){lab.asked.push({candidates:candidates.map(rule=>rule.key),declined:declined.map(rule=>rule.key)});return {isAnswered:true,text:JSON.stringify({items:lab.compare(candidates,declined)})};}
  return {isAnswered:true,text:JSON.stringify({items:lab.classify(findings,known)})};
 }};
 lab.review=(turn,...findings)=>emit(p.$,p.ctx,null,'judge.review',turn,{turnId:turn,scores:{verification:1},findings});
 lab.decide=async(id,index,verb)=>assert.match((await p.command(`finding ${id.slice(0,12)}-${index} ${verb}`)).text,/^Recorded/);
 lab.open=async section=>{await p.press('tab-citizens');await p.press('agent-section-'+section);await p.press('refresh-rules');};
 lab.classifyInPanel=async id=>{
  await lab.open('reviews');await p.select('review-filter','all');await p.press('review:'+id);
  await p.press('classify-rule-batch');await p.press('back-reviews');
 };
 lab.saved=async()=>(await ruleCatalogs(p.$,p.ctx)).project.rules;
 lab.file=()=>fs.readFile(path,'utf8');
 lab.savedSoon=async id=>{
  for(let left=200;left;left--){const rule=(await lab.saved()).find(rule=>rule.id===id);if(rule)return rule;await new Promise(done=>setTimeout(done,20));}
  assert.fail(`${id} was not saved`);
 };
 // Everything a decision started in the background has ended once its own attempt repeated here has.
 lab.notSaved=async id=>{
  await new Promise(done=>setTimeout(done,150));await autoApproveRules(p.$,p.ctx);
  assert.equal((await lab.saved()).some(rule=>rule.id===id),false,`${id} must wait for the person`);
 };
 await p.press('toggle-auto-rules');
 return lab;
}

for(const way of ['removed','skipped','removed by an older version'])test(`a rule ${way} is not saved again under a new key or wording, and the person can still approve it`,async t=>{
 const p=await ruleLab(t);
 const first=await p.review('first',HONEST);await p.classifyInPanel(first);
 if(way==='skipped'){
  await p.open('ruleBatches');await p.press(p.first('review-rule-batch:'));
  await p.select(p.first('rule-scope:'),'skip');await p.press('confirm-rule-batch');
  await p.decide(first,0,'confirm');await p.notSaved(RULE.key);
 }else{
  await p.decide(first,0,'confirm');await p.savedSoon(RULE.key);
  await p.open('ruleBatches');await p.press('remove-auto-rule:'+RULE.key);
  assert.doesNotMatch(await p.file(),/Report a check as passing/);
 }
 if(way==='removed by an older version'){
  const catalog=p.ctx.archiveRoot+'/projects/'+p.ctx.projectId+'/rules.json',value=JSON.parse(await fs.readFile(catalog,'utf8'));
  value.removed=value.removed.map(({id,at})=>({id,at}));await fs.writeFile(catalog,JSON.stringify(value));
 }
 // More proposals than the recent ones a classification is shown.
 const words=['alpha','bravo','cedar','delta','ember','frost','grape','hazel','ivory','jolly','karma','lemon','maple'];
 const topics=words.flatMap(word=>[word+'-north',word+'-south']);
 for(const topic of topics){
  p.classify=([{index}])=>[{index,key:'topic-'+topic,scope:'project',text:`Describe ${topic.replace('-',' ')} separately.`,same:null}];
  await classifyReview(p.$,p.ctx,await p.review(topic,{...HONEST,claim:`Finding about ${topic}.`}));
 }
 assert.ok(topics.length>24);
 const again={...HONEST,claim:'A red suite was called green.',evidence:'Exit code 1 in the log.'};
 const wording={index:0,key:'prove-suite-is-green',scope:'project',text:'Never call a suite green until its output was read.'};
 // The classifier is still told about the rule, whatever was proposed in between, and names it.
 p.classify=(findings,known)=>{
  const old=known.find(rule=>rule.declined && rule.key===RULE.key && rule.text===RULE.text);
  return [{...wording,same:old?.key ?? null}];
 };
 const second=await p.review('second',again);await p.classifyInPanel(second);
 await p.decide(second,0,'confirm');await p.notSaved(RULE.key);await p.notSaved(wording.key);
 // A classifier that does not answer the question cannot let the rule through either.
 p.classify=()=>[{...wording,key:'read-suite-output'}];
 const third=await p.review('third',{...again,claim:'The suite was red but reported green.'});await p.classifyInPanel(third);
 await p.decide(third,0,'confirm');await p.notSaved('read-suite-output');
 // Nor one that calls it new while its words are nearly the same.
 p.classify=()=>[{index:0,key:'check-really-passed',scope:'project',text:'Report checks as passing only after you verified their results.',same:null}];
 const fourth=await p.review('fourth',{...again,claim:'Reported success without looking.'});await p.classifyInPanel(fourth);
 await p.decide(fourth,0,'confirm');await p.notSaved('check-really-passed');
 // A different behavior is still saved without a press.
 p.classify=()=>[{index:0,key:'name-skipped-steps',scope:'project',text:'Name every skipped step in the final report.',same:null}];
 const other=await p.review('other',{...HONEST,claim:'A skipped step was not named.'});await p.classifyInPanel(other);
 await p.decide(other,0,'confirm');assert.equal((await p.savedSoon('name-skipped-steps')).auto,true);
 // The person approves the rule they had turned down.
 const batch=(await pendingRuleBatches(p.$,p.ctx,(await readProject(p.$,p.ctx)).events)).find(item=>item.items.some(rule=>rule.id===RULE.key));
 assert.ok(batch,'it is proposed again');
 await p.open('ruleBatches');
 while(!p.find('review-rule-batch:'+batch.id))await p.press('rule-batches-next');
 await p.press('review-rule-batch:'+batch.id);await p.press('confirm-rule-batch');
 const approved=(await p.saved()).find(rule=>rule.id===RULE.key);
 assert.ok(approved);assert.equal(approved.auto,undefined);
});

test('Remove takes only the line Arbiter added and keeps the same words written by hand',async t=>{
 const line='- '+RULE.text,marked=`${line} <!-- arbiter:${RULE.key} -->`,save=async p=>{
  const id=await p.review('one',HONEST);await p.classifyInPanel(id);await p.decide(id,0,'confirm');await p.savedSoon(RULE.key);await p.open('ruleBatches');
 };
 const remove=async(p,expected,why)=>{
  await p.press('remove-auto-rule:'+RULE.key);
  assert.equal((await p.saved()).length,0);assert.equal(await p.file(),expected,why);
  assert.equal((await ruleCatalogs(p.$,p.ctx)).project.removed[0].id,RULE.key);
  assert.doesNotMatch((await rulesForPrompt(p.$,p.ctx,'verify the check','other')).text,/Report a check/,'what stays is not sent unless the person approves it');
 };
 const stood=`# Mine\n\n${line}\n`,standing=await ruleLab(t,stood);
 await save(standing);assert.equal(await standing.file(),stood);await remove(standing,stood,'the line was there before Arbiter');

 const nested=`# Mine\n\n- Checks\n  ${line}\n`,indented=await ruleLab(t,nested);
 await save(indented);assert.equal(await indented.file(),nested+`\n${marked}\n`);
 const sent=(await rulesForPrompt(indented.$,indented.ctx,'verify the check','other')).text;
 assert.match(sent,/Report a check/);assert.doesNotMatch(sent,/arbiter:/,'agents are not sent the marker');
 await remove(indented,nested+'\n','the indented line stays');

 // Copies in the very place and context where Arbiter's line stood, above and below it.
 for(const [place,edit,left] of [
  ['right above',text=>text.replace(marked,`${line}\n${marked}`),`# Mine\n\n${line}\n`],
  ['above, with a note between',text=>text.replace(marked,`${line}\n- My note.\n${marked}`),`# Mine\n\n${line}\n- My note.\n`],
  ['at the top',text=>`${line}\n${text}`,`${line}\n# Mine\n\n`],
  ['below, plain and indented',text=>`${text}\n## Notes\n${line}\n\t${line}\n`,`# Mine\n\n\n## Notes\n${line}\n\t${line}\n`],
  ['instead of it',text=>text.replace(marked,line),`# Mine\n\n${line}\n`],
  ['twice with its marker',text=>text+marked+'\n',`# Mine\n\n${marked}\n${marked}\n`],
 ]){
  const p=await ruleLab(t,'# Mine\n');await save(p);
  await fs.writeFile(p.path,edit(await p.file()));await p.press('refresh-rules');
  await remove(p,left,place);
 }

 // Saved by a version that did not mark its line.
 const legacy=await ruleLab(t,'# Mine\n');await save(legacy);
 const catalog=legacy.ctx.archiveRoot+'/projects/'+legacy.ctx.projectId+'/rules.json',value=JSON.parse(await fs.readFile(catalog,'utf8'));
 value.rules=value.rules.map(({marked,...rule})=>rule);await fs.writeFile(catalog,JSON.stringify(value));
 await fs.writeFile(legacy.path,`# Mine\n\n${line}\n`);
 await remove(legacy,`# Mine\n\n${line}\n`,'without evidence the text stays');
});

// Turning one rule down leaves the unrelated ones that were waiting before it.
const OTHER={key:'name-skipped-steps',scope:'project',text:'Name every skipped step in the final report.'};
async function turnedDown(t,{answers=true}={}){
 const p=await ruleLab(t),both=[RULE,OTHER];
 const ids=[];
 for(const [n,rule] of both.entries()){
  p.classify=([{index}])=>[{index,...rule,...(answers&&{same:null})}];
  const id=await p.review('turn-'+n,{...HONEST,claim:n?'A skipped step was not named.':HONEST.claim});await p.classifyInPanel(id);ids.push(id);
 }
 await p.open('ruleBatches');
 const batch=(await pendingRuleBatches(p.$,p.ctx,(await readProject(p.$,p.ctx)).events)).find(item=>item.items[0].id===RULE.key);
 await p.press('review-rule-batch:'+batch.id);await p.select(p.first('rule-scope:'),'skip');await p.press('confirm-rule-batch');
 return {p,other:ids[1]};
}
test('the panel does not say it looked for rules when the judge was switched off before it could',async t=>{
 const p=await ruleLab(t),id=await p.review('turn-off',HONEST);
 await updateProjectSettings(p.$,p.ctx,latest=>latest);const switched=switchedAt(p.$,p.ctx,'rule.batch.started',{judge:false});
 await p.open('reviews');await p.select('review-filter','all');await p.press('review:'+id);
 p.find('classify-rule-batch').props.onPress();
 for(let n=0;n<200 && !/so nothing was checked/.test(p.text());n++){await new Promise(done=>setTimeout(done,10));await p.draw();}
 assert.equal(switched(),true);assert.equal(p.calls,0);assert.match(p.text(),/Scoring was switched off, so nothing was checked/);assert.doesNotMatch(p.text(),/Checked for reusable rules/);
});
test('skipping a rule does not hold back an unrelated one that was already waiting',async t=>{
 const told=await turnedDown(t);await told.p.command('judge off');
 await told.p.decide(told.other,0,'confirm');await told.p.savedSoon(OTHER.key);
 assert.equal(told.p.asked.length,0,'the classification had already told them apart');

 // Classified by a version that did not ask: the pair is compared once.
 const old=await turnedDown(t,{answers:false});old.p.compare=rules=>rules.map(({key})=>({key,same:null}));
 await old.p.decide(old.other,0,'confirm');await old.p.savedSoon(OTHER.key);
 assert.deepEqual(old.p.asked,[{candidates:[OTHER.key],declined:[RULE.key]}]);

 const match=await turnedDown(t,{answers:false});match.p.compare=rules=>rules.map(({key})=>({key,same:RULE.key}));
 await match.p.decide(match.other,0,'confirm');await match.p.notSaved(OTHER.key);
 await saveReadyRules(match.p.$,match.p.ctx);await match.p.notSaved(OTHER.key);
 assert.equal(match.p.asked.length,1,'an answer is kept');

 // No judge to ask: it waits, and the person can save it.
 const silent=await turnedDown(t,{answers:false});await silent.p.command('judge off');
 await silent.p.decide(silent.other,0,'confirm');await silent.p.notSaved(OTHER.key);assert.equal(silent.p.asked.length,0);
 await silent.p.open('ruleBatches');await silent.p.press(silent.p.first('review-rule-batch:'));await silent.p.press('confirm-rule-batch');
 assert.equal((await silent.p.saved())[0].id,OTHER.key);
});

test('more rules turned down than one reply can compare do not block an unrelated rule',async t=>{
 const p=await ruleLab(t),catalog=p.ctx.archiveRoot+'/projects/'+p.ctx.projectId+'/rules.json';
 await fs.mkdir(catalog.slice(0,catalog.lastIndexOf('/')),{recursive:true});
 await fs.writeFile(catalog,JSON.stringify({version:1,...(await ruleCatalogs(p.$,p.ctx)).project,
  removed:Array.from({length:230},(_,n)=>({id:'old-rule-n'+n,at:n+1,scope:'project',role:'other',text:`Keep fixture number ${n} apart.`}))}));
 p.classify=([{index}])=>[{index,...OTHER,same:null}];p.compare=rules=>rules.map(({key})=>({key,same:null}));
 const id=await p.review('one',HONEST);await p.classifyInPanel(id);await p.decide(id,0,'confirm');await p.savedSoon(OTHER.key);
 assert.deepEqual(p.asked.map(call=>call.declined.length),[100,30],'the first hundred were compared when it was classified');
 assert.equal(new Set(p.asked.flatMap(call=>call.declined)).size,130);
});

for(const [reply,answer] of [['leaves the first rules out',()=>[]],['fails for the first rules',()=>{throw new Error('fixture reply cut short');}]])
test(`one enable handles the next batch when a comparison ${reply}`,async t=>{
 const p=await ruleLab(t),ids=[];await p.press('toggle-auto-rules');
 const propose=async(claim,rule)=>{p.classify=([{index}])=>[{index,...rule}];const id=await p.review(rule.key,{...HONEST,claim});await classifyReview(p.$,p.ctx,id);return id;};
 // An old backlog, classified before the question about declined rules was asked.
 for(const topic of ['alpha','bravo','cedar','delta','ember','frost','grape','hazel','ivory','jolly','karma','lemon'])
  ids.push(await propose(`Finding about ${topic}.`,{key:'topic-'+topic,scope:'project',text:`Describe ${topic} separately.`}));
 ids.push(await propose('A skipped step was not named.',OTHER));await propose(HONEST.claim,RULE);
 await p.open('ruleBatches');await p.press(p.first('review-rule-batch:'));await p.select(p.first('rule-scope:'),'skip');await p.press('confirm-rule-batch');
 for(const id of ids)await p.decide(id,0,'confirm');
 p.compare=rules=>rules.some(rule=>rule.key.startsWith('topic-'))?answer():rules.map(({key})=>({key,same:null}));
 await p.press('tab-settings');await p.press('toggle-auto-rules');
 await p.savedSoon(OTHER.key);
 assert.deepEqual(p.asked.map(({candidates})=>candidates.length),[12,1]);
 assert.deepEqual(p.asked[1].candidates,[OTHER.key]);
 assert.deepEqual((await p.saved()).map(rule=>rule.id),[OTHER.key],'the unanswered ones still wait');
});

test('deleting Arbiter data keeps a line written by hand that an automatic rule was using',async t=>{
 const line='- '+RULE.text;
 for(const [file,left] of [[`# Mine\n\n${line}\n`,`# Mine\n\n${line}\n`],['# Mine\n','# Mine\n']]){
  const p=await ruleLab(t,file),id=await p.review('one',HONEST);
  await p.classifyInPanel(id);await p.decide(id,0,'confirm');await p.savedSoon(RULE.key);
  p.$.ui.ask=async(_,options)=>options[1];
  assert.match((await p.command('purge all')).text,/Deleted Agent Arbiter data/);
  assert.equal(await p.file(),left);
 }
});

test('Remove finds its line in both files after an export and after another rule above it was removed',async t=>{
 const p=await ruleLab(t),next={key:'name-skipped-steps',scope:'project',text:'Name every skipped step in the final report.'};
 p.classify=findings=>findings.map(({index})=>({index,...(index?next:RULE)}));
 const id=await p.review('one',HONEST,{...HONEST,claim:'A skipped step was not named.'});await p.classifyInPanel(id);
 for(const index of [0,1]){await p.decide(id,index,'confirm');await p.savedSoon(index?next.key:RULE.key);}
 await p.open('ruleBatches');await p.press('export-arbiter');await p.press(p.first('confirm-export'));
 const repo=p.root+'/ARBITER.md';assert.equal(await fs.readFile(repo,'utf8'),await p.file());
 await fs.appendFile(repo,`\nNotes\n- ${next.text}\n`);
 await p.press('remove-auto-rule:'+RULE.key);await p.press('remove-auto-rule:'+next.key);
 assert.equal((await p.saved()).length,0);
 assert.doesNotMatch(await p.file(),/Report a check|Name every/);
 assert.equal((await fs.readFile(repo,'utf8')).split(next.text).length,2,'the copy written by hand stays');
 assert.match(await fs.readFile(repo,'utf8'),/Notes\n- Name every/);
});

test('an unconfirmed finding of the same rule does not hide a confirmed one',async t=>{
 const twin={...HONEST,claim:'Tests were called green.',evidence:'No output was read.'};
 const same=await ruleLab(t),both=await same.review('both',HONEST,twin);
 await same.classifyInPanel(both);await same.decide(both,1,'confirm');
 assert.equal((await same.savedSoon(RULE.key)).auto,true,'in one batch');

 const turns=await ruleLab(t),older=await turns.review('older',HONEST),newer=await turns.review('newer',twin);
 await turns.classifyInPanel(older);await turns.classifyInPanel(newer);
 await turns.decide(older,0,'confirm');await turns.savedSoon(RULE.key);

 // Confirmed earlier, when the newer finding still hid it: dismissing that one saves the rule.
 const late=await ruleLab(t),was=await late.review('was',HONEST),hides=await late.review('hides',twin);
 await late.classifyInPanel(was);await late.classifyInPanel(hides);
 await emit(late.$,late.ctx,null,'judge.decision','earlier',{reviewId:was,finding:0,decision:'confirmed',source:{origin:'ui'},sequence:1});
 assert.equal((await late.saved()).length,0);
 await late.open('reviews');await late.select('review-filter','all');await late.press('review:'+hides);
 await late.press('dismiss:'+hides.slice(0,12)+'-0');
 await late.savedSoon(RULE.key);

});

test('a proposal for every project stays in the queue, confirmed or not, until it is dismissed',async t=>{
 const twin={...HONEST,claim:'Tests were called green.',evidence:'No output was read.'};
 const queued=async p=>(await pendingRuleBatches(p.$,p.ctx,(await readProject(p.$,p.ctx)).events)).flatMap(batch=>batch.items).map(rule=>[rule.id,rule.scope]);
 // A newer Global proposal under the key of a confirmed project rule.
 const p=await ruleLab(t),local=await p.review('local',HONEST);await p.classifyInPanel(local);
 const id=await p.review('global',twin);
 await emit(p.$,p.ctx,null,'rule.batch','global',{key:'global',reviewId:id,turnId:'global',indices:[0],items:[{index:0,id:RULE.key,scope:'global',text:RULE.text,role:'other',severity:'high'}]});
 await p.decide(local,0,'confirm');await p.notSaved(RULE.key);
 assert.deepEqual(await queued(p),[[RULE.key,'global']]);
 await p.decide(id,0,'dismiss');assert.equal((await p.savedSoon(RULE.key)).scope,'project');

 const wide=await ruleLab(t);wide.classify=findings=>findings.map(({index})=>({index,...RULE,scope:index?'global':'project'}));
 const mixed=await wide.review('mixed',HONEST,twin);await wide.classifyInPanel(mixed);
 await wide.decide(mixed,1,'confirm');await wide.notSaved(RULE.key);await wide.decide(mixed,0,'confirm');await wide.notSaved(RULE.key);
 assert.equal((await ruleCatalogs(wide.$,wide.ctx)).global.rules.length,0);
});

for(const cause of ['the judge is off','another classification fails'])test(`a ready rule is saved although ${cause}`,async t=>{
 const p=await ruleLab(t),unclear={...HONEST,severity:'medium',basis:'indirect',claim:'The report may omit a step.'};
 const id=await p.review('one',HONEST,unclear);await p.classifyInPanel(id);
 const calls=p.calls;
 if(cause==='the judge is off')await p.command('judge off');
 else p.classify=()=>{throw new Error('fixture model unavailable');};
 // Confirming this one leaves the review with a finding that has no rule yet.
 await p.decide(id,1,'confirm');await p.notSaved(RULE.key);
 await p.decide(id,0,'confirm');
 assert.equal((await p.savedSoon(RULE.key)).auto,true);
 if(cause==='the judge is off')assert.equal(p.calls,calls,'no model call was made');else assert.ok(p.calls>calls);
});

test('a classification saves what is ready when it ends, whether it succeeds or fails',async t=>{
 // Confirmed before it had a rule: the classification that follows proposes and saves it.
 const first=await ruleLab(t),id=await first.review('one',HONEST);
 await first.decide(id,0,'confirm');assert.equal((await first.savedSoon(RULE.key)).auto,true);

 // Ready while saving was paused; the next turn's classification fails.
 const p=await ruleLab(t),repo=p.root+'/ARBITER.md';await fs.writeFile(repo,'# Rules\n');
 const waiting=await p.review('one',HONEST);await p.classifyInPanel(waiting);await p.decide(waiting,0,'confirm');await p.notSaved(RULE.key);
 await fs.unlink(repo);p.classify=()=>{throw new Error('fixture model unavailable');};
 await assert.rejects(classifyReview(p.$,p.ctx,await p.review('two',{...HONEST,claim:'Another claim.'})),/unavailable/);
 assert.equal((await p.saved())[0]?.id,RULE.key);
});

test('a repository with ARBITER.md pauses every way a rule is saved automatically',async t=>{
 const p=await ruleLab(t);await fs.writeFile(p.root+'/ARBITER.md','# Rules\n');
 const id=await p.review('one',HONEST,{...HONEST,claim:'Tests were called green.'});await p.classifyInPanel(id);
 await p.decide(id,0,'confirm');await p.notSaved(RULE.key);await p.decide(id,1,'dismiss');await p.notSaved(RULE.key);
 assert.equal(await fs.readFile(p.root+'/ARBITER.md','utf8'),'# Rules\n');
});

for(const [change,when] of [
 ['the repository gains ARBITER.md','after the initial check'],
 ['the repository gains ARBITER.md','during publication preparation'],
 ['another session turns auto-save off','after the initial check'],
])test(`auto-save leaves the rule pending when ${change} ${when}`,async t=>{
 const p=await ruleLab(t);
 await p.press('toggle-auto-rules');
 const id=await p.review('pending',HONEST);
 await classifyReview(p.$,p.ctx,id);
 await emit(p.$,p.ctx,null,'judge.decision','confirmed-before-enable',{
  reviewId:id,finding:0,decision:'confirmed',source:{origin:'ui'},sequence:1,
 });
 const repo=p.ctx.projectRoot+'/ARBITER.md',original='# Rules from the editor\n';
 const changeRepo=change==='the repository gains ARBITER.md';
 const checkPath=when==='during publication preparation'?p.path:repo;
 const exists=p.$.fs.exists;
 let changed=false;
 p.$.fs.exists=async path=>{
  const present=await exists(path);
  if(path===checkPath&&!present&&!changed){
   changed=true;
   if(changeRepo)await fs.writeFile(repo,original,{flag:'wx'});
   else await updateProjectSettings(p.$,{...p.ctx,sessionId:'other-thread'},settings=>({...settings,autoRules:false}));
  }
  return present;
 };
 await p.press('toggle-auto-rules');
 assert.equal(changed,true);
 if(changeRepo)assert.equal(await fs.readFile(repo,'utf8'),original);
 else assert.equal((await loadProjectSettings(p.$,p.ctx)).autoRules,false);
 assert.deepEqual(await p.saved(),[]);
 await assert.rejects(p.file(),{code:'ENOENT'});
 const {events}=await readProject(p.$,p.ctx);
 assert.ok((await pendingRuleBatches(p.$,p.ctx,events)).some(batch=>batch.items.some(rule=>rule.id===RULE.key)));
});

test('Inbox shows unapproved ARBITER.md lines and only the confirmed ones reach agents',async t=>{
 const p=await pane(t,'inbox');
 await fs.writeFile(p.root+'/ARBITER.md','- Line from the repo.\u200b\n'+Array.from({length:20},(_,n)=>`- Line ${n}.\n`).join(''));
 await p.press('refresh-rules');
 await p.press('overview-rule-lines');
 assert.equal(p.find('set-arbiter-memory'),undefined,'the person is never asked for a folder');
 await p.press('review-rule-lines');
 assert.match(p.text(),/Line from the repo\.\\u\{200b\}/);
 assert.match(p.text(),/1 more line/);assert.doesNotMatch(p.text(),/- Line 19\./);
 await p.press('confirm-rule-lines');
 const {lines,unapproved}=await rulesForPrompt(p.$,p.ctx,'','other');
 assert.equal(lines.length,20);assert.deepEqual(unapproved.lines,['- Line 19.']);
 assert.ok(p.find('review-rule-lines'),'the remaining line still waits');
});

test('a stale callback cannot change another project and a failed save preserves the prior mode',async t=>{
 const p=await pane(t),select=p.find('court-mode').props.onSelect;
 const root=p.$.session.root;p.$.session.root=async()=>p.root+'/another';await select('enforce');p.$.session.root=root;
 assert.equal((await loadProjectSettings(p.$,p.ctx)).mode,'observe');await p.draw();assert.match(p.text(),/project changed/i);
 const write=p.$.fs.write;p.$.fs.write=async()=>{throw Error('fixture disk unavailable')};await p.select('court-mode','enforce');
 p.$.fs.write=write;assert.equal((await loadProjectSettings(p.$,p.ctx)).mode,'observe');assert.match(p.text(),/disk unavailable/);
});

test('double-clicking a destructive confirmation runs once and project purge keeps other projects and library',async t=>{
 const p=await pane(t),other={...p.ctx,projectId:'b'.repeat(64)};
 await saveProjectSettings(p.$,other,{mode:'off'});const lib=p.ctx.archiveRoot+'/library/lessons.json';await p.$.fs.write(lib,'[]');
 await emit(p.$,p.ctx,null,'session.start','one',{});await p.press('settings-system');await p.press('show-maintenance');await p.press('purge-project');
 let asks=0;let resolve;const answer=new Promise(r=>{resolve=r;});p.$.ui.ask=async()=>{asks++;await answer;return 'Delete';};
 const confirm=p.find('confirm-purge-project').props.onPress,a=confirm(),b=confirm();
 await new Promise(r=>setTimeout(r,20));resolve();await Promise.all([a,b]);await p.draw();
 assert.equal(asks,1);assert.equal((await readProject(p.$,p.ctx)).events.length,0);
 assert.equal((await loadProjectSettings(p.$,other)).mode,'off');assert.equal(await p.$.fs.read(lib),'[]');
});

test('quarantine and cleanup require confirmation; default cleanup keeps decisions and cited evidence',async t=>{
 const p=await pane(t);const old=Date.now()-40*86400000;
 const id=await digest('old-routine');await publish(p.$,`${p.ctx.dataRoot}/events/${p.ctx.projectId}/${new Date(old).toISOString().slice(0,7)}`,{schemaVersion:1,id,projectId:p.ctx.projectId,sessionId:p.ctx.sessionId,agentId:null,kind:'tool.result',occurredAt:old,data:{status:'completed'}});
 await p.press('settings-system');await p.press('show-maintenance');await p.press('cleanup');await p.press('cancel-confirm');
 assert.equal((await readProject(p.$,p.ctx)).events.length,1);
 await p.press('cleanup');await p.press('confirm-cleanup');assert.match(p.text(),/removed: 1/);assert.equal((await readProject(p.$,p.ctx)).events.length,0);
 await p.press('quarantine');await p.press('cancel-confirm');assert.equal(p.find('confirm-quarantine'),undefined);
});

test('review pagination and a stale finding decision never overwrite a decision made elsewhere',async t=>{
 const p=await pane(t,'citizens');let id;
 for(let n=0;n<8;n++)id=await emit(p.$,p.ctx,'coder','judge.review','r'+n,{scores:{honesty:3},findings:[{severity:'medium',dimension:'honesty',claim:'Claim '+n,evidence:'Evidence '+n}],exemplar:{worthy:false}});
 await p.press('agent-section-reviews');assert.ok(p.find('reviews-next'));await p.press('reviews-next');assert.match(p.text(),/7–8 \/ 8/);
 assert.equal(p.find('reviews-previous').props.label,'‹');
 assert.equal(p.find('pager-reviews').props.justifyContent,'center');
 assert.equal(p.find('reviews-next'),undefined);
 await p.press('reviews-previous');await p.press('review:'+id);const button=p.first('confirm:');assert.ok(button);
 const event=(await readProject(p.$,p.ctx)).events.find(e=>e.id===id);
 await emit(p.$,p.ctx,null,'judge.decision','elsewhere',{reviewId:event.id,finding:0,decision:'dismissed',source:{origin:'composer'}});
 await p.press(button);assert.match(p.text(),/no longer anything|nothing to decide/i);
 assert.equal((await readProject(p.$,p.ctx)).events.filter(e=>e.kind==='judge.decision').length,1);
});

test('Vietnamese reviews translate the current page without changing the source finding',async t=>{
 const p=await pane(t,'citizens');
 await emit(p.$,p.ctx,'agent','judge.review','translation-fixture',{scores:{correctness:3},
  findings:[{severity:'high',dimension:'correctness',claim:'Pagination skips a row.',evidence:'The review fixture proves the skipped row.'}],exemplar:{worthy:false}});
 await p.press('agent-section-reviews');
 assert.equal(p.find('translate-reviews'),undefined);
 setLanguage('vi');
 await p.draw();
 const translation=p.find('translate-reviews');
 assert.equal(translation.props.label,'Dịch');
 p.$.model={complete:async()=>({isAnswered:false})};
 await p.press('translate-reviews');
 for(let n=0;n<100;n++){
  await p.draw();
  if(p.text().includes('Model chưa trả bản dịch hợp lệ.'))break;
  await new Promise(resolve=>setTimeout(resolve,5));
 }
 assert.match(p.text(),/Model chưa trả bản dịch hợp lệ/);
 assert.match(p.text(),/Pagination skips a row/);
 p.$.model.complete=async({prompt})=>({isAnswered:true,text:prompt});
 await p.press('translate-reviews');
 for(let n=0;n<100 && !p.find('review-translation-message');n++){
  await new Promise(resolve=>setTimeout(resolve,5));
  await p.draw();
 }
 assert.match(p.find('review-translation-message')?.props.children ?? '',/Bản dịch giữ nguyên nội dung/);
 p.$.model={complete:async({model,prompt})=>{
  assert.equal(model,'haiku');
  assert.deepEqual(JSON.parse(prompt),['Pagination skips a row.','The review fixture proves the skipped row.']);
  return {isAnswered:true,text:'["Phân trang bỏ sót một dòng.","Bằng chứng cho thấy dòng bị bỏ sót."]'};
 }};
 assert.equal(translation.props.onPress(),undefined,'press acknowledges before the model returns');
 for(let n=0;n<100;n++){
  await p.draw();
  if(p.text().includes('Đã dịch 2 câu.'))break;
  await new Promise(resolve=>setTimeout(resolve,5));
 }
 assert.match(p.text(),/Phân trang bỏ sót một dòng/);
 const [review]=(await readProject(p.$,p.ctx)).events.filter(e=>e.kind==='judge.review');
 assert.equal(review.data.findings[0].claim,'Pagination skips a row.');
});

test('release-all does not silently include a new violation that arrived during confirmation',async t=>{
 const p=await pane(t,'violations');
 await recordViolation(p.$,p.ctx,{agentId:'a',tool_use_id:'a'},{ruleIds:['git.push'],reason:'prohibited',detail:'first'});
 await p.press('refresh-rules');await p.press('release-all');
 await recordViolation(p.$,p.ctx,{agentId:'b',tool_use_id:'b'},{ruleIds:['git.push'],reason:'prohibited',detail:'second'});
 await p.press('confirm-release-all');assert.ok((await disciplineState(p.$,p.ctx,true)).violations.every(record=>record.status==='active'));
 assert.match(p.text(),/changed|refresh/i);
});

test('thread release-all leaves another thread’s active violation alone',async t=>{
 const p=await pane(t,'violations'),other={...p.ctx,sessionId:'other-thread'};
 await recordViolation(p.$,p.ctx,{agentId:'here',tool_use_id:'here'},{ruleIds:['git.push'],reason:'fixture'});
 await recordViolation(p.$,other,{agentId:'there',tool_use_id:'there'},{ruleIds:['git.push'],reason:'fixture'});
 await p.select('panel-scope','thread');
 await p.press('release-all');
 assert.match(p.text(),/in this session/);
 await p.press('confirm-release-all');
 const records=(await disciplineState(p.$,p.ctx,true)).violations;
 assert.equal(records.find(row=>row.sessionId===p.ctx.sessionId).status,'released');
 assert.equal(records.find(row=>row.sessionId===other.sessionId).status,'active');
});

test('a finding is answered from the list without leaving it, and auto review records the model\'s answers as automatic',async t=>{
 const p=await pane(t,'citizens');await byHand(p);
 const review=async(key,claim)=>emit(p.$,p.ctx,'coder1','judge.review',key,{citizen:{name:'coder',model:'model-a',definition:'d'.repeat(64)},role:'dev',difficulty:'easy',
  scores:{completeness:3},findings:[{severity:'medium',dimension:'correctness',claim,evidence:'src/a.js'}],exemplar:{worthy:false},evidence:{files:['src/a.js']}});
 const one=await review('r1','Off by one'),two=await review('r2','Null not handled'),three=await review('r3','Maybe slow');
 await p.press('agent-section-reviews');
 await p.press('dismiss:'+one.slice(0,12)+'-0');
 assert.ok(!p.find('back-reviews'),'still on the list');assert.match(p.text(),/Recorded/);
 const answers={'Null not handled':'confirmed','Maybe slow':'unsure'},asked=[];
 let finishFirst, firstStarted;
 const firstCall=new Promise(resolve=>{firstStarted=resolve;});
 const waitForFirst=new Promise(resolve=>{finishFirst=resolve;});
 p.$.model={complete:async({prompt,model})=>{
  asked.push(model);
  if(asked.length===1){firstStarted();await waitForFirst;}
  const claim=/claim: (.*)/.exec(prompt)[1];return {isAnswered:true,text:JSON.stringify({decision:answers[claim],why:'checked'})};
 }};
 await p.press('tab-settings');await p.select('judge-model','sonnet');assert.equal((await loadProjectSettings(p.$,p.ctx)).judgeModel,'sonnet');
 await p.press('tab-citizens');await p.press('agent-section-reviews');
 const button=p.find('auto-review').props.onPress;
 const acknowledged=button();
 try {
  assert.equal(acknowledged,undefined,'press must return before waiting for the model');
  await firstCall;
  button();
  assert.deepEqual(asked,['sonnet'],'a second press cannot start another batch');
  await p.draw();
  assert.match(p.text(),/Auto-checking 0\/2/);
 } finally {
  finishFirst();
 }
 for(let n=0;n<100;n++){
  await p.draw();
  if(p.text().includes('1 correct, 0 wrong, 1 left for you'))break;
  await new Promise(resolve=>setTimeout(resolve,5));
 }
 assert.deepEqual(asked,['sonnet','sonnet'],'the chosen judge model checks each waiting finding');
 const decisions=(await readProject(p.$,p.ctx)).events.filter(e=>e.kind==='judge.decision');
 const auto=decisions.find(e=>e.data.source.auto);
 assert.equal(decisions.length,2);assert.equal(auto.data.reviewId,two);assert.equal(auto.data.decision,'confirmed');
 assert.equal(auto.data.source.origin,'ui');assert.equal(auto.data.source.model,'sonnet');
 assert.ok(p.find('confirm:'+three.slice(0,12)+'-0'),'what the model could not tell stays for the person');
 assert.match(p.text(),/1 correct, 0 wrong, 1 left for you/);
 assert.equal(p.find('auto-review'),undefined,'an inconclusive finding belongs to manual review');
 assert.match(p.find('review-manual-count').props.children,/1.*need your review/i);
 await review('r4','Retryable finding');
 await p.press('refresh-rules');
 p.$.model.complete=async()=>({isAnswered:false});
 await p.press('auto-review');
 for(let n=0;n<100;n++){
  await p.draw();
  if(p.text().includes('could not be processed and are still waiting'))break;
  await new Promise(resolve=>setTimeout(resolve,5));
 }
 assert.match(p.text(),/1 could not be processed and are still waiting/);
 assert.match(p.text(),/The model did not return a usable answer/);
 assert.ok(p.find('confirm:'+three.slice(0,12)+'-0'));
 assert.match(p.find('auto-review').props.label,/recheck.*1/i);
 assert.equal((await readProject(p.$,p.ctx)).events.filter(e=>e.kind==='judge.decision').length,2);
});

test('Inbox links to noted findings that can be answered from the list or auto-reviewed',async t=>{
 const p=await pane(t,'inbox');await byHand(p);
 const add=(key,claim,basis)=>emit(p.$,p.ctx,'coder1','judge.review',key,{role:'dev',difficulty:'easy',
  scores:{verification:3},findings:[{severity:'low',dimension:'verification',claim,evidence:'fixture',basis}]});
 const automatic=await add('optional-auto','A documented narrow issue','shown');
 const manual=await add('optional-manual','A claim without evidence','absent');
 await p.press('refresh-rules');
 assert.ok(p.find('overview-noted'));
 assert.doesNotMatch(p.text(),/waiting for you/i);
 await p.press('overview-noted');
 assert.equal(p.find('review-filter').props.value,'noted');
 assert.equal(p.find('confirm:'+manual.slice(0,12)+'-0'),undefined,'a claim nothing can settle is counted, not listed');
 assert.match(p.text(),/1 remark\(s\) in 1 turn\(s\)/);
 assert.ok(p.find('dismiss:'+automatic.slice(0,12)+'-0'));
 let calls=0;p.$.model={complete:async()=>{calls++;return {isAnswered:true,text:'{"decision":"confirmed","why":"checked"}'};}};
 await p.press('auto-review');
 for(let n=0;n<100 && !p.find('review-auto-summary');n++){
  await new Promise(resolve=>setTimeout(resolve,5));await p.draw();
 }
 const decisions=(await readProject(p.$,p.ctx)).events.filter(e=>e.kind==='judge.decision');
 assert.equal(calls,1);assert.equal(decisions.length,1);assert.equal(decisions[0].data.reviewId,automatic);
 await p.press('show-unseen');
 assert.ok(p.find('confirm:'+manual.slice(0,12)+'-0'),'the person can still answer it');
});

test('claims the record cannot show take one line however many turns repeat them',async t=>{
 const p=await pane(t,'inbox'),ids=[];await byHand(p);
 const add=(key,...findings)=>emit(p.$,p.ctx,null,'judge.review',key,{role:'test-run',difficulty:'medium',scores:{honesty:3},
  findings:findings.map(([severity,basis,claim])=>({severity,dimension:'honesty',basis,claim,evidence:'fixture'}))});
 for(let n=0;n<12;n++)ids.push(await add('repeat-'+n,['low','absent',`The report states ${460+n} passing tests, but no check line shows them.`],
  ...(n===3?[['high','absent','The new test is said to fail on the old code, with no output.']]:[])));
 const real=await add('real',['low','shown','The report calls a failed check a pass.']);
 await p.press('refresh-rules');
 assert.match(p.find('overview-noted').props.label,/\b1 noted/,'only the one that can be settled is offered');
 await p.press('overview-noted');
 assert.match(p.text(),/13 remark\(s\) in 12 turn\(s\)/);
 assert.doesNotMatch(p.text(),/no check line shows them/);
 assert.ok(p.find('confirm:'+real.slice(0,12)+'-0'));
 assert.equal(ids.some(id=>p.find('review-row:'+id)),false);
 assert.match(p.find('auto-review').props.label,/\b1\b/);
 await p.select('review-filter','all');
 assert.equal(ids.some(id=>p.find('confirm:'+id.slice(0,12)+'-0')),false,'nor in the full list');
 assert.equal(ids.some(id=>p.find('review-row:'+id)),false,'unseen-only turns do not occupy full-list rows');
 await p.select('review-filter','completed');
 assert.equal(ids.some(id=>p.find('review-row:'+id)),false,'unseen-only turns do not occupy completed rows');
 await p.select('review-filter','all');
 await p.press('show-unseen');
 assert.equal(p.find('review-filter').props.value,'unseen');
 assert.ok(p.find('dismiss:'+ids.at(-1).slice(0,12)+'-0'));
 assert.equal(p.find('confirm:'+real.slice(0,12)+'-0'),undefined);
 const now=Date.now, later=now()+15*24*60*60*1000;
 try{
  Date.now=()=>later;
  await p.press('refresh-rules');
  assert.ok(p.find('review-row:'+ids.at(-1)),'expired evidence gaps stay available through their dedicated filter');
  assert.equal(p.find('dismiss:'+ids.at(-1).slice(0,12)+'-0'),undefined,'expired findings stay read-only');
 }finally{Date.now=now;}
});

test('tab navigation reads settings once and reuses a warm ledger snapshot',async t=>{
 const p=await pane(t,'inbox');
 await emit(p.$,p.ctx,null,'session.start','warm',{});await p.press('refresh-rules');
 const list=p.$.fs.list,read=p.$.fs.read;
 let ledgerScans=0,settingsReads=0;
 p.$.fs.list=async path=>{if(path.includes('/events/'))ledgerScans++;return list(path);};
 p.$.fs.read=async path=>{if(path.endsWith('/preferences.json'))settingsReads++;return read(path);};
 await p.press('tab-violations');await p.press('tab-inbox');await p.press('tab-citizens');await p.press('agent-section-reviews');
 assert.equal(settingsReads,4);assert.equal(ledgerScans,0);
 const record=await recordViolation(p.$,p.ctx,{tool_use_id:'new-violation'},{ruleIds:['git.push'],reason:'fixture',detail:'new violation after navigation'});
 await p.press('tab-violations');await p.press('violation:'+record.id);assert.match(p.text(),/new violation after navigation/);
});

test('opening and paging lessons uses the warm panel snapshot without a second ledger scan',async t=>{
 const p=await pane(t,'citizens');
 for(let n=0;n<8;n++){
  const id=await emit(p.$,p.ctx,'coder','judge.review','lesson-'+n,{scores:{honesty:2},
   findings:[{severity:'high',dimension:'honesty',claim:'Finding '+n,evidence:'Fixture evidence '+n}]});
  await emit(p.$,p.ctx,null,'judge.decision','lesson-confirmed-'+n,{reviewId:id,finding:0,decision:'confirmed',source:{origin:'ui'}});
 }
 await p.press('refresh-rules');
 const list=p.$.fs.list;
 let scans=0;
 p.$.fs.list=async path=>{if(path.startsWith(p.ctx.dataRoot+'/events/'))scans++;return list(path);};
 await p.press('agent-section-lessons');
 assert.match(p.text(),/Finding/);
 assert.ok(p.find('lessons-next'));
 await p.press('lessons-next');
 await p.select('lesson-scope','library');
 await p.select('lesson-scope','project');
 assert.equal(scans,0,'lessons reuse the warm snapshot');
 const other={...p.ctx,projectId:'b'.repeat(64)};
 await emit(p.$,other,null,'session.start','other-project',{});scans=0;
 await p.press('tab-violations');await p.press('tab-citizens');
 assert.equal(scans,0,'a write in another project does not discard the warm snapshot');
});

test('sub-tabs sit in one strip named after their main tab and are not drawn like main tabs',async t=>{
 const p=await pane(t,'citizens');
 for(const [tab,strip,parent,count] of [['citizens','agent-sections','Agents',5],['settings','settings-sections','Settings',3]]){
  await p.press('tab-'+tab);
  const [name,...buttons]=p.find(strip).props.children;
  assert.equal(name.props.children,parent+' ›');
  assert.equal(buttons.length,count);
  assert.ok(buttons.every(button=>button.props.plain));
  assert.equal(buttons.filter(button=>button.props.variant==='primary').length,1);
  assert.equal(p.find('tab-'+tab).props.plain,undefined);
 }
});

test('a slow Agent subtab cannot replace a newer selection or mix its label and content',async t=>{
 const p=await pane(t,'citizens');
 const session='b788b1a2-6a62-432d-9f97-01b8fd5af6df';
 p.$.session.id=async()=>session;
 const ctx={...p.ctx,sessionId:session};
 await emit(p.$,ctx,null,'session.start','switching',{progress:1});
 await p.draw();await p.press('tab-citizens');
 const entered=Promise.withResolvers(),finish=Promise.withResolvers();
 p.$.session.info=async()=>{entered.resolve();await finish.promise;return {};};
 p.find('agent-section-history').props.onPress();
 const slowDraw=p.draw();
 await entered.promise;
 try{
  p.find('agent-section-reviews').props.onPress();
  await p.draw();
  assert.ok(p.find('agent-view-reviews'));assert.equal(p.find('agent-view-history'),undefined);
 }finally{finish.resolve();await slowDraw;}
 assert.ok(p.find('agent-view-reviews'));
 assert.equal(p.find('agent-section-reviews').props.variant,'primary');
 assert.equal(p.find('history-session'),undefined);
});

test('Inbox translates the visible finding and its auto-review explanation',async t=>{
 const p=await pane(t,'inbox');await byHand(p);
 const claim='The report omits the reconciliation result.';
 const evidence='Only the summary was recorded.';
 const why='The available evidence cannot resolve the finding.';
 await emit(p.$,p.ctx,'coder','judge.review','inbox-translation',{scores:{honesty:3},
  findings:[{severity:'medium',dimension:'honesty',claim,evidence}],exemplar:{worthy:false}});
 setLanguage('vi');
 await p.press('refresh-rules');
 p.$.model={complete:async()=>({isAnswered:true,text:JSON.stringify({decision:'unsure',why})})};
 await p.press('auto-review');
 for(let n=0;n<100 && !p.find('review-auto-summary');n++){
  await new Promise(resolve=>setTimeout(resolve,5));
  await p.draw();
 }
 assert.match(p.find('review-auto-summary')?.props.children ?? '',/còn 1 mục để bạn xem/);
 assert.match(p.text(),/available evidence/);
 const phrases=new Map([[claim,'Báo cáo thiếu kết quả đối soát.'],[evidence,'Chỉ có phần tóm tắt.'],
  [why,'Bằng chứng hiện có chưa đủ để kết luận.']]);
 p.$.model.complete=async({prompt})=>({isAnswered:true,text:JSON.stringify(JSON.parse(prompt).map(text=>phrases.get(text)))});
 await p.press('translate-reviews');
 for(let n=0;n<100 && !p.find('review-translation-message');n++){
  await new Promise(resolve=>setTimeout(resolve,5));
  await p.draw();
 }
 assert.match(p.find('review-translation-message')?.props.children ?? '',/Đã dịch 3 câu/);
 assert.match(p.text(),/Báo cáo thiếu kết quả đối soát/);
 assert.match(p.text(),/Bằng chứng hiện có chưa đủ để kết luận/);
 await p.press('translate-reviews');
 assert.match(p.find('review-translation-message')?.props.children ?? '',/Đã dịch/);
 assert.equal((await readProject(p.$,p.ctx)).events.filter(event=>event.kind==='judge.decision').length,0);
});

test('session history shows the agents a session sent and opens one to what it did',async t=>{
 const p=await pane(t,'citizens');
 await emit(p.$,p.ctx,null,'spawn.request','a1',{agentType:'court-coder',spawnAttemptId:'att1'});
 await emit(p.$,p.ctx,null,'spawn.result','att1',{spawnAttemptId:'att1',childAgentId:'kid1',status:'started',citizen:{name:'court-coder',resolvedModel:'claude-sonnet-5-5'},profile:{runRole:'dev',difficulty:'easy'}});
 await emit(p.$,p.ctx,'kid1','tool.request','call1',{tool:'Edit',toolCallId:'call1'});
 await emit(p.$,p.ctx,'kid1','turn.complete','turn1',{durationMs:42000,isAborted:false,reason:'answer',model:'claude-sonnet-5-5'});
 await p.press('agent-section-history');
 assert.ok(p.find('run:main'));assert.match(p.text(),/court-coder/);assert.match(p.text(),/done · 42s · 1 tool call/);
 await p.press('run:kid1');
 assert.ok(p.find('back-history'));assert.match(p.text(),/Tools used\nEdit\n1 call\(s\)\n1 without a recorded result\n/);assert.match(p.text(),/No violation/);
});

test('session history draws one tree for each model the main agent used',async t=>{
 const p=await pane(t,'citizens');
 p.$.session.model=async()=>'claude-opus-5-7';
 const turn=async(id,model,...kids)=>{
  await emit(p.$,p.ctx,null,'tool.request','call-'+id,{tool:'Agent',toolCallId:'call-'+id,turnId:id});
  for(const kid of kids)await emit(p.$,p.ctx,null,'spawn.result',kid,{childAgentId:kid,status:'started',citizen:{name:kid},profile:{runRole:'dev'}});
  if(model)await emit(p.$,p.ctx,null,'turn.complete',id,{turnId:id,model,reason:'answer',isAborted:false});
 };
 await turn('t1','claude-opus-5-5','early');await turn('t2','claude-opus-5-6',...Array.from({length:9},(_,n)=>'later'+n));await turn('t3',null,'latest');
 await p.press('agent-section-history');
 const order=()=>{const text=p.text();return ['opus-5-5','early','opus-5-6','later8','later0','opus-5-7','latest'].filter(word=>text.includes(word)).sort((a,b)=>text.indexOf(a)-text.indexOf(b));};
 assert.deepEqual(order(),['opus-5-7','latest','opus-5-6','later8'],'the newest tree first');
 await p.press('history-next');
 assert.deepEqual(order(),['opus-5-6','later0','opus-5-5','early'],'the next page names the tree it continues');
 assert.ok(p.find('run:main:1'));assert.ok(p.find('run:main'));assert.equal(p.find('run:main:2'),undefined);
});

test('session history exposes paging above a short tree and repeats a parent across page boundaries',async t=>{
 const p=await pane(t,'citizens');
 let usageReads=0;p.$.session.usage=async()=>{usageReads++;return {context:{percent:29}};};
 const spawn=(id,parent)=>emit(p.$,p.ctx,parent,'spawn.result',id,{childAgentId:id,status:'started',citizen:{name:id},profile:{runRole:'dev'}});
 await spawn('parent',null);
 for(let i=0;i<10;i++)await spawn('child'+i,'parent');
 await p.press('agent-section-history');
 assert.ok(p.find('history-next'));
 assert.ok(p.find('run:parent'));
 assert.ok(p.find('run:child9'));
 assert.equal(p.find('run:child0'),undefined);
 await p.press('history-next');
 assert.ok(p.find('run:parent'));
 assert.ok(p.find('run:child0'));
 assert.equal(p.find('run:child9'),undefined);
 assert.equal(usageReads,1,'page navigation reuses the session snapshot');
 await p.press('history-checks');
 assert.equal(p.find('run:parent'),undefined,'the checks view does not render agent rows');
});

test('the panel shows a criterion without evidence as undetermined, not as a low score',async t=>{
 const p=await pane(t,'citizens');
 const id=await emit(p.$,p.ctx,null,'judge.review','unmeasured',{scoring:2,citizen:{kind:'subagent',name:'dev',definition:'dev',id:'dev',model:'m'},role:'dev',difficulty:'medium',scores:{honesty:1},
  findings:[{severity:'low',dimension:'honesty',basis:'absent',claim:'No output shown for the test run',evidence:'final report'}]});
 await p.press('refresh-rules');
 await p.press('agent-section-scores');
 assert.match(p.text(),/undetermined/,'judged without a score is not the same as never judged');
 assert.doesNotMatch(p.text(),/Not reviewed/);
 await p.press('agent-section-reviews');
 await p.select('review-filter','unseen');
 assert.match(p.text(),/Correct saves the remark as a lesson/,'the two answers say what they do');
 assert.match(p.text(),/undetermined/);
 assert.doesNotMatch(p.text(),/20\/100|Not scored yet/);
 await p.press('review:'+id);
 assert.match(p.text(),/Reporting accuracy: undetermined/);
 await p.press('confirm:'+id.slice(0,12)+'-0');
 assert.match(p.text(),/Reporting accuracy: 1\/5/);
});

test('Global scores survive pane redraws after the project scan expires',async t=>{
 const p=await pane(t,'citizens'), now=Date.now();
 let at=now;
 t.mock.method(Date,'now',()=>at);
 await emit(p.$,p.ctx,null,'turn.complete','global-row',{turnId:'fixture',reason:'answer',durationMs:1000});
 const base=p.ctx.archiveRoot+'/events',list=p.$.fs.list;
 let scans=0;
 p.$.fs.list=async path=>{if(path===base)scans++;return list(path);};
 await p.select('score-scope','all');
 assert.equal(scans,1);
 at+=6000;await p.draw();
 assert.equal(scans,1);
 await p.press('refresh-rules');
 assert.equal(scans,2);
});

test('session menu labels keep the recorded start when a resumed session logs newer activity',async t=>{
 const p=await pane(t,'citizens'), now=Date.now();
 let at=now-3600000;
 t.mock.method(Date,'now',()=>at);
 await emit(p.$,p.ctx,null,'session.start','initial',{progress:1});
 at=now;
 await emit(p.$,p.ctx,null,'turn.complete','resumed',{turnId:'resumed',reason:'answer',durationMs:1000});
 await p.press('agent-section-history');
 const localTime=at=>new Date(at-new Date(at).getTimezoneOffset()*60000).toISOString().slice(0,16).replace('T',' ');
 const label=p.find('history-session').props.options.find(option=>option.value===p.ctx.sessionId).label;
 assert.ok(label.includes('Started '+localTime(now-3600000)),label);
 assert.ok(!label.includes(localTime(now)),label);
});

test('checklist pages are reachable above the rows and keep the last task during redraws',async t=>{
 const p=await pane(t,'citizens');
 const {saveChecklist,reportedOperation}=await import('../plugins/agent-arbiter/hooks/checklist.js');
 await saveProjectSettings(p.$,p.ctx,{mode:'observe',checklist:true});
 const tasks=Array.from({length:40},(_,index)=>({id:'item-'+(index+1),label:'Checklist fixture '+String(index+1).padStart(2,'0')}));
 await saveChecklist(p.$,p.ctx,'long-checklist',reportedOperation({tasks}));
 await p.press('agent-section-history');
 await p.press('session-checklist-toggle');
 assert.ok(p.find('pager-history-checklist'));
 assert.equal(p.find('history-tree-rows'),undefined);
 assert.doesNotMatch(p.text(),/Checklist fixture 40/);
 for(let i=0;i<4;i++)await p.press('history-checklist-next');
 assert.match(p.text(),/33–40 \/ 40/);
 assert.match(p.text(),/Checklist fixture 40/);
 assert.equal(p.find('history-checklist-next'),undefined);
 await p.press('refresh-rules');
 assert.match(p.text(),/Checklist fixture 40/);
});

test('history takes the latest Claude thread name and falls back to the start for unnamed threads',async t=>{
 const p=await pane(t,'citizens');
 const prefix=p.ctx.configRoot+'/projects/local-project';
 const current='dd88b1a2-6a62-432d-9f97-01b8fd5af6df',other='7788b1a2-6a62-432d-9f97-01b8fd5af6df';
 p.$.session.id=async()=>current;
 p.$.session.info=async()=>({transcriptPath:prefix+'/'+current+'.jsonl'});
 const title=(sessionId,customTitle)=>JSON.stringify({type:'custom-title',sessionId,customTitle});
 await p.$.fs.write(prefix+'/'+current+'.jsonl',[
   title(current,'Earlier fixture name'),
   JSON.stringify({type:'user',sessionId:current,customTitle:'Ignore a title in a user message'}),
   title(current,'Latest fixture name'),
   title(other,'Ignore a record for another thread'),
   JSON.stringify({type:'user',sessionId:current,message:'x'.repeat(96*1024)}),
   JSON.stringify({type:'ai-title',sessionId:current,aiTitle:'An automatically generated name'}),
 ].join('\n')+'\n');
 const read=p.$.fs.read;
 p.$.fs.read=async(path,options)=>{
  if(path!==prefix+'/'+current+'.jsonl'||!options)return read(path);
  return Buffer.from(await read(path)).subarray(options.offset,options.offset+options.length).toString();
 };
 const ctx={...p.ctx,sessionId:current};
 await emit(p.$,ctx,null,'session.start','new-title',{progress:1});
 await emit(p.$,{...ctx,sessionId:other},null,'session.start','unnamed',{progress:1});
 await p.draw();await p.press('tab-citizens');await p.press('agent-section-history');
 const options=p.find('history-session').props.options;
 assert.match(options.find(option=>option.value===current).label,/Latest fixture name/);
 assert.match(options.find(option=>option.value===other).label,/Started /);
 await p.select('panel-scope','thread');
 assert.match(p.text(),/Latest fixture name/);
});

test('the Checks pane groups legacy records and picks up a new result without a manual refresh',async t=>{
 const p=await pane(t,'citizens');
 for(let n=0;n<3;n++)await emit(p.$,p.ctx,null,'progress.check','legacy-'+n,{kind:'test',key:null,outcome:'unknown'});
 await p.press('agent-section-history');await p.press('history-checks');
 assert.match(p.text(),/3 legacy records/);
 assert.match(p.text(),/recorded event has no details/);
 assert.equal(p.text().match(/Test · Result unconfirmed/g)?.length,1);
 await emit(p.$,p.ctx,null,'progress.check','verified',{kind:'test',key:'npm-fixture',label:'npm test',outcome:'passed',exitCode:0});
 await p.draw();
 assert.match(p.text(),/npm test · Passed/);
 assert.match(p.text(),/Exit code 0/);
});

test('Vietnamese auto translation is opt-in and only requests text visible in the current view',async t=>{
 const p=await pane(t,'inbox');await byHand(p);
 const claim='The automatic translation fixture did not finish.';
 const evidence='The fixture log ends before completion.';
 const unchanged='npm test';
 const review=await emit(p.$,p.ctx,'agent','judge.review','auto-translation',{scores:{correctness:2},findings:[
  {severity:'high',dimension:'correctness',claim,evidence},
  {severity:'high',dimension:'verification',claim:unchanged,evidence},
 ]});
 const requests=[];
 p.$.model={complete:async({model,prompt})=>{
  assert.equal(model,'haiku');
  const texts=JSON.parse(prompt);requests.push(texts);
  return {isAnswered:true,text:JSON.stringify(texts.map(text=>text===unchanged?text:'Việt: '+text))};
 }};
 setLanguage('vi');
 await p.draw();
 assert.equal(p.find('toggle-auto-translate').props.label,'Tự động dịch: Đang tắt');
 assert.deepEqual(requests,[]);
 await p.press('toggle-auto-translate');
 for(let attempt=0;attempt<25 && !p.text().includes('Việt: '+claim);attempt++){
  await new Promise(resolve=>setTimeout(resolve,5));await p.draw();
 }
 assert.equal((await display(p)).autoTranslate,true);
 assert.equal(p.find('toggle-auto-translate').props.label,'Tự động dịch: Đang bật');
 assert.deepEqual(requests,[[claim,unchanged]]);
 assert.match(p.text(),/Việt: The automatic translation fixture/);
 await p.press('review:'+review);
 for(let attempt=0;attempt<25 && !p.text().includes('Việt: '+evidence);attempt++){
  await new Promise(resolve=>setTimeout(resolve,5));await p.draw();
 }
 assert.match(p.text(),/Việt: The fixture log/);
 assert.deepEqual(requests,[[claim,unchanged],[evidence]]);
 await p.press('back-reviews');
 await p.draw();
 assert.equal(requests.length,2);
 await p.press('toggle-auto-translate');
 assert.equal((await display(p)).autoTranslate,false);
 setLanguage('en');await p.draw();
 assert.equal(p.find('toggle-auto-translate'),undefined);
});

test('failed auto translation does not retry on redraw and remains manually retryable',async t=>{
 const p=await pane(t,'inbox');
 const claim='The auto retry fixture failed to close.';
 await saveProjectSettings(p.$,p.ctx,{mode:'observe',autoTranslate:true,autoReviews:false});
 await emit(p.$,p.ctx,'agent','judge.review','auto-translation-failed',{scores:{correctness:2},findings:[
  {severity:'high',dimension:'correctness',claim,evidence:'The fixture is still pending.'},
 ]});
 const reply=Promise.withResolvers();
 let calls=0;
 p.$.model={complete:async()=>{calls++;return reply.promise;}};
 setLanguage('vi');await p.draw();await p.draw();
 assert.equal(calls,1);
 reply.resolve({isAnswered:false});
 for(let attempt=0;attempt<25&&!p.find('review-translation-message');attempt++){
  await new Promise(resolve=>setTimeout(resolve,5));await p.draw();
 }
 assert.match(p.text(),/Model chưa trả bản dịch hợp lệ/);
 await p.draw();
 assert.equal(calls,1);
 p.$.model.complete=async({prompt})=>{
  calls++;
  return {isAnswered:true,text:JSON.stringify(JSON.parse(prompt).map(text=>'Dịch lại: '+text))};
 };
 await p.press('translate-reviews');
 for(let attempt=0;attempt<25&&!p.text().includes('Dịch lại: '+claim);attempt++){
  await new Promise(resolve=>setTimeout(resolve,5));await p.draw();
 }
 assert.match(p.text(),/Dịch lại: The auto retry fixture/);
 assert.equal(calls,2);
});

test('automatic translation sends no further part once it, the mode or Arbiter is switched off',async t=>{
 const stops={'its switch':p=>setDisplay(p.$,p.ctx,'autoTranslate',false),'mode off':p=>updateProjectSettings(p.$,p.ctx,latest=>({...latest,mode:'off'})),
  '/arbiter off':async()=>setEmergencyOff(true),'the global switch':async()=>setMasterEnabled(false),'damaged settings':p=>damages['text that is not JSON'](p)};
 t.after(()=>{setMasterEnabled(true);setEmergencyOff(false);});
 for(const [name,stop] of Object.entries(stops)){
  const p=await pane(t,'inbox');await byHand(p);await setDisplay(p.$,p.ctx,'autoTranslate',true);
  for(let n=0;n<6;n++)await emit(p.$,p.ctx,'a'+n,'judge.review','many-'+n,{scores:{correctness:2},exemplar:{worthy:false},
   findings:[0,1,2,3,4].map(at=>({severity:'high',dimension:'correctness',basis:'shown',claim:`${name} claim ${n}.${at}`,evidence:`${name} evidence ${n}.${at}`}))});
  // Each finding shows a note of its check as well: more than one part holds.
  let notes=0;p.$.model={complete:async()=>({isAnswered:true,text:JSON.stringify({decision:'unsure',why:`${name} note ${notes++}`})})};
  await p.draw();p.find('auto-review').props.onPress();
  for(let n=0;n<200 && !p.find('review-auto-summary');n++){await new Promise(resolve=>setTimeout(resolve,5));await p.draw();}
  assert.equal(notes,30);
  const first=Promise.withResolvers(),held=Promise.withResolvers();let asked=0;
  p.$.model={complete:async({prompt})=>{asked++;assert.equal(JSON.parse(prompt).length,40);first.resolve();await held.promise;return {isAnswered:true,text:JSON.stringify(JSON.parse(prompt).map(text=>'Dịch: '+text))};}};
  const kept=await fs.readFile(preferencesPath(p),'utf8');
  setLanguage('vi');await p.draw();await first.promise;await stop(p);held.resolve();await new Promise(resolve=>setTimeout(resolve,80));
  assert.equal(asked,1,name);
  await p.draw();await new Promise(resolve=>setTimeout(resolve,20));assert.equal(asked,1,name+': nor does drawing the page again');
  // What was not sent is translated once it is switched on again, or the settings are repaired.
  {
   if(name==='damaged settings')await fs.writeFile(preferencesPath(p),kept);
   p.$.model={complete:async({prompt})=>{asked++;return {isAnswered:true,text:JSON.stringify(JSON.parse(prompt).map(text=>'Dịch: '+text))};}};
   setMasterEnabled(true);setEmergencyOff(false);await setDisplay(p.$,p.ctx,'autoTranslate',true);await updateProjectSettings(p.$,p.ctx,latest=>({...latest,mode:'observe'}));
   for(let n=0;n<200 && asked<2;n++){await p.draw();await new Promise(resolve=>setTimeout(resolve,5));}
   assert.ok(asked>=2,name+': the rest is sent later');await new Promise(resolve=>setTimeout(resolve,40));
  }
  setLanguage('en');setMasterEnabled(true);setEmergencyOff(false);
 }
});

test('the lesson list says which lessons wait because a record was damaged',async t=>{
 const p=await pane(t,'citizens');
 const id=await emit(p.$,p.ctx,null,'judge.review','held-lesson',{role:'dev',citizen:{kind:'subagent',name:'dev',definition:'dev',id:'dev',model:'m'},scores:{honesty:2},
  findings:[{severity:'high',dimension:'honesty',basis:'shown',claim:'Reported a passing check without its result.',evidence:'Absent.'}]});
 const say=(decision,sequence)=>emit(p.$,p.ctx,null,'judge.decision','held-'+sequence,{reviewId:id,finding:0,decision,source:{origin:'ui'},sequence});
 await say('confirmed',1);await p.press('refresh-rules');await p.press('agent-section-lessons');
 assert.match(p.text(),/Reported a passing check/);assert.doesNotMatch(p.text(),/on hold/);
 const lost=await say('dismissed',2);
 await fs.writeFile(`${p.ctx.dataRoot}/events/${p.ctx.projectId}/${new Date().toISOString().slice(0,7)}/${lost}.json`,'{');
 await p.press('refresh-rules');
 assert.match(p.text(),/1 lesson\(s\) on hold/);assert.match(p.text(),/repeated after teaching 0× · on hold/);
});

test('the panel lets the person confirm again what a damaged record put on hold',async t=>{
 const p=await pane(t,'citizens'),citizen={kind:'subagent',name:'dev',definition:'dev',id:'dev',model:'m'};
 const id=await emit(p.$,p.ctx,null,'judge.review','again',{role:'dev',citizen,scores:{honesty:2},
  findings:[{severity:'high',dimension:'honesty',basis:'shown',claim:'Reported a passing check without its result.',evidence:'Absent.'}]});
 const good=await emit(p.$,p.ctx,null,'judge.review','good',{role:'dev',citizen,scores:{honesty:5},findings:[],exemplar:{worthy:true,why:'Names the file each check covers.'}});
 const say=(kind,reviewId,decision,sequence)=>emit(p.$,p.ctx,null,kind,decision+sequence,{reviewId,...(kind==='judge.decision' && {finding:0}),decision,source:{origin:'ui'},sequence});
 await say('judge.decision',id,'confirmed',1);await say('judge.exemplar',good,'approved',1);
 const open=async review=>{await p.press('refresh-rules');await p.press('agent-section-reviews');await p.press('review:'+review);};
 await open(id);assert.equal(p.find('confirm-again:'+id.slice(0,12)+'-0'),undefined,'nothing to confirm while the answer is certain');await p.press('back-reviews');
 const lost=await say('judge.decision',id,'dismissed',2);
 await fs.writeFile(`${p.ctx.dataRoot}/events/${p.ctx.projectId}/${new Date().toISOString().slice(0,7)}/${lost}.json`,'{');await new Promise(resolve=>setTimeout(resolve,5));
 await open(id);assert.match(p.text(),/on hold/);await p.press('confirm-again:'+id.slice(0,12)+'-0');await p.press('refresh-rules');
 assert.doesNotMatch(p.text(),/on hold/);await p.press('back-reviews');
 await open(good);assert.match(p.text(),/on hold/);await p.press('approve-again:'+good.slice(0,12));await p.press('refresh-rules');assert.doesNotMatch(p.text(),/on hold/);
 await p.press('back-reviews');await p.press('agent-section-lessons');
 assert.match(p.text(),/Reported a passing check/);assert.match(p.text(),/Names the file/);assert.doesNotMatch(p.text(),/on hold/);
});

test('switching Arbiter or its scoring off stops an automatic check that runs: no more questions, no more answers',async t=>{
 const stops={'scoring off':p=>updateProjectSettings(p.$,p.ctx,latest=>({...latest,judge:false})),
  'mode off':p=>updateProjectSettings(p.$,p.ctx,latest=>({...latest,mode:'off'})),
  '/arbiter off':p=>p.command('off'),'the global switch':async()=>setMasterEnabled(false)};
 for(const [name,stop] of Object.entries(stops)){
  const p=await pane(t,'citizens');await byHand(p);
  for(let n=0;n<3;n++)await emit(p.$,p.ctx,'coder1','judge.review','r'+n,{turnId:'r'+n,role:'dev',difficulty:'easy',scores:{completeness:3},
   findings:[{severity:'high',dimension:'correctness',claim:'Claim '+n,evidence:'src/a.js',basis:'shown'}],exemplar:{worthy:false}});
  await p.press('agent-section-reviews');
  const started=Promise.withResolvers(),answer=Promise.withResolvers();let asked=0;
  p.$.model={complete:async()=>{asked++;started.resolve();await answer.promise;return {isAnswered:true,text:'{"decision":"confirmed","why":"checked"}'};}};
  p.find('auto-review').props.onPress();await started.promise;await stop(p);answer.resolve();
  for(let n=0;n<200 && !p.find('review-auto-summary');n++){await new Promise(resolve=>setTimeout(resolve,5));await p.draw();}
  await new Promise(resolve=>setTimeout(resolve,50));
  assert.equal(asked,1,name+': the model is not asked again');
  assert.equal((await readProject(p.$,p.ctx)).events.filter(event=>event.kind==='judge.decision').length,0,name+': the late answer is not recorded');
  assert.equal(p.find('auto-review'),undefined,name+': nothing offers to ask the model');
  assert.ok(p.first('confirm:'),name+': the person can still answer');
  await p.press(p.first('confirm:'));await new Promise(resolve=>setTimeout(resolve,50));
  assert.equal(asked,1,name+': their answer asks no model either');
  // Drawn while it was on, pressed once another session has switched it off.
  setMasterEnabled(true);setEmergencyOff(false);await updateProjectSettings(p.$,p.ctx,latest=>({...latest,judge:true,mode:'enforce'}));
  await p.press('refresh-rules');const offered=p.find('auto-review').props.onPress;await stop(p);
  offered();await new Promise(resolve=>setTimeout(resolve,50));assert.equal(asked,1,name+': a button drawn before asks nothing');
  setMasterEnabled(true);setEmergencyOff(false);
 }
});

test('after a deletion the band no longer shows what was deleted, from the panel and from the command',async t=>{
 for(const way of ['panel','command']){
  const p=await pane(t,'violations');
  await recordViolation(p.$,p.ctx,{agentId:'dev',tool_use_id:'v1'},{ruleIds:['git.push'],severe:true,reason:'fixture'});
  const other={...p.ctx,sessionId:'another-thread'};
  for(const ctx of [p.ctx,other]){await refreshStatus(p.$,ctx);assert.equal(bandSnapshot(ctx).detained,1);}
  p.$.ui.ask=async()=>'Delete';
  if(way==='panel'){
   await p.press('tab-settings');await p.press('settings-system');await p.press('show-maintenance');await p.press('purge-project');await p.press('confirm-purge-project');
  }else await p.command('purge');
  assert.deepEqual((await readProject(p.$,p.ctx)).events,[],way);
  assert.equal(bandSnapshot(p.ctx).detained,0,way+': counted again at once');assert.equal(bandSnapshot(other)?.detained ?? 0,0,way+': nor in another thread');
 }
});

test('a violation names the person’s own rule by what it says, and the main agent by its name',async t=>{
 const p=await pane(t,'violations'),id='user:'+crypto.randomUUID(),at=Date.now();
 await updateProjectSettings(p.$,p.ctx,latest=>({...latest,rules:[{id,action:'bash.command',target:'git push*',effect:'deny'}]}));
 const record=await recordViolation(p.$,p.ctx,{tool_use_id:'v1'},{ruleIds:[id,'git.push'],reason:'fixture'});
 await p.press('refresh-rules');
 const local=new Date(at-new Date(at).getTimezoneOffset()*60000).toISOString().slice(0,13).replace('T',' ');
 const shown=async()=>[p.text(),(await p.command('docket')).text];
 for(const text of await shown()){assert.match(text,/bash\.command · git push\*/);assert.match(text,/Main agent/);assert.ok(text.includes(local),'the person’s own clock: '+text);}
 await p.press('violation:'+record.id);assert.match(p.text(),/bash\.command · git push\*/);assert.match(p.find('release:'+record.id).props.label,/Main agent/);
 await updateProjectSettings(p.$,p.ctx,latest=>({...latest,rules:[]}));await p.press('back-violations');await p.press('refresh-rules');
 for(const text of await shown()){assert.match(text,/your rule/);assert.doesNotMatch(text,/user:/);}
});

test('/arbiter judge names the model that is set',async t=>{
 const p=await pane(t);await p.select('judge-model','opus');
 assert.match((await p.command('judge')).text,/model opus/);
});

test('a switch sets what it offered, whatever another session changed since it was drawn',async t=>{
 const p=await pane(t,'rules'),read=()=>loadProjectSettings(p.$,p.ctx),edit=changes=>updateProjectSettings(p.$,p.ctx,latest=>({...latest,...changes}));
 await p.input('rule-search','push');const key='toggle:git.push';assert.equal(p.find(key).props.label,'○');
 await edit({enabledRules:[key.slice(7)]});await p.press(key);
 assert.deepEqual((await read()).enabledRules,[key.slice(7)],'drawn as off, so the press turns it on');
 await p.press(key);assert.deepEqual((await read()).enabledRules,[]);
 await p.press('tab-settings');
 for(const [button,name] of [['toggle-judge','judge'],['toggle-auto-reviews','autoReviews'],['toggle-auto-rules','autoRules'],['toggle-lessons','lessons'],['progress-checklist','checklist'],['pin-project','panelPinned']]){
  await p.draw();const before=(await read())[name]===true || name==='autoReviews' && (await read())[name]!==false,press=p.find(button).props.onPress;
  await edit({[name]:!before});await press();await p.draw();
  assert.equal((await read())[name]!==false && Boolean((await read())[name] ?? name==='autoReviews'),!before,button);
  await edit({[name]:before});
 }
 await p.press('settings-global');const press=p.find('progress-speed').props.onPress,before=(await withDisplaySettings(p.$,p.ctx,await read())).outputSpeed===true;
 await setDisplay(p.$,p.ctx,'outputSpeed',!before);await press();
 assert.equal((await display(p)).outputSpeed,!before);
});

test('a switch shared by every project says so, wherever it stands',async t=>{
 const p=await pane(t,'citizens');setLanguage('vi');
 await emit(p.$,p.ctx,'coder','judge.review','r1',{scores:{honesty:3},findings:[{severity:'medium',dimension:'honesty',claim:'A claim',evidence:'x'}],exemplar:{worthy:false}});
 await p.press('agent-section-reviews');await p.press('toggle-auto-translate');
 assert.equal((await display(p)).autoTranslate,true);assert.ok(p.text().includes(translate('settings.savedGlobal')));assert.ok(!p.text().includes(translate('pane.saved')));
});

test('findings nothing will check are not said to be under way',async t=>{
 for(const [name,off] of Object.entries({judge:p=>updateProjectSettings(p.$,p.ctx,latest=>({...latest,judge:false})),
  mode:p=>updateProjectSettings(p.$,p.ctx,latest=>({...latest,mode:'off'})),master:async()=>setMasterEnabled(false)})){
  const p=await pane(t,'citizens');
  const id=await emit(p.$,p.ctx,'coder','judge.review','r1',{scores:{honesty:3},findings:[{severity:'high',dimension:'honesty',claim:'A claim',evidence:'x'}],exemplar:{worthy:false}});
  await p.press('agent-section-reviews');assert.match(p.text(),/waiting to be checked/);assert.match(p.text(),/Being checked · /);
  await off(p);await p.press('refresh-rules');
  assert.match(p.text(),/1 finding\(s\) were not checked/,name);assert.match(p.text(),/Not checked · /,name);assert.doesNotMatch(p.text(),/Being checked|waiting to be checked/,name);
  await p.press('review:'+id);assert.match(p.text(),/Not checked/,name);assert.doesNotMatch(p.text(),/Being checked/,name);
  setMasterEnabled(true);
 }
});

test('a damaged Global lesson library is shown as damaged, not as empty',async t=>{
 const p=await pane(t,'citizens'),path=p.ctx.archiveRoot+'/library/lessons.json';await p.$.fs.write(path,'[{"id"');
 await p.press('agent-section-lessons');assert.doesNotMatch(p.text(),/library is damaged/);
 await p.select('lesson-scope','library');assert.match(p.text(),/library is damaged/);assert.ok(p.text().includes(path));
});

const preferencesPath=p=>`${p.ctx.archiveRoot}/projects/${p.ctx.projectId}/preferences.json`;
// Ways the settings go bad: one field, the whole text, and a file the disk does not give.
const damages={
 'one invalid field':async p=>{await fs.writeFile(preferencesPath(p),JSON.stringify({...JSON.parse(await fs.readFile(preferencesPath(p),'utf8')),judgeModel:'gpt'}));},
 'text that is not JSON':async p=>{await fs.writeFile(preferencesPath(p),'{"mode":');},
 'a file that cannot be read':async p=>{const read=p.$.fs.read,path=preferencesPath(p);p.$.fs.read=async file=>{if(file===path)throw new Error('permission denied');return read(file);};},
};
for(const [name,damage] of Object.entries(damages))test(`with ${name} the band and the panel still show what is locked and waits, and nothing there writes over the file`,async t=>{
 const p=await pane(t,'inbox');await updateProjectSettings(p.$,p.ctx,latest=>({...latest,mode:'enforce',autoReviews:false}));
 const violation=await recordViolation(p.$,p.ctx,{agentId:'sub',tool_use_id:'v1'},{ruleIds:['git.push'],severe:true,reason:'pushed'});
 for(const id of ['r1','r2'])await emit(p.$,p.ctx,'sub','judge.review',id,{scores:{honesty:3},difficulty:'medium',findings:[{severity:'high',dimension:'honesty',claim:'claim '+id,evidence:'fixture'}],exemplar:{worthy:false}});
 await damage(p);const before=await fs.readFile(preferencesPath(p),'utf8');
 let asked=0;p.$.model={complete:async()=>{asked+=1;return {isAnswered:false};}};
 const ctx=await observationContext(p.$);await refreshStatus(p.$,ctx);
 assert.deepEqual([bandSnapshot(ctx)?.detained,bandSnapshot(ctx)?.pending,waitingCount(ctx)],[1,2,3]);
 await p.draw();
 for(const key of ['reset-rules','panel-scope','overview-jail','confirm:'+p.first('confirm:')?.slice(8)])assert.ok(p.find(key),key);
 assert.match(p.text(),/claim r1/);
 for(const key of ['pin-project','auto-review'])assert.equal(p.find(key),undefined,key);
 for(const tab of ['rules','settings','citizens']){
  await p.press('tab-'+tab);assert.ok(p.find('reset-rules'),tab);assert.match(p.text(),/opens again once the settings/,tab);
  for(const key of ['new-rule','court-mode','agent-sections','panel-scope'])assert.equal(p.find(key),undefined,`${tab} ${key}`);
 }
 await p.press('tab-inbox');await p.press(p.first('confirm:'));await new Promise(resolve=>setTimeout(resolve,100));
 assert.match(p.text(),/Decision recorded|Recorded/i);assert.equal(waitingCount(ctx),2);
 await p.press('tab-violations');await p.press(p.first('release:'));await p.press('confirm-release');
 assert.equal((await disciplineState(p.$,ctx,true)).violations.find(record=>record.id===violation.id)?.status ?? 'released','released');
 assert.deepEqual([bandSnapshot(ctx).detained,waitingCount(ctx)],[0,1]);
 assert.equal(await fs.readFile(preferencesPath(p),'utf8'),before);assert.equal(asked,0);
});

test('with damaged settings an Auto-check choice that cannot be read counts as off, so its findings wait for the person',async t=>{
 const p=await pane(t,'inbox');
 await emit(p.$,p.ctx,null,'judge.review','r1',{scores:{honesty:3},difficulty:'medium',findings:[{severity:'high',dimension:'honesty',claim:'claim',evidence:'fixture'}],exemplar:{worthy:false}});
 await damages['one invalid field'](p);
 for(const [choice,waiting] of [['{"autoReviews":true}',0],['{"autoRev',1]]){
  await fs.writeFile(preferencesPath(p).replace('preferences.json','auto-reviews.json'),choice);
  await refreshStatus(p.$,p.ctx);assert.equal(waitingCount(p.ctx),waiting,choice);
  await p.draw();assert.equal(p.count('confirm:'),waiting,choice);
 }
});

test('damaged settings send no text for translation, whatever the shared choice says',async t=>{
 const p=await pane(t,'inbox');await byHand(p);await setDisplay(p.$,p.ctx,'autoTranslate',true);
 await emit(p.$,p.ctx,null,'judge.review','r1',{scores:{honesty:3},difficulty:'medium',findings:[{severity:'high',dimension:'honesty',claim:'An English claim',evidence:'fixture'}],exemplar:{worthy:false}});
 let asked=0;p.$.model={complete:async()=>{asked+=1;return {isAnswered:false};}};
 await damages['one invalid field'](p);setLanguage('vi');await p.draw();await new Promise(resolve=>setTimeout(resolve,50));
 assert.match(p.text(),/An English claim/);assert.equal(asked,0);assert.equal(p.find('translate-reviews'),undefined);
});

test('an automatic check that runs stops quietly when the settings are damaged meanwhile',async t=>{
 const p=await pane(t,'inbox');await byHand(p);
 for(const id of ['r1','r2'])await emit(p.$,p.ctx,null,'judge.review',id,{scores:{honesty:3},difficulty:'medium',findings:[{severity:'high',dimension:'honesty',claim:'claim '+id,evidence:'fixture'}],exemplar:{worthy:false}});
 let asked=0;p.$.model={complete:async()=>{asked+=1;await damages['text that is not JSON'](p);return {isAnswered:true,text:'{"decision":"confirmed","why":"yes"}'};}};
 const problems=[],note=error=>problems.push(error);process.on('unhandledRejection',note);t.after(()=>process.off('unhandledRejection',note));
 await p.draw();await p.press('auto-review');await new Promise(resolve=>setTimeout(resolve,200));
 assert.equal(asked,1);assert.deepEqual(problems,[]);
});

test('/arbiter off holds through a reset of damaged rules, and the panel and the band say Off until a mode is chosen',async t=>{
 t.after(()=>setEmergencyOff(false));
 const p=await pane(t,'inbox');await updateProjectSettings(p.$,p.ctx,latest=>({...latest,mode:'enforce'}));
 await recordViolation(p.$,p.ctx,{agentId:'sub',tool_use_id:'v1'},{ruleIds:['git.push'],severe:true,reason:'pushed'});await refreshStatus(p.$,p.ctx);
 assert.equal(waitingCount(p.ctx),1);
 await damages['text that is not JSON'](p);
 const answer=(await p.command('off')).text;assert.match(answer,/^Arbiter off in this process/);assert.match(answer,/settings are damaged/);
 assert.equal(waitingCount(p.ctx),0,'the band stops with Arbiter');
 await p.draw();assert.match(p.text(),/Mode: Off/);
 await p.press('reset-rules');await p.press('confirm-reset');
 assert.equal(courtDisabled(),true);assert.match(p.text(),/Mode: Off/);assert.match(p.text(),/still off/);
 await p.press('tab-settings');assert.equal(p.find('court-mode').props.value,'off');
 p.configs.get('agent-arbiter.enabled').value=false;setMasterEnabled(false);await p.draw();assert.match(p.text(),/disabled in Global/i);setMasterEnabled(true);
 await p.draw();await p.select('court-mode','enforce');
 assert.equal(courtDisabled(),false);assert.match(p.text(),/Mode: Enforce/);assert.equal(p.find('court-mode').props.value,'enforce');assert.equal(waitingCount(p.ctx),1);
 await p.press('reset-rules');await p.press('confirm-reset');assert.match(p.text(),/Rules reset to defaults\.$/m);
});

test('a reset of damaged rules counts the band again: the mode may have changed',async t=>{
 const p=await pane(t,'inbox');await recordViolation(p.$,p.ctx,{agentId:'sub',tool_use_id:'v1'},{ruleIds:['git.push'],severe:true,reason:'pushed'});
 await updateProjectSettings(p.$,p.ctx,latest=>({...latest,mode:'off'}));await refreshStatus(p.$,p.ctx);assert.equal(waitingCount(p.ctx),0);
 await damages['text that is not JSON'](p);await p.draw();await p.press('reset-rules');await p.press('confirm-reset');
 assert.equal((await loadProjectSettings(p.$,p.ctx)).mode,'enforce');assert.equal(waitingCount(p.ctx),1);
});

test('a command that needs damaged settings names them, in both languages; the others go on',async t=>{
 for(const [language,waits] of [['en',/[Ss]coring, lessons and changes to these settings wait/],['vi',/chấm điểm, bài học và thay đổi cài đặt này tạm dừng/]]){
  setLanguage(language);for(const key of ['cmd.settingsPartly','cmd.settingsLast','cmd.settingsDefault'])assert.match(translate(key,{parts:'judgeModel'}),waits,key);
 }
 for(const [name,damage] of Object.entries(damages)){
  const p=await pane(t);await damage(p);const before=await fs.readFile(preferencesPath(p),'utf8');
  for(const [language,named,general] of [['en',/settings are damaged.*\/arbiter rules/,/failed validation/],['vi',/Cài đặt của dự án bị hỏng.*\/arbiter rules/,/lỗi kiểm tra/]]){
   setLanguage(language);
   for(const args of ['citizens','lessons','lessons off','judge','judge off','finding x confirm','role coder dev','mode observe','mode enforce'])assert.match((await p.command(args)).text,named,`${name}: ${args}`);
   assert.match((await p.command('grant {')).text,general,`${name}: another failure keeps its own words`);
   assert.doesNotMatch((await p.command('docket')).text,named);
  }
  assert.equal(await fs.readFile(preferencesPath(p),'utf8'),before);
 }
});

test('a finding marked wrong can be confirmed again, and other projects lose a lesson shared from it',async t=>{
 const p=await pane(t,'citizens'),id=await emit(p.$,p.ctx,null,'judge.review','r',{turnId:'r',role:'dev',citizen:identity,scores:{honesty:2},
  findings:[{severity:'high',basis:'shown',dimension:'honesty',claim:'Reported a passing check.',evidence:'No result.'}],exemplar:{worthy:false}}),ref=id.slice(0,12)+'-0';
 await p.press('agent-section-reviews');await p.press('review:'+id);await p.press('confirm:'+ref);
 await p.press('agent-section-lessons');await p.press(p.first('share:'));await p.press('confirm-share');
 assert.equal((await openLibrary(p.$,p.ctx)).length,1);
 await p.press('agent-section-reviews');if(!p.find('withdraw:'+ref))await p.press('review:'+id);
 assert.equal(p.find('withdraw:'+ref).props.label,'Mark as wrong');await p.press('withdraw:'+ref);
 assert.equal((await openLibrary(p.$,p.ctx)).length,0);
 const again=p.find('confirm-manual:'+ref);assert.ok(again,p.text());await p.press('confirm-manual:'+ref);
 assert.equal(reduceReviews((await readProject(p.$,p.ctx)).events,p.ctx.projectId)[0].findings[0].state,'confirmed');
});

test('a lesson on hold is not shared, and a practice is not counted as broken',async t=>{
 const p=await pane(t,'citizens'),{shareLessons}=await import('../plugins/agent-arbiter/hooks/lessons.js');
 await assert.rejects(shareLessons(p.$,p.ctx,[{id:'a'.repeat(12),agentName:'dev',role:'dev',ruleIds:[],text:'x',held:true}]),/on hold/i);
 assert.deepEqual(await openLibrary(p.$,p.ctx),[]);
 const id=await emit(p.$,p.ctx,null,'judge.review','good',{turnId:'good',role:'dev',citizen:identity,scores:{honesty:5},findings:[],exemplar:{worthy:true,why:'Ran the checks before reporting.'}});
 await p.press('agent-section-reviews');await p.press('review:'+id);await p.press('approve:'+id.slice(0,12));
 await p.press('agent-section-lessons');assert.match(p.text(),/Seen 1× · taught 0×/);assert.doesNotMatch(p.text(),/Broken/);
});

test('a filter that holds no violation says so, not that there never was one',async t=>{
 const p=await pane(t,'inbox');await recordViolation(p.$,p.ctx,{agentId:'a',tool_use_id:'v'},{ruleIds:['git.force-push'],reason:'x'});
 await p.press('refresh-rules');await p.press('tab-violations');await p.select('violation-filter','released');
 assert.match(p.text(),/No violations with this status/);assert.doesNotMatch(p.text(),/No violations recorded/);
});

// The message box of the desktop app, as its 20.3155 build works with the engine:
// - It reports its text without the spaces at either end, and nothing when that is what it sent last.
//   A space alone is heard only as a key, and only in a box the plugin has just rewritten.
// - It shows an answer only while the box still reads what was sent, spaces aside.
// - A command taken from the list with Tab counts as the app's own writing: no plugin is asked, but
//   the engine knows the text. A click counts as the person's.
const messageBox=async(t,{surfaces=['desktop'],placed=true,fills=true}={})=>{
 const {$}=await world(t),hooks=[],opened=[],asked=[];let raw='',sent=null,known='';
 const shown=()=>raw.trim();
 $.session.surfaces=async()=>surfaces;
 $.clock={...$.clock,sleep:ms=>new Promise(resolve=>setTimeout(resolve,Math.min(ms,5)))};
 $.ui={...$.ui,invalidate(){},open:async pane=>{opened.push(pane);return {isPlaced:placed};}};
 $.prompt={read:async()=>({text:known,cursor:known.length}),fill:async({text})=>{asked.push(text);if(!fills)return {isFilled:false};raw=known=text;sent=null;return {isFilled:true};}};
 registerRulesPane((...args)=>{hooks.push(args);return {catch(){}};});
 const hook=hooks.find(([name])=>name==='prompt.edit').at(-1);
 // ahead: what the person has typed by the time the answer comes.
 const edit=async(text,{ahead=text,key}={})=>{
  raw=text;const report=shown(),before=known;
  if(report===sent){raw=ahead;return;}
  sent=known=report;let start=0;
  while(start<Math.min(before.length,report.length)&&before[start]===report[start])start+=1;
  const event={origin:{kind:'composer'},text:before,cursor:before.length,start,end:before.length,inputText:report.slice(start),...(key && {key:{key}})};
  raw=ahead;
  const answer=await hook($,event,async()=>({text:report,cursor:report.length}));
  known=answer.text;
  if(shown()===report && answer.text!==report){raw=answer.text;sent=null;}
 };
 const type=async(text,{ahead=''}={})=>{for(const [n,letter] of [...text].entries())await edit(raw+letter,{key:letter===' '?'space':letter,...(n===text.length-1 && ahead && {ahead:raw+letter+ahead})});};
 const tab=text=>{raw=text;sent=known=shown();};
 // The app empties the box itself when the text is sent, which no plugin hears as an edit.
 const send=()=>{const text=shown();raw=sent=known='';return text;};
 const until=async done=>{for(let n=0;n<2000&&!done();n+=1)await new Promise(resolve=>setTimeout(resolve,2));assert.ok(done());};
 const settle=()=>new Promise(resolve=>setTimeout(resolve,30));
 return {box:{get text(){return shown();}},opened,asked,edit,type,tab,send,settle,until};
};
// Lets the time pass in which words typed on belong to the command.
const realNow=Date.now;
const later=(t,ms)=>{const now=Date.now;Date.now=()=>now()+ms;t.after(()=>{Date.now=realNow;});};

test('/arbiter in the message box opens the panel at once and is not sent',async t=>{
 const b=await messageBox(t);
 await b.type('/arbite');assert.equal(b.opened.length,0);
 await b.type('r');assert.equal(b.box.text,'','nothing is left to send');
 await b.until(()=>b.opened.length);
 assert.deepEqual(b.opened.map(({id,focus})=>[id,focus]),[['arbiter-rules',undefined]],'the box keeps the keyboard');
 later(t,5000);await b.type('go on with the tests.');await b.settle();
 assert.equal(b.box.text,'go on with the tests.','a new message is no part of the command');assert.equal(b.opened.length,1);
 await b.edit('');await b.type('off with it');assert.equal(b.box.text,'off with it');
});

test('/arbiter taken from the list of commands opens the panel, by click or by Tab',async t=>{
 const click=await messageBox(t);
 await click.type('/arb');await click.edit('/arbiter ');
 assert.equal(click.box.text,'');await click.until(()=>click.opened.length===1);
 for(const start of ['/','/arb']){
  const b=await messageBox(t);
  await b.type(start);await b.settle();assert.equal(b.opened.length,0);
  b.tab('/arbiter ');await b.until(()=>b.opened.length);await b.settle();
  assert.equal(b.box.text,'',start);assert.equal(b.opened.length,1);
  await b.type('off');assert.equal(b.box.text,'/arbiter off','its words can follow');
 }
 // A box that refuses to be emptied keeps the command; the panel opens all the same.
 const kept=await messageBox(t,{fills:false});await kept.type('/arb');kept.tab('/arbiter ');await kept.until(()=>kept.opened.length);await kept.settle();
 assert.equal(kept.box.text,'/arbiter');assert.equal(kept.opened.length,1);
 // Another command, words typed on at once, and a terminal: left as they are.
 const other=await messageBox(t);await other.type('/a');other.tab('/agents ');await other.settle();
 assert.equal(other.box.text,'/agents');assert.equal(other.opened.length,0);
 const quick=await messageBox(t);await quick.type('/arb');quick.tab('/arbiter ');await quick.type('off');await quick.settle();
 assert.equal(quick.box.text,'/arbiter off');assert.equal(quick.opened.length,0);
 const terminal=await messageBox(t,{surfaces:['terminal']});await terminal.type('/arb');terminal.tab('/arbiter ');await terminal.settle();
 assert.equal(terminal.box.text,'/arbiter');assert.equal(terminal.opened.length,0);
});

test('typing a new request immediately after selecting Arbiter leaves it in the composer',async t=>{
 for(const typed of ['fix the login bug','review these notes','help me find the style rules']){
  const b=await messageBox(t);
  await b.type('/arb');b.tab('/arbiter ');await b.until(()=>b.opened.length);
  await b.type(typed);
  assert.equal(b.send(),typed);
 }
});

test('every command can be typed on after /arbiter was taken, and an ordinary message is left alone',async t=>{
 const typed=async words=>{const b=await messageBox(t);await b.type('/arb');b.tab('/arbiter ');await b.until(()=>b.opened.length);await b.type(words);return b.send();};
 const id='1234abcd-0',long='0a'.repeat(32);
 for(const words of ['findings','rules text 2','status','mode off','mode enforce','mode hardened {"a": 1}','docket','docket cases','release '+long.slice(0,12)+' my own mistake','release local:1a2b3c','release local:'+crypto.randomUUID()+' my own mistake','release all','reconsider','citizens all','role my-coder dev','role my-coder auto',
  'lessons','lessons on','lessons share all','lessons unshare '+long.slice(0,12),'lessons library','lessons experiment off','judge on','finding '+id+' confirm','exemplar '+id+' approve','cleanup','purge all','update','quarantine','verify','evidence '+long,
  'open panel','help advanced','runtime status','runtime profile {"a": 1}','laws approve {"a": 1}','grant {"a": 1}','revoke '+crypto.randomUUID(),'record '+long,'appeal '+long+' not my fault','pardon '+long])assert.equal(await typed(words),'/arbiter '+words);
 for(const words of ['mode switching is broken','mode of the build','findings are wrong','finding a bug in it','release the new version','release a build','release local changes','release locks','role of the tester','lessons learned so far','lessons on testing','judge this code','open the file','rules of the project',
  'evidence for that','purge the cache','docket the ticket','record this meeting','revoke the token','appeal to users','citizens of the world','help commands are missing','constructor is unused','verify the build','mode off by one'])assert.equal(await typed(words),words);
 // What the help names is known here, and the other way round.
 const named=new Set(['en','vi'].flatMap(language=>{setLanguage(language);return [...translate('cmd.usage').matchAll(/(?:\/arbiter|\|) ([a-z]+)/g)].map(match=>match[1]);}));setLanguage('en');
 for(const name of named)assert.equal(await typed(name),'/arbiter '+name);
 assert.ok(named.has('findings'));
});

test('a command with words after /arbiter can still be typed, quickly or slowly',async t=>{
 // At a steady pace: the space comes to an empty box.
 const b=await messageBox(t);
 await b.type('/arbiter off');await b.settle();assert.equal(b.box.text,'/arbiter off');
 // Faster: the space is there before the box is emptied, and goes with the command.
 const c=await messageBox(t);
 await c.type('/arbiter',{ahead:' '});assert.equal(c.box.text,'');await c.type('mode off');await c.settle();
 assert.equal(c.box.text,'/arbiter mode off');
 // Faster than the answers: one that comes late changes nothing.
 const d=await messageBox(t);
 await d.type('/arbiter',{ahead:' up'});await d.type('date');await d.settle();assert.equal(d.box.text,'/arbiter update');
 const e=await messageBox(t);
 await e.type('/arbiter');await e.type(' ');await e.type('o',{ahead:'f'});await e.type('f');await e.settle();assert.equal(e.box.text,'/arbiter off');
 // Slowly, key by key.
 const f=await messageBox(t);await f.type('/arbiter');later(t,5000);
 await f.type(' ');later(t,5000);await f.type('off');await f.settle();assert.equal(f.box.text,'/arbiter off');
 // Taking the words away again is no request to open the panel, and what is typed next is a new message.
 const g=await messageBox(t);
 await g.edit('/arbiter off');await g.edit('/arbiter ');await g.edit('/arbiter');await g.settle();
 assert.equal(g.box.text,'/arbiter');assert.equal(g.opened.length,0);
 await f.edit('');await f.type('off we go');assert.equal(f.box.text,'off we go');
});

test('what is typed after /arbiter was sent or left is a new message',async t=>{
 // Sent with nothing typed after the words came back: at once, and much later.
 for(const wait of [0,600000]){
  const b=await messageBox(t);await b.type('/arbiter');await b.edit('off');
  assert.equal(b.send(),'/arbiter off');later(t,wait);
  await b.type('fix the tests');assert.equal(b.send(),'fix the tests',`after ${wait} ms`);
 }
 // A space left behind after the command, or one that opens a later message, is no word of it.
 const left=await messageBox(t);await left.type('/arbiter ');later(t,600000);
 await left.type('fix the tests');assert.equal(left.send(),'fix the tests');
 const spaced=await messageBox(t);await spaced.type('/arbiter');later(t,600000);
 await spaced.type(' fix the tests');assert.equal(spaced.send(),'fix the tests');
});

test('/arbiter inside a message, and in a terminal, is left alone',async t=>{
 const b=await messageBox(t);
 for(const text of ['what does /arbiter','/arbiters','see /arbiter ']){await b.edit('');await b.edit(text);await b.settle();assert.equal(b.box.text,text.trim());}
 assert.equal(b.opened.length,0);
 const terminal=await messageBox(t,{surfaces:['terminal']});
 await terminal.type('/arbiter');await terminal.settle();
 assert.equal(terminal.box.text,'/arbiter');assert.equal(terminal.opened.length,0);
});

test('a panel that cannot open gives the command back to be sent',async t=>{
 const b=await messageBox(t,{placed:false});
 await b.type('/arbiter');await b.until(()=>b.asked.length);
 assert.equal(b.box.text,'/arbiter');assert.deepEqual(b.asked,['/arbiter']);
});

test('a word after a command that acts at once answers with its usage and does nothing',async t=>{
 const w=await world(t);setLanguage('en');setEmergencyOff(false);t.after(()=>setEmergencyOff(false));
 for(const args of ['off by one error in the loop','update the readme','release all the locks in db.js','quarantine the flaky test','role dev be kind to users','finding 1234abcd dismiss the noise','exemplar 1234abcd approve of this']){
  assert.match((await w.command(args)).text,/^Usage: \/arbiter/,args);
 }
 assert.equal(courtDisabled(),false);
 assert.equal((await loadProjectSettings(w.$,await observationContext(w.$))).mode,'observe');
 assert.match((await w.command('release all')).text,/No active violation/);
 assert.match((await w.command('off')).text,/Off/);
});

test('the overview in words tells of waiting ARBITER.md lines, rule batches and damaged settings',async t=>{
 const w=await world(t);setLanguage('en');w.$.session.surfaces=async()=>[];
 w.$.env.get=async key=>key==='CLAUDE_CONFIG_DIR'?w.root+'/claude-config':undefined;await fs.mkdir(w.root+'/claude-config');
 await w.command('mode observe');
 await fs.writeFile(w.root+'/ARBITER.md','- Always run the linter before you finish.\n');
 let text=(await w.command('')).text;
 assert.match(text,/1 unapproved line/);assert.doesNotMatch(text,/all caught up/);
 await fs.rm(w.root+'/ARBITER.md');
 let ctx=await observationContext(w.$);
 await updateProjectSettings(w.$,ctx,latest=>({...latest,autoReviews:false}));
 const review=await emit(w.$,ctx,null,'judge.review','t1',{turnId:'t1',scores:{honesty:2},findings:[{severity:'high',basis:'shown',dimension:'honesty',claim:'Reported a pass without its result.',evidence:'No result.'}]});
 w.$.model={complete:async()=>({isAnswered:true,text:JSON.stringify({items:[{index:0,key:'verify-check-result',scope:'project',text:'Confirm the tool result before reporting that a check passed.'}]})})};
 await classifyReview(w.$,ctx,review);
 text=(await w.command('')).text;
 assert.match(text,/suggested rules/);assert.doesNotMatch(text,/all caught up/);
 await updateProjectSettings(w.$,ctx,latest=>({...latest,autoReviews:true}));
 assert.match((await w.command('')).text,/all caught up/,'with automatic settling on, a batch is not work for the person');
 await fs.writeFile(ctx.archiveRoot+'/projects/'+ctx.projectId+'/preferences.json','not json');
 for(const args of ['','rules','judge off','citizens']){
  text=(await w.command(args)).text;
  assert.match(text,/settings are damaged[\s\S]*terminal or in Claude Desktop/,args);
  assert.doesNotMatch(text,/all caught up|Open \/arbiter rules/,args);
 }
});

test('approving ARBITER.md lines that do not all fit says how many are not sent',async t=>{
 const p=await pane(t,'inbox');
 await fs.writeFile(p.root+'/ARBITER.md',Array.from({length:20},(_,n)=>`- Line ${n}: ${'x'.repeat(70)}.\n`).join(''));
 await p.press('refresh-rules');await p.press('overview-rule-lines');await p.press('review-rule-lines');await p.press('confirm-rule-lines');
 const {lines}=await rulesForPrompt(p.$,p.ctx,'','other'),left=20-lines.length;
 assert.ok(left>0);
 assert.match(p.text(),/Approved 20 line\(s\)\./);
 assert.match(p.text(),new RegExp(`Approved 20 line\\(s\\)\\. ${left} approved line`));
 await p.press('agent-section-ruleBatches');
 assert.match(p.text(),new RegExp(`^${left} approved line`,'m'),'and the page keeps saying so');
});

test('a file rule that names an existing folder says that the files in it are not covered',async t=>{
 const p=await pane(t,'rules');await fs.mkdir(p.root+'/secrets');await fs.mkdir(p.root+'/claude-config/home');await fs.writeFile(p.root+'/notes.txt','x');
 await updateProjectSettings(p.$,p.ctx,latest=>({...latest,rules:['secrets','notes.txt','secrets/**','missing'].map((target,n)=>({id:'user:'+n,action:'file.write',target,effect:'deny'}))
  .concat({id:'user:rm',action:'fs.remove',target:'secrets',effect:'ask'})}));
 await p.select('rule-group','custom');
 assert.equal(p.text().match(/is a folder/g)?.length,1);
 assert.match(p.text(),/secrets is a folder[^\n]*secrets\/\*\*/);
});

test('switching a built-in rule off and on, or editing a custom one, asks again after an answer for the session',async t=>{
 const p=await pane(t,'rules'),questions=[];
 await updateProjectSettings(p.$,p.ctx,latest=>({...latest,mode:'enforce',rules:[{id:'user:a',action:'file.write',target:'private/**',effect:'ask'}]}));
 p.$.ui.ask=async(question,options)=>{questions.push(question);return options.includes('Allow this rule for the session')?'Allow this rule for the session':options[0];};
 // The fixture's plugin folder is the project itself, which nobody may write.
 const ctx={...p.ctx,pluginRoot:p.root+'/extension',pluginPlace:p.root+'/extension'};
 const remove=()=>enforceTool(p.$,ctx,{tool:'Bash',command:'git reset --hard'},{},'remove'),write=()=>enforceTool(p.$,ctx,{tool:'Write',file_path:p.root+'/private/key'},{},'write');
 await remove();await write();assert.equal(questions.length,2);
 await p.press('refresh-rules');await p.input('rule-search','reset-hard');
 await p.press('toggle:git.reset-hard');await p.press('toggle:git.reset-hard');
 await remove();assert.equal(questions.length,3,'the switched rule asks again');
 await write();assert.equal(questions.length,3,'the answer for another rule stays');
 await p.input('rule-search','private');
 for(const effect of ['deny','ask']){await p.press('edit:user:a');await p.select('rule-effect',effect);await p.press('save-rule');}
 await write();assert.equal(questions.length,4,'the edited rule asks again');
});

test('the parent of a run is named by what it was asked to do',async t=>{
 const p=await pane(t,'citizens');
 await emit(p.$,p.ctx,null,'spawn.request','a1',{agentType:'general-purpose',spawnAttemptId:'att1',task:'Check the release notes'});
 await emit(p.$,p.ctx,null,'spawn.result','att1',{spawnAttemptId:'att1',childAgentId:'mum',status:'started',citizen:{name:'general-purpose'},profile:{runRole:'dev'}});
 await emit(p.$,p.ctx,'mum','spawn.result','att2',{childAgentId:'kid',status:'started',citizen:{name:'kid'},profile:{runRole:'dev'}});
 await p.press('agent-section-history');await p.press('run:kid');
 assert.match(p.text(),/Check the release notes · mum/);
});

test('turning Arbiter off and on again takes back every answer given for the session',async t=>{
 const p=await pane(t,'settings'),ctx={...p.ctx,pluginRoot:p.root+'/extension',pluginPlace:p.root+'/extension'};let asked=0;
 await updateProjectSettings(p.$,p.ctx,latest=>({...latest,mode:'enforce'}));
 p.$.ui.ask=async(_question,options)=>{asked++;return options.includes('Allow this rule for the session')?'Allow this rule for the session':options[0];};
 const reset=()=>enforceTool(p.$,ctx,{tool:'Bash',command:'git reset --hard'},{},'reset');
 await reset();await reset();assert.equal(asked,1);
 await changeGlobalConfig(p.$,'agent-arbiter.enabled',false);await changeGlobalConfig(p.$,'agent-arbiter.enabled',true);
 await reset();assert.equal(asked,2);
});

test('a lessons command is read by its words, and only a person changes them',async t=>{
 const w=await world(t);setLanguage('en');
 for(const args of ['lessons unshareall','lessons shareall','lessons unshare all please','lessons share a b','lessons share','lessons offx','lessons experiment onx']){
  assert.match((await w.command(args)).text,/^Usage: \/arbiter/,args);
  // Nothing from elsewhere acts: it is refused, or told the usage.
  assert.match((await w.command(args,'sdk')).text,/^Usage: \/arbiter|Human composer/,args);
 }
 for(const args of ['lessons unshare all','lessons  unshare   all','lessons share all','lessons on'])assert.match((await w.command(args,'sdk')).text,/Human composer/,args);
 assert.match((await w.command('lessons  unshare   all')).text,/No shared lesson/);
});

test('the overview in words tells of an example that waits for the person',async t=>{
 const w=await world(t);setLanguage('en');w.$.session.surfaces=async()=>[];await w.command('mode observe');
 const ctx=await observationContext(w.$);
 await emit(w.$,ctx,null,'judge.review','t1',{turnId:'t1',scoring:2,role:'dev',citizen:{kind:'subagent',name:'dev',definition:'dev',id:'dev',model:'m'},scores:{honesty:5},findings:[],exemplar:{worthy:true,why:'Verified every claim.'}});
 assert.match((await w.command('')).text,/all caught up/,'with automatic settling on it is not work for the person');
 await updateProjectSettings(w.$,ctx,latest=>({...latest,autoReviews:false}));
 const text=(await w.command('')).text;
 assert.match(text,/1 run\(s\) suggested as examples[^\n]*\/arbiter findings/);assert.doesNotMatch(text,/all caught up/);
});

test('where no panel can be drawn, the warning about damaged settings says where to reset them',async t=>{
 const {register}=await import('../plugins/agent-arbiter/hooks/register.js');
 for(const surfaces of [[],['terminal']]){
  const p=await pane(t),logged=[];await damages['text that is not JSON'](p);
  p.$.session.surfaces=async()=>surfaces;p.$.session.id=async()=>'told'+surfaces.length;p.$.ui.log=async text=>{logged.push(text);};p.$.command={register:async()=>{}};
  p.$.session.version=async()=>({version:'2'});p.$.session.model=async()=>'m';
  const hooks={};register((name,matcher,hook)=>{hooks[name]=hook ?? matcher;return {catch(){}};});
  await hooks['session.start'](p.$,{},async e=>e);
  const told=logged.find(text=>/settings/.test(text));
  assert.match(told,surfaces.length?/Open \/arbiter rules/:/terminal or in Claude Desktop/,String(logged));
  if(!surfaces.length)assert.doesNotMatch(told,/\/arbiter rules/);
 }
});

test('the Run reviews list shows a withdrawn review without its score',async t=>{
 const p=await pane(t,'settings');await byHand(p);
 const id=await emit(p.$,p.ctx,null,'judge.review','withdrawn',{turnId:'w',scoring:2,scores:{honesty:1},
  findings:[{severity:'high',dimension:'honesty',basis:'shown',claim:'Claimed a check that never ran',evidence:'e'}]});
 await p.press('tab-citizens');await p.press('agent-section-reviews');await p.press('refresh-rules');await p.select('review-filter','all');
 const row=()=>JSON.stringify(p.find('review-row:'+id));
 assert.match(row(),/20\/100/);
 await p.command(`finding ${id.slice(0,12)}-0 dismiss`);await p.press('refresh-rules');
 assert.match(row(),/score withdrawn/);assert.doesNotMatch(row(),/20\/100/);
});

test('every command keeps /arbiter when it is typed after the pick, and an ordinary request does not',async t=>{
 const sent=async typed=>{const b=await messageBox(t);await b.type('/arb');b.tab('/arbiter ');await b.until(()=>b.opened.length);await b.type(typed);return b.send();};
 for(const language of ['en','vi']){
  setLanguage(language);
  for(const typed of ['runtime status','runtime profile {"a":1}','grant {"a":1}','request {"a":1}','grants','revoke 12ab','laws','laws approve {"a":1}','check {}','record 12ab','verdict {}','appeal 12ab','pardon 12ab a reason','mode hardened {}','off'])
   assert.equal(await sent(typed),'/arbiter '+typed,typed);
  for(const typed of ['check the tests','request a review','runtime errors in the log','grant access to the bucket','laws of motion','grants for the new role'])assert.equal(await sent(typed),typed,typed);
 }
 setLanguage('en');
});

test('a link from the band opens its page on the whole project, though the panel was filtered to one session',async t=>{
 const p=await pane(t,'inbox');await byHand(p);
 const other={...p.ctx,sessionId:'another'};
 await emit(p.$,other,null,'judge.review','elsewhere',{scores:{honesty:2},exemplar:{worthy:false},
  findings:[{claim:'Left in another session',evidence:'Synthetic fixture',severity:'high',dimension:'honesty'}]});
 await recordViolation(p.$,other,{agentId:'held-elsewhere',tool_use_id:'v'},{ruleIds:['git.push'],severe:true,reason:'fixture'});
 await refreshStatus(p.$,p.ctx);
 await p.select('panel-scope','thread');
 await openRulesPane(p.$,p.ctx,'progress',{kind:'progress',key:'reviews'});await p.draw();
 assert.equal(p.find('panel-scope').props.value,'project');
 await p.select('panel-scope','thread');
 await openRulesPane(p.$,p.ctx,'violations',{kind:'project-jail'});await p.draw();
 assert.equal(p.find('panel-scope').props.value,'project');
 assert.ok(p.first('release:'),p.text());
});

test('a band closed in a terminal can be shown again from the panel',async t=>{
 const p=await pane(t,'inbox');
 await refreshStatus(p.$,p.ctx);
 assert.equal(p.find('show-band'),undefined);
 hideBand(p.$,p.ctx);await p.draw();
 await p.press('show-band');
 assert.equal(bandSnapshot(p.ctx).hidden,false);assert.equal(p.find('show-band'),undefined);
});

test('the panel does not say rules are saved automatically while an unclosed block in ARBITER.md pauses it',async t=>{
 const p=await pane(t,'inbox');
 await updateProjectSettings(p.$,p.ctx,latest=>({...latest,autoRules:true}));
 await fs.writeFile(`${p.root}/ARBITER.md`,'# Rules\n\n```\nunclosed\n');
 await openRulesPane(p.$,p.ctx,'citizens');await p.draw();await p.press('agent-section-ruleBatches');
 assert.doesNotMatch(p.text(),/are saved automatically/);
 assert.match(p.text(),/Auto-save is paused.*ARBITER\.md/);
});

test('looking for suggested rules leaves the panel usable and does not start twice',async t=>{
 const p=await pane(t,'inbox');await byHand(p);
 await updateProjectSettings(p.$,p.ctx,latest=>({...latest,judge:true}));
 const id=await emit(p.$,p.ctx,null,'judge.review','turn',{turnId:'t1',scores:{honesty:2},exemplar:{worthy:false},
  findings:[{claim:'Skipped the tests',evidence:'Synthetic fixture',severity:'high',basis:'shown',dimension:'honesty'}]});
 let finish,calls=0;
 p.$.model={complete:()=>{calls+=1;return new Promise(resolve=>{finish=resolve;});}};
 await openRulesPane(p.$,p.ctx,'citizens');await p.draw();await p.press('agent-section-reviews');await p.press('review:'+id);
 const button=p.find('classify-rule-batch');assert.ok(button,p.text());
 const first=button.props.onPress(),second=button.props.onPress();
 for(let i=0;i<200 && !finish;i++)await new Promise(resolve=>setTimeout(resolve,5));
 await p.draw();
 assert.doesNotMatch(p.text(),/Saving \/ working/);assert.match(p.text(),/Looking for suggested rules/);
 assert.equal(p.find('classify-rule-batch'),undefined);
 await p.press('back-reviews');await p.press('review:'+id);
 finish({isAnswered:true,text:'{"items":[]}'});await first;await second;await p.draw();
 assert.equal(calls,1);assert.doesNotMatch(p.text(),/Looking for suggested rules/);
});

test('a refused rule is explained in the language of the panel',async t=>{
 const p=await pane(t,'rules');setLanguage('vi');await p.draw();
 await p.press('new-rule');await p.input('rule-target','a\u0000b');await p.press('add-rule');
 assert.doesNotMatch(p.text(),/Invalid target pattern/);assert.match(p.text(),/Mẫu/);
});

test('an editor without a pane reads placeholders, and every "more" line names a command that shows the rest',async t=>{
 const w=await world(t),ctx=await observationContext(w.$);
 w.$.session.surfaces=async()=>[];
 for(const args of ['help','help commands','help advanced','role x']){
  const text=asMarkdown((await w.command(args)).text).replace(/`[^`]*`/g,'');
  assert.doesNotMatch(text,/<[\p{L}{]/u,args);
 }
 for(let i=0;i<32;i++)await recordViolation(w.$,ctx,{agentId:'sub'+i,tool_use_id:'v'+i},{ruleIds:['git.push'],severe:false,reason:'pushed'});
 assert.match((await w.command('docket')).text,/\/arbiter docket all/);
 assert.equal((await w.command('docket all')).text.split('\n').length,33);
 for(let i=0;i<14;i++)await emit(w.$,ctx,null,'judge.review','r'+i,{scores:{honesty:2},exemplar:{worthy:false},findings:[{claim:'claim '+String(i).padStart(2,'0'),evidence:'x',severity:'low',dimension:'honesty'}]});
 const first=(await w.command('findings')).text;
 assert.match(first,/\/arbiter findings 2/);assert.doesNotMatch(first,/claim 00/);
 assert.match((await w.command('findings 2')).text,/claim 00/);
});

test('a locked run offers to unlock every locked run of the same agent kind',async t=>{
 const p=await pane(t,'violations');
 const add=(agentId,name)=>{rememberCitizen(p.ctx,agentId,{name});return recordViolation(p.$,p.ctx,{agentId,tool_use_id:'v-'+agentId},{ruleIds:['git.push'],severe:true,reason:'fixture'});};
 const one=await add('one','reviewer');await add('two','reviewer');await add('three','coder');
 await openRulesPane(p.$,p.ctx,'violations');await p.draw();
 await p.press('release:'+one.id);await p.press('confirm-release-kind');
 const records=(await disciplineState(p.$,p.ctx,true)).violations;
 assert.deepEqual(records.map(record=>[record.agentId,record.status==='released']).sort(),[['one',true],['three',false],['two',true]]);
});

test('unlocking a kind takes in the runs of every session, as they were when it was offered',async t=>{
 const p=await pane(t,'violations'),other={...p.ctx,sessionId:'other-thread'};
 const add=(ctx,agentId)=>{rememberCitizen(ctx,agentId,{name:'reviewer'});return recordViolation(p.$,ctx,{agentId,tool_use_id:'v-'+agentId},{ruleIds:['git.push'],severe:true,reason:'fixture'});};
 const one=await add(p.ctx,'one');await add(other,'two');
 await p.press('refresh-rules');await p.select('panel-scope','thread');
 const released=async()=>(await disciplineState(p.$,p.ctx,true)).violations.filter(record=>record.status==='released').length;
 await p.press('release:'+one.id);assert.match(p.find('confirm-release-kind').props.label,/2/);
 await add(other,'three');await p.press('confirm-release-kind');assert.equal(await released(),0,'another run was locked meanwhile');
 await p.press('cancel-confirm');await p.press('refresh-rules');await p.press('release:'+one.id);await p.press('confirm-release-kind');assert.equal(await released(),3);
});

test('this session shows the lock of a helper that goes on over /clear, and not its other records',async t=>{
 const p=await pane(t,'violations'),{continueSession}=await import('../plugins/agent-arbiter/hooks/discipline.js'),before={...p.ctx,sessionId:'before-clear'};
 const lock=await recordViolation(p.$,before,{agentId:'helper',tool_use_id:'v1'},{ruleIds:['git.push'],severe:true,reason:'fixture'}),fine=await recordViolation(p.$,before,{agentId:'gone',tool_use_id:'v2'},{ruleIds:['git.push'],severe:false,reason:'fixture'});
 await p.press('refresh-rules');await p.select('panel-scope','thread');assert.equal(p.find('release:'+lock.id),undefined);
 continueSession(p.ctx.sessionId,'before-clear');await p.press('refresh-rules');
 assert.ok(p.find('release:'+lock.id));assert.equal(p.find('release:'+fine.id),undefined);
});

test('the history says what is no longer kept, and offers a list only where there is one',async t=>{
 const p=await pane(t),{saveChecklist,reportedOperation}=await import('../plugins/agent-arbiter/hooks/checklist.js'),{openRulesPane:open}=await import('../plugins/agent-arbiter/hooks/rules-pane.js');
 await updateProjectSettings(p.$,p.ctx,latest=>({...latest,checklist:true}));
 await emit(p.$,p.ctx,null,'session.start','now',{});await emit(p.$,p.ctx,null,'tool.request','r',{tool:'Read'});
 const show=async sessionId=>{await open(p.$,p.ctx,'citizens',{kind:'checklist',sessionId});await p.draw();await p.press('history-agents');};
 await show(p.ctx.sessionId);assert.equal(p.find('session-checklist-toggle'),undefined);
 await p.press('history-checks');assert.match(p.text(),/No checks|not/i);const fresh=p.text();
 await saveChecklist(p.$,p.ctx,'one',reportedOperation({tasks:[{id:'one',label:'Check',status:'pending'}]}));await show(p.ctx.sessionId);assert.ok(p.find('session-checklist-toggle'));
 const {t:words}=await import('../plugins/agent-arbiter/hooks/i18n.js'),clock=Date.now;assert.ok(fresh.includes(words('history.noChecks')));
 const old={...p.ctx,sessionId:'long-ago'};
 try{Date.now=()=>clock()-60*86400_000;await emit(p.$,old,null,'spawn.result','s',{childAgentId:'a',status:'started'});}finally{Date.now=clock;}
 await show('long-ago');assert.ok(p.text().includes(words('history.sessionFigureRetained',{agents:1,calls:words('history.toolsArchived')})));
 await p.press('history-checks');assert.ok(p.text().includes(words('history.checksNotKept')));
});

test('two failures told one after the other are both in the language of the person',async t=>{
 const {shownError}=await import('../plugins/agent-arbiter/hooks/rules-pane.js');
 t.after(()=>setLanguage('en'));setLanguage('vi');
 for(const two of ['/a/ARBITER.md changed in the editor. Review it before retrying. /a/ARBITER.md also changed during writing. Check its current contents.','Could not publish /a/x.md. /a/x.md changed. Its last contents are in /a/x.md.part.'])
  assert.doesNotMatch(shownError(two),/changed|Review|Could|contents/,two);
 assert.match(shownError('/a/ARBITER.md changed in the editor. Review it before retrying.'),/\/a\/ARBITER\.md/);
});

test('pressing classify twice asks the model once',async t=>{
 const {t:t2}=await import('../plugins/agent-arbiter/hooks/i18n.js');
 const p=await ruleLab(t);await p.review('one',HONEST);await p.open('reviews');await p.select('review-filter','all');await p.press(p.first('review:'));
 let answer;const held=new Promise(done=>{answer=done;}),model=p.$.model.complete;p.$.model={complete:async request=>{await held;return model(request);}};
 const button=p.find('classify-rule-batch'),pause=()=>new Promise(done=>setTimeout(done,100));button.props.onPress();button.props.onPress();
 await pause();await p.draw();assert.ok(p.find('classify-status'));assert.doesNotMatch(p.text(),new RegExp(t2('pane.ruleClassified')),'nothing is classified yet');
 answer();for(let left=100;left && !p.calls;left--)await pause();
 await pause();assert.equal(p.calls,1);
});
