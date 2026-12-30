import test from 'node:test';
import assert from 'node:assert/strict';
import * as history from '../plugins/agent-arbiter/hooks/history.js';
import {timelineGutterText} from '../plugins/agent-arbiter/hooks/visuals.js';
import {runFacts,timelineRow} from '../plugins/agent-arbiter/hooks/history-view.js';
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
  assert.equal(durationText(5000),'05s');
  assert.equal(durationText(120000),'2m 00s');
  assert.equal(durationText(125000),'2m 05s');
  assert.equal(timelineGutterText({lane:0,lanes:2,last:true}),'└─ ');
  assert.equal(timelineGutterText({lane:9,lanes:9}),'├─────── ','deep lanes share the last shown one');
});

test('an old unresolved run stays active when the host still has its tool or child in progress',()=>{
  const events=[...spawn('parent','coder',100,null),...spawn('child','reviewer',200,null).map(item=>
    item.kind.startsWith('spawn.')?{...item,agentId:'parent'}:item)];
  const history=sessionTimeline(events,'p','s1',{now:60*60*1000,runningAgents:new Set(['child'])});
  assert.deepEqual(history.agents.map(({agentId,status})=>[agentId,status]),[['parent','running'],['child','running']]);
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

test('cleanup leaves the history as it was when records share a millisecond, in any order',async()=>{
  const {prunable}=await import('../plugins/agent-arbiter/hooks/retention.js'),now=40*86400_000;
  const base=[event('session.start',null,5),event('spawn.request',null,10,{spawnAttemptId:'a',agentType:'coder',task:'One'}),event('spawn.request',null,10,{spawnAttemptId:'a',agentType:'coder',task:'Two'}),
    event('spawn.result',null,11,{childAgentId:'c1',spawnAttemptId:'a',status:'started'}),event('tool.request','c1',20,{tool:'Read'}),
    event('turn.complete','c1',30,{turnId:'x',durationMs:12,reason:'answer'}),event('turn.complete','c1',30,{turnId:'y',durationMs:16,isAborted:true}),event('tool.request','c1',30,{tool:'Read'})];
  const shown=events=>{const {task,status,durationMs,endedAt,startedAt}=sessionTimeline(events,'p','s1',{now}).agents[0];return {task,status,durationMs,endedAt,startedAt};};
  // Which of two comes last goes by the id, so both ways round are tried.
  for(const swapped of [false,true]){
    const ids=[...'abcdefgh'].map(letter=>letter.repeat(64)),events=base.map((entry,index)=>({...entry,id:ids[swapped?7-index:index]}));
    for(const list of [events,[...events].reverse()]){
      const removed=new Set(prunable(list,now).map(entry=>entry.id));
      assert.ok(removed.size);assert.deepEqual(shown(list.filter(entry=>!removed.has(entry.id))),shown(list));
    }
  }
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
  // A very long command is not read to its end: it takes about as long as its start alone, on
  // this machine however busy, so the two are timed side by side and the best runs are compared. Read in full,
  // this one would take some thirty times longer.
  const long='a)'+'f(){ mv a b '.repeat(3000),start=long.slice(0,4000);
  const best=command=>Math.min(...Array.from({length:5},()=>{const began=performance.now();names(command);return performance.now()-began;}));
  assert.ok(best(long)<best(start)*4+100);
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

test('an agent that works in another turn is running again, and what is settled later is no activity of a session',()=>{
  const at=(occurredAt,kind,data={},agentId='a',sessionId='s1')=>({id:kind+occurredAt,projectId:'p',sessionId,agentId,occurredAt,kind,data});
  const spawn=at(1,'spawn.result',{status:'started',childAgentId:'a',citizen:{name:'dev'}},null),done=at(20,'turn.complete',{turnId:'t1',reason:'answer'});
  const status=(...more)=>sessionTimeline([spawn,at(10,'tool.request',{toolCallId:'c1',tool:'Read'}),done,...more],'p','s1',{now:60}).agents[0];
  assert.equal(status().status,'done');assert.equal(status(at(25,'judge.review',{turnId:'t1'})).status,'done');
  assert.deepEqual([status(at(40,'tool.request',{toolCallId:'c2',tool:'Read'}))].map(agent=>[agent.status,agent.endedAt]),[['running',null]]);
  assert.equal(status(at(40,'tool.request',{toolCallId:'c2',tool:'Read'}),at(50,'turn.complete',{turnId:'t2',reason:'answer'})).status,'done');
  const old=[at(1,'session.start',{},null,'old'),at(5,'turn.complete',{},null,'old')],fresh=at(50,'session.start',{},null,'new');
  for(const kind of ['rule.batch.started','rule.batch','judge.decision','discipline.released'])
    assert.deepEqual(recentSessions([...old,at(90,kind,{},null,'old'),fresh],'p').map(({sessionId,endedAt})=>[sessionId,endedAt]),[['new',50],['old',5]],kind);
  assert.equal(recentSessions([at(90,'judge.review',{},null,'only')],'p')[0].endedAt,90);
});

test('a review the person marked wrong shows as withdrawn, not as a score',()=>{
  const events=[...spawn('c1','coder',100,400)];
  const run=disputed=>sessionTimeline(events,'p','s1',{now:500,reviews:[{sessionId:'s1',agentId:'c1',id:'r1',quality:20,disputed,findings:[]}]}).agents[0];
  assert.match(runFacts(run(false)),/scored 20\/100/);
  assert.equal(run(true).quality,null);
  assert.match(runFacts(run(true)),/score withdrawn/);assert.doesNotMatch(runFacts(run(true)),/20/);
});

test('the list of sessions and a session’s page measure the same activity',()=>{
  const start=event('session.start',null,0,{progress:1}),call=event('tool.request',null,60_000,{tool:'Read'}),
    end=event('turn.complete',null,300_000,{turnId:'t',durationMs:240_000,reason:'answer'});
  for(const kind of ['judge.decision','rule.decision','judge.review','discipline.released','lessons.taught']){
    const list=[start,call,end,event(kind,null,72_000_000)];
    const line=sessionTimeline(list,'p','s1'),listed=recentSessions(list,'p')[0];
    assert.deepEqual([listed.startedAt,listed.endedAt,line.startedAt,line.endedAt,line.metrics.elapsedMs],[0,300_000,0,300_000,300_000],kind);
  }
  // A session that holds nothing else still has its times.
  const only=[event('judge.review',null,10),event('judge.decision',null,90)];
  const line=sessionTimeline(only,'p','s1');
  assert.deepEqual([line.startedAt,line.endedAt,line.metrics.elapsedMs],[10,90,80]);
});

test('a run shows the task its spawn named, and a resume with its own replaces it',()=>{
  const asked=(child,attempt,at,task)=>[event('spawn.request',null,at,{agentType:'general-purpose',spawnAttemptId:attempt,...(task!==undefined && {task})}),
    event('spawn.result',null,at+1,{spawnAttemptId:attempt,childAgentId:child,status:'started',citizen:{name:'general-purpose'}})];
  const task=events=>sessionTimeline(events,'p','s1',{now:100}).agents[0];
  assert.equal(task(asked('a','1',1,'Fix the parser')).task,'Fix the parser');
  assert.equal(task(asked('a','1',1,'Fix the parser')).name,'general-purpose');
  assert.equal(task(asked('a','1',1)).task,null,'a record from before 1.7.17');
  assert.equal(task([...asked('a','1',1,'Fix the parser'),...asked('a','2',5,null)]).task,'Fix the parser');
  assert.equal(task([...asked('a','1',1,'Fix the parser'),...asked('a','2',5,'Add its tests')]).task,'Add its tests');
});

test('a run’s row leads with its task and keeps the type beside it; without one it looks as before',()=>{
  const h={Box:props=>({type:'Box',props}),Text:props=>({type:'Text',props}),Button:props=>({type:'Button',props})};
  const texts=node=>!node||typeof node!=='object'?[]:Array.isArray(node)?node.flatMap(texts):
    [...(node.type==='Text' && typeof node.props.children==='string'?[node.props]:[]),...texts(node.props?.children)];
  const agent={agentId:'abcdef0123456',name:'general-purpose',task:'Fix the parser',role:'dev',status:'done',calls:2,violations:[],quality:null,durationMs:1000,model:'claude-sonnet-5-5'};
  const drawn=(run,tree)=>texts(timelineRow(h,'terminal',run,{tree})).filter(props=>props.children.trim());
  const [title,,facts]=drawn(agent).slice(-3);
  assert.equal(title.children,'Fix the parser');assert.ok(title.bold);
  assert.match(facts.children,/^general-purpose · sonnet-5-5 · done/);assert.ok(facts.dimColor);
  const tree={ancestors:[],nextSibling:false};
  assert.ok(drawn(agent,tree).some(props=>props.children==='Fix the parser · abcdef01'),'two equal tasks stay apart in the tree');
  const old=drawn({...agent,task:null},tree).map(props=>props.children);
  assert.ok(old.includes('general-purpose · abcdef01'));assert.ok(!old.some(text=>text.startsWith('general-purpose · sonnet')));
});

test('after routine records are pruned, the main agent and the session say what is still kept, not zero',()=>{
  const day=86_400_000,now=100*day;
  const events=[event('spawn.result',null,now-40*day,{spawnAttemptId:'a-old',childAgentId:'old',status:'started',citizen:{name:'coder'}})];
  const line=sessionTimeline(events,'p','s1',{now});
  assert.equal(line.pruned,true);
  assert.equal(line.metrics.elapsedMs,null);
  const main={main:true,pruned:true,...line.periods[0]};
  const table={Box:props=>({type:'Box',props}),Text:props=>({type:'Text',props}),Button:props=>({type:'Button',props})};
  const words=node=>!node||typeof node!=='object'?String(node??''):Array.isArray(node)?node.map(words).join(' '):words(node.props?.children);
  const drawn=words(timelineRow(table,'terminal',main,{hasChildren:true}));
  assert.doesNotMatch(drawn,/\b0 (tool call|turn)/);assert.match(drawn,/tool details unavailable/);
  assert.equal(recentSessions(events,'p',20,now)[0].pruned,true);
  assert.equal(sessionTimeline([event('tool.request',null,now-day,{tool:'Read'})],'p','s1',{now}).pruned,false);
});

test('a run left open by an earlier process is not shown as running',()=>{
  const events=[...spawn('c1','coder',100,null),event('session.start',null,500,{progress:1})];
  assert.equal(sessionTimeline(events,'p','s1',{now:600}).agents[0].status,'unfinished');
  assert.equal(sessionTimeline(events,'p','s1',{now:600,runningAgents:new Set(['c1'])}).agents[0].status,'running');
  const resumed=[...events,event('tool.request','c1',550,{tool:'Read'})];
  assert.equal(sessionTimeline(resumed,'p','s1',{now:600}).agents[0].status,'running','one that works again is running');
});
