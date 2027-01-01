/**
 * DSH model picker. The host keeps its model trigger, native searchable list,
 * provider labels and selection validation. We supply only a root menu view
 * and a per-session label. No host files, session logs or React internals patched.
 */
window.__ModuleLoader__.load({
  id: 'dsh-codex-continuity',
  factory(require) {
    const React = require('react')
    const { createPortal } = require('react-dom')
    const { createElement: h, useState, useRef, useEffect, useLayoutEffect, useSyncExternalStore } = React
    const API = '/dsh-codex-continuity/api'
    const RIGHT = 'conversation.input.right'
    const OPTIONS = 'conversation.input.model.options'
    const PERSISTENT = { label: '持续', persistent: true }
    const THEMES = [['blue', 'DSH 蓝'], ['purple', '星云紫']]
    const THEME_KEY = 'dsh-codex-continuity.theme'
    const labels = {
      off: '关闭', none: '无', auto: '自动', minimal: '极低', low: '轻度',
      medium: '中', high: '高', xhigh: '极高', max: 'Max', ultra: 'Ultra', pro: 'Pro',
    }
    const ranks = ['auto', 'off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'pro']
    const normalize = id => String(id ?? '').toLowerCase().replace(/^(extra[-_ ]?high|very[-_ ]?high)$/, 'xhigh')
    const clamp = (v, min, max) => Math.min(max, Math.max(min, v))
    const message = e => e?.message || String(e)
    const modelKey = c => JSON.stringify([c?.provider, c?.model])

    function describe(snapshot) {
      const current = snapshot?.current
      const group = snapshot?.groups?.find(g => g.id === current?.provider)
      const model = group?.models.find(m => m.id === current?.model)
      if (!current || !model) return null
      const reasoning = model.reasoning
      const standard = reasoning?.defaultEffort
      const chosen = current.reasoningEffort ?? standard
      const hideOff = ['deepseek-account', 'deepseek-official'].includes(group.id)
      const levels = (reasoning?.efforts ?? [])
        .filter(e => e.id !== 'off' || !hideOff || e.id === chosen || e.id === standard)
        .map(e => ({ id: e.id, label: labels[normalize(e.id)] || e.name || e.id }))
      if (standard == null || !levels.length) levels.unshift({ id: undefined, label: '默认' })
      const selected = levels.find(l => l.id === chosen) ?? levels[0]
      const manual = levels.filter(l => l.id != null && normalize(l.id) !== 'auto')
      // Several providers return their list in descending order. Unknown vendor
      // grades keep the order in which the provider supplied them.
      if (manual.length && manual.every(l => ranks.includes(normalize(l.id)))) {
        const order = l => ranks.indexOf(normalize(l.id))
        levels.sort((a, b) => order(a) - order(b))
      }
      return {
        current, model, key: modelKey(current), levels: [...levels, PERSISTENT], selected,
        standard: levels.find(l => l.id === standard) ?? levels[0], pending: !!snapshot.pending,
      }
    }

    async function request(sessionId, body) {
      const response = await fetch(API + (body ? '' : '?sessionId=' + encodeURIComponent(sessionId)), {
        cache: 'no-store', signal: AbortSignal.timeout(12000),
        ...(body ? { method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ ...body, sessionId }) } : {}),
      })
      const data = await response.json().catch(() => null)
      if (!response.ok || !data?.ok) throw Error(data?.error || '持续模式暂不可用（HTTP ' + response.status + '）')
      return data.status
    }

    // Appearance is shared across sessions. Never send a model selection or
    // modify a goal just to change the colors of the picker.
    function createPalette() {
      const listeners = new Set()
      let current = 'blue'
      function update(value) {
        const next = THEMES.some(([id]) => id === value) ? value : 'blue'
        if (current === next) return
        current = next
        for (const notify of listeners) notify()
      }
      try { update(window.localStorage.getItem(THEME_KEY)) } catch { /* Storage can be disabled. */ }
      return {
        snapshot: () => current,
        subscribe(notify) {
          listeners.add(notify)
          return () => listeners.delete(notify)
        },
        select(value) {
          update(value)
          try { window.localStorage.setItem(THEME_KEY, current) } catch { /* Keep the in-memory choice. */ }
        },
        onStorage(event) {
          if (event.key === THEME_KEY || event.key === null) update(event.newValue)
        },
      }
    }

    // The toolbar and the portal-mounted menu are separate DSH slots. Share
    // only their own session's state. A late GET must never overwrite a POST.
    function createStore(ctx, id, release) {
      const listeners = new Set()
      let view = { status: null, info: null, busy: false, error: '', offline: '', preview: null }
      let dir, unsubscribe, timer, detach, version = 0, reading = false
      function set(patch) {
        view = { ...view, ...patch }
        for (const notify of listeners) notify()
      }
      function sync() {
        const info = describe(dir?.store.getSnapshot())
        const changed = info?.key !== view.info?.key
        // A provider switch publishes the new model's own effort. Never replace
        // that choice with a higher one just because the session has a goal.
        set({ info, ...(changed ? { preview: null, error: '' } : {}) })
      }
      function connect() {
        try {
          const candidate = ctx.modelDirectories.directoryFor(id)
          if (!candidate?.store || candidate === dir) return
          unsubscribe?.()
          dir = candidate
          unsubscribe = dir.store.subscribe(sync)
          sync()
          if (dir.store.getSnapshot().status === 'idle') Promise.resolve(dir.load()).catch(() => {})
        } catch { /* The first session binding can arrive after the slot mounts. */ }
      }
      function later() {
        clearTimeout(timer)
        if (listeners.size) timer = setTimeout(refresh, !view.info ? 500 : view.status?.enabled ? 1600 : 6000)
      }
      async function refresh() {
        connect()
        if (view.busy || reading || document.hidden) return later()
        const ticket = version
        reading = true
        try {
          const status = await request(id)
          if (version === ticket) set({ status, offline: '' })
        } catch (e) {
          if (version === ticket) set({ offline: message(e) })
        } finally { reading = false; later() }
      }
      function subscribe(listener) {
        clearTimeout(detach)
        listeners.add(listener)
        if (listeners.size === 1) {
          document.addEventListener('visibilitychange', refresh)
          refresh()
        }
        return () => {
          listeners.delete(listener)
          if (!listeners.size) {
            clearTimeout(timer)
            document.removeEventListener('visibilitychange', refresh)
            detach = setTimeout(() => { unsubscribe?.(); release() }, 0)
          }
        }
      }
      async function choose(info, level, pin = false) {
        const now = describe(dir.store.getSnapshot())
        if (info.key !== now?.key) throw Error('模型已切换，请重新选择档位')
        if (now.pending) throw Error('请等模型切换完成')
        // A blank DSH chat inherits the most recently selected model until
        // its first explicit selection. Pin the actual effort, including Low.
        if (!now.levels.some(l => !l.persistent && l.id === level.id)) throw Error('此档位已不可用，请重新选择')
        if (level.id === now.selected.id && !pin) return
        const selection = { provider: now.current.provider, model: now.current.model }
        if (level.id != null) selection.reasoningEffort = level.id
        const result = await dir.select(selection)
        if (result?.ok === false) throw Error(result.error?.message || 'DSH 拒绝了当前档位')
        sync()
        if (view.info?.key === info.key && view.info.selected.id !== level.id) {
          // The session projection can arrive after the selection RPC.
          await new Promise(resolve => {
            const check = () => {
              if (view.info?.key !== info.key || view.info.selected.id === level.id) done()
            }
            const done = () => { clearTimeout(timeout); off?.(); resolve() }
            const timeout = setTimeout(done, 4000)
            let off
            off = dir.store.subscribe(check)
            check()
          })
        }
        if (view.info?.key !== info.key) throw Error('模型已切换，请重新选择档位')
        if (view.info.selected.id !== level.id) throw Error('DSH 未确认所选档位，请重试')
      }

      async function commit(level, action) {
        if (view.busy || !view.info || view.info.pending) return false
        const info = view.info
        const was = view.status
        // ∞ is a shortcut for enabling the goal, never an effort value.
        // Changing an effort alone must not pause, resume, or retime a goal.
        if (level?.persistent) action ??= { op: 'enable' }
        const enabling = action?.op === 'enable'
        if (enabling && was?.enabled) return true
        ++version
        set({ busy: true, error: '', preview: level ?? null })
        try {
          if (action && (!was || view.offline || !was.available)) {
            throw Error(view.offline || '会话尚未连接，暂时无法切换持续模式')
          }
          if (enabling) await choose(info, info.selected, true)
          else if (level) await choose(info, level)
          if (action) {
            const status = await request(id, { ...action, expectedGoalId: was?.goal?.id ?? null })
            set({ status, offline: '' })
          }
          return true
        } catch (error) {
          set({ error: message(error) })
          return false
        } finally {
          set({ busy: false, preview: null })
          void refresh()
        }
      }
      return { subscribe, snapshot: () => view, set, refresh, commit }
    }

    const paths = {
      reset: 'M3.4 4v5h5M3.7 8.9a8.7 8.7 0 1 1-.35 5.14',
      next: 'm9 5 7 7-7 7', back: 'm15 5-7 7 7 7', down: 'm5 9 7 7 7-7',
      infinity: 'M12 12c-2.2-2.7-3.86-4.78-6.25-4.78A4.76 4.76 0 0 0 1.1 12a4.76 4.76 0 0 0 4.65 4.78C10.41 16.78 13.6 7.22 18.25 7.22A4.76 4.76 0 0 1 22.9 12a4.76 4.76 0 0 1-4.65 4.78c-2.39 0-4.05-2.08-6.25-4.78Z',
      check: 'm4.6 12.1 5.1 5.1L19.6 7.3',
    }
    function icon(name, size = 16) {
      return h('svg', { viewBox: '0 0 24 24', width: size, height: size, fill: 'none', stroke: 'currentColor',
        strokeWidth: name === 'infinity' ? 2.1 : 1.65, strokeLinecap: 'round', strokeLinejoin: 'round',
        'aria-hidden': true }, h('path', { d: paths[name] }))
    }
    function button(label, props, ...children) {
      return h('button', { type: 'button', title: label, 'aria-label': label, ...props }, ...children)
    }
    function currentLevel(view) {
      const effort = view.preview?.persistent ? view.info?.selected : view.preview ?? view.info?.selected
      if (!effort || !(view.status?.enabled || view.preview?.persistent)) return effort
      return { persistent: true, label: '持续 · ' + effort.label }
    }
    const glow = l => l?.persistent || ['xhigh', 'max', 'ultra', 'pro'].includes(normalize(l?.id))
    function tone(level) {
      if (level?.persistent) return 'infinite'
      if (glow(level)) return 'strong'
      return ['low', 'medium', 'high'].includes(normalize(level?.id)) ? 'normal' : 'quiet'
    }

    // Claude Style keeps DSH's button in the DOM but can replace it with
    // separate model and effort buttons. Only bind to the current model seat.
    function modelTrigger(scope) {
      const slot = scope.querySelector('[data-slot="conversation.input.model"]')
      if (!slot) return null
      const themed = slot.querySelector('.dsh-claude-model-btn')
      if (themed && slot.querySelector('[data-dsh-claude-model-host]')) return themed
      return slot.querySelector('button[aria-haspopup="menu"]:not(.dsh-claude-effort-btn):not(.dsh-claude-model-btn)') ?? themed
    }

    function watchThemeMenu(root, close) {
      const popover = root.closest('.dsh-claude-model-popover')
      if (!popover) return
      const open = () => popover.getAttribute('data-open') === 'true'
      // The theme retains its portal after closing. Discard the previous
      // page, and let its own scroll listener position the card after a
      // resize (settings/detail rows can otherwise extend below the window).
      const visibility = new MutationObserver(() => { if (!open()) close() })
      visibility.observe(popover, { attributeFilter: ['data-open'] })
      const size = new ResizeObserver(() => {
        if (open()) root.dispatchEvent(new Event('scroll'))
      })
      size.observe(root)
      // The theme opens its model search during document capture. React's
      // bubble handler is too late. Keep the browser's normal editing action
      // intact and only isolate text typed into our three controls.
      const preserveTyping = event => {
        if (!open() || event.key.length !== 1 || event.isComposing ||
            event.ctrlKey || event.metaKey || event.altKey) return
        if (root.contains(event.target) && event.target.matches('input,textarea')) event.stopPropagation()
      }
      window.addEventListener('keydown', preserveTyping, true)
      return () => {
        window.removeEventListener('keydown', preserveTyping, true)
        visibility.disconnect()
        size.disconnect()
      }
    }

    function Seat({ store, palette }) {
      const theme = useSyncExternalStore(palette.subscribe, palette.snapshot)
      const view = useSyncExternalStore(store.subscribe, store.snapshot)
      const anchor = useRef(null)
      const [host, setHost] = useState(null)
      const themed = host?.matches('.dsh-claude-model-btn')
      const level = currentLevel(view)
      useLayoutEffect(() => {
        const scope = anchor.current?.closest('[data-slot="conversation.input.right"]')?.parentElement
          ?? anchor.current?.closest('[data-composer-card]')
        if (!scope) return
        const find = () => {
          const found = modelTrigger(scope)
          setHost(old => old === found ? old : found)
        }
        find()
        const observer = new MutationObserver(find)
        observer.observe(scope, { childList: true, subtree: true, attributeFilter: ['data-dsh-claude-model-host'] })
        return () => observer.disconnect()
      }, [])
      const detail = view.status?.waiting ? '发出下一条消息后开始' : view.status?.active && view.status.deadline
        ? '到 ' + new Date(view.status.deadline).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) + ' 暂停' : ''
      useLayoutEffect(() => {
        if (!host || !view.info || !level) return
        const oldTitle = host.title
        const oldLabel = host.getAttribute('aria-label')
        const label = view.info.model.name + ' ' + level.label + (detail ? ' · ' + detail : '')
        const title = label + ' · 点击切换模型和档位，右键设置配色与持续模式'
        host.title = title
        if (!themed) host.setAttribute('aria-label', label)
        const onContext = event => {
          if (host.disabled) return
          event.preventDefault()
          store.set({ openSettings: true })
          if (host.getAttribute('aria-expanded') !== 'true') host.click()
        }
        host.addEventListener('contextmenu', onContext)
        return () => {
          host.removeEventListener('contextmenu', onContext)
          if (host.title === title) host.title = oldTitle
          if (!themed && host.getAttribute('aria-label') === label) {
            if (oldLabel == null) host.removeAttribute('aria-label')
            else host.setAttribute('aria-label', oldLabel)
          }
        }
      }, [host, themed, view.info?.model.name, level?.label, detail, store])
      return h(React.Fragment, null, h('span', { hidden: true, ref: anchor }),
        themed ? (level?.persistent ? createPortal(h('span', { 'data-dcc-active': '', 'data-dcc-theme': theme,
          'aria-hidden': true }, icon('infinity', 15)), host) : null) :
        host && view.info && level ? createPortal(h('span', { 'data-dcc-badge': tone(level), 'data-dcc-theme': theme,
          'aria-hidden': true },
          h('span', { className: 'dcc-grade' }, level.label),
          h('span', { className: 'dcc-compact' }, '模型', level.persistent ? icon('infinity', 14) : icon('down', 12))
        ), host) : null)
    }

    // Two seamless 240-unit tiles per layer. Compose them once so moving the
    // knob or refreshing a goal never regenerates particles or restarts a loop.
    function noise(i) {
      const value = Math.sin(103.33 * i + 17.19) * 34856.234
      return value - Math.floor(value)
    }
    function current(name, wave, count, seed) {
      const stars = Array.from({ length: count }, (_, i) => {
        const j = seed + i
        const cx = 3 + 234 * (i + noise(j)) / count
        const cy = 3 + 18 * noise(j + 37)
        const opacity = .48 + .5 * noise(j + 71)
        if (name === 'near' && i % 6 === 2) {
          return h('path', { key: i, opacity, transform: 'translate(' + cx + ' ' + cy + ')',
            d: 'M0 -2.5 Q.24 -.3 2.2 0 Q.24 .3 0 2.5 Q-.24 .3 -2.2 0 Q-.24 -.3 0 -2.5Z' })
        }
        return h('circle', { key: i, cx, cy, opacity, r: .42 + noise(j + 23) * (name === 'near' ? .77 : .45) })
      })
      const d = 'M0 12 ' + wave + wave
      return h('svg', { className: 'dcc-stream dcc-' + name, viewBox: '0 0 480 24',
        preserveAspectRatio: 'none', focusable: 'false', fill: 'white' },
        h('g', { fill: 'none', stroke: 'currentColor' },
          ...[[17, .035], [13, .04], [10, .055], [7, .08], [5, .10], [3, .13], [1.8, .18], [.78, .72]]
            .map(([strokeWidth, opacity]) => h('path', { key: strokeWidth, d, strokeWidth, opacity }))),
        h('g', null, stars), h('g', { transform: 'translate(240 0)' }, stars))
    }
    const sky = h('div', { className: 'dcc-sky' },
      h('div', { className: 'dcc-aurora' }),
      current('far', 'c35 0 44 -8 80 -8 s46 15 85 15 s48 -7 75 -7 ', 24, 12),
      current('near', 'c20 0 36 6 56 6 s36 -12 70 -12 s34 10 58 10 s30 -4 56 -4 ', 14, 143))

    function Rail({ view, store, settings, disabled }) {
      const { key } = view.info
      const enabled = !!view.status?.enabled
      // While armed the knob itself carries ∞. Every stop, including both
      // ends, now belongs to the model's real effort range.
      const levels = enabled ? view.info.levels.slice(0, -1) : view.info.levels
      const last = levels.length - 1
      const fixed = last === 0
      const drag = useRef(null)
      const [position, setPosition] = useState(null)
      const selected = enabled && view.preview?.persistent ? view.info.selected : view.preview ?? view.info.selected
      const index = selected.persistent ? last : Math.max(0, levels.findIndex(l => l.id === selected.id))
      const part = fixed ? 1 : position ?? index / last
      const level = levels[index]
      const kind = enabled ? 'infinite' : tone(level)
      function preview(pos) {
        setPosition(pos)
        store.set({ preview: pos == null ? null : levels[Math.round(pos * last)] })
      }
      function cancel() {
        drag.current = null
        preview(null)
      }
      useLayoutEffect(() => () => {
        if (drag.current) {
          drag.current = null
          store.set({ preview: null })
        }
      }, [store])
      function move(event) {
        const current = drag.current
        if (!current || current.id !== event.pointerId) return
        const box = event.currentTarget.getBoundingClientRect()
        const value = clamp((event.clientX - box.left - 14) / Math.max(1, box.width - 28), 0, 1)
        current.to = Math.round(value * last)
        preview(value)
      }
      function down(event) {
        if (disabled || fixed || drag.current || event.button !== 0 || !event.isPrimary) return
        event.preventDefault()
        event.stopPropagation()
        event.currentTarget.focus({ preventScroll: true })
        event.currentTarget.setPointerCapture(event.pointerId)
        drag.current = { id: event.pointerId, from: index, to: index, key, enabled }
        move(event)
      }
      function up(event) {
        const current = drag.current
        if (!current || current.id !== event.pointerId) return
        move(event)
        cancel()
        const latest = store.snapshot()
        if (disabled || current.key !== key || latest.info?.key !== key || current.enabled !== enabled ||
            !!latest.status?.enabled !== enabled) return
        if (current.from !== current.to) void store.commit(levels[current.to])
      }
      function onKeyDown(event) {
        const next = { ArrowRight: index + 1, ArrowLeft: index - 1, ArrowUp: index + 1,
          ArrowDown: index - 1, Home: 0, End: last, PageUp: index + 2, PageDown: index - 2 }[event.key]
        if (event.key === 'Escape' && drag.current) {
          event.stopPropagation()
          cancel()
          return
        }
        if (next == null && !['Enter', ' '].includes(event.key)) return
        event.preventDefault()
        event.stopPropagation()
        if (disabled || drag.current) return
        if (next == null) settings()
        else if (index !== clamp(next, 0, last)) void store.commit(levels[clamp(next, 0, last)])
      }
      return h('div', {
        className: 'dcc-rail', role: 'slider', tabIndex: 0, 'data-reasoning-slider': '',
        'aria-label': enabled ? '持续模式下的推理档位' : '推理档位与持续模式',
        'aria-valuemin': 0, 'aria-valuemax': last,
        'aria-valuenow': index, 'aria-valuetext': level.label, 'aria-disabled': disabled || fixed,
        'data-drag': !!drag.current, 'data-tone': kind, 'data-enabled': enabled, 'data-fixed': fixed,
        title: levels.map(l => l.label).join(' · ') + '\n' + (fixed ? '当前模型只有一个档位'
          : enabled ? '调节档位不会暂停持续，关闭下方开关可暂停' : '拖到 ∞ 以当前档位开启持续'),
        style: { '--dcc-p': String(part) },
        onPointerDown: down, onPointerMove: move, onPointerUp: up, onPointerCancel: cancel,
        onLostPointerCapture: e => { if (drag.current?.id === e.pointerId) cancel() },
        onContextMenu: e => { e.preventDefault(); cancel(); settings() }, onKeyDown,
      },
        h('div', { className: 'dcc-track', 'aria-hidden': true },
          h('div', { className: 'dcc-fill' }, kind === 'quiet' ? null : sky),
          !fixed && levels.map((l, i) => l.persistent
            ? h('span', { key: i, className: 'dcc-end' }, icon('infinity', 13))
            : h('span', { key: i, className: 'dcc-tick', 'data-lit': i < index, style: { '--dcc-t': i / last } })),
        ),
        h('span', { className: 'dcc-knob', 'aria-hidden': true }, enabled || level.persistent ? icon('infinity') : null),
      )
    }

    function duration(ms) {
      const secs = Math.ceil(Math.max(ms, 0) / 1000)
      const mins = Math.floor(secs / 60)
      return mins + ' 分 ' + String(secs % 60).padStart(2, '0') + ' 秒'
    }
    function Clock({ deadline }) {
      const [now, setNow] = useState(Date.now)
      useEffect(() => {
        const handle = setInterval(() => setNow(Date.now()), 500)
        return () => clearInterval(handle)
      }, [deadline])
      return h('span', null, '剩余 ' + duration(deadline - now))
    }
    function toggle(title, enabled, disabled, onClick) {
      return button(title, { role: 'switch', 'aria-checked': enabled, className: 'dcc-switch',
        disabled, onClick }, h('span'))
    }

    function Preferences({ store, view, back, native, locked, palette, theme }) {
      const status = view.status
      const goal = status?.threadGoal
      const completed = goal?.status === 'complete'
      const editable = completed ? null : goal
      const enabled = !!status?.enabled
      const [mode, setMode] = useState(status?.mode || 'untimed')
      const [minutes, setMinutes] = useState(String(status?.minutes ?? 30))
      const [objective, setObjective] = useState(editable?.objective ?? '')
      const [budget, setBudget] = useState(completed ? '' : String(status?.tokenBudget ?? ''))
      const [details, setDetails] = useState(false)
      const [confirm, setConfirm] = useState(false)
      const timed = mode === 'timed'
      const valid = !timed || (Number.isInteger(+minutes) && +minutes >= 1 && +minutes <= 10080)
      const validBudget = !budget || (Number.isSafeInteger(+budget) && +budget > 0)
      const disabled = locked || !status?.available || !!view.offline
      const invalid = !valid || !validBudget || (!!editable && !objective.trim())
      const expired = status?.limited === 'time'
      const description = status?.waiting ? '已待命，发送下一条消息后开始'
        : status?.active ? (status.deadline ? h(Clock, { deadline: status.deadline }) : '正在持续，完成后自动结束')
        : expired ? '已到时，目标已暂停'
        : status?.limited === 'budget' ? '已达预算，调整后可继续'
        : completed ? '上次目标已完成'
        : editable ? (editable.status === 'blocked' ? '目标受阻' : '已暂停，可继续原目标')
        : status?.running ? '开启后接着当前任务做' : '开启后从下一条消息开始'
      async function save() {
        const payload = { op: enabled ? 'configure' : 'enable', mode,
          minutes: timed ? Number(minutes) : undefined, tokenBudget: budget ? Number(budget) : null }
        if (objective.trim() && objective.trim() !== editable?.objective) payload.objective = objective.trim()
        if (expired && timed) payload.resetTime = true
        if (await store.commit(null, payload)) back()
      }
      async function disable() {
        const ok = await store.commit(null, { op: 'disable' })
        if (ok) back()
      }
      return h('div', { className: 'dcc-pref' },
        h('div', { className: 'dcc-line dcc-pref-head' },
          button('返回档位', { className: 'dcc-icon', onClick: back }, icon('back')),
          h('strong', null, '持续模式'),
          toggle(enabled ? '关闭持续模式' : '开启持续模式', enabled, disabled || (!enabled && invalid),
            enabled ? disable : save)),
        h('div', { className: 'dcc-note', role: 'status' }, description),
        h('div', { className: 'dcc-segment', role: 'group', 'aria-label': '持续时长' },
          ...[['untimed', '不定时'], ['timed', '定时']].map(([id, name]) => button(name,
            { key: id, 'aria-pressed': mode === id, onClick: () => setMode(id) }, name))),
        timed ? h('label', { className: 'dcc-line dcc-minutes' },
          h('input', { type: 'number', step: 1, min: 1, max: 10080, value: minutes, 'aria-label': '定时分钟数',
            'aria-invalid': !valid, onChange: e => setMinutes(e.target.value) }),
          h('span', null, valid ? '分钟后自动暂停' : '请输入 1–10080 的整数'))
          : h('div', { className: 'dcc-hint' }, '持续推进，直到模型确认完成或遇到阻碍。'),
        button('目标与用量', { className: 'dcc-link', 'aria-expanded': details,
          onClick: () => { setDetails(!details); setConfirm(false) } },
          h('span', null, '目标与用量'), icon('next', 12)),
        details && h('div', { className: 'dcc-detail' },
          h('textarea', { 'aria-label': '目标内容', value: objective, maxLength: 4000, rows: 2,
            placeholder: status?.running ? '留空使用当前任务' : '留空等待下一条消息，填写后立即开始',
            onChange: e => setObjective(e.target.value) }),
          h('label', { className: 'dcc-line' }, 'Token 预算',
            h('input', { 'aria-label': 'Token 预算', value: budget, placeholder: '不限', inputMode: 'numeric',
              'aria-invalid': !validBudget, onChange: e => setBudget(e.target.value.replace(/\D/g, '')) })),
          !validBudget && h('div', { className: 'dcc-error' }, '请输入正整数或留空'),
          goal && h('div', { className: 'dcc-note' },
            (completed ? '上次 ' : '') + goal.tokensUsed.toLocaleString() + ' tokens · ' + duration(goal.timeUsedSeconds * 1000)),
          editable && h('div', { className: 'dcc-line' },
            button(confirm ? '确认清除' : '清除目标', { className: 'dcc-danger', disabled,
              onClick: async () => {
                if (!confirm) return setConfirm(true)
                if (await store.commit(null, { op: 'clear' })) back()
              } }, confirm ? '确认清除' : '清除目标'),
            confirm && button('取消', { onClick: () => setConfirm(false) }, '取消'))),
        h('div', { className: 'dcc-line dcc-colors', role: 'group', 'aria-label': '滑轨配色' },
          h('span', null, '滑轨配色'),
          h('div', { className: 'dcc-segment' }, ...THEMES.map(([id, name]) =>
            button(name, { key: id, 'aria-pressed': theme === id, onClick: () => palette.select(id) },
              h('span', { className: 'dcc-swatch', 'data-dcc-theme': id, 'aria-hidden': true },
                theme === id ? icon('check', 11) : null), name)))),
        native && button('DSH 原生选项', { className: 'dcc-link', onClick: native },
          h('span', null, 'DSH 原生选项'), icon('next', 12)),
        button(enabled ? '保存设置' : editable ? '继续原目标' : '开启持续', {
          className: 'dcc-save', disabled: disabled || invalid, onClick: save },
          enabled ? '保存设置' : editable ? '继续原目标' : '开启持续'),
      )
    }

    function Menu({ store, locked, palette }) {
      const theme = useSyncExternalStore(palette.subscribe, palette.snapshot)
      const view = useSyncExternalStore(store.subscribe, store.snapshot)
      const { info } = view
      const [page, setPage] = useState(view.openSettings ? 'settings' : 'main')
      const [embedded, setEmbedded] = useState(false)
      const root = useRef(null)
      const nativeMenu = useRef(null)
      const disabled = !!(view.busy || locked || info?.pending)
      const active = !!info && page !== 'native'
      const settings = () => setPage('settings')
      const back = () => { store.set({ error: '' }); setPage('main') }
      useEffect(() => {
        store.refresh()
        return () => store.set({ error: '', openSettings: false })
      }, [store])
      useEffect(() => {
        if (view.openSettings) {
          settings()
          store.set({ openSettings: false })
        }
      }, [store, view.openSettings])
      useLayoutEffect(() => {
        if (!active || !root.current) return
        const menu = root.current.closest('[data-model-menu]')
        // Themes may portal the options slot into their own menu. Keep the
        // surrounding model list, focus management and menu sizing intact.
        setEmbedded(!menu)
        if (!menu) return watchThemeMenu(root.current, () => {
          setPage('main')
          store.set({ openSettings: false, error: '', preview: null })
        })
        const row = menu.querySelector(':scope > button[role="menuitem"]')
        if (!row?.querySelector('[data-model-id]')) return
        nativeMenu.current = menu
        menu.setAttribute('data-dcc-view', page)
        // Wait for ModelSelect's portal ref. Focusing during child layout
        // makes the host treat the first focus change as an outside blur.
        const frame = requestAnimationFrame(() => {
          const focus = root.current?.querySelector(page === 'main' ? '[role="slider"]' : 'button')
          if (menu.isConnected && !menu.contains(document.activeElement)) focus?.focus({ preventScroll: true })
        })
        return () => {
          cancelAnimationFrame(frame)
          menu.removeAttribute('data-dcc-view')
          nativeMenu.current = null
        }
      }, [active, page, info?.key, store])
      function openModels() {
        nativeMenu.current?.querySelector(':scope > button[role="menuitem"]')?.click()
      }
      function keys(e) {
        if (e.key === 'Escape') {
          if (page !== 'main') { e.stopPropagation(); e.preventDefault(); back() }
          return
        }
        if (e.key === 'Tab' && embedded) return
        if (e.key === 'Tab') {
          const focusable = Array.from(root.current.querySelectorAll('button:not(:disabled),input,textarea,[role="slider"]'))
          if (focusable.length) {
            const idx = focusable.indexOf(document.activeElement)
            e.preventDefault()
            focusable[(idx + (e.shiftKey ? -1 : 1) + focusable.length) % focusable.length].focus()
          }
        }
        e.stopPropagation()
      }
      if (!info) return null
      if (page === 'native') return button('返回滑轨', { className: 'dcc-native-back', onClick: back }, '返回滑轨')
      const level = currentLevel(view)
      const enabled = !!view.status?.enabled
      const grades = enabled ? info.levels.slice(0, -1) : []
      const showGrades = grades.length > 1 && grades.length <= 6
      const blocked = disabled || !view.status?.available || !!view.offline
      const state = view.status?.waiting ? '已待命' : view.status?.active ? '进行中' : ''
      return h('div', { ref: root, className: 'dcc-picker', 'data-dcc-theme': theme, role: 'group', 'aria-label': '模型与持续模式',
        'data-dcc-embedded': embedded || undefined, 'aria-busy': view.busy, onKeyDown: keys },
        page === 'main' ? h('div', { className: 'dcc-main' },
          h('div', { className: 'dcc-top' },
            button('档位与持续设置', { className: 'dcc-level', 'data-tone': tone(level), onClick: settings,
              title: '滑轨配色 · 持续模式 · 定时与用量' }, level.label),
            button('恢复默认档位', { className: 'dcc-icon dcc-reset', disabled, title: '恢复默认推理档位，保持持续模式开关不变',
              onClick: () => store.commit(info.standard) }, icon('reset'))),
          embedded
            ? button('持续模式设置', { className: 'dcc-model', onClick: settings }, '持续设置', icon('next', 10))
            : button('切换模型', { className: 'dcc-model', onClick: openModels, disabled, title: info.model.name + ' · 切换模型' },
                h('span', null, info.model.name), icon('next', 10)),
          h(Rail, { key: info.key, view, store, disabled, settings }),
          showGrades && h('div', { className: 'dcc-grades', role: 'group', 'aria-label': '持续推理档位' },
            ...grades.map((grade, i) => button(grade.label, {
              key: i, disabled, 'aria-pressed': grade.id === info.selected.id,
              'data-current': grade.id === (view.preview ?? info.selected).id,
              onClick: () => store.commit(grade),
            }, grade.label))),
          h('div', { className: 'dcc-line dcc-mode' },
            button('持续模式设置', { className: 'dcc-options', onClick: settings },
              '持续模式', icon('next', 11)),
            state && h('span', { className: 'dcc-state' }, state),
            toggle(enabled ? '关闭持续模式' : '开启持续模式', enabled, blocked,
              () => store.commit(null, { op: enabled ? 'disable' : 'enable' }))),
        ) : h(Preferences, {
          key: view.status?.goal?.id ?? (view.status?.waiting ? 'waiting' : 'empty'),
          view, store, back, palette, theme, locked: disabled, native: embedded ? null : () => setPage('native'),
        }),
        (view.error || view.offline) && h('div', { className: 'dcc-error', role: 'alert' }, view.error || view.offline),
      )
    }

    const CSS = `
/* Style only the host instance containing our registered slot. Closing the
   panel or drilling into the native list restores all original menu rows. */
button[aria-haspopup="menu"]:has(> [data-dcc-badge]),[data-model-menu][data-dcc-view],.dcc-picker[data-dcc-embedded]{
  --dcc-focus:var(--dsw-alias-state-business-primary,#4176e6);
  --dcc-muted:var(--dsw-alias-label-secondary,#6b6c74);
  --dcc-faint:var(--dsw-alias-label-tertiary,#898b92);
  --dcc-ink:var(--dsw-alias-label-primary,#16161b);
  --dcc-hover:var(--dsw-alias-interactive-bg-hover,rgba(120,120,130,.09));
  --dcc-tray:light-dark(#efeff1,#39393e);
  --dcc-line:var(--dsw-alias-border-l2,rgba(120,120,130,.2));
  --dcc-paper:var(--dsw-alias-bg-layer-1,Canvas);
}
[data-dcc-theme="blue"]{
  --dcc-accent:light-dark(#2056bd,#95bdff);
  --dcc-regular:linear-gradient(103deg,var(--dsw-static-deepseek-500,#4176e6),#439bff 76%,#67bfff);
  --dcc-strong:linear-gradient(103deg,#2049b9,#3964fe 36%,#398efe 72%,#60bbff);
  --dcc-infinite:linear-gradient(103deg,#112d81,#214fc7 23%,#3964fe 43%,#2478ef 64%,#398efe 80%,#6dccff);
  --dcc-halo:#29e5ffd9;--dcc-light:#8feaff;--dcc-crest:#d5fbff;--dcc-shade:#2833b9ab;
  --dcc-symbol:#265bdb;
  --dcc-on:light-dark(#2e64d7,#3969e0);
  --dcc-hover-on:light-dark(#2253bc,#315fc7);
}
[data-dcc-theme="purple"]{
  --dcc-accent:light-dark(#5925aa,#c8a0ff);
  --dcc-regular:linear-gradient(103deg,#6952c8,#9665dc 76%,#ac80ee);
  --dcc-strong:linear-gradient(103deg,#3455b8,#7060cc 56%,#8860c2);
  --dcc-infinite:linear-gradient(103deg,#2c166e,#614290 22%,#764fac 43%,#563887 65%,#6a4b93);
  --dcc-halo:#d67bffdb;--dcc-light:#aab8ff;--dcc-crest:#ffe0ff;--dcc-shade:#402494c9;
  --dcc-symbol:#5623a7;
  --dcc-on:light-dark(#6433b7,#7951c6);
  --dcc-hover-on:light-dark(#5723a8,#6742ae);
}
button[aria-haspopup="menu"]:has(> [data-dcc-badge]),[data-model-menu][data-dcc-view],
[data-model-menu][data-dcc-view] .dcc-picker *,.dcc-picker[data-dcc-embedded] *{corner-shape:round!important}
button[aria-haspopup="menu"]:has(> [data-dcc-badge]){
  border-radius:999px!important;gap:4px!important;padding-inline:10px!important;
  box-shadow:none!important;font-size:12.5px;color:var(--dcc-ink);height:28px;
}
button[aria-haspopup="menu"]:has(> [data-dcc-badge]):is(:hover,[aria-expanded="true"]){
  background:var(--dcc-hover)!important;
}
button[aria-haspopup="menu"]:has(> [data-dcc-badge]):focus-visible{outline:2px solid var(--dcc-focus)}
button[aria-haspopup="menu"]:has(> [data-dcc-badge]) > :is(svg[data-icon*="chevron"],span:not([data-dcc-badge]):not(:has([data-model-id]))){
  display:none!important;
}
/* The host swaps the model name for an icon when other plugins crowd the row.
   Our badge replaces the native caption AND icon, so only the grade may follow
   the text visibility flag. Side chat also hides direct spans independently. */
/* Portals bubble React events back to the right slot, not to the model button.
   Let the native button receive clicks over the entire decoration. */
[data-dcc-badge],[data-dcc-active]{pointer-events:none!important}
button > [data-dcc-badge]{color:var(--dcc-muted);display:inline-flex!important;align-items:center;white-space:nowrap;flex:none;font-weight:500;line-height:20px}
button > [data-dcc-badge]:not([data-dcc-badge="quiet"]),.dcc-picker .dcc-level:not([data-tone="quiet"]){color:var(--dcc-accent)}
[data-dcc-badge] .dcc-grade{display:var(--dsh-composer-model-text-display,block)}
[data-dcc-badge] .dcc-compact{
  display:var(--dsh-composer-model-icon-display,none);color:var(--dcc-accent);min-width:50px;
  font-size:12px;line-height:28px;text-align:center;border-radius:999px;corner-shape:round!important;
  background:color-mix(in srgb,currentColor 9%,transparent);
}
[data-dcc-badge] .dcc-compact svg{display:inline-block;vertical-align:-2px;margin-inline-start:2px}
:is([data-model-compact],[data-sidechat]) button[aria-haspopup="menu"]:has(> [data-dcc-badge]){
  --dsh-composer-model-text-display:none;--dsh-composer-model-icon-display:block;
  padding-inline:0!important;min-width:50px;justify-content:center;
}
/* DSH measures the expanded row with data-model-compact removed. Only tighten
   gaps after that decision. Allow extra tools to wrap instead of clipping Send. */
[data-model-compact]:has([data-dcc-badge]){column-gap:6px}
[data-model-compact] > :has([data-dcc-badge]){column-gap:4px;max-width:100%;align-items:flex-end}
[data-model-compact] :has(> [data-slot="conversation.input.right"]):has([data-dcc-badge]){
  gap:4px 6px;flex-wrap:wrap;justify-content:flex-end;margin-block-end:2px;
}

[data-model-menu][data-dcc-view]{
  width:min(256px,100vw - 24px)!important;min-width:0!important;
  max-height:min(470px,100dvh - 80px)!important;overflow:auto!important;
  border-radius:16px!important;padding:0!important;isolation:isolate;
  color:var(--dcc-ink);background:var(--dcc-paper);
  box-shadow:0 0 0 1px light-dark(#00000016,#ffffff24),0 7px 19px -5px #0002,0 2px 5px #00000008!important;
  scrollbar-width:thin;overscroll-behavior:contain;
}
[data-model-menu][data-dcc-view="settings"]{width:min(282px,100vw - 24px)!important}
[data-model-menu][data-dcc-view] > button[role="menuitem"],
[data-model-menu][data-dcc-view] > [data-slot="conversation.input.model.options"] > [data-slot-item]:not([data-plugin="dsh-codex-continuity"]){
  display:none!important;
}
.dcc-picker{display:none;flex:none;min-width:0;isolation:isolate;font-size:12px;line-height:18px;user-select:none;-webkit-user-select:none}
[data-model-menu][data-dcc-view] .dcc-picker,.dcc-picker[data-dcc-embedded]{display:block}
[data-dcc-active]{display:inline-flex;color:var(--dcc-accent);margin-inline-start:4px;vertical-align:middle}
.dcc-picker[data-dcc-embedded]{width:100%;max-height:min(420px,55dvh);overflow:auto;scrollbar-width:thin;overscroll-behavior:contain;box-sizing:border-box}
.dcc-picker[data-dcc-embedded] .dcc-pref{padding:6px 5px 8px}
.dcc-picker[data-dcc-embedded] .dcc-colors button{padding-inline:6px}
.dcc-picker[data-dcc-embedded] .dcc-rail{width:calc(100% - 4px)}
.dcc-picker *,.dcc-picker *:before,.dcc-picker *:after{box-sizing:border-box}
.dcc-picker button,.dcc-native-back{
  appearance:none;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;gap:2px;
  font:inherit;line-height:inherit;border:none;color:inherit;padding:0;background:transparent;
  border-radius:7px;text-align:inherit;transition:background-color .14s ease,color .14s ease;
}
.dcc-picker button:hover:not(:disabled),.dcc-native-back:hover{background-color:var(--dcc-hover,rgba(128,128,128,.09))}
.dcc-picker button:focus-visible,.dcc-picker input:focus-visible,.dcc-picker textarea:focus-visible,.dcc-native-back:focus-visible{outline:2px solid var(--dcc-accent,#5186e7);outline-offset:1px}
.dcc-picker button:disabled{cursor:default;opacity:.45}
.dcc-picker svg{display:block;flex:none;overflow:visible}
.dcc-native-back{display:flex;width:100%;height:28px;font-size:12px;color:var(--dsw-alias-label-secondary)}
.dcc-main{padding:8px 6px 5px;display:flex;align-items:center;flex-direction:column}
.dcc-top{display:grid;grid-template-columns:28px minmax(0,1fr) 28px;align-items:center;justify-items:center;width:100%;height:23px}
.dcc-picker .dcc-icon{height:26px;width:26px;color:var(--dcc-faint);border-radius:50%;flex:none}
.dcc-picker .dcc-reset{grid-column:3}
.dcc-picker .dcc-level{grid-column:2;max-width:100%;height:23px;padding:0 7px;font-size:14px;font-weight:600;letter-spacing:-.2px;white-space:nowrap;overflow:hidden}
.dcc-picker .dcc-model{flex:none;max-width:calc(100% - 40px);height:18px;gap:1px;padding:0 4px 0 15px;font-size:12px;line-height:17px;color:var(--dcc-muted);transform:translateY(-1px)}
.dcc-model span{white-space:nowrap;min-width:0;overflow:hidden;text-overflow:ellipsis}
.dcc-model svg{color:var(--dcc-faint)}
.dcc-rail{
  --dcc-center:calc(14px + var(--dcc-p) * (100% - 28px));
  position:relative;width:calc(100% - 14px);height:36px;margin-top:5px;outline:none;cursor:pointer;
  touch-action:none;user-select:none;-webkit-user-select:none;-webkit-tap-highlight-color:transparent;
}
.dcc-rail[aria-disabled="true"]{cursor:wait}
.dcc-rail[data-fixed="true"]{cursor:default}
.dcc-track{position:absolute;top:6px;inset-inline:0;height:24px;background:var(--dcc-tray);border-radius:999px;overflow:hidden;pointer-events:none;container-type:inline-size}
:root:not([data-input-modality="pointer"]) .dcc-rail:focus-visible .dcc-track{outline:2px solid var(--dcc-accent);outline-offset:3px}
.dcc-fill{
  position:absolute;inset:0 auto 0 0;border-radius:inherit;width:var(--dcc-center);overflow:hidden;
  background:var(--dcc-regular);transition:width .2s cubic-bezier(.18,.84,.28,1);
}
.dcc-rail[data-tone="quiet"] .dcc-fill{background:light-dark(#aab3c1,#888f9e)}
.dcc-rail[data-tone="strong"] .dcc-fill{background:var(--dcc-strong)}
.dcc-rail[data-tone="infinite"] .dcc-fill{background:var(--dcc-infinite)}
.dcc-rail[data-enabled="true"] .dcc-fill{width:100%}
/* The sky spans the track, not the clipped fill. Dragging reveals more of
   the scene without squashing the waves or changing their travel speed. */
.dcc-sky{position:absolute;left:0;top:0;height:100%;width:230px;width:100cqw;pointer-events:none}
.dcc-sky .dcc-stream,.dcc-aurora{
  position:absolute;inset:0 auto auto 0;width:200%;max-width:none;height:100%;overflow:hidden;
  animation:dcc-current 7s linear infinite;
}
.dcc-aurora{
  background:
    radial-gradient(ellipse 27% 135% at 33% 24%,var(--dcc-halo),transparent 100%),
    radial-gradient(ellipse 17% 115% at 78% 78%,var(--dcc-light),transparent 100%),
    radial-gradient(ellipse 17% 95% at 58% 95%,var(--dcc-shade),transparent 100%);
  background-size:50% 100%;animation-duration:10.5s;animation-delay:-2.1s;
}
.dcc-sky .dcc-far{color:var(--dcc-light);animation-duration:21s;animation-delay:-6.9s;opacity:.78}
.dcc-sky .dcc-near{color:var(--dcc-crest);animation-delay:-1.3s}
.dcc-rail[data-tone="normal"] .dcc-sky{opacity:.45}
.dcc-rail[data-tone="strong"] .dcc-sky{opacity:.78}
.dsh-claude-model-popover:not([data-open="true"]) .dcc-sky > *{animation-play-state:paused}
@keyframes dcc-current{
  from{transform:translate3d(-50%,0,0)}
  to{transform:translate3d(0,0,0)}
}
.dcc-tick{position:absolute;width:3px;height:3px;top:50%;left:calc(14px + var(--dcc-t) * (100% - 28px));transform:translate(-50%,-50%);border-radius:50%;background:light-dark(#a9abb2,#9899a4)}
.dcc-tick[data-lit="true"]{background:#ffffffab}
.dcc-rail[data-tone="infinite"] .dcc-tick{display:none}
.dcc-rail[data-enabled="true"] .dcc-tick{display:block;background:#fff;box-shadow:0 0 0 1px #0002}
.dcc-end{position:absolute;top:50%;right:14px;transform:translate(50%,-50%);color:var(--dcc-accent);opacity:.85}
.dcc-knob{
  width:28px;height:28px;border-radius:50%;position:absolute;left:var(--dcc-center);top:50%;
  display:grid;place-items:center;background:#fff;color:var(--dcc-symbol);pointer-events:none;
  transform:translate(-50%,-50%);box-shadow:0 0 0 1px #0000000d,0 1px 4px #0002,0 1px 2px #0001;
  transition:left .2s cubic-bezier(.18,.84,.28,1),scale .12s;
}
.dcc-rail[data-drag="true"] :is(.dcc-knob,.dcc-fill){transition:none}
.dcc-rail[data-drag="true"]{cursor:grabbing}
.dcc-picker .dcc-switch:hover:not(:disabled){background:light-dark(#9e9fa6,#76767d)}
.dcc-picker .dcc-switch[aria-checked="true"]:hover:not(:disabled){background:var(--dcc-hover-on)}
@media (prefers-reduced-motion:reduce){
  .dcc-picker *{animation:none!important;transition:none!important}
}
.dcc-pref{padding:10px 13px 13px}
.dcc-line{display:flex;align-items:center;justify-content:space-between;gap:8px}
.dcc-pref-head{height:28px;gap:4px}
.dcc-pref-head strong{font-size:14px;flex:1;font-weight:600}
.dcc-grades{display:flex;align-items:center;justify-content:space-between;width:100%;margin-top:-2px}
.dcc-picker .dcc-grades button{
  display:block;min-width:0;max-width:45%;min-height:22px;padding:0 7px;
  font-size:11.5px;color:var(--dcc-muted);overflow:hidden;white-space:nowrap;text-overflow:ellipsis;
}
.dcc-grades button[data-current="true"]{color:var(--dcc-accent);font-weight:600;background:color-mix(in srgb,currentColor 9%,transparent)}
.dcc-mode{width:calc(100% - 14px);margin-top:6px;padding-top:4px;min-height:34px;border-top:1px solid var(--dcc-line)}
.dcc-mode .dcc-options{height:26px;font-size:12.5px;padding:0 3px;margin-inline-start:-3px;font-weight:500}
.dcc-options svg{color:var(--dcc-faint)}
.dcc-state{margin-inline-start:auto;color:var(--dcc-muted);font-size:11.5px}
.dcc-picker .dcc-switch{width:32px;height:19px;flex:none;padding:2px;display:block;border-radius:15px;background:light-dark(#bbbcc4,#63656c)}
.dcc-picker .dcc-switch[aria-checked="true"]{background:var(--dcc-on)}
.dcc-switch span{display:block;width:15px;height:15px;background:#fff;border-radius:50%;box-shadow:0 1px 3px #0002;transition:transform .16s}
.dcc-switch[aria-checked="true"] span{transform:translateX(13px)}
.dcc-note,.dcc-hint{font-size:11.5px;color:var(--dcc-muted);line-height:18px;margin:4px 0 8px}
.dcc-note{font-variant-numeric:tabular-nums}
.dcc-segment{display:grid;grid-template-columns:1fr 1fr;gap:2px;background:var(--dcc-tray);padding:3px;border-radius:10px}
.dcc-segment button{height:25px;color:var(--dcc-muted);font-size:12px}
.dcc-segment button[aria-pressed="true"]{color:var(--dcc-accent);font-weight:600;background:var(--dcc-paper);box-shadow:0 1px 3px #0002}
.dcc-colors{padding:4px;flex-wrap:wrap}
.dcc-colors button{gap:5px;padding:0 9px;white-space:nowrap}
.dcc-swatch{display:grid;place-items:center;width:14px;height:14px;flex:none;border-radius:50%;color:white;background:var(--dcc-strong)}
.dcc-swatch path{stroke-width:3}
.dcc-minutes,.dcc-hint{margin:6px 0;min-height:28px;display:flex;align-items:center;justify-content:start}
.dcc-pref input,.dcc-pref textarea{
  box-sizing:border-box;margin:0;padding:5px 7px;border:1px solid var(--dcc-line);border-radius:8px;
  color:var(--dcc-ink);background:var(--dcc-paper);font:inherit;font-size:12px;user-select:text;
}
.dcc-pref input{width:98px;height:28px}
.dcc-pref .dcc-minutes input{width:78px}
.dcc-pref textarea{width:100%;resize:vertical;min-height:56px;max-height:104px;display:block;margin:4px 0 8px}
.dcc-pref input[aria-invalid="true"]{border-color:#d85952}
.dcc-pref .dcc-link{display:flex;justify-content:space-between;width:100%;padding:6px 4px}
.dcc-link svg{color:var(--dcc-faint)}
.dcc-link[aria-expanded="true"] svg{transform:rotate(90deg)}
.dcc-pref .dcc-save{width:100%;height:30px;margin-top:8px;background:var(--dcc-on);color:white;font-weight:500;border-radius:9px}
.dcc-pref .dcc-save:hover:not(:disabled){background:var(--dcc-hover-on)}
.dcc-error,.dcc-pref .dcc-danger{font-size:12px;color:var(--dsw-alias-state-error-primary,#c23939)}
.dcc-error{padding:2px 12px 10px;overflow-wrap:anywhere}
.dcc-detail{margin:0 0 5px;padding:0 4px}
.dcc-detail .dcc-line{min-height:22px}
.dcc-detail .dcc-error{padding:0}
`

    function apply(ctx) {
      const stores = new Map()
      const palette = createPalette()
      function render(Component, props) {
        const id = props.sessionId
        if (!id) return null
        if (!stores.has(id)) stores.set(id, createStore(ctx, id, () => stores.delete(id)))
        return h(Component, { key: id, store: stores.get(id), palette, locked: props.locked })
      }
      ctx.effect(() => {
        const tag = document.createElement('style')
        tag.id = 'dcc-style'
        tag.textContent = CSS
        document.head.append(tag)
        window.addEventListener('storage', palette.onStorage)
        return () => {
          window.removeEventListener('storage', palette.onStorage)
          tag.remove()
        }
      })
      for (const [name, id, Component] of [[RIGHT, 'codex-continuity', Seat], [OPTIONS, 'codex-picker', Menu]]) {
        ctx.slots.inject(name, () => ctx.slots.register({
          name, id, order: 41, label: () => '模型与持续模式',
          inject: sessionId => ({ sessionId }),
        }, props => render(Component, props)))
      }
    }
    return {
      inject: ['slots', 'sessions', 'modelDirectories', 'remote', 'remote.session'], apply,
    }
  },
})
