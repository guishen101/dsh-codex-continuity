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
async function fixture(t) {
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
      createElement: (component, props) => ({ component, props }),
    } : {})
  } }
  vm.runInNewContext(src, {
    window: { __ModuleLoader__: loader }, document: { hidden: false, addEventListener() {}, removeEventListener() {} },
    fetch, setTimeout, clearTimeout, AbortSignal, console,
  })
  client.apply({
    effect() {},
    modelDirectories: { directoryFor: () => dir },
    slots: { inject: (name, cb) => cb(), register: (meta, render) => rows.set(meta.name, render) },
  })
  const seat = rows.get('conversation.input.right')
  const menu = rows.get('conversation.input.model.options')
  const store = seat({ sessionId: 'one' }).props.store
  assert.equal(menu({ sessionId: 'one' }).props.store, store)
  assert.notEqual(menu({ sessionId: 'two' }).props.store, store)
  const stop = store.subscribe(() => {})
  t.after(stop)
  await delay(1)
  return { env, switchTo, emit, store, choices, requests, info: () => store.snapshot().info, state }
}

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

test('∞ selects the strongest real effort, returning to a normal grade pauses', async t => {
  const { info, choices, store, requests } = await fixture(t)
  assert.ok(await store.commit(info().levels.at(-1)))
  assert.deepEqual(choices, [{ provider: 'local', model: 'first', reasoningEffort: 'max' }])
  assert.equal(requests[0].op, 'enable')
  assert.equal(requests[0].sessionId, 'one')
  assert.equal(store.snapshot().status.enabled, true)
  assert.ok(await store.commit(info().levels[0]))
  assert.equal(requests[1].op, 'disable')
  assert.equal(choices.at(-1).reasoningEffort, 'low')
  assert.equal(store.snapshot().status.enabled, false)
})

test('a blank chat pins Max even when that is the inherited default', async t => {
  const { state, emit, info, store, choices } = await fixture(t)
  state.current.reasoningEffort = 'max'
  emit()
  await store.commit(info().levels.at(-1))
  assert.equal(choices[0].reasoningEffort, 'max')
})

test('a model with no reasoning support never receives an invented effort', async t => {
  const { switchTo, info, choices, store } = await fixture(t)
  switchTo('plain')
  assert.ok(await store.commit(info().levels.at(-1)))
  assert.equal('reasoningEffort' in choices.at(-1), false)
  assert.equal(store.snapshot().status.enabled, true)
  switchTo('auto')
  await delay(220)
  assert.equal(choices.at(-1).reasoningEffort, 'high')
})

test('Auto and manual selections both work, bolt and reset use real provider choices', async t => {
  const { switchTo, info, choices, store } = await fixture(t)
  switchTo('auto')
  assert.equal(info().selected.label, '自动')
  await store.commit(info().strongest)
  await store.toggleFast()
  assert.equal(choices.at(-1).reasoningEffort, 'low')
  await store.toggleFast()
  assert.equal(choices.at(-1).reasoningEffort, 'high')
  await store.commit(info().standard)
  assert.equal(choices.at(-1).reasoningEffort, 'auto')
})

test('a rejected selection never starts the engine and failed activation restores grade', async t => {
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
