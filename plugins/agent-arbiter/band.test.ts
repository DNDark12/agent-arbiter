import { test, expect, mock } from 'claude-code/testing'
import { world } from './testing/world'
import { digest } from './hooks/ledger.js'

const preferences = async () => '/fixture-home/.claude/plugins/data/agent-arbiter/v1/projects/' + await digest('/fixture') + '/preferences.json'
const BAND = { plugin: 'agent-arbiter', component: 'AbovePrompt',
  props: { hasSurvey: false, isCollapsed: false, isWorking: false, bodyColumns: 90, maxRows: 8, scroll: { offset: 0, bodyRows: 8 }, view: {} } } as const
const PANE = { plugin: 'agent-arbiter', component: 'Pane', requestId: 'arbiter-rules',
  props: { title: 'Agent Arbiter', isFocused: true, bodyColumns: 80, placement: 'inline' } } as const

test('a new detention shows in the band once, flashes, and Open goes to it without a chat line', async ($, on) => {
  const w = world(on)
  w.files.set(await preferences(), JSON.stringify({ rules: [{ id: 'user:secret', action: 'file.write', target: 'secrets/**', effect: 'jail' }] }))
  const toasts: string[] = [], opened: string[] = [], ran: string[] = []
  on('agent.spawn', () => ({ agentId: 'j-child', model: 'sonnet' }))
  on('tool.call', () => ({ result: 'ran' }))
  on('ui.toast', (_$, e) => { toasts.push(e.text); return { value: undefined } })
  on('ui.open', (_$, e) => { opened.push(e.id); return { value: { isPlaced: true } } })
  // Beneath the plugins: a command another plugin's hook ran would land here.
  on('command.run', (_$, e) => { ran.push(e.command); return { text: '' } })
  const settle = async (done: () => boolean) => { for (let n = 0; n < 400 && !done(); n++) await new Promise(resolve => setTimeout(resolve, 2)) }
  await $.agent.spawn({ tool_use_id: 'band-spawn', prompt: 'Read the fixture.', description: 'Read the fixture.',
    subagentType: 'general-purpose', provider: { plugin: 'engine', tier: 'core' }, parentModel: 'sonnet', background: true, fork: false })

  // Nothing waits yet: the band counts in the background, then shows only the agent at work.
  let band = await $.ui.mount({ ...BAND, surface: 'desktop' })
  await band.unmount()
  for (let n = 0; n < 20; n++) await new Promise(resolve => setTimeout(resolve, 2))
  band = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect(await band.find({ key: 'band-toggle-jail' })).toBeUndefined()
  expect((await band.findAll({ type: 'Svg' })).map(graphic => graphic.props.alt)).toContain('0 of 1 agents in this session done')
  await band.unmount()

  expect((await $.tool.call({ tool: 'Write', agentId: 'j-child', tool_use_id: 'jw', file_path: '/fixture/secrets/key', content: 'x' })).deny).toContain('locked')
  await settle(() => toasts.length > 0)
  expect(toasts.at(-1)).toContain('1 agent(s) locked')

  // The Desktop footer renders the button label even when it drops custom art.
  const footer = await $.ui.mount({ plugin: 'agent-arbiter', surface: 'desktop', component: 'SessionMode', props: { modes: [] } })
  expect((await footer.find({ key: 'arbiter-footer-jail' }))?.props.label).toBe('⊖ 1')
  await footer.press({ key: 'arbiter-footer-jail' })
  const locks = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await locks.find({ key: 'violation-filter' }))?.props.value).toBe('active')
  await locks.unmount()
  await footer.press({ key: 'arbiter-footer-mode' })
  const settings = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await settings.find({ key: 'court-mode' })).toBeDefined()
  await settings.unmount()
  opened.length = 0
  await footer.unmount()
  const terminalFooter = await $.ui.mount({ plugin: 'agent-arbiter', surface: 'terminal', component: 'SessionMode', props: { modes: [] } })
  expect((await terminalFooter.find({ type: 'Text', text: '⊖ 1' }))?.text).toBe('⊖ 1')
  expect(await terminalFooter.findAll({ type: 'Svg' })).toHaveLength(0)
  await terminalFooter.unmount()
  band = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect((await band.findAll({ type: 'Svg' })).map(graphic => graphic.props.alt)).toContain('1 agent(s) locked')
  const flashing = (await band.findAll({ type: 'Svg' })).filter(graphic => graphic.props.isInteractive)
  expect(flashing.map(graphic => graphic.props.alt)).toEqual(['1 agent(s) locked'])
  expect(String(flashing[0]?.props.source)).toMatch(/prefers-reduced-motion: no-preference/)
  // The desktop's pointer region leaves the visible artwork underneath.
  expect((await band.find({ key: 'band-hit-jail' }))?.props).toMatchObject({position:'absolute',top:0,right:0,bottom:0,left:0})
  expect(await band.find({ type: 'Text', text: '1 locked', exact:false })).toBeDefined()
  expect(await band.find({ key: 'progress-tree-jail' })).toBeUndefined()
  await band.resize({in:'band-toggle-jail',columns:76,rows:1})
  await band.pointer({in:'band-toggle-jail',type:'down',button:'left',x:45,y:0})
  await band.pointer({in:'band-toggle-jail',type:'up',button:'left',x:45,y:0})
  expect(await band.find({ key: 'progress-tree-jail' })).toBeDefined()
  await band.key({in:'band-toggle-jail',key:'return'})
  expect(await band.find({ key: 'progress-tree-jail' })).toBeUndefined()
  await band.press({ key: 'band-open' })
  await settle(() => opened.length > 0)
  expect(opened).toEqual(['arbiter-rules'])
  expect(ran).toEqual([])
  await band.unmount()

  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await pane.find({ key: 'panel-inbox' })).toBeDefined()
  await pane.press({ key: 'overview-jail' })
  expect((await pane.find({ key: 'violation-filter' }))?.props.value).toBe('active')
  await pane.unmount()

  // Closed by the person, the band stays closed until something new waits.
  band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await band.find({ type: 'Text', text: '⊖' }))?.text).toBe('⊖')
  expect((await band.find({ key: 'band-toggle-jail' }))?.text).toContain('1 locked')
  await band.press({ key: 'band-hide' })
  expect(await band.find({ key: 'band-open' })).toBeUndefined()
  await band.unmount()
})

test('the rule that stopped a call, and what came of it, shows under its row', async ($, on) => {
  const w = world(on)
  w.files.set(await preferences(), JSON.stringify({ rules: [{ id: 'user:secret', action: 'file.write', target: 'secrets/**', effect: 'deny' }] }))
  on('tool.call', () => ({ result: 'ran' }))
  await $.tool.call({ tool: 'Write', tool_use_id: 'denied-call', file_path: '/fixture/secrets/key', content: 'x' })
  await $.tool.call({ tool: 'Write', tool_use_id: 'plain-call', file_path: '/fixture/src/a.js', content: 'x' })
  const row = (id: string) => ({ plugin: 'agent-arbiter', surface: 'desktop', component: 'ToolUse',
    props: { tool_use_id: id, tool: 'Write', input: {}, isRunning: false, isErrored: true, isInterrupted: false } } as const)
  let ui = await $.ui.mount(row('denied-call'))
  const note = await ui.find({ type: 'Text', text: /⚖/ })
  expect(note?.text).toBe('⚖︎ your rule · blocked by rule')
  expect(note?.props.color).toBe('#F7B74E')
  await ui.unmount()
  ui = await $.ui.mount(row('plain-call'))
  expect(await ui.find({ type: 'Text', text: /⚖/ })).toBeUndefined()
  await ui.unmount()
})

test('the right-click menu opens the panel in place', async ($, on) => {
  world(on)
  const opened: string[] = []
  on('ui.open', (_$, e) => { opened.push(e.id); return { value: { isPlaced: true } } })
  const menu = await $.ui.mount({ plugin: 'agent-arbiter', component: 'ContextMenu', surface: 'desktop', props: {} })
  await menu.press({ key: 'arbiter-open' })
  for (let n = 0; n < 50 && !opened.length; n++) await new Promise(resolve => setTimeout(resolve, 1))
  expect(opened).toEqual(['arbiter-rules'])
  await menu.unmount()
})

test('a list too long for the band opens to every row, and each row answers its own press', async ($, on) => {
  const w = world(on)
  mock.clock(on)
  w.files.set(await preferences(), JSON.stringify({ checklist: true, rules: [{ id: 'user:secret', action: 'file.write', target: 'secrets/**', effect: 'jail' }] }))
  on('agent.spawn', () => ({ agentId: 'j-child', model: 'sonnet' }))
  on('tool.call', () => ({ result: 'ran' }))
  on('ui.toast', () => ({ value: undefined }))
  on('session.start', (_$, e) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: '/fixture', surface: null, isInteractive: false })
  await $.agent.spawn({ tool_use_id: 'band-spawn', prompt: 'Read.', description: 'Read.', subagentType: 'general-purpose',
    provider: { plugin: 'engine', tier: 'core' }, parentModel: 'sonnet', background: true, fork: false })
  await $.tool.call({ tool: 'Write', agentId: 'j-child', tool_use_id: 'jw', file_path: '/fixture/secrets/key', content: 'x' })
  await $.tool.call({ tool: 'mcp__agent-arbiter__session_progress', tool_use_id: 'tasks', tasks: [{ id: 'one', label: 'Check', status: 'in_progress' }] } as any)
  const small = { ...BAND, surface: 'desktop', props: { ...BAND.props, maxRows: 3 } } as const
  let band = await $.ui.mount(small)
  for (let n = 0; n < 40; n++) await new Promise(resolve => setTimeout(resolve, 2))
  await band.unmount()
  band = await $.ui.mount(small)
  await band.advance(700)
  await band.advance(32)
  await band.press({ key: 'band-list' })
  await band.advance(600)
  await band.advance(32)
  expect(await band.find({ key: 'band-toggle-checklist' })).toBeUndefined()
  expect((await band.find({ key: 'band-more-rows' }))?.props.label).toBe('+2 more')
  await band.press({ key: 'band-more-rows' })
  await band.resize({ in: 'band-toggle-checklist', columns: 76, rows: 1 })
  await band.pointer({ in: 'band-toggle-checklist', type: 'up', button: 'left', x: 45, y: 0 })
  expect(await band.find({ key: 'progress-tree-checklist' })).toBeDefined()
  await band.unmount()
})

test('the inbox stays compact when clear and opens a detained agent’s docket', async ($, on) => {
  const w = world(on)
  w.files.set(await preferences(), JSON.stringify({ rules: [{ id: 'user:secret', action: 'file.write', target: 'secrets/**', effect: 'jail' }] }))
  on('tool.call', () => ({ result: 'ran' }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.toast', () => ({ value: undefined }))
  let pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  for (let n = 0; n < 20; n++) await new Promise(resolve => setTimeout(resolve, 2))
  await pane.unmount()
  pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await pane.find({ key: 'panel-inbox' })).toBeDefined()
  expect((await pane.find({ type: 'Text', text: 'You’re all caught up.' }))?.text).toBe('You’re all caught up.')
  await pane.unmount()

  await $.tool.call({ tool: 'Write', agentId: 'j-child', tool_use_id: 'jw', file_path: '/fixture/secrets/key', content: 'x' })
  for (let n = 0; n < 40; n++) await new Promise(resolve => setTimeout(resolve, 2))
  pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect((await pane.find({ type: 'Text', text: '⊖ Locked agents' }))?.props.color).toBe('#F76E72')
  expect(await pane.find({ type: 'Text', text: 'You’re all caught up.' })).toBeUndefined()
  await pane.press({ key: 'overview-jail' })
  expect((await pane.find({ key: 'violation-filter' }))?.props.value).toBe('active')
  await pane.unmount()
})

test('the open list releases a detainee in place, after the person says so once more', async ($, on) => {
  const w = world(on)
  w.files.set(await preferences(), JSON.stringify({ rules: [{ id: 'user:secret', action: 'file.write', target: 'secrets/**', effect: 'jail' }] }))
  const answers = ['Keep locked', 'Unlock']
  on('agent.spawn', () => ({ agentId: 'j-child', model: 'sonnet' }))
  on('tool.call', (_$, e: any) => e.tool === 'AskUserQuestion'
    ? { result: { questions: e.questions, answers: { [e.questions[0].question]: answers.shift() } } }
    : { result: 'ran' })
  on('ui.toast', () => ({ value: undefined }))
  const settle = async (done: () => boolean) => { for (let n = 0; n < 400 && !done(); n++) await new Promise(resolve => setTimeout(resolve, 2)) }
  await $.agent.spawn({ tool_use_id: 'band-spawn', prompt: 'Read.', description: 'Read.', subagentType: 'general-purpose',
    provider: { plugin: 'engine', tier: 'core' }, parentModel: 'sonnet', background: true, fork: false })
  let band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  await band.unmount()
  for (let n = 0; n < 20; n++) await new Promise(resolve => setTimeout(resolve, 2))
  await $.tool.call({ tool: 'Write', agentId: 'j-child', tool_use_id: 'jw', file_path: '/fixture/secrets/key', content: 'x' })
  await settle(() => w.events().some(e => e.kind === 'discipline.violation'))
  for (let n = 0; n < 40; n++) await new Promise(resolve => setTimeout(resolve, 2))
  band = await $.ui.mount({ ...BAND, surface: 'terminal' })
  await band.press({ key: 'band-toggle-jail' })
  // Its details are the penalties in force, where each can be lifted.
  await band.press({ key: 'band-open' })
  for (let n = 0; n < 40; n++) await new Promise(resolve => setTimeout(resolve, 2))
  const pane = await $.ui.mount({ ...PANE, surface: 'desktop' })
  for (let n = 0; n < 40; n++) await new Promise(resolve => setTimeout(resolve, 2))
  expect((await pane.find({ key: 'violation-filter' }))?.props.value).toBe('active')
  await pane.unmount()
  const release = (await band.findAll({ type: 'Button' })).find(node => String(node.props.key ?? node.key).startsWith('release:'))
  expect(release).toBeDefined()
  const key = String(release!.props.key ?? release!.key)
  await band.press({ key })
  for (let n = 0; n < 40; n++) await new Promise(resolve => setTimeout(resolve, 2))
  expect(w.events().some(e => e.kind === 'discipline.released')).toBe(false)
  await band.press({ key })
  await settle(() => w.events().some(e => e.kind === 'discipline.released'))
  expect(w.events().find(e => e.kind === 'discipline.released')?.data.source.origin).toBe('ui')
  await band.unmount()
})

test('the time beside a working agent counts in the band without a hook running', async ($, on) => {
  world(on)
  const opened: string[] = []
  on('ui.open', (_$, e) => { opened.push(e.id); return { value: { isPlaced: true } } })
  on('agent.spawn', () => ({ agentId: 'clock-child', model: 'sonnet' }))
  await $.agent.spawn({ tool_use_id: 'clock-spawn', prompt: 'Read the fixture.', description: 'Read the fixture.',
    subagentType: 'general-purpose', provider: { plugin: 'engine', tier: 'core' }, parentModel: 'sonnet', background: true, fork: false })
  await (await $.ui.mount({ ...BAND, surface: 'desktop' })).unmount()
  for (let n = 0; n < 20; n++) await new Promise(resolve => setTimeout(resolve, 2))
  const band = await $.ui.mount({ ...BAND, surface: 'desktop' })
  await band.key({ in: 'band-toggle-agents', key: 'return' })
  expect(await band.find({ key: 'strip:clock-child' })).toBeDefined()
  expect((await band.find({ key: 'strip-stats:clock-child' }))?.props.width)
    .toBe((await band.find({ key: 'actions' }))?.props.width)
  const time = async () => (await band.find({ in: 'strip-time:clock-child', type: 'Text' }))?.text ?? ''
  const before = await time()
  expect(before).toMatch(/^\d+s$/)
  await new Promise(resolve => setTimeout(resolve, 2100))
  await band.advance(2000)
  const after = await time(), seconds = (text: string) => Number(/(\d+)s$/.exec(text)?.[1])
  expect(seconds(after) - seconds(before)).toBeGreaterThan(1)
  await band.resize({ in: 'strip:clock-child', columns: 42, rows: 1 })
  await band.pointer({ in: 'strip:clock-child', type: 'up', button: 'left', x: 36, y: 0 })
  expect(opened).toEqual(['arbiter-rules'])
  await band.unmount()
})

test('VS Code and the terminal open the agents under the band by a press', async ($, on) => {
  world(on)
  on('agent.spawn', () => ({ agentId: 'code-child', model: 'sonnet' }))
  await $.agent.spawn({ tool_use_id: 'code-spawn', prompt: 'Read the fixture.', description: 'Read the fixture.',
    subagentType: 'general-purpose', provider: { plugin: 'engine', tier: 'core' }, parentModel: 'sonnet', background: true, fork: false })
  for (const surface of ['vscode', 'terminal'] as const) {
    await (await $.ui.mount({ ...BAND, surface })).unmount()
    for (let n = 0; n < 20; n++) await new Promise(resolve => setTimeout(resolve, 2))
    const band = await $.ui.mount({ ...BAND, surface })
    expect(await band.find({ key: 'strip:code-child' })).toBeUndefined()
    await band.press({ key: 'band-toggle-agents' })
    expect(await band.find({ key: 'strip:code-child' })).toBeDefined()
    await band.press({ key: 'band-toggle-agents' })
    await band.unmount()
  }
  // Holding the keyboard, the terminal's actions answer to their letters.
  const held = await $.ui.mount({ ...BAND, surface: 'terminal', props: { ...BAND.props, isFocused: true } })
  expect((await held.find({ key: 'band-hide' }))?.props).toMatchObject({ label: 'Hide', hotkey: 'h' })
  await held.press({ key: 'band-hide' })
  expect(await held.find({ key: 'band-hide' })).toBeUndefined()
  await held.unmount()
})

test('a background command shows in the band by name and running time, on the desktop and in a terminal', async ($, on) => {
  world(on)
  const opened: string[] = []
  on('ui.open', (_$, e) => { opened.push(e.id); return { value: { isPlaced: true } } })
  on('tool.call', (_$, e) => ({ result: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'task-' + e.tool_use_id } }))
  await $.tool.call({ tool: 'Bash', tool_use_id: 'sweeps', command: 'sleep 60', description: 'Run the randomised sweeps on the final code', run_in_background: true })
  for (const surface of ['desktop', 'terminal'] as const) {
    let band = await $.ui.mount({ ...BAND, surface })
    for (let n = 0; n < 400 && !(await band.find({ key: 'background:task-sweeps' })); n++) {
      await band.unmount()
      await new Promise(resolve => setTimeout(resolve, 2))
      band = await $.ui.mount({ ...BAND, surface })
    }
    expect(await band.find({ key: 'background:task-sweeps' })).toBeDefined()
    expect(await band.find({ text: 'Run the randomised sweeps on the final code' })).toBeDefined()
    expect(await band.find({ key: 'command-time:background:task-sweeps' })).toBeDefined()
    expect(await band.find({ key: 'band-hide' })).toBeDefined()
    // The panel is one press away, whatever the band shows.
    await band.press({ key: 'band-open' })
    for (let n = 0; n < 400 && !opened.length; n++) await new Promise(resolve => setTimeout(resolve, 2))
    expect(opened).toEqual(['arbiter-rules'])
    opened.length = 0
    await band.unmount()
  }
})

test('a new Desktop agent grows the band while the existing strip retains its click target', async ($, on) => {
  const w = world(on)
  const clock = mock.clock(on)
  w.files.set(await preferences(), JSON.stringify({ mode: 'observe', effects: true }))
  const opened: string[] = []
  on('ui.open', (_$, e) => { opened.push(e.id); return { value: { isPlaced: true } } })
  on('agent.spawn', (_$, e) => ({ agentId: e.tool_use_id, model: 'sonnet' }))
  const spawn = (id: string, description: string) => $.agent.spawn({ tool_use_id: id, prompt: description, description,
    subagentType: 'general-purpose', provider: { plugin: 'engine', tier: 'core' }, parentModel: 'sonnet', background: true, fork: false })
  await spawn('motion-older', 'Older fixture agent')
  await (await $.ui.mount({ ...BAND, surface: 'desktop' })).unmount()
  for (let n = 0; n < 25; n++) await new Promise(resolve => setTimeout(resolve, 2))
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  await ui.key({ in: 'band-toggle-agents', key: 'return' })
  const motion = 'band-motion:agents'
  expect(await ui.find({ key: motion })).toBeDefined()
  // Desktop draws no Client under one row, so the ruler carries one more row than the list takes.
  const height = async () => (await ui.drawn({ in: motion })).props.height - 1
  expect(await height()).toBe(0)
  await ui.advance(32)
  expect(await height()).toBeGreaterThan(0)
  await ui.advance(400)
  await ui.advance(32)
  const initial = await height()
  await spawn('motion-newer', 'Newer fixture agent')
  for (let n = 0; n < 50 && !await ui.find({ key: 'strip:motion-newer' }); n++) {
    await clock.advance(20)
    await new Promise(resolve => setTimeout(resolve, 2))
  }
  expect(await height()).toBe(initial)
  await ui.advance(128)
  expect(await height()).toBeGreaterThan(initial)
  await ui.resize({ in: 'strip:motion-older', columns: 76, rows: 1 })
  await ui.pointer({ in: 'strip:motion-older', type: 'up', button: 'left', x: 3, y: 0 })
  expect(opened).toEqual(['arbiter-rules'])
  await ui.advance(480)
  await ui.advance(32)
  const strips = (await ui.findAll({ type: 'Svg' })).map(svg => String(svg.props.alt)).filter(alt => alt.includes('fixture agent'))
  expect(strips.map(alt => alt.split(' · ')[0])).toEqual(['Newer fixture agent', 'Older fixture agent'])
  // Folding slides the same rows away, and a press on the way turns it back from where it is.
  const full = await height()
  await ui.key({ in: 'band-toggle-agents', key: 'return' })
  expect(await height()).toBe(full)
  await ui.advance(96)
  const folding = await height()
  expect(folding).toBeGreaterThan(0)
  expect(folding).toBeLessThan(full)
  await ui.key({ in: 'band-toggle-agents', key: 'return' })
  expect(await height()).toBe(folding)
  await ui.advance(400)
  await ui.advance(32)
  expect(await height()).toBe(full)
  await ui.key({ in: 'band-toggle-agents', key: 'return' })
  await ui.advance(400)
  await ui.advance(32)
  expect(await ui.find({ key: 'agent-strips' })).toBeUndefined()
  await ui.unmount()
})
