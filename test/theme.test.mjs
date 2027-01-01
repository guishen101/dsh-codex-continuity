import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import { test } from 'node:test'

const src = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

// Exercise the registered slot and its layout effects without a desktop profile.
function mount({ claude = true, native = false, toolbar = false } = {}) {
  const states = [], effects = [], handlers = new Map(), slots = new Map()
  const root = {
    closest: selector => {
      if (toolbar && selector === '[data-composer-card]') return { querySelector: () => modelSlot }
      if (native && selector === '[data-model-menu]') return host
      if (claude && selector === '.dsh-claude-model-popover') return popover
      return null
    },
    contains: target => target.inside,
    dispatchEvent: event => events.push(event.type),
  }
  const events = [], observers = {}
  const popover = { open: true, getAttribute: () => String(popover.open) }
  const host = {
    matches: selector => claude && selector === '.dsh-claude-model-btn',
    querySelector: () => ({ querySelector: () => true }),
    setAttribute: (name, value) => { host[name] = value },
    removeAttribute: name => { delete host[name] },
  }
  const modelSlot = {
    querySelector(selector) {
      if (selector.startsWith('button[')) return host
      return claude ? host : null
    },
  }
  let cursor = 0, client
  const react = {
    createPortal: (node, target) => { assert.equal(target, host); return node },
    createElement: (component, props, ...children) => ({ component, props, children }),
    useRef: () => ({ current: root }),
    useState(init) {
      const i = cursor++
      if (!(i in states)) states[i] = init
      return [states[i], value => { states[i] = typeof value === 'function' ? value(states[i]) : value }]
    },
    useSyncExternalStore: (_, snapshot) => snapshot(),
    useEffect() {}, useLayoutEffect: fn => effects.push(fn),
  }
  function observer(name) {
    return class {
      constructor(cb) { observers[name] = cb }
      observe() {}
      disconnect() { delete observers[name] }
    }
  }
  vm.runInNewContext(src, {
    window: {
      __ModuleLoader__: { load(pkg) { client = pkg.factory(() => react) } },
      addEventListener: (key, cb) => handlers.set(key, cb),
      removeEventListener: key => handlers.delete(key),
    },
    ResizeObserver: observer('resize'), MutationObserver: observer('mutation'),
    requestAnimationFrame: () => 1, cancelAnimationFrame() {}, Event,
  })
  client.apply({
    effect() {},
    slots: { inject: (_, fn) => fn(), register: (meta, render) => slots.set(meta.name, render) },
  })
  const menu = slots.get(toolbar ? 'conversation.input.right' : 'conversation.input.model.options')({ sessionId: 'demo' })
  const { store } = menu.props
  store.set({ info: { key: 'a', model: { name: 'demo' }, selected: { id: 'max', label: 'Max' } } })
  const render = () => {
    cursor = 0
    effects.length = 0
    return menu.component(menu.props)
  }
  render()
  const cleanup = effects.map(fn => fn())
  return { render, store, observers, handlers, popover, host, events, dispose: () => cleanup.forEach(fn => fn?.()) }
}

test('the native toolbar supplies a compact model label independently of the expanded effort', () => {
  const t = mount({ toolbar: true, claude: false })
  const badge = () => t.render().children[1]
  const normal = badge()
  assert.equal(normal.props['aria-hidden'], true)
  assert.equal(normal.props['data-dcc-badge'], 'strong')
  const [grade, compact] = normal.children
  assert.equal(grade.children[0], 'Max')
  assert.equal(compact.children[0], '模型')
  assert.equal(compact.children[1].component, 'svg')
  t.store.set({ status: { enabled: true } })
  const active = badge()
  assert.equal(active.props['data-dcc-badge'], 'infinite')
  assert.equal(active.children[0].children[0], '持续 · Max')
  assert.equal(active.children[1].children[0], '模型')
  const path = el => el.children[1].children[0].props.d
  assert.notEqual(path(active.children[1]), path(compact))
  t.dispose()
})

test('the themed toolbar retains its own model label and receives only the active indicator', () => {
  const t = mount({ toolbar: true })
  assert.equal(t.render().children[1], null)
  t.store.set({ status: { enabled: true } })
  const indicator = t.render().children[1]
  assert.equal(indicator.props['data-dcc-active'], '')
  assert.equal(indicator.props['data-dcc-badge'], undefined)
  t.dispose()
})

test('a theme-provided options container renders the rail without a native model button', () => {
  for (const claude of [true, false]) {
    const t = mount({ claude })
    const menu = t.render()
    assert.equal(menu.props['data-dcc-embedded'], true)
    const [, settings, rail] = menu.children[0].children
    assert.equal(settings.props['aria-label'], '持续模式设置')
    assert.equal(rail.component.name, 'Rail')
    settings.props.onClick()
    assert.equal(t.render().children[0].props.native, null)
    assert.equal(t.handlers.has('keydown'), claude)
    t.dispose()
  }
})

test('Claude menu relayout and typed settings are scoped to the open portal and cleaned up', () => {
  const t = mount()
  t.observers.resize()
  assert.deepEqual(t.events, ['scroll'])
  const typed = (key, inside, input, ctrlKey = false) => {
    let stopped = false
    t.handlers.get('keydown')({ key, ctrlKey, target: { inside, matches: () => input },
      stopPropagation: () => { stopped = true } })
    return stopped
  }
  assert.equal(typed('1', true, true), true)
  assert.equal(typed('1', false, true), false)
  assert.equal(typed('x', true, false), false)
  assert.equal(typed('v', true, true, true), false)
  assert.equal(typed('Tab', true, true), false)
  t.render().children[0].children[1].props.onClick()
  t.popover.open = false
  t.observers.mutation()
  t.observers.resize()
  assert.equal(typed('1', true, true), false)
  assert.deepEqual(t.events, ['scroll'])
  assert.equal(t.render().children[0].props.className, 'dcc-main')
  t.dispose()
  assert.equal(t.handlers.size, 0)
  assert.deepEqual(t.observers, {})
})

test('native DSH retains the model-list control and restores its own menu on teardown', () => {
  const t = mount({ native: true, claude: false })
  const menu = t.render()
  assert.equal(menu.props['data-dcc-embedded'], undefined)
  assert.equal(menu.children[0].children[1].props['aria-label'], '切换模型')
  assert.equal(t.host['data-dcc-view'], 'main')
  assert.equal(t.handlers.size, 0)
  t.dispose()
  assert.equal(t.host['data-dcc-view'], undefined)
})
