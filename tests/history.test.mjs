import test from 'node:test';
import assert from 'node:assert/strict';
import * as history from '../plugins/agent-arbiter/hooks/history.js';
import {world} from './fixtures.mjs';
import {observationContext} from '../plugins/agent-arbiter/hooks/context.js';
import {emit,readProject} from '../plugins/agent-arbiter/hooks/events.js';
import {toolUseRows} from '../plugins/agent-arbiter/hooks/history-view.js';
import {timelineGutterText} from '../plugins/agent-arbiter/hooks/visuals.js';
const {sessionTimeline,recentSessions,durationText}=history;

let seq=0;
const event=(kind,agentId,at,data={},sessionId='s1')=>({id:(++seq).toString(16).padStart(64,'0'),projectId:'p',sessionId,agentId,kind,occurredAt:at,data});
const spawn=(child,name,at,end,extra={})=>[
  event('spawn.request',null,at,{agentType:name,spawnAttemptId:'a-'+child}),
  event('spawn.result',null,at+10,{spawnAttemptId:'a-'+child,childAgentId:child,status:'started',citizen:{name,resolvedModel:'claude-sonnet-5-5'},profile:{runRole:'dev',difficulty:'easy'}}),
  event('tool.request',child,at+20,{tool:'Edit',toolCallId:'t-'+child,file:{path:'src/'+child+'.js',scope:'project'}}),
  event('tool.request',child,at+30,{tool:'Bash',toolCallId:'u-'+child}),
  ...(end?[event('turn.complete',child,end,{durationMs:end-at,isAborted:false,reason:'answer',model:'claude-sonnet-5-5',...extra})]:[]),
];

test('session history accounts for the main thread and each agent’s own activity',()=>{
  const now=3_000_000;
  const events=[event('session.start',null,0,{model:'claude-opus-5-5'}),event('tool.request',null,5,{tool:'Read',toolCallId:'m1'}),
    ...spawn('c1','coder',100,400),...spawn('c2','tester',200,300),...spawn('c3','scout',500,null),
    event('turn.complete',null,600,{model:'claude-opus-5-5'}),event('tool.request',null,10,{tool:'Read'},'other')];
  const line=sessionTimeline(events,'p','s1',{now:now,discipline:{violations:[{id:'v1',sessionId:'s1',agentId:'c2',sanction:'detain',status:'active',ruleIds:['fs.remove']}]},
    reviews:[{sessionId:'s1',agentId:'c1',id:'r1',quality:80,findings:[{ref:'r1-0',state:'open',severity:'high',claim:'x'}]}]});
  assert.deepEqual(line.periods,[{model:'claude-opus-5-5',turns:1,calls:1}]);
  assert.deepEqual(line.agents.map(run=>[run.name,run.parentAgentId,run.status,run.calls]),[['coder',null,'done',2],['tester',null,'done',2],['scout',null,'unfinished',2]]);
  const [coder,tester]=line.agents;
  assert.equal(coder.quality,80);assert.equal(coder.findings.length,1);assert.equal(coder.files,1);assert.deepEqual(coder.tools.map(({tool,count,open})=>[tool,count,open]),[['Bash',1,1],['Edit',1,1]]);
  assert.equal(tester.detained,true);
  assert.equal(sessionTimeline(events,'p','s1',{now:520}).agents[2].status,'running','a run with recent signs of life and no end is running');
  assert.equal(sessionTimeline(events,'p','none'),null);
  assert.deepEqual(recentSessions(events,'p').map(item=>[item.sessionId,item.agents]),[['s1',3],['other',0]]);
  assert.equal(durationText(125000),'2m 5s');
  assert.equal(timelineGutterText({lane:0,lanes:2,last:true}),'└─ ');
  assert.equal(timelineGutterText({lane:9,lanes:9}),'├─────── ','deep lanes share the last shown one');
});

test('the tree follows spawn parents through grandchildren, resumes and missing parents',()=>{
  const started=(child,parent,at)=>event('spawn.result',parent,at,{childAgentId:child,status:'started'});
  const events=[started('builder',null,100),started('reviewer','builder',120),started('tester','reviewer',150),
    event('turn.complete','reviewer',220,{reason:'answer'}),started('orphan','not-recorded',250),
    started('other',null,300),started('reviewer','other',350)];
  const line=sessionTimeline(events,'p','s1',{now:400});
  assert.equal(line.agents.filter(agent=>agent.agentId==='reviewer').length,1);
  assert.equal(line.agents.find(agent=>agent.agentId==='reviewer').status,'running');
  assert.deepEqual(history.agentTreeRows(line.agents).map(row=>[row.agent.agentId,row.ancestors.map(parent=>parent.agent.agentId),row.group]),[
    ['other',[],'main'],['builder',[],'main'],['reviewer',['builder'],'main'],['tester',['builder','reviewer'],'main'],['orphan',[],'missing'],
  ]);
});

test('the main agent starts a new tree each time it changes model',()=>{
  const call=(turnId,at)=>event('tool.request',null,at,{tool:'Agent',toolCallId:'m'+at,turnId});
  const ends=(turnId,at,model)=>event('turn.complete',null,at,{turnId,model,reason:'answer'});
  const start=(at,model)=>event('session.start',null,at,{model});
  const shape=(events,options)=>{
    const line=sessionTimeline(events,'p','s1',{now:9000,...options});
    return [line.periods.map(period=>[period.model,period.turns,period.calls]),
      history.agentTreeRows(line.agents,line.periods).map(row=>[row.period,row.agent?.agentId ?? null,row.ancestors.length])];
  };
  // The model is changed with a command, so no session starts again: the turn that follows names it.
  const events=[start(0,'claude-opus-5-5'),call('t1',10),...spawn('one','coder',20,60),ends('t1',100,'claude-opus-5-5'),
    call('t2',200),...spawn('two','tester',210,250),event('spawn.result','two',220,{childAgentId:'nested',status:'started'}),ends('t2',300,'claude-opus-5-6')];
  assert.deepEqual(shape(events),[[['claude-opus-5-5',1,1],['claude-opus-5-6',1,1]],[[1,'two',0],[1,'nested',1],[0,'one',0]]]);
  // Going back to the first model is another change. A tree with no agent still has its row.
  const back=[...events,call('t3',400),ends('t3',450,'claude-opus-5-5')];
  assert.deepEqual(shape(back),[[['claude-opus-5-5',1,1],['claude-opus-5-6',1,1],['claude-opus-5-5',1,1]],[[2,null,0],[1,'two',0],[1,'nested',1],[0,'one',0]]]);
  // The turn still open: the session knows its model, the ledger not yet.
  const open=[...events.slice(0,-1)];
  assert.deepEqual(shape(open,{currentModel:'claude-opus-5-6'})[0],[['claude-opus-5-5',1,1],['claude-opus-5-6',0,1]]);
  assert.deepEqual(shape(open)[0],[['claude-opus-5-5',1,2]],'an unknown model is no change');
  assert.deepEqual(shape(events,{currentModel:'claude-haiku-5-5'})[0].length,2,'a finished turn keeps the model it recorded');
  // No tree for a model that did nothing, for a reload, or for another spelling of the same model.
  assert.deepEqual(shape([start(0,'claude-opus-5-5'),start(5,'claude-haiku-4-5'),call('t1',10),start(12,'claude-haiku-4-5'),ends('t1',20,'claude-haiku-4-5-20251001'),
    call('t2',30),ends('t2',40,null)])[0],[['claude-haiku-4-5-20251001',2,2]]);
  // A turn cut off by a crash keeps the model known then.
  assert.deepEqual(shape([start(0,'claude-opus-5-5'),call('lost',10),...spawn('kept','coder',11,15),start(50,'claude-opus-5-6'),call('t2',60),ends('t2',70,'claude-opus-5-6')]),
    [[['claude-opus-5-5',0,1],['claude-opus-5-6',1,1]],[[1,null,0],[0,'kept',0]]]);
  assert.deepEqual(shape([start(0,'claude-opus-5-5')]),[[['claude-opus-5-5',0,0]],[]]);
});

test('an accusation adds findings without replacing the completed turn review or quality',()=>{
  const events=spawn('coder','coder',20,100,{turnId:'first'});
  const review={sessionId:'s1',agentId:'coder',id:'own',turnId:'first',quality:84,
    findings:[{ref:'own-0',state:'confirmed',severity:'medium',claim:'Own evidence'}]};
  const accusation={...review,id:'other',turnId:null,quality:null,plaintiff:'reviewer',
    findings:[{ref:'other-0',state:'open',severity:'high',claim:'Reported by reviewer'}]};
  const [agent]=sessionTimeline(events,'p','s1',{reviews:[review,accusation]}).agents;
  assert.equal(agent.quality,84);
  assert.equal(agent.reviewId,'own');
  assert.deepEqual(agent.findings.map(finding=>finding.ref),['own-0','other-0']);
});

test('cleanup preserves the earliest start of a session with retained agent history', async()=>{
  const {prunable}=await import('../plugins/agent-arbiter/hooks/retention.js');
  const initial=event('session.start',null,10);
  const reattach=event('session.start',null,20);
  const kept=event('spawn.result',null,30,{childAgentId:'fixture',status:'started'});
  const unrelated=event('session.start',null,10,{},'without-history');
  const events=[initial,reattach,kept,unrelated];
  const removed=new Set(prunable(events,40*86400_000).map(entry=>entry.id));
  assert.ok(removed.has(reattach.id) && removed.has(unrelated.id));
  assert.equal(recentSessions(events.filter(entry=>!removed.has(entry.id)),'p')[0].startedAt,10);
});

test('a run counts how the calls of each tool ended and what they were for',()=>{
  const call=(tool,id,status,extra={})=>[event('tool.request','c1',30,{tool,toolCallId:id,...extra}),...(status?[event('tool.result','c1',40,{tool,toolCallId:id,status,...extra})]:[])];
  const events=[...spawn('c1','coder',10,900).slice(0,2),...call('Bash','1','completed',{names:['git','node']}),...call('Bash','2','error',{names:['node']}),
    ...call('Bash','3','denied',{names:['rm']}),...call('Bash','4','exception',{command:'cd [arguments redacted]'}),...call('Bash','5',null,{command:'/usr/bin/grep [arguments redacted]'}),...call('Bash','7','completed',{command:'SECRET_DIR [arguments redacted]'}),
    ...call('Skill','6','completed',{names:['superpowers:test-driven-development']}),event('tool.request','c1',50,{tool:'Read',toolCallId:null}),event('tool.result','c1',51,{tool:'Read',toolCallId:null,status:'completed'}),
    // A call of another agent does not answer for this one.
    event('tool.result','c2',52,{tool:'Bash',toolCallId:'9',status:'completed'})];
  assert.deepEqual(sessionTimeline(events,'p','s1',{now:1000}).agents[0].tools,[
    {tool:'Bash',count:6,ok:2,failed:2,denied:1,stopped:0,background:0,open:1,unnamed:2,names:[{name:'node',count:2},{name:'git',count:1},{name:'grep',count:1},{name:'rm',count:1}]},
    {tool:'Read',count:1,ok:0,failed:0,denied:0,stopped:0,background:0,open:1,unnamed:0,names:[]},
    {tool:'Skill',count:1,ok:1,failed:0,denied:0,stopped:0,background:0,open:0,unnamed:0,names:[{name:'superpowers:test-driven-development',count:1}]},
  ]);
});

test('of a call only names are kept, never its arguments',()=>{
  const names=command=>history.calledNames({tool:'Bash',command});
  assert.deepEqual(names('cd /a && grep x f | head; git -C . commit -m "s3cret"'),['grep','head','git']);
  assert.deepEqual(names('TOKEN=s3cret curl -H "Authorization: s3cret" https://h'),['curl']);
  assert.deepEqual(names('S=/x; for f in s3cret b; do cat "$f"; done; if [ -f a ]; then ./bin/make s3cret; fi'),['cat','make']);
  assert.deepEqual(names('bash -c "npm test && rm x"'),['bash','npm','rm']);
  assert.deepEqual(names('$TOOL s3cret; "my s3cret" x="s3cret"; s3cret=1'),[]);
  assert.deepEqual(names("python3 - <<'E'\ns3cret\nE"),['python3']);
  assert.deepEqual(names('cd /a'),[]);
  assert.equal(names('ls;cat;sed;awk;git;node;npm;npx;curl;grep;head;tail;sort;uniq;wc').length,12);
  assert.deepEqual(history.calledNames({tool:'Skill',skill:'caveman:caveman',args:'s3cret'}),['caveman:caveman']);
  assert.deepEqual(history.calledNames({tool:'Agent',subagent_type:'reviewer',prompt:'s3cret'}),['reviewer']);
  assert.deepEqual(history.calledNames({tool:'Skill',skill:'not a name'}),[]);assert.deepEqual(history.calledNames({tool:'Bash'}),[]);
  // Whatever stands where a program could, only known ones are named: the rest can be an argument.
  for(const command of ['npx --token hunter2pass vercel deploy','yarn --otp hunter2pass publish','case "$P" in hunter2pass) echo ok;; esac','[[ "$P" =~ (hunter2pass|x) || hunter2pass ]]',
    'ls !(hunter2pass|b)','exec -a hunter2pass node x','env -P hunter2pass node','sudo -r hunter2pass ls','ls \\ \nhunter2pass','HUNTER2PASS=1 ls','./hunter2pass','/a/hunter2pass/run'])
    assert.doesNotMatch(names(command).join(),/hunter2pass/i,command);
  for(const name of ['/Users/me/client-x/SKILL.md','~/x','../x','a/../b','C:/x','client-x/SKILL.md'])for(const call of [{tool:'Skill',skill:name},{tool:'Agent',subagent_type:name}])assert.deepEqual(history.calledNames(call),[],name);
  assert.deepEqual(history.calledNames({tool:'Skill',skill:'apps/web:deploy'}),['apps/web:deploy']);
  // A very long command is not read to its end.
  const long='a)'+'f(){ mv a b '.repeat(20000),began=performance.now();names(long);assert.ok(performance.now()-began<500);
});

test('a call that left something running has no outcome until that is reported, whatever started it',async t=>{
  const {register}=await import('../plugins/agent-arbiter/hooks/register.js'),{$}=await world(t),ctx=await observationContext($),hooks=new Map();
  $.ui={...$.ui,invalidate(){}};register((...args)=>{hooks.set(args[0],args.at(-1));return {catch(){}};},{language:'en'});
  await emit($,ctx,null,'spawn.result','child',{childAgentId:'child',status:'started'});
  const started={bash:['Bash',{backgroundTaskId:'bash-1'}],agent:['Agent',{status:'async_launched',agentId:'agent-1',isAsync:true}],flow:['Workflow',{status:'async_launched',taskId:'flow-1',runId:'wf_1'}],
    plain:['Bash',{stdout:'',stderr:'',interrupted:false}]};
  const run=name=>hooks.get('tool.call')($,{tool:started[name][0],tool_use_id:'call-'+name,agentId:'child',command:'npm test'},async()=>({result:started[name][1]}));
  const told=(id,status,kind='task-notification')=>hooks.get('session.receive')($,{origin:{kind},text:`<task-notification>\n<task-id>${id}</task-id>\n<status>${status}</status>\n</task-notification>`},async e=>e);
  const show=async()=>Object.fromEntries(sessionTimeline((await readProject($,ctx)).events,ctx.projectId,ctx.sessionId).agents[0].tools.map(({tool,count,open,unnamed,names,...ends})=>
    [tool,Object.fromEntries(Object.entries(ends).filter(([,value])=>value))]));
  for(const name of ['bash','agent','flow','plain'])await run(name);
  assert.deepEqual(await show(),{Bash:{ok:1,background:1},Agent:{background:1},Workflow:{background:1}});
  await told('bash-1','completed','peer');assert.equal((await show()).Bash.background,1,'only a native report counts');
  await told('bash-1','failed');await told('agent-1','completed');await told('flow-1','stopped');
  assert.deepEqual(await show(),{Bash:{ok:1,failed:1},Agent:{ok:1},Workflow:{stopped:1}});
  // A resumed Agent can return the same task ID. Its predecessor keeps its own outcome.
  started.resume=['Agent',{status:'async_launched',agentId:'agent-1',isAsync:true}];
  await run('resume');assert.deepEqual((await show()).Agent,{ok:1,background:1});
  await told('agent-1','failed');assert.deepEqual((await show()).Agent,{ok:1,failed:1});
  // A resumed Agent can finish before its new launch reply arrives.
  await hooks.get('tool.call')($,{tool:'Agent',tool_use_id:'call-fast-resume',agentId:'child',resume:{agentId:'agent-1'}},async()=>{
    await told('agent-1','stopped');
    return {result:started.resume[1]};
  });
  assert.deepEqual((await show()).Agent,{ok:1,failed:1,stopped:1});
  // The report can come before the call returns.
  await told('bash-2','completed');started.quick=['Bash',{backgroundTaskId:'bash-2'}];await run('quick');assert.deepEqual((await show()).Bash,{ok:2,failed:1});
  const h=new Proxy({},{get:(_,type)=>props=>({type,props})}),words=node=>Array.isArray(node)?node.flatMap(words):typeof node==='string'?[node]:words(node?.props?.children ?? []);
  assert.ok(words(toolUseRows(h,[{tool:'Bash',count:2,ok:0,failed:0,denied:0,stopped:1,background:1,open:0,unnamed:0,names:[]}])).join('|').includes('1 stopped|1 left running, no result yet'));
});

test('a synchronous Bash tool result with a nonzero exit code counts as failed', () => {
  const events = spawn('child', 'reviewer', 100, 200);
  events.push(
    event('tool.result', 'child', 140, {tool: 'Bash', toolCallId: 'u-child', status: 'completed', exitCode: 1}),
  );
  const bash = sessionTimeline(events, 'p', 's1').agents[0].tools.find(tool => tool.tool === 'Bash');
  assert.equal(bash.failed, 1);
  assert.equal(bash.ok, 0);
});

test('a late background notification cannot recreate purged history', async t => {
  const {register} = await import('../plugins/agent-arbiter/hooks/register.js');
  const {purgeData} = await import('../plugins/agent-arbiter/hooks/panel-actions.js');
  const {$} = await world(t);
  const ctx = await observationContext($);
  const hooks = new Map();
  $.ui = {...$.ui, invalidate() {}, ask: async (_, choices) => choices.at(-1)};
  register((...args) => { hooks.set(args[0], args.at(-1)); return {catch() {}}; }, {language: 'en'});
  await hooks.get('tool.call')($, {tool: 'Bash', tool_use_id: 'purged-call', command: 'npm test'},
    async () => ({result: {backgroundTaskId: 'purged-task'}}));
  assert.equal((await purgeData($, ctx)).deleted, true);

  const notify = () => hooks.get('session.receive')($, {
    origin: {kind: 'task-notification'},
    text: '<task-notification>\n<task-id>purged-task</task-id>\n<status>failed</status>\n</task-notification>',
  }, async event => event);
  await notify();
  assert.deepEqual((await readProject($, ctx)).events, []);

  await hooks.get('tool.call')($, {tool: 'Bash', tool_use_id: 'new-call', command: 'npm test'},
    async () => ({result: {exitCode: 0}}));
  const fresh = (await readProject($, ctx)).events;
  assert.ok(fresh.some(event => event.kind === 'tool.result' && event.data.toolCallId === 'new-call'));
  await notify();
  assert.deepEqual((await readProject($, ctx)).events, fresh);
});

test('a call recorded by 1.7.14 and seen again after the update is no conflict',async t=>{
  const {$}=await world(t),ctx=await observationContext($),old={tool:'Bash',toolCallId:'c',command:'git [arguments redacted]',inputHash:'x'};
  await emit($,ctx,null,'tool.request','c',old);
  const later=await import('../plugins/agent-arbiter/hooks/events.js?later');
  await later.emit($,ctx,null,'tool.request','c',{...old,names:['git']});
  assert.deepEqual((await readProject($,ctx)).events.map(event=>event.kind),['tool.request']);
  await assert.rejects(later.emit($,ctx,null,'tool.request','c',{...old,inputHash:'y',names:['git']}),/conflict/);
});
