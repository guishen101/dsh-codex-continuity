import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'

const src = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
const initial = () => ({ sessionId: 'one', available: true, enabled: false, waiting: false, active: false })
const result = (status, ok = true) => ({
  ok, status: ok ? 200 : 400, json: async () => ok ? { ok, status } : { ok, error: '拒绝开启' },
})
function model(id, efforts, defaultEffort) {
  return { id, name: id, ...(!efforts ? {} : { reasoning: {
    defaultEffort, efforts: efforts.map(e => ({ id: e, name: e.toUpperCase() })),
  } }) }
}
async function fixture(t, localStorage) {
  const rows = new Map(), subscriptions = new Set(), choices = [], requests = []
  const env = { status: initial() }
  const state = {
    status: 'ready', current: { provider: 'local', model: 'first', reasoningEffort: 'high' },
    pending: null,
    groups: [{ id: 'local', models: [
      model('first', ['max', 'medium', 'high', 'low'], 'medium'),
      model('plain'), model('auto', ['auto', 'low', 'high'], 'auto'),
      model('vendor', ['eco', 'deep', 'large']), model('full', ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], 'low'),
    ] }],
  }
  const emit = () => { for (const notify of subscriptions) notify() }
  function switchTo(name) {
    state.current = { provider: 'local', model: name }
    emit()
  }
  const dir = {
    store: {
      subscribe(cb) { subscriptions.add(cb); return () => subscriptions.delete(cb) },
      getSnapshot: () => state,
    },
    async select(choice) {
      choices.push({ ...choice })
      if (env.reject) return { ok: false, error: { message: '档位不可用' } }
      const commit = () => {
        state.current = { ...choice }
        emit()
      }
      if (env.late) setTimeout(commit, 30)
      else commit()
      return { ok: true }
    },
  }
  const fetch = async (url, options) => {
    const request = options.body && JSON.parse(options.body)
    if (!request) {
      if (env.read) return env.read()
      return result({ ...env.status })
    }
    requests.push(request)
    if (env.offline) return result({}, false)
    if (['enable', 'disable'].includes(request.op)) {
      env.status.enabled = env.status.waiting = request.op === 'enable'
      env.status.managed = env.status.enabled
    }
    return result({ ...env.status })
  }
  let client
  const loader = { load(pkg) {
    assert.equal(pkg.id, 'dsh-codex-continuity')
    client = pkg.factory(name => name === 'react' ? {
      createElement: (component, props, ...children) => ({ component, props, children }),
      useSyncExternalStore: (_, snapshot) => snapshot(),
      useState: value => [value, () => {}],
      useRef: current => ({ current }),
      useEffect() {}, useLayoutEffect() {},
    } : {})
  } }
  vm.runInNewContext(src, {
    window: { __ModuleLoader__: loader, localStorage }, document: { hidden: false, addEventListener() {}, removeEventListener() {} },
    fetch, setTimeout, clearTimeout, AbortSignal, console,
  })
  client.apply({
    effect() {},
    modelDirectories: { directoryFor: () => dir },
    slots: { inject: (name, cb) => cb(), register: (meta, render) => rows.set(meta.name, render) },
  })
  const seat = rows.get('conversation.input.right')
  const menu = rows.get('conversation.input.model.options')
  const { store, palette } = seat({ sessionId: 'one' }).props
  const renderMenu = () => {
    const { component, props } = menu({ sessionId: 'one' })
    return component(props)
  }
  assert.equal(menu({ sessionId: 'one' }).props.store, store)
  assert.notEqual(menu({ sessionId: 'two' }).props.store, store)
  assert.equal(menu({ sessionId: 'two' }).props.palette, palette)
  const stop = store.subscribe(() => {})
  t.after(stop)
  await delay(1)
  return { env, switchTo, emit, store, choices, requests, info: () => store.snapshot().info, state, palette, renderMenu }
}

test('picker keeps the title, reset, model chooser and rail without a speed action', async t => {
  const { renderMenu, store, info, choices } = await fixture(t)
  const [top, models, rail] = renderMenu().children[0].children
  assert.deepEqual(top.children.map(b => b.props['aria-label']), ['档位与持续设置', '恢复默认档位'])
  assert.equal(models.props['aria-label'], '切换模型')
  assert.equal(rail.component(rail.props).props.role, 'slider')
  assert.equal('toggleFast' in store, false)
  await top.children[1].props.onClick()
  assert.equal(choices.length, 1)
  assert.equal(choices[0].reasoningEffort, info().standard.id)
})

test('the animated sky stays inside the decorative fill and keeps its phase across updates', async t => {
  const { renderMenu, store, info, palette, choices, requests, switchTo } = await fixture(t)
  const render = () => {
    const component = renderMenu().children[0].children[2]
    const rail = component.component(component.props)
    const [track, knob] = rail.children
    assert.equal(rail.props.role, 'slider')
    assert.equal(track.props['aria-hidden'], true)
    assert.equal(knob.props.className, 'dcc-knob')
    const fill = track.children[0]
    assert.equal(fill.props.className, 'dcc-fill')
    return { sky: fill.children[0], props: rail.props }
  }
  const { sky, props } = render()
  assert.equal(props['data-tone'], 'normal')
  assert.equal(sky.props.className, 'dcc-sky')
  assert.deepEqual(sky.children.map(layer => layer.component), ['div', 'svg', 'svg'])
  for (const layer of sky.children.slice(1)) assert.equal(layer.props.focusable, 'false')
  for (const [preview, expected] of [[info().levels.at(-2), 'strong'], [info().levels.at(-1), 'infinite']]) {
    store.set({ preview })
    const next = render()
    assert.equal(next.props['data-tone'], expected)
    assert.equal(next.props['aria-valuetext'], preview.label)
    assert.equal(next.sky, sky)
  }
  palette.select('purple')
  store.set({ preview: null })
  assert.equal(render().sky, sky)
  assert.equal(render().props['aria-valuenow'], props['aria-valuenow'])
  switchTo('plain')
  assert.equal(render().props['data-tone'], 'quiet')
  assert.equal(render().sky, null)
  assert.deepEqual(choices, [])
  assert.deepEqual(requests, [])
})

test('blue and purple are local appearance choices, independent of running goals and effort', async t => {
  const data = new Map()
  const storage = { getItem: key => data.get(key), setItem: (key, value) => data.set(key, value) }
  const { palette, renderMenu, store, info, choices, requests } = await fixture(t, storage)
  assert.equal(renderMenu().props['data-dcc-theme'], 'blue')
  await store.commit(info().levels.at(-1))
  const status = store.snapshot().status
  const updates = []
  const stop = palette.subscribe(() => updates.push(palette.snapshot()))
  store.set({ openSettings: true })
  const prefs = renderMenu().children[0]
  const colors = prefs.component(prefs.props).children.find(child => child?.props?.['aria-label'] === '滑轨配色')
  const buttons = colors.children[1].children
  assert.deepEqual(buttons.map(b => b.props['aria-label']), ['DSH 蓝', '星云紫'])
  buttons[1].props.onClick()
  assert.equal(renderMenu().props['data-dcc-theme'], 'purple')
  assert.equal(store.snapshot().status, status)
  assert.equal(status.enabled, true)
  assert.equal(choices.length, 1)
  assert.deepEqual(requests.map(r => r.op), ['enable'])
  const reopened = await fixture(t, storage)
  assert.equal(reopened.palette.snapshot(), 'purple')
  palette.onStorage({ key: 'unrelated', newValue: 'blue' })
  palette.onStorage({ key: 'dsh-codex-continuity.theme', newValue: 'blue' })
  stop()
  palette.select('purple')
  assert.deepEqual(updates, ['purple', 'blue'])
})

test('invalid or blocked appearance storage leaves both themes available', async t => {
  const { palette, choices, requests } = await fixture(t, {
    getItem: () => 'unknown', setItem() { throw Error('storage disabled') },
  })
  assert.equal(palette.snapshot(), 'blue')
  palette.select('purple')
  assert.equal(palette.snapshot(), 'purple')
  palette.onStorage({ key: null, newValue: null })
  assert.equal(palette.snapshot(), 'blue')
  assert.deepEqual([choices, requests], [[], []])
})

test('the menu is provider-driven, ordered, and has exactly one ∞ endpoint', async t => {
  const { info, switchTo } = await fixture(t)
  const labels = () => Array.from(info().levels, l => l.label)
  assert.deepEqual(labels(), ['轻度', '中', '高', 'Max', '持续'])
  switchTo('full')
  assert.deepEqual(labels(), ['轻度', '中', '高', '极高', 'Max', 'Ultra', '持续'])
  switchTo('plain')
  assert.deepEqual(labels(), ['默认', '持续'])
  switchTo('vendor')
  assert.deepEqual(labels(), ['默认', 'ECO', 'DEEP', 'LARGE', '持续'])
})

test('∞ pins the current effort, ordinary grade changes keep the goal armed', async t => {
  const { info, choices, store, requests } = await fixture(t)
  assert.ok(await store.commit(info().levels.at(-1)))
  assert.deepEqual(choices, [{ provider: 'local', model: 'first', reasoningEffort: 'high' }])
  assert.equal(requests[0].op, 'enable')
  assert.equal(requests[0].sessionId, 'one')
  assert.equal(store.snapshot().status.enabled, true)
  assert.ok(await store.commit(info().levels[0]))
  assert.equal(requests.length, 1)
  assert.equal(store.snapshot().status.enabled, true)
  assert.ok(await store.commit(null, { op: 'disable' }))
  assert.equal(requests[1].op, 'disable')
  assert.equal(choices.at(-1).reasoningEffort, 'low')
  assert.equal(store.snapshot().status.enabled, false)
})

test('the main switch, grade shortcuts, keyboard and reset operate independently', async t => {
  const { info, choices, store, requests, renderMenu } = await fixture(t)
  const panel = () => renderMenu().children[0].children
  const toggle = () => panel().at(-1).children.at(-1)
  const slider = () => panel()[2].component(panel()[2].props).props
  assert.equal(toggle().props['aria-checked'], false)
  await store.commit(info().levels[0])
  await toggle().props.onClick()
  assert.equal(toggle().props['aria-checked'], true)
  assert.equal(slider()['aria-valuetext'], '轻度')
  assert.equal(slider()['aria-valuenow'], 0)
  assert.equal(slider()['aria-valuemax'], 3)
  assert.equal(slider()['data-tone'], 'infinite')
  const grades = () => panel().find(c => c?.props?.['aria-label'] === '持续推理档位').children
  assert.deepEqual(grades().map(b => b.props['aria-label']), ['轻度', '中', '高', 'Max'])
  await grades().at(-1).props.onClick()
  assert.equal(info().selected.id, 'max')
  assert.equal(grades().at(-1).props['aria-pressed'], true)
  await panel()[0].children[1].props.onClick()
  assert.equal(info().selected.id, 'medium')
  for (const [key, value] of [['End', 'max'], ['Home', 'low']]) {
    slider().onKeyDown({ key, preventDefault() {}, stopPropagation() {} })
    await delay(0)
    assert.equal(info().selected.id, value)
    assert.ok(store.snapshot().status.enabled)
  }
  assert.deepEqual(requests.map(r => r.op), ['enable'])
  await toggle().props.onClick()
  assert.equal(toggle().props['aria-checked'], false)
  assert.deepEqual(requests.map(r => r.op), ['enable', 'disable'])
  assert.equal(choices.at(-1).reasoningEffort, 'low')
})

test('a blank chat pins even the lowest inherited grade before arming', async t => {
  const { state, emit, info, store, choices } = await fixture(t)
  state.current.reasoningEffort = 'low'
  emit()
  await store.commit(info().levels.at(-1))
  assert.equal(choices[0].reasoningEffort, 'low')
})

test('a model with no reasoning support never receives an invented effort', async t => {
  const { switchTo, info, choices, store, renderMenu } = await fixture(t)
  switchTo('plain')
  assert.ok(await store.commit(info().levels.at(-1)))
  assert.equal('reasoningEffort' in choices.at(-1), false)
  assert.equal(store.snapshot().status.enabled, true)
  const panel = renderMenu().children[0].children
  const rail = panel[2].component(panel[2].props)
  assert.equal(rail.props['aria-valuetext'], '默认')
  assert.equal(rail.props['aria-disabled'], true)
  assert.equal(rail.props.style['--dcc-p'], '1')
  assert.equal(panel.at(-1).children.at(-1).props.disabled, false)
  switchTo('auto')
  await delay(220)
  assert.equal(choices.length, 1)
  assert.equal(info().selected.id, 'auto')
  assert.equal(store.snapshot().status.enabled, true)
})

test('Auto, manual selections and reset use real provider choices', async t => {
  const { switchTo, info, choices, store } = await fixture(t)
  switchTo('auto')
  assert.equal(info().selected.label, '自动')
  await store.commit(info().levels.find(level => level.id === 'low'))
  assert.equal(choices.at(-1).reasoningEffort, 'low')
  await store.commit(info().levels.find(level => level.id === 'high'))
  assert.equal(choices.at(-1).reasoningEffort, 'high')
  await store.commit(info().standard)
  assert.equal(choices.at(-1).reasoningEffort, 'auto')
})

test('settings use the chosen low effort, changing the effort does not write goal state', async t => {
  const { info, choices, requests, store, renderMenu, env } = await fixture(t)
  await store.commit(info().levels[0])
  store.set({ openSettings: true })
  const prefs = renderMenu().children[0]
  await prefs.component(prefs.props).children.at(-1).props.onClick()
  assert.equal(choices.at(-1).reasoningEffort, 'low')
  assert.equal(requests.length, 1)
  assert.equal(requests[0].op, 'enable')
  assert.ok(!('reasoningEffort' in requests[0]))
  await delay(0) // settle the refresh queued by the preceding enable
  Object.assign(env.status, { active: true, waiting: false, goal: { id: 'task' },
    mode: 'timed', deadline: 12345678, tokenBudget: 400 })
  await store.refresh()
  const before = { ...env.status }
  assert.deepEqual(store.snapshot().status, before)
  await store.commit(info().levels[3])
  assert.equal(info().selected.id, 'max')
  env.reject = true
  assert.equal(await store.commit(info().levels[0]), false)
  assert.equal(info().selected.id, 'max')
  assert.match(store.snapshot().error, /档位不可用/)
  env.reject = false
  await store.commit(info().levels[0])
  assert.equal(info().selected.id, 'low')
  assert.deepEqual(store.snapshot().status, before)
  assert.deepEqual(requests.map(r => r.op), ['enable'])
})

test('reaching the right endpoint while already persistent picks the model maximum only', async t => {
  const { info, choices, requests, store, renderMenu } = await fixture(t)
  await store.commit(info().levels[0])
  await store.commit(info().levels.at(-1))
  const getRail = () => {
    const entry = renderMenu().children[0].children[2]
    return entry.component(entry.props).props
  }
  const at = x => ({
    pointerId: 1, button: 0, isPrimary: true, clientX: x, preventDefault() {}, stopPropagation() {},
    currentTarget: { focus() {}, setPointerCapture() {}, getBoundingClientRect: () => ({ left: 0, width: 228 }) },
  })
  const rail = getRail()
  rail.onPointerDown(at(14))
  rail.onPointerMove(at(214))
  assert.equal(getRail()['aria-valuetext'], 'Max')
  assert.equal(choices.at(-1).reasoningEffort, 'low')
  rail.onPointerUp(at(214))
  await delay(0)
  assert.equal(info().selected.id, 'max')
  const back = getRail()
  back.onPointerDown(at(214))
  back.onPointerUp(at(14))
  await delay(0)
  assert.equal(info().selected.id, 'low')
  assert.ok(store.snapshot().status.enabled)
  assert.deepEqual(requests.map(r => r.op), ['enable'])
})

test('a rejected selection never starts the engine and failed activation keeps the original grade', async t => {
  const { env, info, requests, choices, store } = await fixture(t)
  env.reject = true
  assert.equal(await store.commit(info().levels.at(-1)), false)
  assert.equal(requests.length, 0)
  assert.match(store.snapshot().error, /档位不可用/)
  env.reject = false
  env.offline = true
  assert.equal(await store.commit(info().levels.at(-1)), false)
  assert.equal(choices.at(-1).reasoningEffort, 'high')
  assert.equal(store.snapshot().status.enabled, false)
})

test('wait for projection confirmation before starting ∞ and ignore concurrent clicks', async t => {
  const { env, info, requests, store } = await fixture(t)
  env.late = true
  const done = store.commit(info().levels.at(-1))
  assert.equal(await store.commit(info().levels[0]), false)
  assert.equal(requests.length, 0)
  assert.equal(await done, true)
  assert.equal(requests.length, 1)
})

test('a delayed polling response cannot replace a newer action', async t => {
  const { env, info, store } = await fixture(t)
  let release
  env.read = () => new Promise(resolve => { release = resolve })
  const pending = store.refresh()
  assert.ok(await store.commit(info().levels.at(-1)))
  release(result(initial()))
  await pending
  assert.equal(store.snapshot().status.enabled, true)
})
