import assert from 'node:assert/strict'
import { test } from 'node:test'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const text = (body, kind = 'user') => ({
  role: 'user', source: { kind }, content: [{ type: 'text', text: body }],
})

async function fixture(t) {
  // Load the service against a unique sandbox. Never read or mutate the user's DSH_HOME.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dcc-test-'))
  const original = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const plugin = await import('../lib/index.js?test=' + encodeURIComponent(home))
  if (original === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = original
  const file = path.join(home, 'dsh-codex-continuity', 'state.json')
  t.mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: 1800000000000 })
  const agents = new Map()
  for (const id of ['one', 'two']) {
    const messages = [text('原始任务')]
    agents.set(id, { id, status: 'idle', usage: 380, messages, session: { id, deriveMessages: () => messages } })
  }
  const one = agents.get('one')
  const two = agents.get('two')
  let seq = 0, events, handler, dispose, sections = []
  function change(a, operation, patch) {
    a.goal = patch ? { ...a.goal, ...patch, updatedAt: Date.now() } : undefined
    const goal = a.goal ? { ...a.goal } : undefined
    events.emit('goal/changed', { agent: a, change: { operation, goal } })
    return goal
  }
  function update(a, operation, ref, patch) {
    assert.deepEqual(ref, { id: a.goal.id, revision: a.goal.revision })
    return change(a, operation, patch && { ...patch, revision: ref.revision + 1 })
  }
  const goals = {
    get: a => a.goal ? { ...a.goal } : undefined,
    create: (a, opts) => {
      if (a.goal && a.goal.phase !== 'complete') throw Error('existing goal')
      return change(a, 'create', { ...opts, id: 'goal-' + ++seq, revision: 1, phase: 'active',
        roundsStarted: 0, activation: 'armed', createdAt: Date.now() })
    },
    edit: (a, ref, opts) => update(a, 'edit', ref, opts),
    pause: (a, ref) => update(a, 'pause', ref, { phase: 'paused', activation: 'disarmed' }),
    resume: (a, ref) => update(a, 'resume', ref, { phase: 'active', activation: 'armed' }),
    complete: (a, ref) => update(a, 'complete', ref, { phase: 'complete', activation: 'disarmed' }),
    block: (a, ref, reason) => update(a, 'block', ref, { phase: 'blocked', activation: 'disarmed', blockedReason: reason }),
    clear: (a, ref) => update(a, 'clear', ref, null),
  }
  function mount() {
    dispose?.()
    events = new EventEmitter()
    sections = []
    const services = {
      agents, goals, sessions: {},
      sessionProjections: { getProjections: s => ({ values: {
        tokenUsage: { uncachedInputTokens: agents.get(s.id).usage, outputTokens: 20 },
      } }) },
      systemPrompt: {
        getSectionOrder: name => name === 'TOOL_GOAL' ? 2400 : 0,
        section: def => { sections.push(def); return () => {} },
      },
      webServer: { register: route => {
        assert.equal(route.path, '/dsh-codex-continuity/api')
        assert.equal(route.kind, 'exact')
        handler = route.handler
        return () => { handler = null }
      } },
    }
    plugin.default.apply({ get: k => services[k], on: events.on.bind(events), effect: fn => { dispose = fn() } })
  }
  mount()
  t.after(() => {
    dispose()
    assert.equal(handler, null)
    fs.rmSync(home, { recursive: true, force: true })
  })
  async function call(input, id = 'one', headers) {
    const req = Readable.from(input ? [JSON.stringify({ sessionId: id, ...input })] : [])
    req.method = input ? 'POST' : 'GET'
    req.url = '/dsh-codex-continuity/api?sessionId=' + encodeURIComponent(id)
    req.headers = { host: 'localhost:9020', 'content-type': 'application/json', ...headers }
    let code, result
    await handler(req, { writeHead: status => { code = status }, end: value => { result = JSON.parse(value) } })
    return { code, ...result }
  }
  async function status(input, id) {
    const r = await call(input, id)
    assert.equal(r.ok, true, r.error)
    return r.status
  }
  async function event(agent, data, type = 'user/message') {
    events.emit('session/event', agent.session, { type, data })
    await Promise.resolve()
  }
  return { plugin, one, two, agents, goals, event, call, status, mount, file,
    created: a => events.emit('agent/created', { agent: a }), tick: ms => t.mock.timers.tick(ms),
    sectionDef: () => sections[0],
  }
}

test('cold boot exports web server dependencies and validates requests', async t => {
  const { plugin, call } = await fixture(t)
  assert.deepEqual(plugin.default.inject, ['webServer', 'agents', 'goals', 'sessionProjections', 'systemPrompt'])
  assert.equal((await call({ op: 'selftest' })).selftest.version, 2)
  assert.equal((await call({ op: 'enable' }, 'one', { origin: 'https://other.invalid' })).code, 403)
  assert.equal((await call({ op: 'enable' }, 'one', { 'content-type': 'text/plain' })).code, 415)
  assert.equal((await call({ op: 'start' }, 'missing')).ok, false)
  assert.equal((await call({ op: 'unsupported' })).ok, false)
})

test('idle ∞ waits for a human message and starts only in its own session', async t => {
  const { one, two, event, status, tick } = await fixture(t)
  const armed = await status({ op: 'enable', mode: 'timed', minutes: 1 })
  assert.ok(armed.waiting && armed.enabled && !armed.active)
  assert.equal(armed.deadline, null)
  tick(120000)
  await event(two, text('其他会话'))
  for (const message of [text('自动续轮', 'goal'), text('用户角色', 'model-selection'),
    text('<system-reminder>时间</system-reminder>'), text('[model changed: abc]'), text('<goal_round>noise</goal_round>')]) {
    await event(one, message)
  }
  assert.equal(one.goal, undefined)
  assert.equal(two.goal, undefined)
  await event(one, text('<system-reminder>忽略</system-reminder>修复按钮'))
  await event(one, text('后续补充'))
  const started = await status()
  assert.equal(started.goal.objective, '修复按钮')
  assert.equal(started.goal.maxGoalRounds, 256)
  assert.equal(started.remainingMs, 60000)
  assert.equal((await status(null, 'two')).enabled, false)
  tick(60000)
  assert.equal((await status()).limited, 'time')
})

test('disabling pending ∞ does not resume stale history on the next message', async t => {
  const { one, status, event, mount } = await fixture(t)
  await status({ op: 'enable' })
  mount()
  assert.ok((await status()).waiting)
  await status({ op: 'disable' })
  await event(one, text('新任务'))
  assert.equal((await status()).goal, null)
})

test('active human task ignores model notices and system reminders', async t => {
  const { one, status } = await fixture(t)
  one.status = 'running'
  one.messages.push(text('[model changed: abc]', 'model-selection'), text('提醒', 'time-context'), text('goal', 'goal'))
  const s = await status({ op: 'enable' })
  assert.equal(s.goal.objective, '原始任务')
  assert.equal(s.threadGoal.tokensUsed, 0)
})

test('retiming and validation never replace the objective or reset its usage', async t => {
  const { one, status, call, tick } = await fixture(t)
  const s = await status({ op: 'start', objective: '修复建图', tokenBudget: 560 })
  one.messages.push(text('另一条消息'))
  one.usage += 125
  tick(3700)
  for (const minutes of [0, -1, 1.7, 10081, 'x']) {
    assert.equal((await call({ op: 'restart', mode: 'timed', minutes })).ok, false)
    assert.equal((await status()).goal.id, s.goal.id)
  }
  assert.equal((await call({ op: 'edit', tokenBudget: 1.2 })).ok, false)
  const changed = await status({ op: 'restart', mode: 'timed', minutes: 2 })
  assert.equal(changed.goal.id, s.goal.id)
  assert.equal(changed.goal.objective, '修复建图')
  assert.equal(changed.threadGoal.tokensUsed, 125)
  assert.equal(changed.threadGoal.tokenBudget, 560)
  assert.equal(changed.threadGoal.timeUsedSeconds, 3)
  assert.equal((await status({ op: 'edit', objective: '细化建图' })).tokenBudget, 560)
  assert.equal((await status({ op: 'configure', mode: 'untimed' })).deadline, null)
  tick(180000)
  assert.equal((await status()).active, true)
})

test('pause freezes the exact remainder, resume uses it, expiry never loops', async t => {
  const { status, tick, mount, one } = await fixture(t)
  await status({ op: 'start', mode: 'timed', minutes: 1 })
  tick(14250)
  one.usage += 16
  const paused = await status({ op: 'stop' })
  assert.equal(paused.remainingMs, 45750)
  one.usage += 228
  tick(400000)
  mount()
  const resumed = await status({ op: 'setStatus', status: 'active' })
  assert.equal(resumed.remainingMs, 45750)
  assert.equal(resumed.threadGoal.tokensUsed, 16)
  tick(45749)
  assert.equal((await status()).active, true)
  tick(1)
  const done = await status()
  assert.equal(done.threadGoal.timeUsedSeconds, 60)
  assert.equal(done.threadGoal.status, 'paused')
  assert.equal(done.remainingMs, 0)
  mount()
  const again = await status({ op: 'setStatus', status: 'active' })
  assert.equal(again.mode, 'untimed')
  tick(90000)
  assert.equal((await status()).active, true)
})

test('budget counts only live usage and requires a higher or empty limit to resume', async t => {
  const { one, status, event, call } = await fixture(t)
  await status({ op: 'start', tokenBudget: 200 })
  one.usage += 201
  await event(one, {}, 'assistant/message')
  const limited = await status()
  assert.equal(limited.threadGoal.status, 'budgetLimited')
  assert.equal(limited.threadGoal.tokensUsed, 201)
  assert.equal((await call({ op: 'enable' })).ok, false)
  assert.equal((await status({ op: 'enable', tokenBudget: null })).active, true)
})

test('externally completed and blocked goals stop the timer without deleting history', async t => {
  const { one, status, tick, goals } = await fixture(t)
  const { goal } = await status({ op: 'start', mode: 'timed', minutes: 5 })
  const ref = () => ({ id: goal.id, revision: one.goal.revision })
  tick(2200)
  goals.block(one, ref(), { code: 'usage-limited' })
  assert.equal((await status()).threadGoal.status, 'usageLimited')
  tick(2200)
  goals.resume(one, ref())
  tick(2200)
  goals.complete(one, ref())
  tick(360000)
  assert.equal((await status()).threadGoal.status, 'complete')
  assert.equal((await status()).threadGoal.timeUsedSeconds, 4)
  assert.equal((await status()).enabled, false)
  assert.ok((await status({ op: 'enable' })).waiting)
  assert.equal((await status({ op: 'disable' })).goal.phase, 'complete')
})

test('an old timer or stale panel cannot pause a new native /goal', async t => {
  const { one, status, tick, goals, call } = await fixture(t)
  const s = await status({ op: 'start', mode: 'timed', minutes: 1 })
  goals.clear(one, { id: s.goal.id, revision: s.goal.revision })
  goals.create(one, { objective: '其他目标' })
  assert.equal((await call({ op: 'disable', expectedGoalId: s.goal.id })).ok, false)
  tick(70000)
  const active = await status()
  assert.ok(active.active && !active.managed)
  assert.equal(active.goal.objective, '其他目标')
})

test('overdue session pauses when it is opened again', async t => {
  const { agents, one, status, created, tick } = await fixture(t)
  await status({ op: 'start', mode: 'timed', minutes: 1 })
  agents.delete('one')
  tick(65000)
  agents.set('one', one)
  one.goal.activation = 'disarmed'
  created(one)
  assert.equal((await status()).limited, 'time')
  assert.equal((await status()).threadGoal.status, 'paused')
})

test('cold reload resumes a matching live task only, without extending the deadline', async t => {
  const { one, status, mount, tick, file } = await fixture(t)
  await status({ op: 'start', mode: 'timed', minutes: 2 })
  tick(20000)
  one.goal.activation = 'disarmed'
  mount()
  assert.equal((await status()).active, true)
  assert.equal((await status()).remainingMs, 100000)
  const raw = JSON.parse(fs.readFileSync(file))
  assert.equal(raw.sessions.one.goalId, one.goal.id)
  assert.equal(raw.sessions.one.tokenBudget, null)
  assert.ok(!('objective' in raw.sessions.one))
  one.goal.id = 'other'
  one.goal.activation = 'disarmed'
  mount()
  assert.equal((await status()).enabled, false)
})

test('do not revive a legacy system-generated objective', async t => {
  const { one, goals, status, call, mount, file } = await fixture(t)
  goals.create(one, { objective: '[model changed: old notification]' })
  one.goal.activation = 'disarmed'
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify({ version: 1, sessions: { one: {
    mode: 'untimed', startedAt: Date.now(), tokenBudget: null, activeStartedAt: Date.now(),
  } } }))
  mount()
  assert.equal((await status()).active, false)
  assert.equal((await call({ op: 'enable' })).ok, false)
  const repaired = await status({ op: 'enable', objective: '修复后的目标' })
  assert.equal(repaired.goal.objective, '修复后的目标')
  assert.ok(repaired.enabled)
})

test('persistent audit prompt is registered and only appears for an active goal', async t => {
  const { one, status, sectionDef, goals } = await fixture(t)
  const section = sectionDef()
  assert.equal(section.name, 'codex-continuity:persistent-audit')
  assert.equal(section.order, 2401)
  assert.equal(section.text({ session: one.session }), '')
  const started = await status({ op: 'start', objective: '验证审计提示', tokenBudget: 500 })
  const text = section.text({ session: one.session })
  assert.match(text, /No-progress check/)
  assert.match(text, /Completion audit/)
  assert.match(text, /Blocked audit/)
  assert.match(text, /Token budget: 0 used \/ 500 total/)
  one.usage += 123
  assert.match(section.text({ session: one.session }), /123 used \/ 500 total/)
  goals.complete(one, { id: started.goal.id, revision: one.goal.revision })
  assert.equal(section.text({ session: one.session }), '')
})

test('three empty goal rounds auto-block with no-activity', async t => {
  const { one, status, event } = await fixture(t)
  const started = await status({ op: 'start', objective: '空转测试' })
  for (let round = 1; round <= 3; round += 1) {
    const source = { kind: 'goal', goalId: started.goal.id, revision: one.goal.revision, round }
    await event(one, { content: [{ type: 'text', text: '<goal_round>' }], source })
    await event(one, { turn: round, reason: { kind: 'completed' } }, 'turn/end')
  }
  assert.equal(one.goal.phase, 'blocked')
  assert.equal(one.goal.blockedReason.code, 'no-activity')
  const s = await status()
  assert.equal(s.threadGoal.status, 'blocked')
  assert.equal(s.enabled, false)
})

test('three identical automatic rounds auto-block with repeated-round', async t => {
  const { one, status, event } = await fixture(t)
  const started = await status({ op: 'start', objective: '重复动作测试' })
  for (let round = 1; round <= 3; round += 1) {
    await event(one, {
      content: [{ type: 'text', text: '<goal_round>' }],
      source: { kind: 'goal', goalId: started.goal.id, revision: one.goal.revision, round },
    })
    await event(one, { name: 'pwsh', arguments: JSON.stringify({ command: 'Get-ChildItem', description: 'xh' }) }, 'tool/call')
    await event(one, { message: { content: [{ type: 'text', text: '同一句结论' }] } }, 'assistant/message')
    await event(one, { turn: round, reason: { kind: 'completed' } }, 'turn/end')
  }
  assert.equal(one.goal.phase, 'blocked')
  assert.equal(one.goal.blockedReason.code, 'repeated-round')
})

test('activity resets the empty-round counter before the fuse trips', async t => {
  const { one, status, event } = await fixture(t)
  const started = await status({ op: 'start', objective: '重置测试' })
  const round = async (n, active) => {
    await event(one, {
      content: [{ type: 'text', text: '<goal_round>' }],
      source: { kind: 'goal', goalId: started.goal.id, revision: one.goal.revision, round: n },
    })
    if (active) await event(one, { message: { content: [{ type: 'text', text: `工作 ${n}` }] } }, 'assistant/message')
    await event(one, { turn: n, reason: { kind: 'completed' } }, 'turn/end')
  }
  await round(1, false)
  await round(2, false)
  await round(3, true)
  await round(4, false)
  await round(5, false)
  assert.equal(one.goal.phase, 'active')
  await round(6, false)
  assert.equal(one.goal.phase, 'blocked')
  assert.equal(one.goal.blockedReason.code, 'no-activity')
})
