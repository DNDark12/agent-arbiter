import {test,expect} from 'claude-code/testing'
import {world} from './testing/world'
import {digest} from './hooks/ledger.js'

const pref=async()=>'/fixture-home/.claude/plugins/data/agent-arbiter/v1/projects/'+await digest('/fixture')+'/preferences.json'
const mount=($:any,surface:string)=>$.ui.mount({plugin:'agent-arbiter',surface,component:'Pane',requestId:'arbiter-rules',props:{title:'Agent Arbiter',isFocused:true,bodyColumns:64,placement:'inline'}})

test('native Vietnamese inbox can opt in to translating the visible finding once',async($,on)=>{
 const w=world(on),claim='The native translation fixture is incomplete.'
 const translated='Fixture dịch tự động chưa hoàn thành.'
 const requests: string[][]=[]
 w.files.set(await pref(),JSON.stringify({autoReviews:false}))
 on('ui.open',()=>({value:{isPlaced:true}}))
 on('agent.spawn',()=>({agentId:'translation-agent',model:'sonnet'}))
 on('tool.call',()=>({result:'fixture'}))
 on('turn.complete',()=>({text:''}))
 on('model.complete',(_$,e)=>{
  if(e.maxTokens===1200)return {value:{isAnswered:true,text:JSON.stringify({
   scores:{correctness:2},findings:[{severity:'high',dimension:'correctness',claim,evidence:'Fixture evidence.'}],
  })}}
  requests.push(JSON.parse(e.prompt))
  return {value:{isAnswered:true,text:JSON.stringify([translated])}}
 })
 await $.agent.spawn({tool_use_id:'translation-spawn',prompt:'Check the fixture.',description:'Check the fixture.',
  subagentType:'general-purpose',parentModel:'sonnet',background:true,fork:false})
 await $.tool.call({tool:'Bash',agentId:'translation-agent',tool_use_id:'translation-check',command:'npm test'})
 await $.turn.complete({agentId:'translation-agent',turnId:'translation-end',isAborted:false,reason:'answer',
  answer:'Fixture checked.',durationMs:5,usage:{input_tokens:1,output_tokens:1,cache_creation_input_tokens:0,cache_read_input_tokens:0,model:'sonnet'}})
 for(let n=0;n<40&&!w.events().some(event=>event.kind==='judge.review');n++){
  await new Promise(resolve=>setTimeout(resolve,10))
 }
 await $.command.run({command:'arbiter',args:''})
 const ui=await mount($,'desktop')
 await ui.press({key:'tab-settings'})
 await ui.press({key:'settings-global'})
 await ui.select({key:'global-language',value:'vi'})
 await ui.press({key:'tab-inbox'})
 expect(await ui.find({key:'toggle-auto-translate'})).toBeDefined()
 expect(requests).toHaveLength(0)
 await ui.press({key:'toggle-auto-translate'})
 for(let n=0;n<40 && !await ui.find({text:translated,exact:false});n++){
  await new Promise(resolve=>setTimeout(resolve,10))
 }
 expect(await ui.find({text:translated,exact:false})).toBeDefined()
 expect(requests).toEqual([[claim]])
 expect(JSON.parse(w.files.get('/fixture-home/.claude/plugins/data/agent-arbiter/v1/display.json')!).autoTranslate).toBe(true)
 await ui.unmount()
})

for(const surface of ['terminal','desktop'] as const){
 test(`the inbox opens from bare arbiter and Settings changes project options and language on ${surface}`,async($,on)=>{
  const w=world(on);on('ui.open',()=>({value:{isPlaced:true}}))
  expect((await $.command.run({command:'arbiter',args:''})).text).toContain('panel opened')
  const ui=await mount($,surface),path=await pref()
  expect(await ui.find({key:'panel-inbox'})).toBeDefined()
  await ui.press({key:'tab-settings'})
  expect(await ui.find({key:'court-mode'})).toBeDefined()
  await ui.select({key:'court-mode',value:'off'})
  await ui.select({key:'court-mode',value:'enforce'})
  expect(JSON.parse(w.files.get(path)!).mode).toBe('enforce')
  await ui.press({key:'toggle-experiment'});await ui.press({key:'toggle-judge'});await ui.press({key:'toggle-lessons'})
  expect(await ui.find({key:'toggle-experiment'})).toBeUndefined()
  expect(JSON.parse(w.files.get(path)!)).toMatchObject({judge:false,lessons:false,lessonExperiment:true})
  await ui.press({key:'settings-global'})
  await ui.select({key:'global-language',value:'vi'})
  expect((await ui.find({key:'settings-project'}))?.text).toBe('Project')
  expect((await ui.find({key:'settings-global'}))?.text).toBe('Global')
  await ui.select({key:'global-language',value:'en'})
  await ui.press({key:'global-enabled'})
  expect((await ui.find({text:'Disabled in Global',exact:false}))?.text).toContain('Disabled in Global')
  await ui.press({key:'global-enabled'})
  await ui.press({key:'settings-system'})
  await ui.press({key:'show-maintenance'})
  await ui.press({key:'check-ledger'})
  expect((await ui.find({text:'Events:',exact:false}))?.text).toContain('Events:')
  await ui.press({key:'settings-project'})
  await ui.press({key:'reset-rules'});await ui.press({key:'cancel-confirm'})
  expect(JSON.parse(w.files.get(path)!).judge).toBe(false)
  await ui.press({key:'reset-rules'});await ui.press({key:'confirm-reset'})
  expect(JSON.parse(w.files.get(path)!)).toMatchObject({judge:false,lessons:false,lessonExperiment:true,rules:[]})
  await ui.press({key:'settings-project'})
  await ui.unmount()
  const reopened=await mount($,surface)
  expect((await reopened.find({key:'toggle-judge'}))?.text).toContain('Off')
  await reopened.unmount()
 })
}

test('native pane release-all requires confirmation and keeps the release reason',async($,on)=>{
 const w=world(on);on('ui.open',()=>({value:{isPlaced:true}}));on('tool.call',()=>({result:'ran'}))
 w.files.set(await pref(),JSON.stringify({rules:[{id:'user:x',action:'file.write',target:'secret/**',effect:'deny'}]}))
 await $.tool.call({tool:'Write',agentId:'one',tool_use_id:'v1',file_path:'/fixture/secret/a',content:'x'})
 await $.tool.call({tool:'Write',agentId:'two',tool_use_id:'v2',file_path:'/fixture/secret/b',content:'x'})
 await $.command.run({command:'arbiter',args:''});const ui=await mount($,'desktop')
 await ui.press({key:'tab-violations'});await ui.press({key:'release-all'})
 expect(w.events().filter(e=>e.kind==='discipline.released')).toHaveLength(0)
 await ui.press({key:'cancel-confirm'});await ui.press({key:'release-all'})
 await ui.input({key:'release-reason',text:'Approved after checking scope'})
 await ui.press({key:'confirm-release-all'})
 const released=w.events().filter(e=>e.kind==='discipline.released')
 expect(released).toHaveLength(1);expect(released[0].data.violationIds).toHaveLength(2)
 expect(released[0].data.reason).toBe('Approved after checking scope')
 expect(released[0].data.source.origin).toBe('ui')
 await ui.unmount()
})

test('native maintenance cancellation does not delete user data or run a privileged command',async($,on)=>{
 const w=world(on);on('ui.open',()=>({value:{isPlaced:true}}))
 w.files.set(await pref(),JSON.stringify({mode:'off',judge:false}))
 await $.command.run({command:'arbiter',args:''});const ui=await mount($,'desktop')
 await ui.press({key:'tab-settings'})
 await ui.press({key:'settings-system'})
 await ui.press({key:'show-maintenance'});await ui.press({key:'purge-project'})
 await ui.press({key:'cancel-confirm'})
 expect(JSON.parse(w.files.get(await pref())!).mode).toBe('off')
 expect(JSON.parse(w.files.get(await pref())!).judge).toBe(false)
 expect((await $.command.run({command:'arbiter',args:'purge all'})).text).toContain('Human composer')
 await ui.unmount()
})

test('native desktop session history opens a recorded agent run', async ($, on) => {
 const w = world(on)
 w.files.set(await pref(), JSON.stringify({ judge: false }))
 on('agent.spawn', () => ({ agentId: 'history-agent', model: 'sonnet' }))
 on('tool.call', () => ({ result: 'fixture' }))
 on('ui.open', () => ({ value: { isPlaced: true } }))
 await $.agent.spawn({ tool_use_id: 'history-spawn', prompt: 'Read a file.', description: 'Read a file.',
  subagentType: 'general-purpose', provider: { plugin: 'engine', tier: 'core' }, parentModel: 'sonnet', background: true, fork: false })
 await $.tool.call({ tool: 'Read', agentId: 'history-agent', tool_use_id: 'history-read', file_path: '/fixture/notes.txt' })
 await $.tool.call({ tool: 'Bash', agentId: 'history-agent', tool_use_id: 'history-bash', command: 'cd . && git log | grep s3cret' })
 await $.tool.call({ tool: 'Skill', agentId: 'history-agent', tool_use_id: 'history-skill', skill: 'superpowers:brainstorming', args: 's3cret' })
 await $.command.run({ command: 'arbiter', args: '' })
 const ui = await mount($, 'desktop')
 await ui.press({ key: 'tab-citizens' })
 expect(await ui.find({ text: 'Agents ›' })).toBeDefined()
 expect((await ui.findAll({ type: 'Svg' })).filter(({ props }) => props.alt === '')).toHaveLength(5)
 expect((await ui.find({ key: 'agent-section-scores' }))?.props.variant).toBe('primary')
 await ui.press({key:'agent-section-history'})
 expect((await ui.find({ key: 'agent-section-history' }))?.props.variant).toBe('primary')
 expect((await ui.find({ key: 'agent-section-scores' }))?.props.variant).toBeUndefined()
 expect(await ui.find({ key: 'run:history-agent' })).toBeDefined()
 await ui.press({ key: 'run:history-agent' })
 expect(await ui.find({ key: 'tool:Read' })).toBeDefined()
 expect(await ui.find({ key: 'tool:Bash' })).toBeDefined()
 expect(await ui.find({ text: 'Commands: git ×1, grep ×1' })).toBeDefined()
 expect(await ui.find({ text: 'Skills: superpowers:brainstorming ×1' })).toBeDefined()
 expect(await ui.find({ text: '3 call(s)' })).toBeDefined()
 expect(await ui.find({ text: '3 succeeded' })).toBeDefined()
 expect(JSON.stringify([...w.files.values()])).not.toContain('s3cret')
 await ui.unmount()
})
