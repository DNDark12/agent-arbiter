import test from 'node:test';
import assert from 'node:assert/strict';
import * as history from '../plugins/agent-arbiter/hooks/history.js';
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
  assert.deepEqual(line.main,{model:'claude-opus-5-5',turns:1,calls:1});
  assert.deepEqual(line.agents.map(run=>[run.name,run.parentAgentId,run.status,run.calls]),[['coder',null,'done',2],['tester',null,'done',2],['scout',null,'unfinished',2]]);
  const [coder,tester]=line.agents;
  assert.equal(coder.quality,80);assert.equal(coder.findings.length,1);assert.equal(coder.files,1);assert.deepEqual(coder.tools,[{tool:'Bash',count:1},{tool:'Edit',count:1}]);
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
