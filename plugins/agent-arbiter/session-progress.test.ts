import { expect, mock, test } from 'claude-code/testing'
import type { PluginTier } from 'claude-code'
import { digest } from './hooks/ledger.js'
import { world } from './testing/world'

const config = async () => '/fixture-home/.claude/plugins/data/agent-arbiter/v1/projects/' + await digest('/fixture') + '/preferences.json'
const pane = { plugin: 'agent-arbiter', surface: 'desktop', component: 'Pane', requestId: 'arbiter-rules',
  props: { title: 'Agent Arbiter', isFocused: true, bodyColumns: 68, placement: 'inline' } } as const
const band = { hasSurvey: false, isCollapsed: false, isWorking: false, bodyColumns: 70, maxRows: 6,
  scroll: { offset: 0, bodyRows: 6 }, view: {} } as const

test('a check failure and its successful retry reach the desktop history while context comes from the engine', async ($, on) => {
  const w = world(on)
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('session.cwd', () => ({ value: '/fixture' }))
  on('session.usage', () => ({ value: { context: { window: 100, percent: 85 } } }))
  on('tool.call', (_$, e) => e.tool_use_id === 'fail-check'
    ? { isError: true, result: 'Exit code 1\nprivate output' }
    : { result: { stdout: 'private output', stderr: '', interrupted: false } })
  const run = (key: string, file: string) => $.tool.call({ tool: 'Bash', tool_use_id: key, command: 'npm test -- ' + file })
  await run('fail-check', 'fixture-a')
  await run('different', 'fixture-b')
  await $.command.run({ command: 'arbiter', args: '' })
  const ui = await $.ui.mount(pane)
  await ui.press({ key: 'tab-citizens' })
  await ui.press({key:'agent-section-history'})
  await ui.press({ key: 'history-checks' })
  expect(await ui.find({ text: 'npm test · Failed', exact: false })).toBeDefined()
  expect(await ui.find({ text: 'Context 85% full' })).toBeDefined()
  await run('retry-check', 'fixture-a')
  for (let n = 0; n < 20 && !await ui.find({ text: 'Passed on retry', exact: false }); n++) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  expect(await ui.find({ text: 'Passed on retry', exact: false })).toBeDefined()
  expect(await ui.find({ text: '2 attempts', exact: false })).toBeDefined()
  expect(JSON.stringify(w.events())).not.toContain('private output')
  expect(JSON.stringify(w.events())).not.toContain('fixture-a')
  await ui.unmount()
})

test('an Arbiter prompt appears in Inbox while open and its interval is recorded when dismissed', async ($, on) => {
  const w = world(on)
  mock.clock(on, { now: Date.now() })
  on('session.surfaces', () => ({ value: ['desktop'] }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  const started = Promise.withResolvers<void>(), answer = Promise.withResolvers<void>()
  let dispatched = false
  on('tool.call', async (_$, e) => {
    if (e.tool !== 'AskUserQuestion') { dispatched = true; return { result: 'ran' } }
    started.resolve()
    await answer.promise
    return { deny: 'fixture dismissed' }
  })
  const ui = await $.ui.mount(pane)
  const call = $.tool.call({ tool: 'Bash', tool_use_id: 'fixture-approval', command: 'git reset --hard' })
  try {
    await started.promise
    expect(await ui.find({ text: 'Arbiter approval', exact: false })).toBeDefined()
  } finally {
    answer.resolve()
  }
  expect((await call).deny).toBeDefined()
  expect(dispatched).toBe(false)
  expect(await ui.find({ text: 'Arbiter approval', exact: false })).toBeUndefined()
  expect(w.events().filter(event => event.kind === 'progress.wait')).toHaveLength(1)
  await ui.unmount()
})

test('a completed checklist opens its tasks from the desktop band and Session History', async ($, on) => {
  const w = world(on)
  w.files.set(await config(), JSON.stringify({ mode: 'observe', checklist: true }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  const report = await $.tool.call({ tool: 'mcp__agent-arbiter__session_progress', tool_use_id: 'checklist-fixture', tasks: [
    { id: 'read', label: 'Read fixture', stage: 'QA', status: 'completed' },
    { id: 'verify', label: 'Verify fixture', status: 'completed' },
    { id: 'finish', label: 'Finish fixture', status: 'completed' },
  ] })
  expect(report.result).toBe('3/3')

  const bandView = { plugin: 'agent-arbiter', surface: 'desktop', component: 'AbovePrompt' } as const
  const expanded = await $.ui.mount({ ...bandView, props: band })
  await expanded.key({ in: 'band-toggle-checklist', key: 'return' })
  expect(await expanded.find({ text: 'QA · Read fixture' })).toBeDefined()
  expect(await expanded.find({ text: 'Finish fixture' })).toBeDefined()
  expect((await expanded.findAll({ type: 'Svg' })).map(graphic => graphic.props.alt)).toContain('Finish fixture · Done')
  await expanded.unmount()

  const narrow = await $.ui.mount({ ...bandView, props: { ...band, maxRows: 2 } })
  expect(await narrow.find({ text: 'Finish fixture' })).toBeUndefined()
  await narrow.press({ key: 'band-more' })
  const history = await $.ui.mount(pane)
  expect(await history.find({ key: 'agent-view-history' })).toBeDefined()
  expect(await history.find({ text: 'Verify fixture · Done' })).toBeDefined()
  await history.press({ key: 'session-checklist-toggle' })
  expect(await history.find({ text: 'Verify fixture · Done' })).toBeUndefined()
  await narrow.key({ in: 'band-toggle-checklist', key: 'return' })
  await narrow.press({ key: 'band-open' })
  expect(await history.find({ text: 'Verify fixture · Done' })).toBeDefined()
  await history.unmount()
  await narrow.unmount()
})

for (const tier of ['prepend', 'append'] as const satisfies readonly PluginTier[]) {
  for (const composition of ['own row', 'wrap next'] as const) {
    test(`native prompt rows coexist with a ${tier} mod using ${composition}`, {
      plugins: composition === 'own row' ? [{
        name: 'compat-progress', tier,
        register(on) {
          on('ui.render', { component: 'AbovePrompt' }, ($, e, next) => {
            if (e.props.hasSurvey) return next(e)
            const h = $.ui.resolve(e)
            return h.Text({ key: 'compat-progress-row', children: 'Other progress' })
          })
        },
      }] : [{
        name: 'compat-progress', tier,
        register(on) {
          on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
            if (e.props.hasSurvey) return next(e)
            const h = $.ui.resolve(e), below = await next(e)
            return h.Box({ flexDirection: 'column', children: [
              h.Text({ key: 'compat-progress-row', children: 'Other progress' }),
              ...(below ? [below] : []),
            ] })
          })
        },
      }],
    }, async ($, on) => {
      const w = world(on)
      mock.clock(on, { now: Date.now() })
      w.files.set(await config(), JSON.stringify({ rules: [{ id: 'user:fixture', action: 'file.write', target: 'private/**', effect: 'jail' }] }))
      on('tool.call', () => ({ result: 'fixture' }))
      on('ui.toast', () => ({ value: undefined }))
      await $.tool.call({ tool: 'Write', agentId: 'fixture-agent', tool_use_id: 'hold', file_path: '/fixture/private/file', content: 'fixture' })
      const ui = await $.ui.mount(pane)
      await ui.press({ key: 'refresh-rules' })
      await ui.unmount()
      for (const surface of ['desktop', 'terminal'] as const) {
        const joined = await $.ui.mount({ plugin: 'agent-arbiter', surface, component: 'AbovePrompt', props: band })
        const tree = JSON.stringify(await joined.drawn())
        expect(tree).toContain('band-toggle-jail')
        expect(tree).toContain('Other progress')
        expect(tree.indexOf('Other progress') < tree.indexOf('band-toggle-jail')).toBe(tier === 'prepend')
        await joined.unmount()
        const survey = await $.ui.mount({ plugin: 'agent-arbiter', surface, component: 'AbovePrompt',
          props: { ...band, hasSurvey: true } })
        expect(await survey.find({ key: 'band-toggle-jail' })).toBeUndefined()
        await survey.unmount()
      }
    })
  }
}

test('the first Desktop plan opens from empty and later batches grow the same checklist', async ($, on) => {
  const w = world(on)
  mock.clock(on)
  w.files.set(await config(), JSON.stringify({ mode: 'observe', checklist: true, effects: true }))
  on('tool.call', () => ({ result: 'shown' }))
  const plan = (id: string, fields: Record<string, unknown>) => $.tool.call({
    tool: 'mcp__ccd_turn__update_plan', tool_use_id: id, ...fields,
  } as any)
  const first = { content: 'Read plan fixture', status: 'in_progress' }
  const ui = await $.ui.mount({ plugin: 'agent-arbiter', surface: 'desktop', component: 'AbovePrompt', props: band })
  expect(await ui.find({ key: 'band-toggle-checklist' })).toBeUndefined()
  const motion = 'band-motion:checklist'
  // Desktop draws no Client under one row, so the ruler carries one more row than the list takes.
  const height = async () => (await ui.drawn({ in: motion })).props.height - 1
  const initial = [first, ...['Fixture B', 'Fixture C', 'Fixture D'].map(content => ({ content, status: 'pending' }))]
  await plan('first-native-plan', { items: initial })
  expect(await ui.find({ key: 'band-toggle-checklist' })).toBeDefined()
  expect(await height()).toBe(0)
  expect(Object.keys(await visibleMotionRows(ui, 0))).toEqual([])
  const openingPlan = (await ui.find({ key: motion })).props.props
  expect(openingPlan.from).toBe(1)
  expect(openingPlan.ms).toBeLessThanOrEqual(320)
  const ruler = (await ui.find({ key: 'progress-tree-checklist' })).children[0]
  expect(ruler.props.marginBottom).toBe(-2)
  await ui.advance(16)
  expect(await height()).toBeGreaterThan(0)
  await ui.advance(16)
  const opening = await height()
  expect(opening).toBeGreaterThan(0)
  expect(Object.keys(await visibleMotionRows(ui, opening))).toEqual(['Read plan fixture · Running'])
  await ui.advance(500)
  await ui.advance(32)
  const start = await height()
  expect(start).toBeGreaterThan(opening)
  await plan('batch-native-tasks', { items: [
    ...initial, { content: 'Fixture E', status: 'pending' },
  ] })
  expect(await height()).toBe(start)
  await ui.advance(160)
  const halfway = await height()
  expect(halfway).toBeGreaterThan(start)
  await ui.advance(500)
  await ui.advance(32)
  const expanded = await height()
  expect(expanded).toBeGreaterThan(halfway)
  expect((await ui.findAll({ type: 'Svg' })).map(svg => svg.props.alt)).toEqual(expect.arrayContaining([
    'Read plan fixture · Running', 'Fixture B · Pending', 'Fixture C · Pending', 'Fixture D · Pending', 'Fixture E · Pending',
  ]))
  await plan('native-promotion', { done: [1], start: 2 })
  await ui.advance(600)
  await ui.advance(32)
  const items = (await ui.findAll({ type: 'Svg' })).map(svg => String(svg.props.alt)).filter(alt => alt.includes('Fixture') || alt.includes('Read plan fixture'))
  expect(items[0]).toBe('Fixture B · Running')
  expect(items.at(-1)).toBe('Read plan fixture · Done')
  const fullHeight = await height()
  await ui.key({ in: 'band-toggle-checklist', key: 'return' })
  expect(await height()).toBe(fullHeight)
  await ui.advance(160)
  const closing = await height()
  expect(closing).toBeLessThan(fullHeight)
  expect(closing).toBeGreaterThan(0)
  await ui.advance(144)
  expect(await height()).toBeLessThan(.1)
  expect(Object.keys(await visibleMotionRows(ui, closing))).not.toContain('Read plan fixture · Done')
  await ui.advance(500)
  await ui.advance(32)
  await plan('native-next-promotion', { done: [2], start: 3 })
  expect(await ui.find({ key: 'progress-tree-checklist' })).toBeUndefined()
  await ui.key({ in: 'band-toggle-checklist', key: 'return' })
  expect(await height()).toBe(0)
  await ui.advance(700)
  await ui.advance(32)
  expect(await height()).toBe(fullHeight)
  await ui.press({ key: 'band-hide' })
  expect(await height()).toBe(fullHeight)
  await ui.advance(160)
  expect(await height()).toBeLessThan(fullHeight)
  await ui.advance(500)
  await ui.advance(32)
  expect(await ui.find({ key: 'band-toggle-checklist' })).toBeUndefined()
  await ui.unmount()
})

async function checklistMotionFixture($: any, on: any) {
  const w = world(on)
  mock.clock(on)
  w.files.set(await config(), JSON.stringify({ mode: 'observe', checklist: true, effects: true }))
  on('tool.call', () => ({ result: 'shown' }))
  const plan = (id: string, items: ReturnType<typeof item>[]) => $.tool.call({
    tool: 'mcp__ccd_turn__update_plan', tool_use_id: id, items,
  })
  const item = (content: string, status = 'pending') => ({ content, status })
  const active = item('A: running', 'in_progress'), finished = item('Z: completed', 'completed')
  await plan('motion-initial', [active, finished])
  const ui = await $.ui.mount({ plugin: 'agent-arbiter', surface: 'desktop', component: 'AbovePrompt',
    props: { ...band, maxRows: 9 } })
  await ui.advance(600)
  await ui.advance(32)
  const motion = 'band-motion:checklist'
  const phase = async () => (await ui.find({ key: motion })).props.props
  const height = async () => (await ui.drawn({ in: motion })).props.height - 1
  const order = async () => (await ui.findAll({ type: 'Svg' })).map(svg => String(svg.props.alt)).filter(alt => /^[A-Z]: /.test(alt))
  return { ui, motion, item, plan, active, finished, phase, height, order }
}

function motionSvg(node: any): string | undefined {
  if (node?.type === 'Svg') return node.props.alt
  for (const child of node?.children ?? []) {
    const alt = motionSvg(child)
    if (alt) return alt
  }
}

async function visibleMotionRows(ui: any, height: number) {
  const ruler = height + 1
  const list = await ui.find({ key: 'progress-tree-checklist' })
  const frame = list.children[0].children[1]
  const ranges: Record<string, [number, number]> = {}
  const at = (nodes: any[], origin: number, clipTop: number, clipBottom: number) => {
    for (const node of nodes) {
      if (String(node.props.key ?? node.key).startsWith('motion-stack-row:')) {
        const key = motionSvg(node)?.split(':')[0]
        const top = Math.max(clipTop, node.props.top), bottom = Math.min(clipBottom, node.props.top + node.props.height)
        if (key && bottom - top > .001) ranges[key] = [top, bottom]
        continue
      }
      const [spacer, anchor] = node.children
      const ratio = Number.parseInt(spacer.props.height, 10) / 100
      const box = anchor.children[0]
      const start = origin + box.props.top + (node.props.flexDirection === 'column-reverse'
        ? ruler * (1 - ratio) - (anchor.props.height === '100%' ? ruler : 0) : ruler * ratio)
      const end = start + (box.props.height === '100%' ? ruler : box.props.height)
      const top = Math.max(clipTop, start), bottom = Math.min(clipBottom, end)
      const keyName = String(node.props.key ?? node.key)
      if (keyName.startsWith('motion-row:')) {
        const key = motionSvg(box)?.split(':')[0]
        if (key && bottom - top > .001) ranges[key] = [top, bottom]
      } else if (bottom - top > .001) at(box.children, start, top, bottom)
    }
  }
  at(frame.children, 0, 0, list.props.height ?? height)
  return ranges
}

test('new checklist rows only paint inside the gap being opened between existing rows', async ($, on) => {
  const { ui, item, plan, active, finished, height } = await checklistMotionFixture($, on)
  await plan('motion-insert', [active, item('B: new'), item('C: new'), finished])
  const initial = await visibleMotionRows(ui, await height())
  expect(Object.keys(initial)).toEqual(['A', 'Z'])
  await ui.advance(176)
  const mid = await visibleMotionRows(ui, await height())
  expect(mid.B).toBeDefined()
  for (const row of [mid.B, mid.C].filter(Boolean)) {
    expect(row[0] + .001).toBeGreaterThanOrEqual(mid.A[1])
    expect(row[1] - .001).toBeLessThanOrEqual(mid.Z[0])
  }
  await ui.advance(480)
  const done = await visibleMotionRows(ui, await height())
  expect(Object.keys(done)).toEqual(['A', 'B', 'C', 'Z'])
  expect(Math.abs(done.B[1] - done.B[0] - 1.2)).toBeLessThan(.001)
  expect(Math.abs(done.C[1] - done.C[0] - 1.2)).toBeLessThan(.001)
  await ui.unmount()
})

test('three desktop plan updates mid-slide keep the current frame and animate only the newest list next', async ($, on) => {
  const { ui, motion, item, plan, active, finished, phase, height, order } = await checklistMotionFixture($, on)
  await plan('motion-first', [active, item('B: first'), item('C: first'), finished])
  const first = await phase()
  await ui.advance(112)
  const currentHeight = await height()
  expect(currentHeight).toBeGreaterThan(first.from - 1)
  expect(currentHeight).toBeLessThan(first.to - 1)
  await plan('motion-middle', [active, item('B: first'), item('D: intermediate'), finished])
  await plan('motion-latest', [item(active.content, 'completed'), item('B: first', 'in_progress'),
    item('E: latest'), item('F: latest'), item('G: latest'), finished])
  expect((await phase()).seq).toBe(first.seq)
  expect(await height()).toBe(currentHeight)
  expect(await order()).toContain('C: first · Pending')
  expect((await order()).some(label => /^[DE]: /.test(label))).toBe(false)
  for (let frame = 0; frame < 35 && (await phase()).seq === first.seq; frame++) await ui.advance(16)
  const next = await phase()
  expect(next.seq).toBeGreaterThan(first.seq)
  expect(next.from).toBe(first.to)
  expect(await order()).toContain('E: latest · Pending')
  await ui.post({ rest: first.seq }, { in: motion })
  expect((await phase()).seq).toBe(next.seq)
  let sawLeaving = false
  const collisions: string[] = []
  for (let frame = 0; frame < 40; frame++) {
    const visible = await visibleMotionRows(ui, await height())
    if (visible.C) {
      sawLeaving = true
      for (const [id, [top, bottom]] of Object.entries(visible))
        if (id !== 'C' && Math.min(bottom, visible.C[1]) - Math.max(top, visible.C[0]) > .001) collisions.push(id)
    }
    await ui.advance(16)
  }
  expect(sawLeaving).toBe(true)
  expect(collisions).toEqual([])
  expect(await order()).toEqual([
    'B: first · Running', 'E: latest · Pending', 'F: latest · Pending',
    'G: latest · Pending', 'A: running · Done', 'Z: completed · Done',
  ])
  await ui.unmount()
})
