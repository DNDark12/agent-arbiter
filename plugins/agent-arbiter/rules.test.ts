import { test, expect } from 'claude-code/testing'
import { world } from './testing/world'
import { digest } from './hooks/ledger.js'
const pref=async()=>'/fixture-home/.claude/plugins/data/agent-arbiter/v1/projects/'+await digest('/fixture')+'/preferences.json'
const mount=($:any,surface:string,bodyColumns=64)=>$.ui.mount({plugin:'agent-arbiter',surface,component:'Pane',requestId:'arbiter-rules',props:{title:'Agent Arbiter',isFocused:true,bodyColumns,placement:'inline'}})

for(const surface of ['terminal','desktop'] as const){
 test(`compact pane offers builtin switches and custom CRUD on ${surface}`,async($,on)=>{
  const w=world(on);const path=await pref();on('ui.open',()=>({value:{isPlaced:true}}))
  const current=()=>JSON.parse(w.files.get(path) || '{"rules":[],"disabledRules":[]}')
  expect((await $.command.run({command:'arbiter',args:'rules'})).text).toContain('Arbiter panel opened');const ui=await mount($,surface)
  await ui.press({key:'tab-rules'})
  if(surface==='desktop'){
   const icons=(await ui.findAll({type:'Svg'})).filter(({props})=>props.alt==='')
   expect(icons.map(({props})=>[props.width,props.height])).toEqual(Array(5).fill([14,14]))
   expect((await ui.find({key:'tab-rules'}))?.props).toMatchObject({label:'Safety rules',variant:'primary'})
  }else{
   // A narrow terminal keeps the menu on one row by its names alone; a wide one also shows each tab's key.
   expect((await ui.find({key:'tab-rules'}))?.props).toMatchObject({label:'Safety rules',variant:'primary'})
   expect((await ui.find({key:'tab-inbox'}))?.props.hotkey).toBeUndefined()
  }
  expect((await ui.find({key:'refresh-rules'}))?.text).toBe('↻')
  expect((await ui.find({key:'refresh-rules'}))?.props.label).toBe('↻')
  expect((await ui.find({key:'page-next'}))?.text).toBe('›')
  expect((await ui.find({key:'page-next'}))?.props.label).toBe('›')
  expect(await ui.find({key:'page-previous'})).toBeUndefined()
  await ui.press({key:'page-next'})
  expect((await ui.find({key:'page-previous'}))?.text).toBe('‹')
  expect(await ui.find({type:'Text',text:/7–12 \/ /})).toBeDefined()
  await ui.press({key:'page-previous'})
  expect(await ui.find({type:'Text',text:/1–6 \/ /})).toBeDefined()
  expect(await ui.find({key:'rule-action'})).toBeUndefined()
  expect(await ui.find({key:'court-mode'})).toBeUndefined()
  expect(await ui.find({key:'edit:git.force-push'})).toBeUndefined()
  expect(await ui.find({key:'delete:git.force-push'})).toBeUndefined()
  expect(await ui.find({key:'toggle:fs.remove'})).toBeDefined()
  expect(await ui.find({key:'toggle:git.commit'})).toBeUndefined()
  await ui.select({key:'rule-group',value:'file'})
  expect(await ui.find({key:'toggle:fs.remove'})).toBeDefined()
  await ui.select({key:'rule-group',value:'all'})
  await ui.input({key:'rule-search',text:'git.commit'})
  expect(await ui.find({key:'pager-page'})).toBeUndefined()
  await ui.press({key:'toggle:git.commit'});expect(current().enabledRules).toContain('git.commit')
  await ui.press({key:'new-rule'})
  await ui.select({key:'rule-action',value:'file.write'});await ui.input({key:'rule-target',text:'src/**'})
  await ui.select({key:'rule-effect',value:'deny'});await ui.press({key:'add-rule'})
  const id=current().rules[0].id;expect(current().rules[0].target).toBe('src/**')
  expect(await ui.find({key:'rule-action'})).toBeUndefined()
  await ui.press({key:'edit:'+id});await ui.input({key:'rule-target',text:'private/**'})
  await ui.press({key:'save-rule'});expect(current().rules[0]).toMatchObject({id,target:'private/**'})
  await ui.press({key:'delete:'+id});expect(current().rules).toHaveLength(1)
  await ui.press({key:'cancel-confirm'});expect(current().rules).toHaveLength(1)
  await ui.press({key:'delete:'+id});await ui.press({key:'confirm-delete'})
  expect(current().rules).toHaveLength(0)
  await ui.press({key:'tab-settings'});await ui.select({key:'court-mode',value:'observe'})
  expect(current().mode).toBe('observe')
  await ui.unmount()
 })
}
test('pane exposes persistence failures and preserves unsaved editor input',async($,on)=>{
 world(on,true);const ui=await mount($,'desktop');await ui.press({key:'tab-rules'});await ui.press({key:'new-rule'})
 await ui.input({key:'rule-target',text:'private/**'});await ui.press({key:'add-rule'})
 expect((await ui.find({text:'Not done',exact:false}))?.text).toContain('Not done')
 expect(await ui.find({key:'rule-target'})).toBeDefined();await ui.unmount()
})
test('opening pane with corrupt preferences can recover without a prior cached context',async($,on)=>{
 const w=world(on);w.files.set(await pref(),'not json');on('ui.open',()=>({value:{isPlaced:true}}))
 expect((await $.command.run({command:'arbiter',args:'rules'})).text).not.toContain('failed')
 const ui=await mount($,'desktop');expect(await ui.find({key:'reset-rules'})).toBeDefined()
 await ui.press({key:'reset-rules'});expect(w.files.get(await pref())).toBe('not json')
 await ui.press({key:'confirm-reset'});expect(JSON.parse(w.files.get(await pref())!).rules).toEqual([])
 await ui.unmount()
})

test('the Rules tab lists trusted folders and removing one makes the gate ask again',async($,on)=>{
 const w=world(on);const path=await pref();on('ui.open',()=>({value:{isPlaced:true}}))
 w.files.set(path,JSON.stringify({trustedFolders:['/work/notes']}))
 await $.command.run({command:'arbiter',args:'rules'});const ui=await mount($,'desktop')
 await ui.press({key:'tab-rules'})
 expect(await ui.find({type:'Text',text:'/work/notes'})).toBeDefined()
 await ui.press({key:'untrust:/work/notes'})
 expect(JSON.parse(w.files.get(path)!).trustedFolders).toBeUndefined()
 expect(await ui.find({key:'untrust:/work/notes'})).toBeUndefined()
 await ui.unmount()
})

test('status uses a table in editors and on Desktop, and plain text in a terminal',async($,on)=>{
  world(on)
  let surfaces:string[]=[]
  on('session.surfaces' as any,()=>({value:surfaces}))
  const editor=(await $.command.run({command:'arbiter',args:'help commands'})).text
  expect(editor).toContain('- `/arbiter rules`')
  expect((await $.command.run({command:'arbiter',args:'status'})).text).toContain('| Metric | Count |\n| --- | ---: |')
  surfaces=['terminal']
  expect((await $.command.run({command:'arbiter',args:'status'})).text).toMatch(/^Agent Arbiter · enforce\nEvents: /)
  surfaces=['desktop','terminal']
  expect((await $.command.run({command:'arbiter',args:'status'})).text).toContain('| Metric | Count |\n| --- | ---: |')
})

test('a wide terminal pane shows the key of each tab, and VS Code draws every tab',async($,on)=>{
  world(on);on('ui.open',()=>({value:{isPlaced:true}}))
  await $.command.run({command:'arbiter',args:'rules'})
  const wide=await mount($,'terminal',80)
  expect((await wide.findAll({type:'Button'})).filter(({props})=>/^[1-5]$/.test(String(props.hotkey))).map(({props})=>props.hotkey+' '+props.label))
    .toEqual(['1 Inbox','2 Agents','3 Violations','4 Safety rules','5 Settings'])
  await wide.unmount()
  const code=await mount($,'vscode',64)
  for(const tab of ['agents','violations','rules','settings','inbox'].map(name=>name==='agents'?'citizens':name)){
    await code.press({key:'tab-'+tab})
    expect((await code.find({key:'tab-'+tab}))?.props.variant).toBe('primary')
    expect(await code.find({type:'Text',text:/Operation failed|unavailable/i})).toBeUndefined()
  }
  await code.unmount()
})
