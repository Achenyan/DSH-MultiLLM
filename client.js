/**
 * 多模型协作模式 — Client 半。
 *
 *  1) 在 `conversation.input.model.options`（模型/推理等级根菜单，"启用智能体团队协作"下方）
 *     注册「多模型协作模式」开关；开启后展开四个可选项：指导模型、指导模型推理等级、
 *     监控模型、监控模型推理等级。
 *  2) 在 `conversation.composer.dock` 注册三段上下文容量圈（顺序：监控、工作、指导）；
 *     某一模型正在工作时其占用弧亮蓝色。
 *
 * 所有配置读写都走 Host 半的同源 JSON 路由；模型目录复用 ui-model-selection 的共享目录服务。
 */

window.__ModuleLoader__.load({
  id: '@local/multi-model',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useRef, useCallback } = React

    const CSS = `
.mm-row{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:6px 2px}
.mm-label{display:inline-flex;align-items:center;gap:6px;font-size:12px;color:var(--dsw-alias-label-primary,#171717)}
.mm-info{appearance:none;width:16px;height:16px;border:0;border-radius:50%;background:transparent;color:var(--dsw-alias-label-secondary,#8a8a8a);font-size:11px;line-height:16px;text-align:center;cursor:help;padding:0}
.mm-switch{position:relative;display:inline-flex;align-items:center;width:34px;height:20px;border-radius:10px;border:0;padding:0;cursor:pointer;background:var(--dsw-alias-bg-layer-3,rgba(127,127,127,.32));transition:background .15s}
.mm-switch[data-on="true"]{background:var(--dsw-alias-label-primary,#3a3a3a)}
.mm-switch:disabled{opacity:.5;cursor:default}
.mm-knob{position:absolute;top:2px;left:2px;width:16px;height:16px;border-radius:50%;background:#fff;transition:left .15s;box-shadow:0 1px 2px rgba(0,0,0,.25)}
.mm-switch[data-on="true"] .mm-knob{left:16px}
.mm-panel{display:grid;grid-template-columns:1fr;gap:6px;padding:6px 2px 8px;border-top:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.18));margin-top:2px}
.mm-field{display:flex;align-items:center;justify-content:space-between;gap:8px}
.mm-field>label{font-size:11px;color:var(--dsw-alias-label-secondary,#666);white-space:nowrap}
.mm-select{flex:0 1 62%;min-width:0;height:24px;box-sizing:border-box;border-radius:6px;border:1px solid var(--dsw-alias-border-l1,#d0d0d0);background:var(--dsw-alias-bg-layer-2,#fafafa);color:var(--dsw-alias-label-primary,#171717);font-family:inherit;font-size:11px;padding:0 4px;outline:none}
.mm-select:disabled{opacity:.55}
.mm-meters{display:flex;align-items:center;justify-content:flex-end;gap:12px;padding:2px 10px 0}
.mm-meter{display:inline-flex;align-items:center;gap:4px;font-size:11px;color:var(--dsw-alias-label-secondary,#8a8a8a);white-space:nowrap}
.mm-meter svg{display:block}
.mm-track{stroke:var(--dsw-alias-border-l1,rgba(127,127,127,.28))}
.mm-fill{stroke:var(--dsw-alias-label-secondary,#9a9a9a);transition:stroke .15s}
.mm-fill[data-active="true"]{stroke:#2f7cf6}
.mm-meter[data-empty="true"]{opacity:.5}
.mm-meter[data-active="true"]{color:#2f7cf6;opacity:1}
.mm-meter[data-active="true"] .mm-track{stroke:#2f7cf6;stroke-opacity:.45}
.mm-meter[data-active="true"] .mm-fill{stroke:#2f7cf6;filter:drop-shadow(0 0 2px rgba(47,124,246,.85))}
`

    function apiBase() {
      try {
        if (typeof window !== 'undefined' && window.location && window.location.origin) return window.location.origin
      } catch { /* ignore */ }
      return ''
    }

    async function api(pathname, init) {
      const response = await fetch(apiBase() + pathname, Object.assign(
        { cache: 'no-store', credentials: 'same-origin' },
        init || {},
      ))
      const raw = await response.text()
      let data = null
      try { data = raw ? JSON.parse(raw) : null } catch { data = null }
      if (!response.ok) {
        const message = (data && (data.error || data.message)) || (response.status + ' ' + response.statusText)
        throw new Error(message)
      }
      return data
    }

    function keyOf(route) {
      return route && route.provider && route.model
        ? JSON.stringify({ provider: route.provider, model: route.model })
        : ''
    }

    function parseKey(value) {
      try {
        const parsed = JSON.parse(value)
        if (parsed && typeof parsed.provider === 'string' && typeof parsed.model === 'string') return parsed
      } catch { /* ignore */ }
      return null
    }

    function findModel(groups, route) {
      if (!route) return null
      for (const group of groups || []) {
        if (group.id !== route.provider) continue
        for (const model of group.models || []) {
          if (model.id === route.model) return { group, model }
        }
      }
      return null
    }

    /* ---------------- 开关 + 四个配置项 ---------------- */

    function MiniSwitch({ checked, disabled, onChange }) {
      return h('button', {
        type: 'button',
        className: 'mm-switch',
        'data-on': checked ? 'true' : 'false',
        role: 'switch',
        'aria-checked': checked ? 'true' : 'false',
        disabled: disabled,
        onMouseDown: (e) => e.preventDefault(),
        onClick: () => { if (!disabled) onChange(!checked) },
      }, h('span', { className: 'mm-knob' }))
    }

    function MultiModelRow(props) {
      const { sessionId, locked, dismiss, reportFailure, catalog, loadCatalog } = props
      const [cfg, setCfg] = useState({ enabled: false, guide: null, monitor: null })
      const [snap, setSnap] = useState(catalog ? catalog.getSnapshot() : { groups: [], current: null })
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      const alive = useRef(true)

      useEffect(() => {
        alive.current = true
        if (typeof loadCatalog === 'function') { try { loadCatalog() } catch { /* ignore */ } }
        return () => { alive.current = false }
      }, [loadCatalog])

      useEffect(() => {
        if (!catalog || typeof catalog.subscribe !== 'function') return undefined
        const sync = () => setSnap(catalog.getSnapshot())
        const un = catalog.subscribe(sync)
        sync()
        return un
      }, [catalog])

      useEffect(() => {
        if (!sessionId) return undefined
        let cancelled = false
        api('/dsh-multi-model/state?sessionId=' + encodeURIComponent(sessionId))
          .then((data) => {
            if (cancelled || !data) return
            setCfg({ enabled: data.enabled === true, guide: data.guide || null, monitor: data.monitor || null })
          })
          .catch((e) => { if (!cancelled) setError(String((e && e.message) || e)) })
        return () => { cancelled = true }
      }, [sessionId])

      const groups = (snap && snap.groups) || []
      const current = (snap && snap.current) || null

      const save = useCallback(async (patch) => {
        if (!sessionId) { setError('当前没有会话'); return }
        setBusy(true)
        setError('')
        try {
          const data = await api('/dsh-multi-model/config', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(Object.assign({ sessionId }, patch)),
          })
          if (alive.current && data) {
            setCfg({ enabled: data.enabled === true, guide: data.guide || null, monitor: data.monitor || null })
          }
        } catch (e) {
          const message = String((e && e.message) || e)
          setError(message)
          if (typeof reportFailure === 'function') reportFailure(message)
        } finally {
          if (alive.current) setBusy(false)
        }
      }, [sessionId, reportFailure])

      const toggleEnabled = (next) => {
        if (busy) return
        if (next) {
          let guide = cfg.guide
          if (!guide) {
            const fallback = current && current.provider && current.model
              ? { provider: current.provider, model: current.model, ...(current.reasoningEffort ? { effort: current.reasoningEffort } : {}) }
              : null
            if (!fallback) { setError('请先在工作模型里选择一个模型，或手动选择指导模型'); return }
            guide = fallback
          }
          save({ enabled: true, guide: guide })
        } else {
          save({ enabled: false })
        }
      }

      const chooseGuideModel = (value) => {
        if (busy) return
        const picked = parseKey(value)
        if (!picked) return
        const { provider, model } = picked
        const found = findModel(groups, { provider, model })
        const effort = found && found.model.reasoning && found.model.reasoning.defaultEffort
          ? found.model.reasoning.defaultEffort : undefined
        save({ guide: { provider, model, ...(effort ? { effort } : {}) } })
      }

      const chooseGuideEffort = (value) => {
        if (busy) return
        if (!cfg.guide) return
        const guide = { provider: cfg.guide.provider, model: cfg.guide.model, ...(value ? { effort: value } : {}) }
        save({ guide })
      }

      const chooseMonitorModel = (value) => {
        if (busy) return
        if (!value) { save({ monitor: null }); return }
        const picked = parseKey(value)
        if (!picked) return
        const { provider, model } = picked
        const found = findModel(groups, { provider, model })
        const effort = found && found.model.reasoning && found.model.reasoning.defaultEffort
          ? found.model.reasoning.defaultEffort : undefined
        save({ monitor: { provider, model, ...(effort ? { effort } : {}) } })
      }

      const chooseMonitorEffort = (value) => {
        if (busy) return
        if (!cfg.monitor) return
        const monitor = { provider: cfg.monitor.provider, model: cfg.monitor.model, ...(value ? { effort: value } : {}) }
        save({ monitor })
      }

      const guard = {
        onMouseDown: (e) => e.stopPropagation(),
        onKeyDown: (e) => e.stopPropagation(),
        onClick: (e) => e.stopPropagation(),
        disabled: locked === true,
      }

      const guideFound = findModel(groups, cfg.guide)
      const monitorFound = findModel(groups, cfg.monitor)
      const guideEfforts = guideFound && guideFound.model.reasoning ? guideFound.model.reasoning.efforts || [] : []
      const monitorEfforts = monitorFound && monitorFound.model.reasoning ? monitorFound.model.reasoning.efforts || [] : []

      const optgroups = groups.map((group) => h('optgroup', { key: group.id, label: group.name || group.id },
        (group.models || []).map((model) => h('option', { key: group.id + '/' + model.id, value: JSON.stringify({ provider: group.id, model: model.id }) }, model.name || model.id))))

      return h('div', {
        className: 'mm-wrap',
        onBlur: (e) => e.stopPropagation(),
        onMouseDown: (e) => e.stopPropagation(),
      },
        h('style', null, CSS),
        h('div', { className: 'mm-row' },
          h('span', { className: 'mm-label' },
            '多模型协作模式',
            h('button', {
              type: 'button', className: 'mm-info',
              title: '开启后：监控模型先判定指令是否重要；重要则指导模型给出方案再交工作模型执行，不重要则工作模型直接执行；未配置监控模型时按重要指令流程处理。工作模型为当前所选模型。',
              'aria-label': '关于多模型协作模式',
            }, '?'),
          ),
          h(MiniSwitch, { checked: cfg.enabled === true, disabled: locked === true, onChange: toggleEnabled }),
        ),
        cfg.enabled ? h('div', { className: 'mm-panel' },
          h('div', { className: 'mm-field' },
            h('label', null, '指导模型（必选）'),
            h('select', Object.assign({ className: 'mm-select', value: keyOf(cfg.guide) }, guard, {
              onChange: (e) => chooseGuideModel(e.target.value),
            }),
              h('option', { value: '' }, '请选择…'),
              optgroups,
            ),
          ),
          h('div', { className: 'mm-field' },
            h('label', null, '指导模型推理等级'),
            h('select', Object.assign({ className: 'mm-select', value: (cfg.guide && cfg.guide.effort) || '', disabled: (locked === true) || !guideFound || guideEfforts.length === 0 }, {
              onMouseDown: (e) => e.stopPropagation(), onKeyDown: (e) => e.stopPropagation(), onClick: (e) => e.stopPropagation(),
            }, {
              onChange: (e) => chooseGuideEffort(e.target.value),
            }),
              h('option', { value: '' }, guideEfforts.length === 0 ? '默认（该模型无推理等级）' : '默认'),
              guideEfforts.map((eff) => h('option', { key: eff.id, value: eff.id }, eff.name || eff.id)),
            ),
          ),
          h('div', { className: 'mm-field' },
            h('label', null, '监控模型（可选）'),
            h('select', Object.assign({ className: 'mm-select', value: keyOf(cfg.monitor) }, guard, {
              onChange: (e) => chooseMonitorModel(e.target.value),
            }),
              h('option', { value: '' }, '不配置'),
              optgroups,
            ),
          ),
          h('div', { className: 'mm-field' },
            h('label', null, '监控模型推理等级'),
            h('select', Object.assign({ className: 'mm-select', value: (cfg.monitor && cfg.monitor.effort) || '', disabled: (locked === true) || !monitorFound || monitorEfforts.length === 0 }, {
              onMouseDown: (e) => e.stopPropagation(), onKeyDown: (e) => e.stopPropagation(), onClick: (e) => e.stopPropagation(),
            }, {
              onChange: (e) => chooseMonitorEffort(e.target.value),
            }),
              h('option', { value: '' }, monitorEfforts.length === 0 ? '默认（该模型无推理等级）' : '默认'),
              monitorEfforts.map((eff) => h('option', { key: eff.id, value: eff.id }, eff.name || eff.id)),
            ),
          ),
          error ? h('div', { className: 'mm-field', style: { color: 'var(--dsw-alias-state-error-primary,#d33)', fontSize: '11px' }, role: 'alert' }, error) : null,
        ) : (error ? h('div', { className: 'mm-field', style: { color: 'var(--dsw-alias-state-error-primary,#d33)', fontSize: '11px' }, role: 'alert' }, error) : null),
      )
    }

    /* ---------------- 三段上下文容量圈 ---------------- */

    const RADIUS = 5.5
    const CIRCUMFERENCE = 2 * Math.PI * RADIUS

    function Ring({ percent, active, empty }) {
      return h('svg', { viewBox: '0 0 14 14', width: 14, height: 14, 'aria-hidden': 'true' },
        h('circle', { className: 'mm-track', cx: 7, cy: 7, r: RADIUS, fill: 'none', strokeWidth: 2 }),
        h('circle', {
          className: 'mm-fill',
          'data-active': active ? 'true' : 'false',
          cx: 7, cy: 7, r: RADIUS,
          fill: 'none', strokeWidth: 2, strokeLinecap: 'round',
          strokeDasharray: `${CIRCUMFERENCE * Math.max(0, Math.min(100, percent)) / 100} ${CIRCUMFERENCE}`,
          transform: 'rotate(-90 7 7)',
        }),
      )
    }

    function occupancy(used, win) {
      if (!win || win <= 0) return { percent: 0, ok: false }
      return { percent: (used || 0) / win * 100, ok: true }
    }

    function formatTokens(n) {
      if (typeof n !== 'number' || !isFinite(n)) return '—'
      if (n < 1000) return String(Math.round(n))
      if (n < 1000000) return (Math.round(n / 100) / 10) + 'k'
      return (Math.round(n / 100000) / 10) + 'M'
    }

    function MultiModelMeters(props) {
      const { sessionId, useProjection } = props
      const [status, setStatus] = useState(null)
      const lastActive = useRef({ key: null, at: 0 })
      const pressure = (typeof useProjection === 'function') ? useProjection('contextPressure') : undefined

      useEffect(() => {
        if (!sessionId) return undefined
        let cancelled = false
        const tick = () => {
          api('/dsh-multi-model/status?sessionId=' + encodeURIComponent(sessionId))
            .then((data) => { if (!cancelled) setStatus(data) })
            .catch(() => { /* 轮询失败静默 */ })
        }
        tick()
        const timer = setInterval(tick, 800)
        return () => { cancelled = true; clearInterval(timer) }
      }, [sessionId])

      if (!status || status.enabled !== true) return null

      const workerUsed = pressure && (pressure.projectedTokens !== undefined ? pressure.projectedTokens : pressure.pressureTokens)
      const workerWin = pressure && pressure.contextWindow
      const worker = occupancy(workerUsed, workerWin)
      const monitor = occupancy(status.monitor && status.monitor.used, status.monitor && status.monitor.window)
      const guide = occupancy(status.guide && status.guide.used, status.guide && status.guide.window)
      // 活跃态短促，加一点粘滞避免 0.8s 轮询错过；服务端仍以真实状态为准。
      let active = status.active
      if (active) {
        lastActive.current = { key: active, at: Date.now() }
      } else if (lastActive.current.key && Date.now() - lastActive.current.at < 1500) {
        active = lastActive.current.key
      }

      const item = (key, label, occ, configured, used, win) => {
        // 百万级窗口下，短提示占用可能只有 0.0x%，四舍五入会变 0 导致看不出；
        // 占用大于 0 时给一个可见的最小弧，悬停显示精确 token 与百分比。
        const shownPercent = (occ.ok && occ.percent > 0) ? Math.min(100, Math.max(occ.percent, 3)) : 0
        const isActive = active === key
        const title = !configured
          ? `${label}：未配置`
          : !occ.ok
            ? `${label}：等待用量`
            : `${label}：${formatTokens(used)} / ${formatTokens(win)}（${occ.percent.toFixed(2)}%）`
        return h('span', {
          className: 'mm-meter',
          'data-empty': (!configured || !occ.ok) ? 'true' : 'false',
          'data-active': isActive ? 'true' : 'false',
          title,
        },
          h('span', null, label),
          h(Ring, { percent: shownPercent, active: isActive, empty: !occ.ok }),
        )
      }

      return h(React.Fragment, null,
        h('style', null, CSS),
        h('div', { className: 'mm-meters' },
          item('monitor', '监控', monitor, status.monitor && status.monitor.configured,
            status.monitor && status.monitor.used, status.monitor && status.monitor.window),
          item('worker', '工作', worker, true, workerUsed, workerWin),
          item('guide', '指导', guide, status.guide && status.guide.configured,
            status.guide && status.guide.used, status.guide && status.guide.window),
        ),
      )
    }

    return {
      inject: ['slots', 'modelDirectories'],
      apply(ctx) {
        // 模型菜单：多模型协作模式开关（"启用智能体团队协作"下方）
        ctx.slots.inject('conversation.input.model.options', () => ctx.slots.register({
          name: 'conversation.input.model.options',
          id: 'multi-model',
          inject: (sessionId) => {
            let directory = null
            try { directory = ctx.modelDirectories.directoryFor(sessionId) } catch { directory = null }
            return {
              sessionId,
              catalog: directory ? directory.store : null,
              loadCatalog: () => { if (directory) { try { directory.load().catch(() => {}) } catch { /* ignore */ } } },
            }
          },
        }, MultiModelRow))

        // 输入卡下方 dock：三段上下文容量圈
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: 'multi-model',
          inject: (sessionId) => ({ sessionId }),
        }, MultiModelMeters))
      },
    }
  },
})
