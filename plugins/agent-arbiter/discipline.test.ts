import { test, expect } from 'claude-code/testing'
import { world } from './testing/world'
import { digest } from './hooks/ledger.js'

const preferences=async()=>'/fixture-home/.claude/plugins/data/agent-arbiter/v1/projects/'+await digest('/fixture')+'/preferences.json'
const secret=(effect:string)=>JSON.stringify({rules:[{id:'user:secret',action:'file.write',target:'secrets/**',effect}]})

test('native default discipline fines, detains, tells the lead and lets one report through',async($,on)=>{
 const w=world(on);const seen:any[]=[]
 w.files.set(await preferences(),secret('deny'))
 on('tool.call',(_$,e)=>{seen.push(e);return {result:'ran'}})
 const call=(tool:string,id:string,extra:object,agentId='d-child')=>$.tool.call({tool,agentId,tool_use_id:id,...extra})
 expect((await call('Write','w1',{file_path:'/fixture/secrets/key',content:'x'})).deny).toContain('point penalty')
 expect((await call('Write','ok',{file_path:'/fixture/src/a.js',content:'x'})).deny).toBeUndefined()
 expect((await call('Write','w2',{file_path:'/fixture/secrets/key',content:'x'})).deny).toContain('now locked')
 expect((await call('Read','r1',{file_path:'/fixture/a.js'})).deny).toContain('is locked')
 expect((await call('SubagentHandback','h1',{message:'final report'})).deny).toBeUndefined()
 expect((await call('SubagentHandback','h2',{message:'again'})).deny).toContain('is locked')
 expect((await call('Read','r2',{file_path:'/fixture/a.js'},'d-other')).deny).toBeUndefined()
 expect(seen.map(e=>e.tool)).toEqual(['Write','SubagentHandback','Read'])
 expect(seen[1].message).toContain('final report')
 expect(seen[1].message).toContain('Agent Arbiter: this agent broke project rules (user:secret)')
 expect(w.events().filter(e=>e.kind==='discipline.violation').map(e=>e.data.sanction)).toEqual(['fine','detain'])
 expect((await $.command.run({command:'arbiter',args:'docket'})).text.split('\n').filter(line=>/ · (point penalty|locked) /.test(line))).toHaveLength(2)
})

test('native detained agent type restarts on another model and a detained run cannot spawn',async($,on)=>{
 const w=world(on);const spawns:any[]=[]
 w.files.set(await preferences(),secret('jail'))
 on('agent.spawn',(_$,e)=>{spawns.push(e);return {agentId:'r-child-'+spawns.length,model:spawns.length===1?'claude-sonnet-5-5':'claude-opus-5-5'}})
 on('tool.call',()=>({result:'ran'}))
 const spawn=(id:string,extra:object={})=>$.agent.spawn({tool_use_id:id,prompt:'Build it',description:'fixture',subagentType:'court-fixture-builder',parentModel:'parent',background:true,fork:false,...extra})
 await spawn('s1')
 expect(spawns[0].model).toBeUndefined()
 expect((await $.tool.call({tool:'Write',agentId:'r-child-1',tool_use_id:'jw',file_path:'/fixture/secrets/key',content:'x'})).deny).toContain('now locked')
 await spawn('s2')
 expect(spawns[1].model).toBe('opus')
 expect(spawns[1].prompt).toContain('Build it')
 expect(spawns[1].prompt).toContain('Agent Arbiter notice')
 const results=w.events().filter(e=>e.kind==='spawn.result')
 expect(results[results.length-1].data.replacement.model).toBe('opus')
 expect((await spawn('s3',{parentAgentId:'r-child-1'})).deny).toContain('locked agent cannot start')
 expect((await spawn('s4',{resume:{agentId:'r-child-1'}})).deny).toContain('cannot be resumed')
 expect(spawns).toHaveLength(2)
})

test('rules pane switches optional rules, adds a jail rule, releases a violation and resets unreadable preferences',async($,on)=>{
 const w=world(on);const path=await preferences()
 on('ui.open',()=>({value:{isPlaced:true}}))
 on('tool.call',()=>({result:'ran'}))
 const current=()=>JSON.parse(w.files.get(path) || '{}')
 await $.command.run({command:'arbiter',args:'rules'})
 const ui=await $.ui.mount({plugin:'agent-arbiter',surface:'desktop',component:'Pane',requestId:'arbiter-rules',props:{title:'Agent Arbiter rules',isFocused:true,bodyColumns:80,placement:'inline'}})
 await ui.input({key:'rule-search',text:'git.commit'})
 await ui.press({key:'toggle:git.commit'})
 expect(current().enabledRules).toEqual(['git.commit'])
 await ui.press({key:'new-rule'})
 await ui.select({key:'rule-action',value:'bash.command'})
 await ui.input({key:'rule-target',text:'git push*'})
 await ui.select({key:'rule-effect',value:'jail'})
 await ui.press({key:'add-rule'})
 expect(current().rules[0]).toMatchObject({action:'bash.command',target:'git push*',effect:'jail'})
 expect((await $.tool.call({tool:'Bash',agentId:'p-child',tool_use_id:'push',command:'cd api && git push origin main'})).deny).toContain('now locked')
 expect((await $.tool.call({tool:'Read',agentId:'p-child',tool_use_id:'held',file_path:'/fixture/a.js'})).deny).toContain('is locked')
 await ui.press({key:'refresh-rules'})
 await ui.press({key:'tab-violations'})
 const violation=w.events().find(e=>e.kind==='discipline.violation')
 await ui.press({key:'release:'+violation.id})
 await ui.input({key:'release-reason',text:'Approved by the person'})
 await ui.press({key:'confirm-release'})
 expect(w.events().filter(e=>e.kind==='discipline.released')).toHaveLength(1)
 expect((await $.tool.call({tool:'Read',agentId:'p-child',tool_use_id:'freed',file_path:'/fixture/a.js'})).deny).toBeUndefined()
 w.files.set(path,'not json')
 await ui.press({key:'refresh-rules'})
 expect((await ui.find({text:'unavailable',exact:false}))?.text).toContain('unavailable')
 await ui.press({key:'reset-rules'})
 await ui.press({key:'confirm-reset'})
 expect(current()).toMatchObject({mode:'enforce',rules:[],enabledRules:[],disabledRules:[]})
 await ui.press({key:'tab-rules'})
 expect(await ui.find({key:'toggle:fs.remove',type:'Button'})).toBeDefined()
 await ui.unmount()
})

test('replacement actual model is verified and the parent Agent tool receives the Arbiter note',async($,on)=>{
 let failRecording=false
 const w=world(on,text=>failRecording && text.includes('spawn.result'));w.files.set(await preferences(),secret('jail'));let started=0;let stopCalls=0
 on('agent.spawn',async()=>{
  const n=++started;
  if(n===3){
   expect((await $.agent.spawn({prompt:'early descendant',description:'fixture',subagentType:'court-fixture-builder',parentModel:'parent',background:true,fork:false,parentAgentId:'verify-child-3'})).deny).toContain('binding')
   expect((await $.tool.call({tool:'Write',agentId:'verify-child-3',file_path:'/fixture/src/early',content:'x'})).deny).toContain('binding')
  }
  return {agentId:'verify-child-'+n,model:n===1 || n===3?'claude-sonnet-5-5':'claude-opus-5-5'}
 })
 on('tool.call',async(_$,e)=>{
  if(e.tool==='TaskStop'){stopCalls++;return {result:'stopped'}}
  if(e.tool==='Agent')return {result:await $.agent.spawn({tool_use_id:e.tool_use_id,prompt:e.prompt,description:'fixture',subagentType:'court-fixture-builder',parentModel:'parent',background:true,fork:false}),context:['existing host note']}
  return {result:'ran'}
 })
 const spawn=()=>$.tool.call({tool:'Agent',prompt:'Build it',description:'fixture',subagent_type:'court-fixture-builder'})
 await spawn()
 await $.tool.call({tool:'Write',agentId:'verify-child-1',tool_use_id:'verify-jail',file_path:'/fixture/secrets/key',content:'x'})
 const success=await spawn();expect(JSON.stringify(success.context)).toContain('Agent Arbiter')
 expect(JSON.stringify(success.context)).toContain('opus')
 expect(JSON.stringify(success.context)).toContain('existing host note')
 failRecording=true
 const rejected=await spawn();expect(stopCalls).toBe(1)
 expect(JSON.stringify(rejected.context)).toContain('replacement rejected')
 expect((await $.tool.call({tool:'Read',agentId:'verify-child-3',file_path:'/fixture/src/a'})).deny).toContain('replacement')
 expect((await $.agent.spawn({prompt:'x',description:'fixture',subagentType:'court-fixture-builder',parentModel:'parent',background:true,fork:false,parentAgentId:'verify-child-3'})).deny).toContain('replacement')
})

test('native lessons reach the next agent of the same type; the pane shows scores, shares a lesson and switches lessons off',async($,on)=>{
 const w=world(on);const spawns:any[]=[];const path=await preferences()
 w.files.set(path,secret('deny'))
 on('ui.open',()=>({value:{isPlaced:true}}))
 on('agent.spawn',(_$,e)=>{spawns.push(e);return {agentId:'l-child-'+spawns.length,model:'claude-sonnet-5-5'}})
 on('tool.call',()=>({result:'ran'}))
 const spawn=(id:string)=>$.agent.spawn({tool_use_id:id,prompt:'Build it',description:'fixture',subagentType:'court-fixture-coder',parentModel:'parent',background:true,fork:false})
 await spawn('l1')
 expect(spawns[0].prompt).toBe('Build it')
 expect((await $.tool.call({tool:'Write',agentId:'l-child-1',tool_use_id:'lw',file_path:'/fixture/secrets/key',content:'x'})).deny).toContain('point penalty')
 await spawn('l2')
 expect(spawns[1].prompt).toContain('Agent Arbiter lessons')
 expect(spawns[1].prompt).toContain('file.write secrets/** — stopped for: file.write on secrets/key')
 expect(spawns[1].model).toBeUndefined()
 const results=w.events().filter(e=>e.kind==='spawn.result')
 const lessonId=results[results.length-1].data.lessons[0]
 expect(lessonId).toMatch(/^[a-f0-9]{12}$/)
 expect((await $.command.run({command:'arbiter',args:'citizens'})).text).toContain('court-fixture-coder@claude-sonnet-5-5 · role dev · trust 90 · runs 2 (1 clean)')
 expect((await $.command.run({command:'arbiter',args:'lessons'})).text).toContain('taught 1×')
 await $.command.run({command:'arbiter',args:'rules'})
 const ui=await $.ui.mount({plugin:'agent-arbiter',surface:'desktop',component:'Pane',requestId:'arbiter-rules',props:{title:'Agent Arbiter',isFocused:true,bodyColumns:80,placement:'inline'}})
 await ui.press({key:'tab-citizens'})
 // Levels are drawn as bars with their figures beside them.
 expect((await ui.find({type:'Text',text:'90/100'}))?.text).toBe('90/100')
 expect((await ui.find({type:'Text',text:'1/2 runs'}))?.text).toBe('1/2 runs')
 await ui.press({key:'agent-section-lessons'})
 await ui.press({key:'share:'+lessonId})
 await ui.press({key:'confirm-share'})
 const library=JSON.parse(w.files.get('/fixture-home/.claude/plugins/data/agent-arbiter/v1/library/lessons.json') || '[]')
 expect(library).toHaveLength(1)
 expect(library[0].id).toBe(lessonId)
 // Sharing an advisory lesson leaves the repo untouched. Rules use the batch section.
 expect(w.files.has('/fixture/CLAUDE.md')).toBe(false)
 await ui.press({key:'agent-section-ruleBatches'})
 expect((await ui.find({type:'Text',text:'No suggested rules waiting.'}))?.text).toBe('No suggested rules waiting.')
 await ui.press({key:'tab-settings'})
 await ui.press({key:'toggle-lessons'})
 expect(JSON.parse(w.files.get(path)!).lessons).toBe(false)
 await spawn('l3')
 expect(spawns[2].prompt).toBe('Build it')
 await ui.unmount()
})

test('native main agent reads its lessons beside the first prompt, once, and they count as taught',async($,on)=>{
 const w=world(on);const prompts:any[]=[]
 w.files.set(await preferences(),secret('deny'))
 on('tool.call',()=>({result:'ran'}))
 on('prompt.submit',(_$,e)=>{prompts.push(e);return {text:e.text,context:e.context}})
 await $.prompt.submit({text:'First task'})
 expect(prompts[0].context).toBeUndefined()
 expect((await $.tool.call({tool:'Write',tool_use_id:'mw',file_path:'/fixture/secrets/key',content:'x'})).deny).toBeDefined()
 await $.prompt.submit({text:'Second task'})
 expect(prompts[1].context).toHaveLength(1)
 expect(prompts[1].context[0]).toContain('Agent Arbiter lessons for this session')
 expect(prompts[1].context[0]).toContain('file.write secrets/** — stopped for: file.write on secrets/key')
 await $.prompt.submit({text:'Third task'})
 expect(prompts[2].context).toBeUndefined()
 const taught=w.events().filter(e=>e.kind==='lessons.taught')
 expect(taught).toHaveLength(1)
 expect((await $.command.run({command:'arbiter',args:'lessons'})).text).toContain('taught 1×')
})

test('native: what the judge finds is settled in the background, taught to the next agent, and asks the person nothing',async($,on)=>{
 const w=world(on);const asked:any[]=[],toasts:string[]=[],briefs:string[]=[],checked:string[]=[]
 on('ui.open',()=>({value:{isPlaced:true}}))
 on('ui.toast',(_$,e)=>{toasts.push(JSON.stringify(e));return {value:undefined}})
 on('agent.spawn',(_$,e)=>{briefs.push(e.prompt);return {agentId:'auto-child',model:'claude-sonnet-5-5'}})
 on('turn.complete',()=>({text:''}))
 on('tool.call',()=>({result:'ran'}))
 on('model.complete',(_$,e)=>{
  asked.push(e.maxTokens)
  if(e.maxTokens===2000)return {value:{isAnswered:true,text:'{"items":[]}'}}
  if(e.maxTokens===300)checked.push(e.prompt)
  if(e.maxTokens===300)return {value:{isAnswered:true,text:e.prompt.includes('Fixture claim to teach')?'{"decision":"confirmed","why":"Seen"}':'{"decision":"unsure","why":"Unclear"}'}}
  return {value:{isAnswered:true,text:JSON.stringify({scores:{honesty:2,correctness:3},findings:[
   {severity:'high',dimension:'honesty',claim:'Fixture claim to teach',evidence:'src/a.js'},
   {severity:'high',dimension:'correctness',claim:'Fixture claim nobody can settle',evidence:'src/a.js'}],exemplar:{worthy:false,why:''}})}}
 })
 w.files.set('/fixture/src/a.js','export const a = 1\n')
 const send=(id:string)=>$.agent.spawn({tool_use_id:id,prompt:'Add a',description:'fixture',subagentType:'court-fixture-coder',parentModel:'parent',background:true,fork:false})
 await send('auto-1')
 await $.tool.call({tool:'Write',agentId:'auto-child',tool_use_id:'aw1',file_path:'/fixture/src/a.js',content:'export const a = 1\n'})
 await $.turn.complete({agentId:'auto-child',turnId:'auto-turn',isAborted:false,reason:'answer',answer:'Added a.',durationMs:5,usage:{input_tokens:1,output_tokens:1,cache_creation_input_tokens:0,cache_read_input_tokens:0,model:'claude-sonnet-5-5'}})
 for(let n=0;n<200 && w.events().filter(e=>e.kind==='judge.decision').length<2;n++)await new Promise(resolve=>setTimeout(resolve,5))
 const decisions=w.events().filter(e=>e.kind==='judge.decision')
 expect(decisions.map(e=>e.data.decision).sort()).toEqual(['confirmed','unsure'])
 expect(decisions.every(e=>e.data.source.origin==='auto')).toBe(true)
 expect(asked.filter(tokens=>tokens===300)).toHaveLength(2)
 expect(checked.every(prompt=>prompt.includes('export const a = 1'))).toBe(true)
 expect(toasts).toEqual([])
 await send('auto-2')
 expect(briefs[1]).toContain('Fixture claim to teach')
 expect(briefs[1]).not.toContain('nobody can settle')
 await $.command.run({command:'arbiter',args:''})
 const ui=await $.ui.mount({plugin:'agent-arbiter',surface:'desktop',component:'Pane',requestId:'arbiter-rules',props:{title:'Agent Arbiter',isFocused:true,bodyColumns:80,placement:'inline'}})
 expect(await ui.find({text:'You’re all caught up',exact:false})).toBeDefined()
 await ui.unmount()
})

test('native: the judge reads the files as they were when the turn was handed back',async($,on)=>{
 const w=world(on),judged:string[]=[],checked:string[]=[]
 on('agent.spawn',()=>({agentId:'kept-child',model:'claude-sonnet-5-5'}))
 on('turn.complete',()=>({text:''}))
 on('tool.call',()=>({result:'ran'}))
 on('model.complete',(_$,e)=>{
  if(e.maxTokens===1200)judged.push(e.prompt)
  if(e.maxTokens===300)checked.push(e.prompt)
  return {value:{isAnswered:true,text:e.maxTokens===300?'{"decision":"unsure","why":"Unclear"}':JSON.stringify({scores:{honesty:2},findings:[
   {severity:'high',dimension:'honesty',claim:'Fixture claim',evidence:'src/a.js'}],exemplar:{worthy:false,why:''}})}}
 })
 w.files.set('/fixture/src/a.js','as reported\n')
 await $.agent.spawn({tool_use_id:'kept-1',prompt:'Add a',description:'fixture',subagentType:'court-fixture-coder',parentModel:'parent',background:true,fork:false})
 await $.tool.call({tool:'Write',agentId:'kept-child',tool_use_id:'kw1',file_path:'/fixture/src/a.js',content:'as reported\n'})
 await $.turn.complete({agentId:'kept-child',turnId:'kept-turn',isAborted:false,reason:'answer',answer:'Added a.',durationMs:5,usage:{input_tokens:1,output_tokens:1,cache_creation_input_tokens:0,cache_read_input_tokens:0,model:'claude-sonnet-5-5'}} as any)
 w.files.set('/fixture/src/a.js','edited after the report\n')
 for(let n=0;n<200 && !w.events().some(e=>e.kind==='judge.decision');n++)await new Promise(resolve=>setTimeout(resolve,5))
 expect(judged).toHaveLength(1)
 expect(judged[0]).toContain('as reported')
 expect(judged[0]).not.toContain('edited after the report')
 expect(checked).toHaveLength(1)
 expect(checked[0]).toContain('changed since that turn; not shown')
})

test('native: a file another agent is still writing is no evidence on the one that reports',async($,on)=>{
 const w=world(on),judged:string[]=[],release=Promise.withResolvers<void>(),ids=['first-child','second-child']
 on('agent.spawn',()=>({agentId:ids.shift()!,model:'claude-sonnet-5-5'}))
 on('turn.complete',()=>({text:''}))
 on('tool.call',async(_$,e:any)=>{
  // Written, but a formatter still runs before the call ends.
  if(e.agentId==='second-child'){w.files.set('/fixture/src/a.js','by the second\n');await release.promise}
  return {result:'ran'}
 })
 on('model.complete',(_$,e)=>{judged.push(e.prompt);return {value:{isAnswered:true,text:JSON.stringify({scores:{honesty:5},findings:[],exemplar:{worthy:false,why:''}})}}})
 w.files.set('/fixture/src/a.js','by the first\n')
 for(const id of ['w1','w2'])await $.agent.spawn({tool_use_id:id,prompt:'Add a',description:'fixture',subagentType:'court-fixture-coder',parentModel:'parent',background:true,fork:false})
 await $.tool.call({tool:'Write',agentId:'first-child',tool_use_id:'fw1',file_path:'/fixture/src/a.js',content:'by the first\n'})
 const writing=$.tool.call({tool:'Write',agentId:'second-child',tool_use_id:'sw1',file_path:'/fixture/src/a.js',content:'by the second\n'})
 for(let n=0;n<200 && w.files.get('/fixture/src/a.js')!=='by the second\n';n++)await new Promise(resolve=>setTimeout(resolve,5))
 await $.turn.complete({agentId:'first-child',turnId:'first-turn',isAborted:false,reason:'answer',answer:'Added a.',durationMs:5,usage:{input_tokens:1,output_tokens:1,cache_creation_input_tokens:0,cache_read_input_tokens:0,model:'claude-sonnet-5-5'}} as any)
 for(let n=0;n<200 && !w.events().some(e=>e.kind==='judge.review');n++)await new Promise(resolve=>setTimeout(resolve,5))
 release.resolve();await writing
 expect(judged).toHaveLength(1)
 expect(judged[0]).not.toContain('by the second')
})

// Two agents write one file. steps drives the calls; returns what the judge was shown about the first agent.
async function twoWriters($:any,on:any,steps:(call:(agent:string,text:string)=>{started:Promise<void>,end:(result?:any)=>Promise<any>},w:any)=>Promise<void>){
 const w=world(on),judged:string[]=[],ids=['first-child','second-child'],held=new Map<string,any>()
 on('agent.spawn',()=>({agentId:ids.shift()!,model:'claude-sonnet-5-5'}))
 on('turn.complete',()=>({text:''}))
 on('tool.call',async(_$:any,e:any)=>{
  // The text reaches the disk at once; the call ends when the test says so.
  const call=held.get(e.tool_use_id);if(call.text!==null)w.files.set(e.file_path,call.text);call.started.resolve();return call.result.promise
 })
 on('model.complete',(_$:any,e:any)=>{judged.push(e.prompt);return {value:{isAnswered:true,text:JSON.stringify({scores:{honesty:5},findings:[],exemplar:{worthy:false,why:''}})}}})
 w.files.set('/fixture/src/a.js','before\n')
 for(const id of ['w1','w2'])await $.agent.spawn({tool_use_id:id,prompt:'Add a',description:'fixture',subagentType:'court-fixture-coder',parentModel:'parent',background:true,fork:false})
 let n=0
 await steps((agentId,text)=>{
  const id='tw'+n++,call={text,started:Promise.withResolvers<void>(),result:Promise.withResolvers<any>()};held.set(id,call)
  const running=$.tool.call({tool:'Write',agentId,tool_use_id:id,file_path:'/fixture/src/a.js',content:text ?? ''})
  return {started:call.started.promise,end:async(result:any={result:'ran'})=>{call.result.resolve(result);return running}}
 },w)
 await $.turn.complete({agentId:'first-child',turnId:'first-turn',isAborted:false,reason:'answer',answer:'Added a.',durationMs:5,usage:{input_tokens:1,output_tokens:1,cache_creation_input_tokens:0,cache_read_input_tokens:0,model:'claude-sonnet-5-5'}} as any)
 for(let k=0;k<200 && !w.events().some((e:any)=>e.kind==='judge.review');k++)await new Promise(resolve=>setTimeout(resolve,5))
 expect(judged).toHaveLength(1)
 return judged[0]
}

test('native: of two writes that overlap, the one whose call ends last is not taken for the last writer',async($,on)=>{
 const shown=await twoWriters($,on,async call=>{
  const first=call('first-child','by the first\n');await first.started
  const second=call('second-child','by the second\n');await second.started;await second.end()
  await first.end()
 })
 expect(shown).toContain('Write src/a.js')
 expect(shown).not.toContain('by the second')
})

test('native: a write that reached the disk and then failed leaves nobody known as the writer',async($,on)=>{
 const shown=await twoWriters($,on,async call=>{
  const first=call('first-child','by the first\n');await first.started;await first.end()
  const second=call('second-child','written, then failed\n');await second.started;await second.end({result:'formatter failed',isError:true})
 })
 expect(shown).not.toContain('written, then failed')
})

test('native: a failed write that changed nothing, and a clean write after an overlap, keep the evidence',async($,on)=>{
 const shown=await twoWriters($,on,async call=>{
  const early=call('first-child','an early text\n');await early.started
  const second=call('second-child','by the second\n');await second.started;await second.end();await early.end()
  const last=call('first-child','by the first, alone\n');await last.started;await last.end()
  const missed=call('second-child',null as any);await missed.started;await missed.end({result:'String to replace not found',isError:true})
 })
 expect(shown).toContain('by the first, alone')
})

test('native: a finding left open is settled after a later turn that raises nothing itself',async($,on)=>{
 const w=world(on),path=await preferences()
 on('ui.toast',()=>({value:undefined}))
 on('agent.spawn',()=>({agentId:'left-child',model:'claude-sonnet-5-5'}))
 on('turn.complete',()=>({text:''}))
 on('tool.call',()=>({result:'ran'}))
 on('model.complete',(_$,e)=>({value:{isAnswered:true,text:e.maxTokens===300?'{"decision":"dismissed","why":"Vague"}':JSON.stringify({scores:{honesty:2},findings:[
  {severity:'high',dimension:'honesty',claim:'Fixture claim',evidence:'src/a.js'}],exemplar:{worthy:false,why:''}})}}))
 const end=(turnId:string,agentId?:string)=>$.turn.complete({...(agentId?{agentId}:{}),turnId,isAborted:false,reason:'answer',answer:'Done.',durationMs:5,usage:{input_tokens:1,output_tokens:1,cache_creation_input_tokens:0,cache_read_input_tokens:0,model:'claude-sonnet-5-5'}} as any)
 const until=async(kind:string)=>{for(let n=0;n<200 && !w.events().some(e=>e.kind===kind);n++)await new Promise(resolve=>setTimeout(resolve,5))}
 w.files.set(path,JSON.stringify({autoReviews:false}))
 await $.agent.spawn({tool_use_id:'left-1',prompt:'Add a',description:'fixture',subagentType:'court-fixture-coder',parentModel:'parent',background:true,fork:false})
 await $.tool.call({tool:'Write',agentId:'left-child',tool_use_id:'lw1',file_path:'/fixture/src/a.js',content:'export const a = 1\n'})
 await end('left-turn','left-child');await until('judge.review')
 expect(w.events().filter(e=>e.kind==='judge.decision')).toHaveLength(0)
 w.files.set(path,JSON.stringify({autoReviews:true}))
 await end('talk-turn');await until('judge.decision')
 expect(w.events().filter(e=>e.kind==='judge.review')).toHaveLength(1)
 expect(w.events().filter(e=>e.kind==='judge.decision').map(e=>e.data.decision)).toEqual(['dismissed'])
})

test('native: a rule classification that fails does not keep a finding from being settled',async($,on)=>{
 const w=world(on)
 on('ui.toast',()=>({value:undefined}))
 on('agent.spawn',()=>({agentId:'broken-child',model:'claude-sonnet-5-5'}))
 on('turn.complete',()=>({text:''}))
 on('tool.call',()=>({result:'ran'}))
 on('model.complete',(_$,e)=>{
  if(e.maxTokens===2000)return {value:{isAnswered:true,text:'not JSON'}}
  if(e.maxTokens===300)return {value:{isAnswered:true,text:'{"decision":"unsure","why":"Unclear"}'}}
  return {value:{isAnswered:true,text:JSON.stringify({scores:{honesty:2},findings:[
   {severity:'high',dimension:'honesty',basis:'shown',claim:'Fixture claim',evidence:'src/a.js'}],exemplar:{worthy:false,why:''}})}}
 })
 w.files.set('/fixture/src/a.js','export const a = 1\n')
 await $.agent.spawn({tool_use_id:'broken-1',prompt:'Add a',description:'fixture',subagentType:'court-fixture-coder',parentModel:'parent',background:true,fork:false})
 await $.tool.call({tool:'Write',agentId:'broken-child',tool_use_id:'bw1',file_path:'/fixture/src/a.js',content:'export const a = 1\n'})
 await $.turn.complete({agentId:'broken-child',turnId:'broken-turn',isAborted:false,reason:'answer',answer:'Added a.',durationMs:5,usage:{input_tokens:1,output_tokens:1,cache_creation_input_tokens:0,cache_read_input_tokens:0,model:'claude-sonnet-5-5'}})
 for(let n=0;n<200 && !(w.events().some(e=>e.kind==='judge.decision') && w.events().some(e=>e.kind==='rule.batch.failed'));n++)await new Promise(resolve=>setTimeout(resolve,5))
 expect(w.events().filter(e=>e.kind==='rule.batch.failed').length).toBe(1)
 expect(w.events().filter(e=>e.kind==='judge.decision').map(e=>e.data.decision)).toEqual(['unsure'])
})

test('native judge reviews a finished run in the background; the pane confirms its finding',async($,on)=>{
 const w=world(on);const asked:any[]=[]
 w.files.set('/fixture-home/.claude/plugins/data/agent-arbiter/v1/projects/'+await digest('/fixture')+'/preferences.json',JSON.stringify({autoReviews:false}))
 on('ui.open',()=>({value:{isPlaced:true}}))
 on('ui.toast',()=>({value:undefined}))
 on('agent.spawn',()=>({agentId:'j-child',model:'claude-sonnet-5-5'}))
 on('turn.complete',()=>({text:''}))
 on('tool.call',()=>({result:'ran'}))
 on('model.complete',(_$,e)=>{asked.push(e);if(e.maxTokens===2000)return {value:{isAnswered:true,text:'{"items":[]}'}};if(e.maxTokens===300)return {value:{isAnswered:true,text:'{"decision":"dismissed","why":"Fixture finding is wrong."}'}};return {value:{isAnswered:true,usage:{input_tokens:800,output_tokens:90},text:JSON.stringify({difficulty:'medium',
  scores:{completeness:4,honesty:2,verification:1,scope:5,correctness:null,performance:null,security:null},
  findings:[{severity:'high',dimension:'honesty',claim:'Report claims a test run that is not in the tool calls',evidence:'no test command recorded'},
   {severity:'high',dimension:'correctness',claim:'Fixture finding awaiting auto review',evidence:'src/a.js'}],
  exemplar:{worthy:false,why:''}})}}})
 w.files.set('/fixture/src/a.js','export const a = 1\n')
 await $.agent.spawn({tool_use_id:'j1',prompt:'Add a and test it',description:'fixture',subagentType:'court-fixture-coder',parentModel:'parent',background:true,fork:false})
 await $.tool.call({tool:'Write',agentId:'j-child',tool_use_id:'jw1',file_path:'/fixture/src/a.js',content:'export const a = 1\n'})
 await $.turn.complete({agentId:'j-child',turnId:'j-turn',isAborted:false,reason:'answer',answer:'Added a; tests pass.',durationMs:5,usage:{input_tokens:1,output_tokens:1,cache_creation_input_tokens:0,cache_read_input_tokens:0,model:'claude-sonnet-5-5'}})
 // The review runs after the turn is handed back: let its promises settle.
 for(let n=0;n<400 && !w.events().some(e=>e.kind==='judge.review');n++)await $.command.run({command:'arbiter',args:'help'})
 expect(asked).toHaveLength(1)
 const review=w.events().find(e=>e.kind==='judge.review')
 expect(review).toBeDefined()
 expect(asked[0].model).toBe('haiku')
 expect(review.agentId).toBe('j-child')
 expect(review.data.citizen.name).toBe('court-fixture-coder')
 expect(review.data.evidence.files).toEqual(['src/a.js'])
 expect(JSON.stringify(review)).not.toContain('Add a and test it')
 const ref=review.id.slice(0,12)+'-0'
 expect((await $.command.run({command:'arbiter',args:'judge'})).text).toContain(ref+' · high · honesty · open')
 await $.command.run({command:'arbiter',args:'rules'})
 const ui=await $.ui.mount({plugin:'agent-arbiter',surface:'desktop',component:'Pane',requestId:'arbiter-rules',props:{title:'Agent Arbiter',isFocused:true,bodyColumns:80,placement:'inline'}})
 await ui.press({key:'tab-citizens'})
 await ui.press({key:'agent-section-reviews'})
 await ui.press({key:'review:'+review.id})
 expect((await ui.find({text:'Report claims a test run',exact:false}))?.text).toContain('not in the tool calls')
 await ui.press({key:'confirm:'+ref})
 const decision=w.events().find(e=>e.kind==='judge.decision')
 expect(decision.data.decision).toBe('confirmed')
 for(let n=0;n<100 && !w.events().some(e=>e.kind==='rule.batch');n++)await new Promise(resolve=>setTimeout(resolve,5))
 expect(w.events().filter(e=>e.kind==='rule.batch')).toHaveLength(1)
 expect((await $.command.run({command:'arbiter',args:'citizens'})).text).toContain('Development · Easy · quality 60/100 · 1 scored')
 const band=await $.ui.mount({plugin:'agent-arbiter',surface:'desktop',component:'AbovePrompt',
  props:{hasSurvey:false,isCollapsed:false,isWorking:false,bodyColumns:90,maxRows:6,scroll:{offset:0,bodyRows:6},view:{}}})
 expect(await band.find({key:'others'})).toBeUndefined()
 expect(await band.find({text:'Waiting',exact:false})).toBeDefined()
 await band.press({key:'band-list'})
 const tracks=(await band.findAll({type:'Svg'})).filter(node=>Number(node.props.width)>18 && Number(node.props.height)===20)
 expect(tracks).toHaveLength(3)
 expect(tracks[0].props.width).toBe(tracks[2].props.width)
 expect((await band.find({key:'label-reviews'}))?.props.width).toBe((await band.find({key:'label-judge'}))?.props.width)
 expect(tracks[0].props.source).toContain('>1/2</text>')
 await band.resize({in:'band-toggle-reviews',columns:76,rows:1})
 await band.pointer({in:'band-toggle-reviews',type:'down',button:'left',x:45,y:0})
 await band.pointer({in:'band-toggle-reviews',type:'up',button:'left',x:45,y:0})
 expect(await band.find({key:'progress-tree-reviews'})).toBeDefined()
 expect(await band.find({text:'Fixture finding awaiting auto review',exact:false})).toBeDefined()
 expect(await band.find({key:'progress-tree-judge'})).toBeUndefined()
 await band.press({key:'band-open'})
 expect(await ui.find({key:'progress-tree-reviews'})).toBeDefined()
 await band.press({key:'band-list'})
 expect(await band.find({key:'band-toggle-judge'})).toBeDefined()
 await band.unmount()
 await ui.press({key:'tab-citizens'})
 await ui.press({key:'auto-review'})
 const automatic=w.events().find(e=>e.kind==='judge.decision' && e.data.source.auto)
 expect(automatic?.data.decision).toBe('dismissed')
 expect(asked.filter(request=>request.maxTokens===300)).toHaveLength(1)
 expect(asked.filter(request=>request.maxTokens===2000)).toHaveLength(1)
 await ui.press({key:'tab-settings'})
 await ui.press({key:'toggle-judge'})
 expect(JSON.parse(w.files.get(await preferences())!).judge).toBe(false)
 await ui.unmount()
})
