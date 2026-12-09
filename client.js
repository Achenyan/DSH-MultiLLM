/**
 * 多模型协作模式 — Client 半。
 *
 *  1) 在会话头部右侧工具栏 `conversation.session.header.utilities`（对话/轨迹标签行正上方）
 *     注册「多模型协作」入口按钮；点开为弹窗，内含启用开关、指导/监控模型、指导范围与专项能力模型配置。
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
    const ReactDOM = require('react-dom')
    const createPortal = ReactDOM && (ReactDOM.createPortal || (ReactDOM.default && ReactDOM.default.createPortal))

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
.mm-meter[data-specialist="true"][data-active="true"]{color:var(--mm-work-color)}
.mm-meter[data-specialist="true"][data-active="true"] .mm-track{stroke:var(--mm-work-color);stroke-opacity:.5}
.mm-meter[data-specialist="true"][data-active="true"] .mm-fill{stroke:var(--mm-work-color);filter:drop-shadow(0 0 2px var(--mm-work-color))}
.mm-sp-section{grid-column:1/-1;border-top:1px dashed var(--dsw-alias-border-l1,rgba(127,127,127,.22));margin-top:2px;padding-top:6px}
.mm-sp-head{display:flex;align-items:center;justify-content:space-between}
.mm-sp-title{font-size:11px;color:var(--dsw-alias-label-secondary,#666)}
.mm-sp-add{appearance:none;width:22px;height:22px;border:1px solid var(--dsw-alias-border-l1,#d0d0d0);border-radius:6px;background:transparent;color:var(--dsw-alias-label-primary,#333);font-size:14px;line-height:1;cursor:pointer;padding:0}
.mm-sp-add:hover{background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.12))}
.mm-sp-item{border:1px solid var(--dsw-alias-border-l1,rgba(127,127,127,.22));border-radius:8px;padding:6px;margin-top:6px;display:grid;gap:5px}
.mm-sp-row{display:flex;align-items:center;justify-content:space-between;gap:8px}
.mm-sp-row>label{font-size:11px;color:var(--dsw-alias-label-secondary,#666);white-space:nowrap}
.mm-sp-input{flex:0 1 62%;min-width:0;height:24px;box-sizing:border-box;border-radius:6px;border:1px solid var(--dsw-alias-border-l1,#d0d0d0);background:var(--dsw-alias-bg-layer-2,#fafafa);color:var(--dsw-alias-label-primary,#171717);font-family:inherit;font-size:11px;padding:0 6px;outline:none}
.mm-sp-rgb{display:flex;gap:6px;flex:0 1 62%}
.mm-sp-rgb input{width:100%;min-width:0;height:24px;box-sizing:border-box;border-radius:6px;border:1px solid var(--dsw-alias-border-l1,#d0d0d0);background:var(--dsw-alias-bg-layer-2,#fafafa);color:var(--dsw-alias-label-primary,#171717);font-size:11px;padding:0 4px;text-align:center;outline:none}
.mm-sp-del{appearance:none;justify-self:start;border:0;background:transparent;color:var(--dsw-alias-state-error-primary,#d33);font-size:11px;cursor:pointer;padding:2px 0}
.mm-sp-hint{font-size:10px;color:var(--dsw-alias-state-warning-primary,#b8860b)}
.mm-entry{appearance:none;display:inline-flex;align-items:center;gap:5px;height:24px;padding:0 8px;border:0;border-radius:7px;background:transparent;color:var(--dsw-alias-label-secondary,#666);font-family:inherit;font-size:12px;line-height:1;cursor:pointer}
.mm-entry:hover{background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.12));color:var(--dsw-alias-label-primary,#171717)}
.mm-entry-dot{width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-border-l1,#bbb)}
.mm-entry-dot[data-on="true"]{background:#2f9e6b}
.mm-modal-overlay{position:fixed;inset:0;z-index:2147483000;display:grid;place-items:center;padding:24px;box-sizing:border-box;background:rgba(0,0,0,.35)}
.mm-modal{width:min(560px,calc(100vw - 32px));max-height:min(84vh,760px);overflow:auto;box-sizing:border-box;padding:16px;border:1px solid var(--dsw-alias-border-l1,#ddd);border-radius:14px;background:var(--dsw-alias-bg-layer-1,#fff);box-shadow:0 16px 64px rgba(0,0,0,.2);color:var(--dsw-alias-label-primary,#171717)}
.mm-modal-head{display:flex;align-items:center;justify-content:space-between;margin-bottom:8px}
.mm-modal-title{font-size:14px;font-weight:600}
.mm-modal-x{appearance:none;width:26px;height:26px;border:0;border-radius:8px;background:transparent;color:inherit;font-size:18px;line-height:1;cursor:pointer}
.mm-modal-x:hover{background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.12))}
.mm-view{max-width:760px;margin:0 auto;padding:18px 22px 28px;box-sizing:border-box}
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
      const [cfg, setCfg] = useState({ enabled: false, guide: null, monitor: null, projectRoot: null })
      const [snap, setSnap] = useState(catalog ? catalog.getSnapshot() : { groups: [], current: null })
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState('')
      const [rootInput, setRootInput] = useState('')
      const [specialists, setSpecialists] = useState([])
      const spTimer = useRef(null)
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
            setCfg({ enabled: data.enabled === true, guide: data.guide || null, monitor: data.monitor || null, projectRoot: data.projectRoot || null })
            setSpecialists(Array.isArray(data.specialists) ? data.specialists : [])
          })
          .catch((e) => { if (!cancelled) setError(String((e && e.message) || e)) })
        return () => { cancelled = true }
      }, [sessionId])

      useEffect(() => { setRootInput(cfg.projectRoot || '') }, [cfg.projectRoot])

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
            setCfg({ enabled: data.enabled === true, guide: data.guide || null, monitor: data.monitor || null, projectRoot: data.projectRoot || null })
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

      const commitRoot = () => {
        const next = String(rootInput || '').trim()
        if (next === (cfg.projectRoot || '')) return
        save({ projectRoot: next })
      }

      useEffect(() => () => { if (spTimer.current) clearTimeout(spTimer.current) }, [])

      const commitSpecialists = (next) => {
        setSpecialists(next)
        if (spTimer.current) clearTimeout(spTimer.current)
        spTimer.current = setTimeout(() => { save({ specialists: next }) }, 350)
      }
      const updateSp = (id, patch) => {
        commitSpecialists(specialists.map((s) => (s.id === id ? { ...s, ...patch } : s)))
      }
      const updateSpColor = (id, ch, value) => {
        commitSpecialists(specialists.map((s) => {
          if (s.id !== id) return s
          const color = { r: 120, g: 120, b: 120, ...(s.color || {}) }
          color[ch] = value
          return { ...s, color }
        }))
      }
      const addSpecialist = () => {
        const id = 'sp-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
        commitSpecialists([...specialists, { id, capability: '', color: { r: 120, g: 120, b: 120 } }])
      }
      const removeSp = (id) => commitSpecialists(specialists.filter((s) => s.id !== id))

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

      const renderSpecialist = (sp) => {
        const found = findModel(groups, sp.model)
        const efforts = found && found.model.reasoning ? found.model.reasoning.efforts || [] : []
        const dup = !!sp.capability && specialists.filter((x) => x.capability === sp.capability).length > 1
        const incomplete = !sp.capability || !sp.model
        const stop = { onMouseDown: (e) => e.stopPropagation(), onKeyDown: (e) => e.stopPropagation(), onClick: (e) => e.stopPropagation() }
        const rgb = { r: 120, g: 120, b: 120, ...(sp.color || {}) }
        return h('div', { className: 'mm-sp-item', key: sp.id },
          h('div', { className: 'mm-sp-row' },
            h('label', null, '专项能力'),
            h('input', Object.assign({
              className: 'mm-sp-input', type: 'text', value: sp.capability || '', placeholder: '最多三个字', disabled: locked === true,
            }, stop, {
              onChange: (e) => { const v = Array.from(e.target.value).slice(0, 3).join(''); updateSp(sp.id, { capability: v }) },
            })),
          ),
          h('div', { className: 'mm-sp-row' },
            h('label', null, '专项能力模型'),
            h('select', Object.assign({ className: 'mm-select', value: keyOf(sp.model), disabled: locked === true }, stop, {
              onChange: (e) => {
                const picked = parseKey(e.target.value)
                if (!picked) { updateSp(sp.id, { model: undefined, reasoningEffort: undefined }); return }
                const f = findModel(groups, picked)
                const effort = f && f.model.reasoning && f.model.reasoning.defaultEffort ? f.model.reasoning.defaultEffort : undefined
                updateSp(sp.id, { model: picked, reasoningEffort: effort })
              },
            }),
              h('option', { value: '' }, '请选择…'),
              optgroups,
            ),
          ),
          h('div', { className: 'mm-sp-row' },
            h('label', null, '专项能力模型思考强度'),
            h('select', Object.assign({ className: 'mm-select', value: sp.reasoningEffort || '', disabled: (locked === true) || efforts.length === 0 }, stop, {
              onChange: (e) => updateSp(sp.id, { reasoningEffort: e.target.value || undefined }),
            }),
              h('option', { value: '' }, efforts.length === 0 ? '默认（该模型无推理等级）' : '默认'),
              efforts.map((eff) => h('option', { key: eff.id, value: eff.id }, eff.name || eff.id)),
            ),
          ),
          h('div', { className: 'mm-sp-row' },
            h('label', null, '专项能力模型颜色'),
            h('div', { className: 'mm-sp-rgb' },
              ['r', 'g', 'b'].map((ch) => h('input', Object.assign({
                key: ch, type: 'number', min: 0, max: 255, value: rgb[ch] == null ? 120 : rgb[ch], disabled: locked === true, 'aria-label': ch.toUpperCase(),
              }, stop, {
                onChange: (e) => updateSpColor(sp.id, ch, e.target.value === '' ? '' : Number(e.target.value)),
                onBlur: (e) => updateSpColor(sp.id, ch, Math.max(0, Math.min(255, Math.round(Number(e.target.value) || 0)))),
              }))),
            ),
          ),
          (dup || incomplete) ? h('div', { className: 'mm-sp-hint' }, dup ? '能力名称重复（不参与调度）' : '请完整配置专项模型（能力/模型）') : null,
          h('button', { type: 'button', className: 'mm-sp-del', onMouseDown: (e) => e.preventDefault(), onClick: () => removeSp(sp.id) }, '删除此模型 [-]'),
        )
      }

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
          h('div', { className: 'mm-field' },
            h('label', null, '指导范围（项目根目录）'),
            h('input', {
              className: 'mm-select',
              type: 'text',
              value: rootInput,
              placeholder: '留空=会话工作目录',
              onMouseDown: (e) => e.stopPropagation(),
              onClick: (e) => e.stopPropagation(),
              onKeyDown: (e) => { e.stopPropagation(); if (e.key === 'Enter') { e.preventDefault(); commitRoot() } },
              onChange: (e) => setRootInput(e.target.value),
              onBlur: commitRoot,
            }),
          ),
          h('div', { className: 'mm-sp-section' },
            h('div', { className: 'mm-sp-head' },
              h('span', { className: 'mm-sp-title' }, '专项能力模型'),
              h('button', { type: 'button', className: 'mm-sp-add', title: '添加专项能力模型', 'aria-label': '添加专项能力模型', onMouseDown: (e) => e.preventDefault(), onClick: addSpecialist }, '＋'),
            ),
            specialists.map((sp) => renderSpecialist(sp)),
          ),
          error ? h('div', { className: 'mm-field', style: { color: 'var(--dsw-alias-state-error-primary,#d33)', fontSize: '11px' }, role: 'alert' }, error) : null,
        ) : (error ? h('div', { className: 'mm-field', style: { color: 'var(--dsw-alias-state-error-primary,#d33)', fontSize: '11px' }, role: 'alert' }, error) : null),
      )
    }

    function MultiModelEntry(props) {
      const { sessionId, catalog, loadCatalog } = props
      const [open, setOpen] = useState(false)
      const [enabled, setEnabled] = useState(false)
      useEffect(() => {
        if (!sessionId) return undefined
        let cancelled = false
        api('/dsh-multi-model/state?sessionId=' + encodeURIComponent(sessionId))
          .then((data) => { if (!cancelled && data) setEnabled(data.enabled === true) })
          .catch(() => { /* ignore */ })
        return () => { cancelled = true }
      }, [sessionId, open])
      const button = h('button', {
        type: 'button', className: 'mm-entry', title: '多模型协作', 'aria-haspopup': 'dialog', 'aria-expanded': open ? 'true' : 'false',
        onMouseDown: (e) => e.preventDefault(),
        onClick: () => setOpen((v) => !v),
      },
        h('span', { className: 'mm-entry-dot', 'data-on': enabled ? 'true' : 'false' }),
        '多模型协作',
      )
      if (!open) return h(React.Fragment, null, h('style', null, CSS), button)
      const dialog = (typeof document !== 'undefined' && typeof createPortal === 'function')
        ? createPortal(
          h('div', { className: 'mm-modal-overlay', onMouseDown: (e) => { if (e.target === e.currentTarget) setOpen(false) } },
            h('div', { className: 'mm-modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': '多模型协作' },
              h('div', { className: 'mm-modal-head' },
                h('span', { className: 'mm-modal-title' }, '多模型协作'),
                h('button', { type: 'button', className: 'mm-modal-x', onClick: () => setOpen(false), 'aria-label': '关闭' }, '×'),
              ),
              h(MultiModelRow, { sessionId, catalog, loadCatalog, locked: false }),
            ),
          ), document.body)
        : h('div', { className: 'mm-modal-overlay' },
          h('div', { className: 'mm-modal' }, h(MultiModelRow, { sessionId, catalog, loadCatalog, locked: false })))
      return h(React.Fragment, null, h('style', null, CSS), button, dialog)
    }

    function MultiModelView(props) {
      const { sessionId, catalog, loadCatalog } = props
      return h('div', { className: 'mm-view' },
        h(MultiModelRow, { sessionId, catalog, loadCatalog, locked: false }),
      )
    }

    /* ---------------- 三段上下文容量圈 ---------------- */

    const RADIUS = 5.5
    const CIRCUMFERENCE = 2 * Math.PI * RADIUS

    function Ring({ percent, active, color }) {
      const activeColor = (active && color) ? color : undefined
      const fillStyle = activeColor ? { stroke: activeColor, filter: `drop-shadow(0 0 2px ${activeColor})` } : undefined
      const trackStyle = activeColor ? { stroke: activeColor, strokeOpacity: 0.5 } : undefined
      return h('svg', { viewBox: '0 0 14 14', width: 14, height: 14, 'aria-hidden': 'true' },
        h('circle', { className: 'mm-track', cx: 7, cy: 7, r: RADIUS, fill: 'none', strokeWidth: 2, style: trackStyle }),
        h('circle', {
          className: 'mm-fill',
          'data-active': active ? 'true' : 'false',
          style: fillStyle,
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
      const lastSpec = useRef({ spec: null, at: 0 })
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
        const timer = setInterval(tick, 500)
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

      // 专项窗口可能很短，加 2s 粘滞，避免轮询错过导致工作圈没切成专项名/色。
      let spec = status.specialist || null
      if (spec) {
        lastSpec.current = { spec, at: Date.now() }
      } else if (lastSpec.current.spec && Date.now() - lastSpec.current.at < 2000) {
        spec = lastSpec.current.spec
      }
      const workerLabel = spec && spec.label ? spec.label : '工作'
      const workerColor = spec && spec.color
        ? `rgb(${Number(spec.color.r)}, ${Number(spec.color.g)}, ${Number(spec.color.b)})`
        : null

      const item = (key, label, occ, configured, used, win, color) => {
        // 百万级窗口下，短提示占用可能只有 0.0x%，四舍五入会变 0 导致看不出；
        // 占用大于 0 时给一个可见的最小弧，悬停显示精确 token 与百分比。
        const shownPercent = (occ.ok && occ.percent > 0) ? Math.min(100, Math.max(occ.percent, 3)) : 0
        const isActive = active === key
        // 专项工作态：文字也用该专项 RGB（内联样式，0 值字符串同样生效，覆盖通用蓝色）。
        const labelStyle = (isActive && color) ? { color } : undefined
        const title = !configured
          ? `${label}：未配置`
          : !occ.ok
            ? `${label}：等待用量`
            : `${label}：${formatTokens(used)} / ${formatTokens(win)}（${occ.percent.toFixed(2)}%）`
        return h('span', {
          className: 'mm-meter',
          'data-empty': (!configured || !occ.ok) ? 'true' : 'false',
          'data-active': isActive ? 'true' : 'false',
          ...(color ? { 'data-specialist': 'true', style: { '--mm-work-color': color } } : {}),
          title,
        },
          h('span', { style: labelStyle }, label),
          h(Ring, { percent: shownPercent, active: isActive, color }),
        )
      }

      return h(React.Fragment, null,
        h('style', null, CSS),
        h('div', { className: 'mm-meters' },
          item('monitor', '监控', monitor, status.monitor && status.monitor.configured,
            status.monitor && status.monitor.used, status.monitor && status.monitor.window, null),
          item('worker', workerLabel, worker, true, workerUsed, workerWin, workerColor),
          item('guide', '指导', guide, status.guide && status.guide.configured,
            status.guide && status.guide.used, status.guide && status.guide.window, null),
        ),
      )
    }

    return {
      inject: ['slots', 'modelDirectories'],
      apply(ctx) {
        // 会话视图标签（与"对话/轨迹"同一栏）：「多模型协作」配置入口
        ctx.slots.inject('conversation.view', () => ctx.slots.register({
          name: 'conversation.view',
          id: 'multi-model',
          order: 10,
          label: () => '多模型协作',
          inject: (sessionId) => {
            let directory = null
            try { directory = ctx.modelDirectories.directoryFor(sessionId) } catch { directory = null }
            return {
              sessionId,
              catalog: directory ? directory.store : null,
              loadCatalog: () => { if (directory) { try { directory.load().catch(() => {}) } catch { /* ignore */ } } },
            }
          },
        }, MultiModelView))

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
