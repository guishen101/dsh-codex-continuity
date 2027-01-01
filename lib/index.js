/**
 * DSH 同一会话的持续模式。模型推理等级由客户端交给 ModelDirectory，
 * 续轮交给 DSH 原生 goal-round-driver。空闲时只待命，收到真人消息才创建目标。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const name = 'dsh-codex-continuity'
export const inject = ['webServer', 'agents', 'goals', 'sessionProjections', 'systemPrompt']

const PACKAGE_ID = 'dsh-codex-continuity'
const BUILD = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version
const API_PATH = '/dsh-codex-continuity/api'
const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const STATE_DIR = path.join(DSH_HOME, PACKAGE_ID)
const STATE_FILE = path.join(STATE_DIR, 'state.json')
const DEFAULT_MAX_ROUNDS = 256
const MAX_MINUTES = 10080 // 7 天
const MAX_BODY_BYTES = 64 * 1024
const TICK_MS = 10000
const EMPTY_ROUND_LIMIT = 3
const REPEATED_ROUND_LIMIT = 3
const AUDIT_SECTION_NAME = 'codex-continuity:persistent-audit'

function errorMessage(error) {
  return error && typeof error.message === 'string' ? error.message : String(error)
}

function sendJson(res, status, value) {
  const body = JSON.stringify(value)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  })
  res.end(body)
}

// DSH 在分发路由前负责认证。带 Origin 的网页请求还须与该实例同源。
function isOriginAllowed(req) {
  const origin = req.headers?.origin
  if (!origin) return true
  try {
    const url = new URL(origin)
    return /^(https?:|app:)$/.test(url.protocol) && url.host === req.headers?.host
  } catch {
    return false
  }
}

function readBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let settled = false
    const fail = (error) => {
      if (settled) return
      settled = true
      reject(error)
    }
    req.on('data', (chunk) => {
      if (settled) return
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      size += buf.length
      if (size > limit) {
        const error = new Error('request body too large')
        error.code = 'BODY_TOO_LARGE'
        fail(error)
        return
      }
      chunks.push(buf)
    })
    req.on('end', () => {
      if (settled) return
      settled = true
      resolve(Buffer.concat(chunks).toString('utf8'))
    })
    req.on('error', fail)
  })
}

const ref = goal => ({ id: goal.id, revision: goal.revision })
const live = goal => goal?.phase === 'active' && goal.activation === 'armed'
const finished = goal => !goal || goal.phase === 'complete'
const validInteger = (v, min = 1, max = Number.MAX_SAFE_INTEGER) =>
  Number.isSafeInteger(v) && v >= min && v <= max
const textOnly = value => typeof value === 'string' ? value.trim() : ''
const notice = /^\s*(?:\[model changed:|<goal_round>|<system-reminder>)/i

function stableValue(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? String(value)
  if (Array.isArray(value)) return '[' + value.map(stableValue).join(',') + ']'
  try {
    return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + stableValue(value[key])).join(',') + '}'
  } catch {
    return String(value)
  }
}

const PERSISTENT_AUDIT = [
  'Persistent goal is active. The goal-round driver will keep starting automatic rounds until the goal is marked complete, blocked, or paused. Read the current goal with get_goal before changing its state.',
  '',
  'No-progress check on every automatic round:',
  '- Classify the previous goal turn as progress, a verified wait, or no progress. Progress changes authoritative state or yields evidence that changes the next action; restating status or describing an unexecuted plan is no progress.',
  '- After a no-progress turn, do not repeat the same tool calls, checks, or report without new evidence. Take the next available safe action or change strategy. Treat equivalent blockers as the same condition even when wording changes.',
  '- A verified wait polls a specific live process, job, handle, or external state. An observation timeout or transient failure is not terminal.',
  '',
  'Completion audit:',
  '- Before claiming completion, derive the requirements from the objective, check current-state evidence for each requirement, and treat missing, weak, or indirect evidence as not achieved.',
  '- Only after the audit passes, call update_goal with action "complete". Do not mark complete because the work is partial or the budget is nearly exhausted.',
  '- If the objective is achieved, call update_goal complete in the same turn as your final answer; do not just reply in prose and leave the goal active.',
  '',
  'Blocked audit:',
  '- Call update_goal with action "blocked" only when the same genuine blocker has persisted for at least the configured consecutive-round minimum (default 3) and no safe progress is possible without user input or an external change.',
  '- Once that threshold is met, stop looping and do not only report the blocker in prose: call update_goal blocked with a concrete blocked_reason.',
  '- Never use blocked for difficulty, uncertainty, or useful remaining work.',
  '',
  'Never pause the goal on your own; pause is for the user. When the completion audit or blocked audit passes, update the goal in the same turn so the next round is not scheduled.',
].join('\n')

export function humanText(message) {
  if (!message || message.role !== 'user' || (message.source?.kind && message.source.kind !== 'user')) return ''
  const content = Array.isArray(message.content) ? message.content : []
  const text = content.filter(b => b?.type === 'text').map(b => textOnly(b.text)).join('\n')
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '')
    .replace(/\[model changed:[^\n]*\]/gi, '').trim()
  return notice.test(text) ? '' : text.slice(0, 4000)
}

function latestHuman(agent) {
  const messages = agent.session.deriveMessages()
  for (let i = messages.length - 1; i >= 0; i--) {
    const text = humanText(messages[i])
    if (text) return text
  }
  return ''
}

function settings(input, previous) {
  const mode = input.mode ?? previous?.mode ?? 'untimed'
  if (!['timed', 'untimed'].includes(mode)) throw Error('请选择不定时或定时')
  const minutes = mode === 'timed' ? input.minutes ?? previous?.minutes : null
  if (mode === 'timed' && !validInteger(minutes, 1, MAX_MINUTES)) {
    throw Error('定时分钟数必须是 1–10080 的整数')
  }
  const tokenBudget = input.tokenBudget === undefined ? previous?.tokenBudget ?? null : input.tokenBudget
  if (tokenBudget != null && !validInteger(tokenBudget)) throw Error('Token 预算须为正整数或留空')
  return { mode, minutes, tokenBudget }
}

function newRecord(opts, goalId = null) {
  return {
    ...opts, goalId, waiting: !goalId, startedAt: null, elapsedMs: 0,
    activeStartedAt: null, remainingMs: opts.minutes == null ? null : opts.minutes * 60000,
    deadline: null, paused: false, limited: null, used: 0, baseline: null,
  }
}

function statusName(goal, rec) {
  if (!goal) return null
  if (goal.phase === 'complete') return 'complete'
  if (live(goal)) return 'active'
  if (rec?.limited === 'budget' || goal.blockedReason?.code === 'budget-limited') return 'budgetLimited'
  if (goal.blockedReason?.code === 'usage-limited') return 'usageLimited'
  return goal.phase === 'blocked' ? 'blocked' : 'paused'
}

export function apply(ctx) {
  const get = key => ctx.get?.(key) ?? ctx[key]
  const agents = get('agents')
  const goals = get('goals')
  const projections = get('sessionProjections')
  const systemPrompt = get('systemPrompt')
  const guards = new Map()
  const records = new Map()
  const timers = new Map()
  let disposed = false
  const warn = e => console.warn('[' + PACKAGE_ID + '] ' + errorMessage(e))
  const safe = fn => { try { fn() } catch (error) { warn(error) } }

  function save() {
    safe(() => {
      fs.mkdirSync(STATE_DIR, { recursive: true })
      const temp = STATE_FILE + '.' + process.pid + '.tmp'
      fs.writeFileSync(temp, JSON.stringify({ version: 2, build: BUILD, sessions: Object.fromEntries(records) }, null, 2))
      fs.renameSync(temp, STATE_FILE)
    })
  }

  function cancelTimer(id) {
    clearTimeout(timers.get(id))
    timers.delete(id)
  }

  function drop(id) {
    cancelTimer(id)
    guards.delete(id)
    if (records.delete(id)) save()
  }

  function total(agent) {
    try {
      const usage = projections?.getProjections(agent.session, ['tokenUsage'])?.values?.tokenUsage
      if (!usage) return null
      return ['uncachedInputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens']
        .reduce((sum, key) => sum + (Number(usage[key]) || 0), 0)
    } catch { return null }
  }

  function used(rec, agent) {
    if (!rec) return 0
    const value = rec.baseline == null ? null : total(agent)
    return rec.used + (value == null ? 0 : Math.max(0, value - rec.baseline))
  }

  function auditText(session) {
    if (!session) return ''
    const agent = agents.get(session.id)
    if (!agent || agent.session !== session) return ''
    let goal
    try { goal = goals.get(agent) } catch { return '' }
    if (!goal || goal.phase !== 'active') return ''
    const rec = records.get(session.id)
    let budget = ''
    if (rec?.tokenBudget) {
      const spent = used(rec, agent)
      budget = '\nToken budget: ' + spent + ' used / ' + rec.tokenBudget + ' total / '
        + Math.max(0, rec.tokenBudget - spent) + ' remaining. The extension pauses the goal when the budget is reached; update the goal before it runs out.'
    }
    return PERSISTENT_AUDIT + budget
  }

  function guardFor(id, goalId) {
    let guard = guards.get(id)
    if (!guard || guard.goalId !== goalId) {
      guard = { goalId, active: false, activity: false, tools: [], finalText: '', empty: 0, repeated: 0, lastSignature: null }
      guards.set(id, guard)
    }
    return guard
  }

  function startGoalRound(id, rec, source) {
    if (rec.goalId !== source.goalId) return
    const guard = guardFor(id, source.goalId)
    guard.active = true
    guard.activity = false
    guard.tools = []
    guard.finalText = ''
  }

  function noteToolCall(id, event) {
    const guard = guards.get(id)
    if (!guard?.active) return
    guard.activity = true
    const data = event.data ?? {}
    let args = data.arguments ?? data.input ?? data.args ?? ''
    if (typeof args === 'string') { try { args = JSON.parse(args) } catch {} }
    let rendered
    try { rendered = stableValue(args) } catch { rendered = String(args) }
    guard.tools.push(String(data.name ?? '') + ' ' + rendered)
    if (guard.tools.length > 100) guard.tools.shift()
  }

  function noteAssistant(id, event) {
    const guard = guards.get(id)
    if (!guard?.active) return
    const content = event.data?.message?.content ?? event.data?.content
    if (typeof content === 'string') {
      if (content.trim()) { guard.activity = true; guard.finalText = content.trim().slice(0, 4000) }
      return
    }
    if (!Array.isArray(content)) return
    let text = ''
    for (const block of content) {
      if (typeof block?.text !== 'string' || !block.text.trim()) continue
      guard.activity = true
      if (block.type === 'text') text += block.text
    }
    if (text.trim()) guard.finalText = text.trim().slice(0, 4000)
  }

  function noteOtherActivity(id) {
    const guard = guards.get(id)
    if (guard?.active) guard.activity = true
  }

  function judgeRound(id, rec, agent) {
    const guard = guards.get(id)
    if (!guard?.active) return false
    guard.active = false
    let goal
    try { goal = goals.get(agent) } catch { return false }
    if (goal === undefined || goal.id !== rec.goalId || goal.id !== guard.goalId || !live(goal)) return false
    if (!guard.activity) {
      guard.empty += 1
      guard.repeated = 0
      guard.lastSignature = null
      if (guard.empty >= EMPTY_ROUND_LIMIT) {
        guards.delete(id)
        goals.block(agent, ref(goal), {
          code: 'no-activity',
          message: 'Goal auto-stopped after ' + EMPTY_ROUND_LIMIT + ' consecutive automatic rounds with no tool calls or assistant output.',
        })
        return true
      }
      return false
    }
    guard.empty = 0
    const signature = guard.tools.slice().sort().join('\n') + '\n---\n' + guard.finalText
    if (signature === guard.lastSignature) guard.repeated += 1
    else { guard.repeated = 1; guard.lastSignature = signature }
    if (guard.repeated >= REPEATED_ROUND_LIMIT) {
      guards.delete(id)
      goals.block(agent, ref(goal), {
        code: 'repeated-round',
        message: 'Goal auto-stopped after ' + REPEATED_ROUND_LIMIT + ' consecutive automatic rounds repeated the same tool calls and final answer.',
      })
      return true
    }
    return false
  }

  if (typeof systemPrompt?.section === 'function') {
    const goalOrder = typeof systemPrompt.getSectionOrder === 'function'
      ? systemPrompt.getSectionOrder('TOOL_GOAL') : 2400
    systemPrompt.section({
      name: AUDIT_SECTION_NAME,
      order: (Number.isFinite(goalOrder) ? goalOrder : 2400) + 1,
      text: context => auditText(context?.session),
      retirement: 'The persistent-goal audit guidance no longer applies.',
    })
  }

  function elapsed(rec, now) {
    if (!rec) return 0
    const end = Math.min(now, rec.deadline ?? now)
    return rec.elapsedMs + (rec.activeStartedAt == null ? 0 : Math.max(0, end - rec.activeStartedAt))
  }

  function remaining(rec, now) {
    if (rec?.mode !== 'timed') return null
    return rec.deadline == null ? rec.remainingMs : Math.max(0, rec.deadline - now)
  }

  function freeze(id, rec, agent, limit = null) {
    cancelTimer(id)
    if (!rec.paused) {
      const now = Date.now()
      rec.elapsedMs = elapsed(rec, now)
      rec.remainingMs = remaining(rec, now)
      rec.used = used(rec, agent)
      rec.baseline = rec.activeStartedAt = rec.deadline = null
      rec.paused = true
    }
    if (limit) rec.limited = limit
    save()
  }

  function resumeClock(id, rec, agent) {
    if (rec.waiting || rec.activeStartedAt != null && !rec.paused) return
    const now = Date.now()
    rec.startedAt ??= now
    rec.activeStartedAt = now
    rec.baseline = total(agent)
    rec.paused = false
    rec.limited = null
    if (rec.mode === 'timed' && rec.remainingMs === 0) {
      // 到期后直接点「继续」不再命中过期时间。用户也可先设置新的定时。
      rec.mode = 'untimed'
      rec.minutes = rec.remainingMs = null
    }
    rec.deadline = rec.mode === 'timed' ? now + rec.remainingMs : null
    schedule(id)
    save()
  }

  function schedule(id) {
    cancelTimer(id)
    const rec = records.get(id)
    if (disposed || !rec || rec.paused || rec.waiting || rec.deadline == null) return
    const timer = setTimeout(() => {
      timers.delete(id)
      if (records.get(id) === rec && !disposed) safe(() => enforce(id))
    }, Math.max(0, rec.deadline - Date.now()))
    timer.unref?.()
    timers.set(id, timer)
  }

  // 按目标 ID 核对，过期计时器不得暂停后来由 /goal 创建的另一个任务。
  function enforce(id) {
    const rec = records.get(id)
    const agent = agents.get(id)
    if (!agent || !rec || rec.waiting || rec.paused) return
    const goal = goals.get(agent)
    if (!goal || goal.id !== rec.goalId) return drop(id)
    if (goal.phase !== 'active') return freeze(id, rec, agent)
    const limit = rec.deadline != null && rec.deadline <= Date.now() ? 'time'
      : rec.tokenBudget && used(rec, agent) >= rec.tokenBudget ? 'budget' : null
    if (limit) {
      goals.pause(agent, ref(goal))
      freeze(id, rec, agent, limit)
    } else if (rec.deadline != null && !timers.has(id)) schedule(id)
  }

  function statusOf(id) {
    const agent = agents.get(id)
    const goal = agent ? goals.get(agent) ?? null : null
    let rec = records.get(id)
    if (goal && !rec?.waiting && rec?.goalId !== goal.id) rec = null
    const now = Date.now()
    const active = live(goal)
    const waiting = !!rec?.waiting && finished(goal)
    const threadGoal = !waiting && goal ? {
      threadId: id, goalId: goal.id, objective: goal.objective, status: statusName(goal, rec),
      tokenBudget: rec?.tokenBudget ?? null, tokensUsed: used(rec, agent),
      timeUsedSeconds: Math.floor(elapsed(rec, now) / 1000),
      createdAt: goal.createdAt, updatedAt: goal.updatedAt,
    } : null
    return {
      sessionId: id, available: !!agent, running: agent?.status === 'running',
      enabled: waiting || active, active, waiting, managed: !!rec,
      mode: rec?.mode ?? (active ? 'untimed' : null), minutes: rec?.minutes ?? null,
      tokenBudget: rec?.tokenBudget ?? null, deadline: rec?.deadline ?? null,
      remainingMs: remaining(rec, now), limited: rec?.limited ?? null,
      goal: waiting ? null : goal, threadGoal,
    }
  }

  function requireAgent(id) {
    const agent = agents.get(id)
    if (!agent) throw Error('会话还未连接，请先打开该会话')
    return agent
  }

  function create(id, agent, opts, objective) {
    if (!objective || notice.test(objective)) throw Error('请填写目标或发送一条新消息')
    if (objective.length > 4000) throw Error('目标请控制在 4000 个字符以内')
    if (opts.tokenBudget && total(agent) == null) throw Error('当前会话暂时无法统计 Token，未启用预算')
    const goal = goals.create(agent, { objective, maxGoalRounds: DEFAULT_MAX_ROUNDS })
    const rec = newRecord(opts, goal.id)
    records.set(id, rec)
    resumeClock(id, rec, agent)
  }

  function changeOptions(id, rec, agent, opts, resetTime) {
    if (opts.tokenBudget && total(agent) == null) throw Error('当前会话暂时无法统计 Token，未启用预算')
    if (opts.mode !== rec.mode || opts.minutes !== rec.minutes || resetTime) {
      const ms = opts.mode === 'timed' ? opts.minutes * 60000 : null
      rec.remainingMs = ms
      rec.deadline = !rec.waiting && !rec.paused && ms != null ? Date.now() + ms : null
      rec.limited = null
    }
    if (rec.limited === 'budget' && (!opts.tokenBudget || opts.tokenBudget > rec.used)) rec.limited = null
    Object.assign(rec, opts)
    schedule(id)
    save()
  }

  function act(id, input) {
    const agent = requireAgent(id)
    const goal = goals.get(agent)
    const op = input.op
    let rec = records.get(id)
    if (rec && (rec.waiting ? !finished(goal) : rec.goalId !== goal?.id)) {
      drop(id)
      rec = undefined
    }
    if ('expectedGoalId' in input && (goal?.id ?? null) !== input.expectedGoalId && !rec?.waiting) {
      throw Error('当前目标已改变，请重新打开菜单')
    }
    if (op === 'disable' || op === 'stop' || op === 'setStatus' && input.status === 'paused') {
      if (rec?.waiting) return drop(id)
      if (goal?.phase === 'active') goals.pause(agent, ref(goal))
      if (rec && !rec.paused) freeze(id, rec, agent)
      return
    }
    if (op === 'clear') {
      if (!rec?.waiting && goal) goals.clear(agent, ref(goal))
      drop(id)
      return
    }
    if (op === 'setStatus' && input.status !== 'active') {
      if (!goal || rec?.waiting) throw Error('当前会话没有目标')
      if (input.status === 'complete') {
        if (goal.phase !== 'complete') goals.complete(agent, ref(goal))
      } else if (input.status === 'blocked') {
        if (goal.phase !== 'blocked') goals.block(agent, ref(goal), { code: 'blocked', message: '目标受阻' })
      } else throw Error('无效的目标状态')
      if (rec && !rec.paused) freeze(id, rec, agent)
      return
    }
    if (!['start', 'restart', 'enable', 'configure', 'edit', 'setStatus'].includes(op)) {
      throw Error('不支持的持续模式操作')
    }
    const explicit = textOnly(input.objective)
    if (input.objective != null && (!explicit || explicit.length > 4000 || notice.test(explicit))) {
      throw Error('请填写 1–4000 个字符的有效目标')
    }
    const opts = settings(input, finished(goal) && !rec?.waiting ? null : rec)
    if (opts.tokenBudget && total(agent) == null) throw Error('当前会话暂时无法统计 Token，未启用预算')
    if (finished(goal)) {
      if (op === 'setStatus' || op === 'edit' || op === 'configure' && !rec?.waiting) {
        throw Error('当前没有可操作的目标')
      }
      // 启用开关时，空闲会话等下一条真人输入。仅旧接口 start/restart 或
      // 正在处理用户任务时才读最近的文字，避免复活数小时前的对话。
      let objective = explicit
      if (!objective && (op === 'start' || op === 'restart' || agent.status === 'running' && !rec?.waiting)) {
        objective = latestHuman(agent)
      }
      if (objective) return create(id, agent, opts, objective)
      if (rec?.waiting) return changeOptions(id, rec, agent, opts, true)
      cancelTimer(id)
      records.set(id, newRecord(opts))
      save()
      return
    }

    // 只更新现有目标。切换定时、暂停和恢复都不清除目标，也不重读聊天内容。
    const activate = ['enable', 'restart', 'start', 'setStatus'].includes(op)
    if (activate && notice.test(explicit || goal.objective)) throw Error('旧目标是系统通知，请先编辑目标或清除')
    if (activate && opts.tokenBudget && used(rec, agent) >= opts.tokenBudget) {
      throw Error('已达到 Token 预算，请先提高预算或留空')
    }
    let current = goal
    if (explicit && explicit !== goal.objective) {
      current = goals.edit(agent, ref(goal), { objective: explicit }) ?? goals.get(agent)
    }
    if (!rec) {
      rec = newRecord(opts, current.id)
      rec.paused = !live(current)
      records.set(id, rec)
      if (!rec.paused) resumeClock(id, rec, agent)
    }
    if (!live(current) && !rec.paused) freeze(id, rec, agent)
    changeOptions(id, rec, agent, opts, op === 'restart' || input.resetTime === true)
    if (activate && !live(current)) {
      goals.resume(agent, ref(current))
      resumeClock(id, rec, agent)
    }
    enforce(id)
  }

  function onCreated(agent) {
    const id = agent.session.id
    const rec = records.get(id)
    if (!rec) return
    const goal = goals.get(agent)
    if (rec.waiting) {
      if (!finished(goal)) drop(id)
      return
    }
    if (!goal || rec.goalId && rec.goalId !== goal.id) return drop(id)
    // 迁移旧版记录时只认领同一会话的原目标，绝不恢复被系统通知污染的目标。
    if (!rec.goalId) {
      if (notice.test(goal.objective) || rec.startedAt && goal.createdAt > rec.startedAt + 5000) return drop(id)
      rec.goalId = goal.id
      save()
    }
    if (goal.phase !== 'active') {
      if (!rec.paused) freeze(id, rec, agent)
      return
    }
    if (rec.paused || notice.test(goal.objective)) return
    enforce(id)
    if (!rec.paused && goal.activation === 'disarmed') {
      goals.resume(agent, ref(goal))
    }
  }

  // 仅在真实输入已被会话接纳之后消费待命开关。使用微任务避免在
  // session.append 的事件分发中递归写入，重复或过期事件按对象身份丢弃。
  ctx.on('session/event', (session, event) => {
    const id = session.id
    const rec = records.get(id)
    if (!rec) return
    if (rec.waiting && event.type === 'user/message') {
      const msg = event.data
      if (msg?.source?.kind !== 'user') return
      let objective = humanText(msg)
      if (!objective && msg.content?.some(b => b.type === 'image' || b.type === 'file')) {
        objective = '结合本轮用户发送的附件及上下文完成用户交代的任务。'
      }
      if (!objective) return
      queueMicrotask(() => {
        if (disposed || records.get(id) !== rec || !rec.waiting) return
        const agent = agents.get(id)
        if (!agent || agent.session !== session) return
        try {
          if (!finished(goals.get(agent))) return drop(id)
          create(id, agent, settings({}, rec), objective)
        } catch (error) {
          // 当前输入未能创建目标，不能把开关悄悄留给再下一条消息。
          drop(id)
          warn(error)
        }
      })
    } else if (!rec.waiting && !rec.paused) {
      if (event.type === 'user/message' && event.data?.source?.kind === 'goal' && event.data.source.round > 0) {
        startGoalRound(id, rec, event.data.source)
      } else if (event.type === 'tool/call') {
        noteToolCall(id, event)
      } else if (event.type === 'assistant/message') {
        noteAssistant(id, event)
      } else if (event.type === 'user/message' && event.data?.source?.kind !== 'goal') {
        noteOtherActivity(id)
      }
      const checkBudget = rec.tokenBudget && ['assistant/message', 'assistant/attempt'].includes(event.type)
      const ended = event.type === 'turn/end'
      if (!checkBudget && !ended) return
      queueMicrotask(() => safe(() => {
        if (disposed || records.get(id) !== rec || rec.paused) return
        const agent = agents.get(id)
        if (!agent || agent.session !== session) return
        if (ended && event.data?.reason?.kind === 'completed' && judgeRound(id, rec, agent)) return
        if (ended && !live(goals.get(agent))) return freeze(id, rec, agent)
        enforce(id)
      }))
    }
  })

  ctx.on('goal/changed', ({ agent, change }) => safe(() => {
    const id = agent.session.id
    const rec = records.get(id)
    if (!rec) return
    const op = change.operation
    if (op !== 'edit') guards.delete(id)
    if (op === 'clear' || op === 'create' && rec.goalId !== change.goal?.id) return drop(id)
    if (rec.waiting || change.goal && rec.goalId !== change.goal.id) return
    if (['pause', 'block', 'complete'].includes(op)) freeze(id, rec, agent)
    if (op === 'resume') {
      resumeClock(id, rec, agent)
      queueMicrotask(() => { if (!disposed) safe(() => enforce(id)) })
    }
  }))

  ctx.on('agent/created', ({ agent }) => safe(() => onCreated(agent)))
  ctx.on('agent/error', ({ agent }) => safe(() => {
    const rec = records.get(agent.session.id)
    if (rec && !rec.waiting && !rec.paused) freeze(agent.session.id, rec, agent)
  }))

  if (fs.existsSync(STATE_FILE)) safe(() => {
    const state = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))
    for (const [id, row] of Object.entries(state?.sessions ?? {})) {
      if (!row || typeof row !== 'object') continue
      safe(() => {
        const rec = newRecord(settings(row), textOnly(row.goalId) || null)
        rec.waiting = row.waiting === true
        rec.paused = row.paused === true
        rec.limited = ['time', 'budget'].includes(row.limited) ? row.limited : null
        for (const key of ['startedAt', 'activeStartedAt', 'deadline', 'baseline', 'used', 'elapsedMs', 'remainingMs']) {
          if (validInteger(row[key], 0)) rec[key] = row[key]
        }
        if (rec.paused || rec.waiting) rec.activeStartedAt = rec.deadline = rec.baseline = null
        if (!rec.paused && !rec.waiting && rec.mode === 'timed' && rec.deadline == null) rec.paused = true
        records.set(id, rec)
      })
    }
    // Reconciliation may save or remove a record. Populate the entire map
    // before it can write, so an upgrade never truncates later sessions.
    for (const id of records.keys()) safe(() => {
      const agent = agents.get(id)
      if (agent) onCreated(agent)
    })
    if (state?.version === 1 && records.size) save()
  })

  function selftest() {
    return { goals: !!goals, agents: !!agents, sessions: !!get('sessions'), prompt: !!systemPrompt?.section, records: records.size, version: 2, build: BUILD }
  }

  async function handleApi(req, res) {
    if (!isOriginAllowed(req)) return sendJson(res, 403, { ok: false, error: '跨站请求已拒绝' })
    try {
      let input
      if (req.method === 'GET') {
        const url = new URL(req.url, 'http://localhost')
        input = { op: 'status', sessionId: url.searchParams.get('sessionId') }
      } else if (req.method === 'POST') {
        if (!/^application\/json(?:;|$)/i.test(req.headers?.['content-type'] || '')) {
          return sendJson(res, 415, { ok: false, error: '需要 JSON 请求' })
        }
        input = JSON.parse(await readBody(req))
      } else return sendJson(res, 405, { ok: false, error: '仅支持 GET / POST' })
      if (input?.op === 'selftest') return sendJson(res, 200, { ok: true, selftest: selftest() })
      const sessionId = textOnly(input?.sessionId)
      if (!sessionId) throw Error('缺少会话 ID')
      if (input.op !== 'status') act(sessionId, input)
      sendJson(res, 200, { ok: true, status: statusOf(sessionId), selftest: selftest() })
    } catch (error) {
      sendJson(res, error.code === 'BODY_TOO_LARGE' ? 413 : 400, { ok: false, error: errorMessage(error) })
    }
  }

  ctx.effect(() => {
    const unregister = get('webServer').register({ kind: 'exact', path: API_PATH, handler: handleApi })
    const tick = setInterval(() => {
      for (const [id, rec] of records) {
        if (!rec.paused && !rec.waiting) safe(() => enforce(id))
      }
    }, TICK_MS)
    tick.unref?.()
    return () => {
      disposed = true
      clearInterval(tick)
      for (const id of timers.keys()) cancelTimer(id)
      unregister?.()
    }
  })
}

// Cordis 加载默认导出。漏掉这里的 inject 会导致冷启动早于 webServer 就绪。
export default { name, inject, apply }
