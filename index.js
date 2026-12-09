/**
 * 多模型协作模式 — Host 半。
 *
 * 提供三件事：
 *  1) 每个会话的多模型协作配置（开关 + 指导模型 + 监控模型）的持久化与同源 JSON 路由；
 *  2) 在 `agent/pre-step` 处编排：监控模型先判定指令是否重要 → 重要则指导模型给方案（缺信息时自读项目文件二次分析）→ 将方案注入工作模型执行；不重要或不配置监控则工作模型直接执行；
 *  3) 为界面三段上下文容量圈提供实时状态（监控/指导各自用量与上下文窗口，以及当前正在工作的模型）。
 *
 * 设计要点：
 *  - 工作模型 = 会话本身选择的模型（modelSelection），本插件不改动它，只把监控/指导的产物作为上下文注入；
 *  - 三个模型上下文相互独立：监控、指导通过各自独立的模型调用完成，不共享工作模型会话上下文；
 *  - 每个模型的提示都叠加《项目准则》（若本对话设置了），与工作模型受同样约束。
 *
 * @module @local/multi-model
 */

import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'

const SOURCE_KIND = 'multi-model'
const MAX_FILE_LIST = 240
const MAX_FILE_BYTES = 12000
const MAX_TOTAL_FILE_BYTES = 48000

/* ------------------------------------------------------------------ *
 * 状态存储（配置持久化；用量与运行状态为内存态）
 * ------------------------------------------------------------------ */

function stateDir() {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  return path.join(home, 'multi-model')
}

function stateFile() {
  return path.join(stateDir(), 'state.json')
}

const state = { sessions: {} }
let loaded = false
let writeQueue = Promise.resolve()

function sanitizeRoute(value) {
  if (value === null || typeof value !== 'object') return null
  const provider = typeof value.provider === 'string' ? value.provider.trim() : ''
  const model = typeof value.model === 'string' ? value.model.trim() : ''
  if (!provider || !model) return null
  const effort = typeof value.effort === 'string' && value.effort.trim() ? value.effort.trim() : undefined
  return effort === undefined ? { provider, model } : { provider, model, effort }
}

function sanitizeColor(value) {
  const clamp = (n) => {
    const v = Math.round(Number(n))
    if (!Number.isFinite(v)) return 120
    return Math.max(0, Math.min(255, v))
  }
  if (value === null || typeof value !== 'object') return { r: 120, g: 120, b: 120 }
  return { r: clamp(value.r), g: clamp(value.g), b: clamp(value.b) }
}

function sanitizeSpecialist(entry, index) {
  if (entry === null || typeof entry !== 'object') return null
  const rawId = typeof entry.id === 'string' && entry.id.trim() ? entry.id.trim() : `sp-${index}`
  const capability = typeof entry.capability === 'string'
    ? Array.from(entry.capability.trim()).slice(0, 3).join('')
    : ''
  const route = sanitizeRoute(entry.model)
  const reasoningEffort = typeof entry.reasoningEffort === 'string' && entry.reasoningEffort.trim()
    ? entry.reasoningEffort.trim()
    : undefined
  const out = { id: rawId, capability, color: sanitizeColor(entry.color) }
  if (route) out.model = route
  if (reasoningEffort) out.reasoningEffort = reasoningEffort
  return out
}

function sanitizeSpecialists(value) {
  if (!Array.isArray(value)) return []
  const out = []
  for (let i = 0; i < value.length && out.length < 16; i += 1) {
    const item = sanitizeSpecialist(value[i], i)
    if (item) out.push(item)
  }
  return out
}

function sanitizeSessionEntry(entry) {
  const out = { enabled: entry?.enabled === true }
  const guide = sanitizeRoute(entry?.guide)
  const monitor = sanitizeRoute(entry?.monitor)
  if (guide) out.guide = guide
  if (monitor) out.monitor = monitor
  const projectRoot = typeof entry?.projectRoot === 'string' ? entry.projectRoot.trim() : ''
  if (projectRoot) out.projectRoot = projectRoot
  out.specialists = sanitizeSpecialists(entry?.specialists)
  return out
}

function loadState() {
  if (loaded) return
  loaded = true
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile(), 'utf8'))
    if (parsed !== null && typeof parsed === 'object' && parsed.sessions !== null && typeof parsed.sessions === 'object') {
      for (const [sessionId, entry] of Object.entries(parsed.sessions)) {
        if (typeof sessionId === 'string' && sessionId) state.sessions[sessionId] = sanitizeSessionEntry(entry)
      }
    }
  } catch {
    /* 首次运行或不可读：从空开始 */
  }
}

function persist() {
  const snapshot = JSON.stringify({ sessions: state.sessions })
  writeQueue = writeQueue
    .then(async () => {
      try {
        await fsp.mkdir(stateDir(), { recursive: true })
        const tmp = `${stateFile()}.${process.pid}.${Date.now()}.tmp`
        await fsp.writeFile(tmp, snapshot, 'utf8')
        await fsp.rename(tmp, stateFile())
      } catch {
        /* 尽力而为：内存态在本进程内仍为准 */
      }
    })
    .catch(() => {})
  return writeQueue
}

function sessionConfig(sessionId) {
  loadState()
  return state.sessions[sessionId]
}

function updateSessionConfig(sessionId, patch) {
  loadState()
  const current = state.sessions[sessionId] || { enabled: false }
  const next = sanitizeSessionEntry({ ...current, ...patch })
  state.sessions[sessionId] = next
  void persist()
  return next
}

/* ------------------------------------------------------------------ *
 * 运行态：正在工作的模型 + 监控/指导用量
 * ------------------------------------------------------------------ */

const activeMap = new Map() // sessionId -> 'monitor' | 'guide' | 'worker' | null
const usageMap = new Map()   // sessionId -> { monitor?: {used,window}, guide?: {used,window} }
const windowCache = new Map() // `${provider}/${model}` -> number | undefined
const specialistActive = new Map() // sessionId -> { label, color, provider, model, window, original }
const directDispatched = new Set() // 本会话本轮已在 inbox 阶段做过点名直连切换

function setActive(sessionId, who) {
  activeMap.set(sessionId, who)
}

function usageOf(sessionId) {
  let value = usageMap.get(sessionId)
  if (!value) { value = {}; usageMap.set(sessionId, value) }
  return value
}

function recordUsage(sessionId, role, usage, window) {
  const value = usageOf(sessionId)
  const used = usage ? (Number(usage.inputTokens || 0) + Number(usage.outputTokens || 0)) : (value[role]?.used ?? 0)
  value[role] = { used, window: window ?? value[role]?.window }
}

/* ------------------------------------------------------------------ *
 * 工具函数
 * ------------------------------------------------------------------ */

function digestOf(text) {
  return createHash('sha1').update(text).digest('hex')
}

function isSubagent(agent) {
  const header = agent?.session?.header
  if (header === null || header === undefined) return false
  return header.origin === 'subagent' || (Number(header.delegationDepth) || 0) > 0
}

function surfaceHas(agent, digest) {
  const session = agent?.session
  const nodes = session?.surface?.nodes
  if (!Array.isArray(nodes)) return false
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    const seq = nodes[index]
    let event
    try {
      event = typeof session.eventAt === 'function' ? session.eventAt(seq) : undefined
    } catch {
      event = undefined
    }
    if (event === undefined || event === null) continue
    if (event.type !== 'user/message') continue
    const source = event.data?.source
    if (source?.kind === SOURCE_KIND && source.digest === digest) return true
  }
  return false
}

function batchHas(messages, digest) {
  if (!Array.isArray(messages)) return false
  return messages.some(m => m?.source?.kind === SOURCE_KIND && m.source.digest === digest)
}

function extractInstruction(messages) {
  if (!Array.isArray(messages)) return ''
  let text = ''
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i]
    if (m?.role !== 'user') continue
    // 只取真正的用户输入（source.kind === 'user'），排除运行时上下文/时间快照/插件注入等。
    if (m.source && m.source.kind !== 'user') continue
    const blocks = Array.isArray(m.content) ? m.content : []
    const joined = blocks.filter(b => b?.type === 'text').map(b => String(b.text || '')).join('\n').trim()
    if (joined) { text = joined; break }
  }
  return text
}

function buildMessage(text, digest) {
  return {
    id: `mm-${randomUUID()}`,
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: SOURCE_KIND, form: 'instructions', digest },
  }
}

/** 读取本对话生效的项目准则文本（项目准则插件存储于 DSH_HOME/project-guidelines/state.json）。 */
function readProjectGuideline(sessionId) {
  try {
    const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
    const file = path.join(home, 'project-guidelines', 'state.json')
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    const record = parsed?.active?.[sessionId]
    return record && typeof record.text === 'string' ? record.text.trim() : ''
  } catch {
    return ''
  }
}

function systemFor(role, guideline) {
  const base = role === 'monitor'
    ? '你是「监控模型」。判断用户交给助手的这一条指令是否需要「指导模型」介入做方案设计。判定标准：涉及多步骤实现、架构/设计决策、跨文件改动、修复缺陷、需要拆解方案时视为重要；仅闲聊、简单问答、单步查询、寒暄视为不重要。只输出一个词：IMPORTANT 或 NORMAL。'
    : '你是「指导模型」。请基于给定的项目状态与用户指令，输出一份供「工作模型」直接执行的详细修改/执行方案（步骤、涉及文件、注意事项、验证方式）。注意：给出的文件清单可能来自一个多项目工作区，或只是目录结构概览；只依据用户指令与清单判断与本项目相关的范围，不要因为出现某个目录名就把它当作本项目。另外，如果下方提供了「可用专项能力」清单，且本任务明显更适合其中某一项，请在方案最前面单独输出一行 "DELEGATE_TO: <对应 id>"（id 必须来自清单，禁止编造）；否则不要输出该行，交给默认工作模型。若无法确定项目或缺少必要信息，先单独输出一行 "REQUEST_FILES: 相对路径1, 相对路径2"（最多 6 个，相对项目根目录），此时不要输出方案；信息充分时直接给出方案，不要再请求文件。'
  if (guideline) {
    return `${base}\n\n以下是本对话的《项目准则》，你必须严格遵守：\n<project-guidelines>\n${guideline}\n</project-guidelines>`
  }
  return base
}

function buildGuidePrompt(scope, listing, instruction, fileContents, specialists) {
  const parts = []
  const rootPath = scope && scope.root ? scope.root : '(未知)'
  parts.push(`项目根目录：${rootPath}`)
  if (scope && scope.workspace) {
    parts.push('（注意：这是一个多项目工作区，下面仅为各目录/文件概览；请仅依据用户指令判断与本项目相关的目录，不要因为出现某个目录名就把它当作本项目。）')
  }
  if (Array.isArray(specialists) && specialists.length > 0) {
    parts.push('')
    parts.push('可用专项能力（仅当任务明显适合其中一项时，用方案第一行 DELEGATE_TO: <id> 指定；否则不要输出）：')
    for (const sp of specialists) {
      parts.push(`- id=${sp.id}｜能力=${sp.capability}｜模型=${sp.model.provider}/${sp.model.model}`)
    }
    parts.push('')
  }
  parts.push('项目状态（文件清单，供参考）：')
  parts.push(listing || '(空)')
  parts.push('')
  parts.push('用户指令：')
  parts.push(instruction)
  if (fileContents && fileContents.trim()) {
    parts.push('')
    parts.push('以下是你请求的文件内容：')
    parts.push(fileContents)
    parts.push('')
    parts.push('请基于以上信息直接给出最终方案，不要再请求文件。')
  }
  return parts.join('\n')
}

/** 从指导输出里解析 DELEGATE_TO 指定的专项 id。 */
function parseDelegation(text) {
  const match = /DELEGATE_TO:\s*[`"']?([^\s`"']+)[`"']?/i.exec(String(text || ''))
  return match ? match[1].trim() : ''
}

/** 去掉 DELEGATE_TO 行，保留其余方案文本。 */
function stripDelegation(text) {
  return String(text || '').replace(/^\s*DELEGATE_TO:[^\n]*\n?/im, '').trim()
}

/** 可参与调度的有效专项：能力非空、模型完整、能力名唯一（重名不调度）。 */
function validSpecialists(cfg) {
  const list = Array.isArray(cfg?.specialists) ? cfg.specialists : []
  const seen = new Set()
  const out = []
  for (const sp of list) {
    if (!sp || typeof sp.id !== 'string' || !sp.id) continue
    const capability = typeof sp.capability === 'string' ? sp.capability.trim() : ''
    if (!capability) continue
    if (!sp.model || !sp.model.provider || !sp.model.model) continue
    if (seen.has(capability)) continue
    seen.add(capability)
    out.push(sp)
  }
  return out
}

function parseRequestFiles(text) {
  const match = /REQUEST_FILES:\s*(.+)/i.exec(String(text || ''))
  if (!match) return []
  return match[1]
    .split(/[,\n;]+/)
    .map(s => s.trim().replace(/^["'`]+|["'`]+$/g, ''))
    .filter(Boolean)
    .slice(0, 6)
}

function resolveWorkingDir(ctx, agent) {
  try {
    const svc = ctx.get('workingDirectory')
    if (svc && typeof svc.get === 'function') {
      const dir = svc.get(agent.session)
      if (typeof dir === 'string' && dir) return dir
    }
  } catch { /* ignore */ }
  return process.cwd()
}

const PROJECT_MARKERS = ['.git', 'package.json', 'pyproject.toml', 'requirements.txt', 'go.mod', 'Cargo.toml', 'setup.py', 'pom.xml']
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', '.cache', 'out', 'target', 'coverage', '.venv', 'venv', '__pycache__'])

function isProjectDir(dir) {
  try {
    return PROJECT_MARKERS.some(name => fs.existsSync(path.join(dir, name)))
  } catch { return false }
}

/**
 * 解析指导模型应关注的“项目范围”：优先使用会话显式配置的 projectRoot；
 * 否则使用会话工作目录；若该目录本身不是单一项目（多项目工作区），标记 workspace。
 */
function resolveGuideScope(ctx, agent, cfg) {
  const wd = resolveWorkingDir(ctx, agent)
  let root = wd
  if (cfg && typeof cfg.projectRoot === 'string' && cfg.projectRoot.trim()) {
    const p = cfg.projectRoot.trim()
    try { if (fs.statSync(p).isDirectory()) root = p } catch { /* 非法路径则保留工作目录 */ }
  }
  const workspace = !isProjectDir(root)
  return { root, workspace }
}

function listWorkingFiles(ctx, agent, scope) {
  const active = scope && scope.root ? scope : resolveGuideScope(ctx, agent, null)
  const root = active.root
  const lines = []
  let count = 0
  if (active.workspace) {
    // 多项目工作区：只给一层概览，避免某个子项目内部把清单刷满、误导指导模型。
    let entries
    try { entries = fs.readdirSync(root, { withFileTypes: true }) } catch { return '' }
    entries.sort((a, b) => (a.isDirectory() === b.isDirectory() ? a.name.localeCompare(b.name) : a.isDirectory() ? -1 : 1))
    for (const entry of entries) {
      if (count >= MAX_FILE_LIST) break
      if (entry.name.startsWith('.') && entry.name !== '.env') continue
      const full = path.join(root, entry.name)
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue
        lines.push(`${entry.name}/${isProjectDir(full) ? '  [项目]' : ''}`)
        count += 1
      } else if (entry.isFile()) {
        lines.push(entry.name)
        count += 1
      }
    }
    return lines.join('\n')
  }
  function walk(dir, depth) {
    if (count >= MAX_FILE_LIST || depth > 3) return
    let entries
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    entries.sort((a, b) => (a.isDirectory() === b.isDirectory() ? a.name.localeCompare(b.name) : a.isDirectory() ? -1 : 1))
    for (const entry of entries) {
      if (count >= MAX_FILE_LIST) return
      if (entry.name.startsWith('.') && entry.name !== '.env') continue
      const full = path.join(dir, entry.name)
      const rel = path.relative(root, full).replaceAll('\\', '/')
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue
        lines.push(`${rel}/`)
        count += 1
        walk(full, depth + 1)
      } else if (entry.isFile()) {
        lines.push(rel)
        count += 1
      }
    }
  }
  walk(root, 0)
  return lines.join('\n')
}

function readFilesBounded(ctx, agent, relPaths, scope) {
  const active = scope && scope.root ? scope : resolveGuideScope(ctx, agent, null)
  const root = active.root
  const chunks = []
  let total = 0
  for (const rel of relPaths) {
    const safe = path.normalize(rel).replace(/^(\.\.(\\|\/))+/, '')
    const full = path.resolve(root, safe)
    if (!full.startsWith(path.resolve(root))) continue
    try {
      const st = fs.statSync(full)
      if (!st.isFile() || st.size > MAX_FILE_BYTES) continue
      const text = fs.readFileSync(full, 'utf8')
      if (total + text.length > MAX_TOTAL_FILE_BYTES) break
      total += text.length
      chunks.push(`----- ${rel} -----\n${text}`)
    } catch { /* 跳过不可读 */ }
  }
  return chunks.join('\n\n')
}

/** 调用一次模型，累积文本与用量。 */
async function runModel(ctx, route, system, userText, signal) {
  const llm = ctx.get('llm')
  if (!llm || typeof llm.stream !== 'function') throw new Error('llm service unavailable')
  const options = {
    provider: route.provider,
    model: route.model,
    ...(route.effort ? { reasoningEffort: route.effort } : {}),
    system,
    messages: [{ role: 'user', content: [{ type: 'text', text: userText }] }],
    ...(signal ? { signal } : {}),
  }
  let text = ''
  let usage
  for await (const chunk of llm.stream(options)) {
    if (!chunk || typeof chunk !== 'object') continue
    if (chunk.type === 'text-delta') text += chunk.text
    else if (chunk.type === 'usage') usage = chunk.usage
    else if (chunk.type === 'finish') {
      const reason = chunk.reason
      if (reason && reason.kind === 'error') throw new Error(reason.failure?.message || 'model error')
      if (reason && reason.kind === 'aborted') throw new Error('aborted')
    }
  }
  return { text, usage }
}

async function contextWindowOf(ctx, route) {
  const key = `${route.provider}/${route.model}`
  if (windowCache.has(key)) return windowCache.get(key)
  let value
  try {
    const llm = ctx.get('llm')
    if (llm && typeof llm.resolveModelInfo === 'function') {
      const info = await llm.resolveModelInfo(route.provider, route.model)
      value = info?.context?.contextWindow
    }
  } catch { value = undefined }
  windowCache.set(key, value)
  return value
}

/* ------------------------------------------------------------------ *
 * 编排核心：监控 → 指导 → 工作
 * ------------------------------------------------------------------ */

/** 取一条用户消息的纯文本。 */
function textOfUserMessage(message) {
  const blocks = Array.isArray(message?.content) ? message.content : []
  return blocks.filter(b => b?.type === 'text').map(b => String(b.text || '')).join('\n').trim()
}

/** 在整批进入消息里找真正的用户输入（source.kind === 'user'），返回其文本。 */
function genuineUserTexts(messages) {
  const out = []
  if (!Array.isArray(messages)) return out
  for (const m of messages) {
    if (m?.role !== 'user') continue
    if (m.source && m.source.kind !== 'user') continue
    const blocks = Array.isArray(m.content) ? m.content : []
    const text = blocks.filter(b => b?.type === 'text').map(b => String(b.text || '')).join('\n').trim()
    if (text) out.push(text)
  }
  return out
}

/** 从整批进入消息中找以 `@能力名` 开头的真实用户消息并解析直连。 */
function findDirectCall(messages, specialists, prefix) {
  const texts = genuineUserTexts(messages)
  for (let i = texts.length - 1; i >= 0; i -= 1) {
    const sp = resolveDirectCall(texts[i], specialists, prefix)
    if (sp) return sp
  }
  return null
}

/** 解析消息开头的 `@能力名` 点名直连；仅匹配有效专项，要求能力名后有边界。 */
function resolveDirectCall(text, specialists, prefix) {
  const s = String(text || '')
  const p = prefix || '@'
  if (!s.startsWith(p)) return null
  const after = s.slice(p.length)
  let best = null
  for (const sp of specialists) {
    const cap = sp.capability
    if (!cap || !after.startsWith(cap)) continue
    const boundary = after.slice(cap.length)
    if (boundary === '' || /^\s/.test(boundary) || /^[，,。.！!？?：:；;、]/.test(boundary)) {
      if (!best || cap.length > best.capability.length) best = sp
    }
  }
  return best
}

/** 把会话模型切到专项模型（从下一步起生效），并登记专项运行态用于上下文圈；本轮结束由 turn-stopping/idle 切回。 */
async function activateSpecialist(ctx, agent, sessionId, sp, modelSelection) {
  try {
    const original = modelSelection && modelSelection.provider && modelSelection.model
      ? {
          provider: modelSelection.provider,
          model: modelSelection.model,
          ...(modelSelection.reasoningEffort ? { reasoningEffort: modelSelection.reasoningEffort } : {}),
        }
      : null
    const target = {
      provider: sp.model.provider,
      model: sp.model.model,
      ...(sp.reasoningEffort ? { reasoningEffort: sp.reasoningEffort } : {}),
    }
    if (!(agent && agent.model && typeof agent.model.select === 'function')) {
      return { ok: false, note: `专项：${sp.capability}（未取得执行句柄，仍由默认工作模型执行）` }
    }
    agent.model.select(target)
    const win = await contextWindowOf(ctx, { provider: target.provider, model: target.model })
    specialistActive.set(sessionId, {
      label: sp.capability,
      color: sanitizeColor(sp.color),
      provider: target.provider,
      model: target.model,
      window: win ?? null,
      original,
    })
    return { ok: true, note: `专项执行：${sp.capability}（由专项能力模型执行，工作指示圈显示该专项）` }
  } catch (error) {
    try { ctx.logger.warn('multi-model activate specialist failed: %s', String(error)) } catch { /* ignore */ }
    return { ok: false, note: '' }
  }
}

async function orchestrate(ctx, sessionId, cfg, instruction, agent, signal, modelSelection) {
  const monitorRoute = cfg.monitor && cfg.monitor.provider ? cfg.monitor : null
  const guideRoute = cfg.guide && cfg.guide.provider ? cfg.guide : null
  if (!guideRoute) return null

  const guideline = readProjectGuideline(sessionId)
  const specialists = validSpecialists(cfg)

  // 1) 监控模型判定重要性
  let important = true
  let verdict = ''
  if (monitorRoute) {
    setActive(sessionId, 'monitor')
    try {
      const result = await runModel(ctx, monitorRoute, systemFor('monitor', guideline), instruction, signal)
      verdict = String(result.text || '').trim()
      const window = await contextWindowOf(ctx, monitorRoute)
      recordUsage(sessionId, 'monitor', result.usage, window)
      const lower = verdict.toLowerCase()
      important = lower.includes('important') || !lower.includes('normal')
    } catch {
      important = true
    }
    if (!important) {
      setActive(sessionId, 'worker')
      return null // 指令不重要：工作模型直接执行
    }
  }

  // 2) 指导模型给出方案（缺信息则自读项目文件后二次分析）
  setActive(sessionId, 'guide')
  const scope = resolveGuideScope(ctx, agent, cfg)
  const listing = listWorkingFiles(ctx, agent, scope)
  let plan = ''
  try {
    let result = await runModel(ctx, guideRoute, systemFor('guide', guideline), buildGuidePrompt(scope, listing, instruction, undefined, specialists), signal)
    let window = await contextWindowOf(ctx, guideRoute)
    recordUsage(sessionId, 'guide', result.usage, window)
    let text = String(result.text || '').trim()
    const requested = parseRequestFiles(text)
    if (requested.length > 0) {
      const contents = readFilesBounded(ctx, agent, requested, scope)
      result = await runModel(ctx, guideRoute, systemFor('guide', guideline), buildGuidePrompt(scope, listing, instruction, contents, specialists), signal)
      window = await contextWindowOf(ctx, guideRoute)
      recordUsage(sessionId, 'guide', result.usage, window)
      text = String(result.text || '').trim()
    }
    plan = text
  } catch {
    plan = ''
  }
  setActive(sessionId, 'worker')

  if (!plan) return null // 指导模型无有效方案：工作模型直接执行

  // 3) 解析专项转交，并真正把会话模型切到专项模型（从下一步起生效）
  const delegateId = parseDelegation(plan)
  plan = stripDelegation(plan)
  let chosen = null
  if (delegateId) chosen = specialists.find(s => s.id === delegateId) || null
  let specialistNote = ''
  if (chosen) {
    const activated = await activateSpecialist(ctx, agent, sessionId, chosen, modelSelection)
    specialistNote = activated.note
  }

  const header = [
    '【多模型协作 · 指导模型方案】',
    `监控判定：${verdict || '未配置监控模型（按重要指令流程处理）'}`,
    ...(specialistNote ? [specialistNote] : []),
    '------------------------------',
    plan,
    '------------------------------',
    '请「工作模型」严格依据上述方案执行用户的原始指令；执行中如需补充信息，可自行读取项目文件。',
  ].join('\n')
  return { guidanceText: header }
}

/* ------------------------------------------------------------------ *
 * HTTP 路由（同源、仅回环）
 * ------------------------------------------------------------------ */

function sendJson(response, status, payload) {
  response.writeHead(status, { 'cache-control': 'no-store', 'content-type': 'application/json; charset=utf-8' })
  response.end(JSON.stringify(payload))
}

async function readJsonBody(request, maxBytes = 256 * 1024) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    if (size > maxBytes) throw new Error('request body too large')
    chunks.push(buffer)
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) return {}
  return JSON.parse(raw)
}

function headerHostname(hostHeader) {
  const value = String(hostHeader || '').trim()
  if (value.startsWith('[')) {
    const end = value.indexOf(']')
    return end >= 0 ? value.slice(1, end) : value
  }
  return value.replace(/:\d+$/, '')
}

function isLoopbackHostname(hostname) {
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1' || hostname === ''
}

function allowRequest(request, response) {
  const host = String(request.headers.host || '')
  const hostname = headerHostname(host)
  if (!isLoopbackHostname(hostname)) {
    response.writeHead(403, { 'cache-control': 'no-store' }); response.end(); return false
  }
  const site = String(request.headers['sec-fetch-site'] || '').toLowerCase()
  if (site === 'cross-site') {
    response.writeHead(403, { 'cache-control': 'no-store' }); response.end(); return false
  }
  const origin = String(request.headers.origin || '')
  if (origin === 'null') {
    response.writeHead(403, { 'cache-control': 'no-store' }); response.end(); return false
  }
  if (origin) {
    let originHost = ''
    try { originHost = new URL(origin).host } catch {
      response.writeHead(403, { 'cache-control': 'no-store' }); response.end(); return false
    }
    if (originHost.toLowerCase() !== host.toLowerCase()) {
      response.writeHead(403, { 'cache-control': 'no-store' }); response.end(); return false
    }
  }
  return true
}

function viewState(sessionId) {
  const cfg = sessionConfig(sessionId) || { enabled: false }
  return {
    ok: true,
    enabled: cfg.enabled === true,
    guide: cfg.guide || null,
    monitor: cfg.monitor || null,
    projectRoot: cfg.projectRoot || null,
    specialists: cfg.specialists || [],
  }
}

function installHttp(ctx) {
  ctx.inject(['webServer'], (host) => {
    host.effect(() => {
      const disposers = []
      const register = (spec) => {
        try {
          const dispose = host.webServer.register(spec)
          if (typeof dispose === 'function') disposers.push(dispose)
        } catch (error) {
          try { ctx.logger.warn('multi-model route %s: %s', spec.path, String(error)) } catch { /* ignore */ }
        }
      }
      const guarded = (handler) => (request, response) => {
        if (!allowRequest(request, response)) return undefined
        return handler(request, response)
      }

      register({
        kind: 'exact',
        path: '/dsh-multi-model/state',
        handler: guarded(async (request, response) => {
          if (request.method !== 'GET') { response.writeHead(405, { allow: 'GET' }); response.end(); return }
          const url = new URL(request.url || '/', 'http://127.0.0.1')
          const sessionId = String(url.searchParams.get('sessionId') || '').trim()
          if (!sessionId) { sendJson(response, 400, { ok: false, error: '需要 sessionId' }); return }
          sendJson(response, 200, viewState(sessionId))
        }),
      })

      register({
        kind: 'exact',
        path: '/dsh-multi-model/config',
        handler: guarded(async (request, response) => {
          if (request.method !== 'POST') { response.writeHead(405, { allow: 'POST' }); response.end(); return }
          try {
            const body = await readJsonBody(request)
            const sessionId = String(body.sessionId || '').trim()
            if (!sessionId) { sendJson(response, 400, { ok: false, error: '需要 sessionId' }); return }
            const patch = {}
            if (typeof body.enabled === 'boolean') patch.enabled = body.enabled
            if ('guide' in body) patch.guide = sanitizeRoute(body.guide) || undefined
            if ('monitor' in body) patch.monitor = sanitizeRoute(body.monitor) || undefined
            if ('projectRoot' in body) patch.projectRoot = typeof body.projectRoot === 'string' ? body.projectRoot.trim() : ''
            if ('specialists' in body) patch.specialists = body.specialists
            if (patch.enabled === true) {
              const merged = { ...(sessionConfig(sessionId) || {}), ...patch }
              const guide = sanitizeRoute(merged.guide)
              if (!guide) { sendJson(response, 400, { ok: false, error: '开启多模型协作模式时必须选择指导模型' }); return }
            }
            const next = updateSessionConfig(sessionId, patch)
            sendJson(response, 200, { ok: true, enabled: next.enabled === true, guide: next.guide || null, monitor: next.monitor || null, projectRoot: next.projectRoot || null, specialists: next.specialists || [] })
          } catch (error) {
            sendJson(response, 400, { ok: false, error: String(error) })
          }
        }),
      })

      register({
        kind: 'exact',
        path: '/dsh-multi-model/status',
        handler: guarded(async (request, response) => {
          if (request.method !== 'GET') { response.writeHead(405, { allow: 'GET' }); response.end(); return }
          const url = new URL(request.url || '/', 'http://127.0.0.1')
          const sessionId = String(url.searchParams.get('sessionId') || '').trim()
          if (!sessionId) { sendJson(response, 400, { ok: false, error: '需要 sessionId' }); return }
          const cfg = sessionConfig(sessionId) || { enabled: false }
          const usage = usageMap.get(sessionId) || {}
          sendJson(response, 200, {
            ok: true,
            enabled: cfg.enabled === true,
            active: activeMap.get(sessionId) ?? null,
            monitor: {
              configured: !!(cfg.monitor && cfg.monitor.provider),
              used: usage.monitor?.used ?? 0,
              window: usage.monitor?.window ?? null,
            },
            guide: {
              configured: !!(cfg.guide && cfg.guide.provider),
              used: usage.guide?.used ?? 0,
              window: usage.guide?.window ?? null,
            },
            specialist: (() => {
              const sp = specialistActive.get(sessionId)
              if (!sp) return null
              return { label: sp.label, color: sp.color, provider: sp.provider, model: sp.model, window: sp.window ?? null }
            })(),
          })
        }),
      })

      return () => {
        for (const dispose of disposers) { try { dispose() } catch { /* ignore */ } }
      }
    }, 'multi-model: http routes')
  })
}

/* ------------------------------------------------------------------ *
 * 注入与状态监听
 * ------------------------------------------------------------------ */

function installInjection(ctx) {
  // 消息进入 inbox（早于本轮第 1 步）：若以 @能力名 点名有效专项，直接把会话模型切到该专项，
  // 这样第 1 步就由专项模型执行；并登记本轮直连，pre-step 将跳过监控/指导。
  ctx.on('agent/inbox/inserted', ({ agent, message }) => {
    try {
      if (!agent || isSubagent(agent)) return
      const sessionId = agent.session?.id
      if (!sessionId) return
      const cfg = sessionConfig(sessionId)
      if (!cfg || cfg.enabled !== true) return
      const text = textOfUserMessage(message)
      if (!text) return
      const sp = resolveDirectCall(text, validSpecialists(cfg), '@')
      if (!sp) return
      if (!(agent.model && typeof agent.model.select === 'function')) return
      const cur = agent.model.current()
      const original = cur && cur.provider && cur.model
        ? { provider: cur.provider, model: cur.model, ...(cur.reasoningEffort ? { reasoningEffort: cur.reasoningEffort } : {}) }
        : null
      const target = { provider: sp.model.provider, model: sp.model.model, ...(sp.reasoningEffort ? { reasoningEffort: sp.reasoningEffort } : {}) }
      const same = original && original.provider === target.provider && original.model === target.model
      if (!same) agent.model.select(target)
      specialistActive.set(sessionId, {
        label: sp.capability,
        color: sanitizeColor(sp.color),
        provider: target.provider,
        model: target.model,
        window: null,
        original,
      })
      directDispatched.add(sessionId)
    } catch (error) {
      try { ctx.logger.warn('multi-model direct dispatch (inbox) failed: %s', String(error)) } catch { /* ignore */ }
    }
  })

  ctx.on('agent/pre-step', async (payload, next) => {
    let decision
    try {
      decision = await next()
    } catch (error) {
      throw error
    }
    try {
      if (decision.kind !== 'enter') return decision
      const agent = payload.agent
      if (!agent || isSubagent(agent)) return decision
      const sessionId = agent.session?.id
      if (!sessionId) return decision
      const cfg = sessionConfig(sessionId)
      if (!cfg || cfg.enabled !== true) return decision
      if (payload.step !== 1) return decision
      if (directDispatched.has(sessionId)) return decision // 已在 inbox 阶段点名直连，跳过监控/指导
      if (!Array.isArray(decision.messages) || decision.messages.length === 0) return decision
      const instruction = extractInstruction(decision.messages)
      if (!instruction) return decision
      const digest = digestOf(`${sessionId}|${payload.turn}|${instruction}`)
      if (batchHas(decision.messages, digest) || surfaceHas(agent, digest)) return decision
      // 点名直连：消息以 @能力名 开头且命中有效专项时，直接切到该专项模型，跳过监控/指导。
      const directTarget = findDirectCall(decision.messages, validSpecialists(cfg), '@')
      if (directTarget) {
        await activateSpecialist(ctx, agent, sessionId, directTarget, payload.modelSelection)
        return decision
      }
      const result = await orchestrate(ctx, sessionId, cfg, instruction, agent, payload.signal, payload.modelSelection)
      if (!result || !result.guidanceText) return decision
      const message = buildMessage(result.guidanceText, digest)
      return { ...decision, messages: [message, ...decision.messages] }
    } catch (error) {
      try { ctx.logger.warn('multi-model orchestration failed: %s', String(error)) } catch { /* ignore */ }
      return decision
    }
  })

  // 工作模型运行态：idle 时清空，running 且非监控/指导时标记为 worker
  ctx.on('agent/status', ({ agent, status }) => {
    try {
      const sessionId = agent?.session?.id
      if (!sessionId) return
      if (status === 'idle') {
        activeMap.set(sessionId, null)
        // 兜底：若本轮用过专项模型，结束时切回原工作模型。
        const rec = specialistActive.get(sessionId)
        if (rec) {
          specialistActive.delete(sessionId)
          directDispatched.delete(sessionId)
          if (rec.original && agent.model && typeof agent.model.select === 'function') {
            try { agent.model.select(rec.original) } catch { /* ignore */ }
          }
        }
        return
      }
      if (status === 'running') {
        const current = activeMap.get(sessionId)
        if (current !== 'monitor' && current !== 'guide') activeMap.set(sessionId, 'worker')
      }
    } catch { /* ignore */ }
  })

  // 本轮结束：若曾切到专项模型，切回原工作模型（避免污染下一轮）
  ctx.on('agent/turn-stopping', ({ agent }) => {
    try {
      const sessionId = agent?.session?.id
      if (!sessionId) return
      const rec = specialistActive.get(sessionId)
      if (!rec) return
      specialistActive.delete(sessionId)
      directDispatched.delete(sessionId)
      if (rec.original && agent.model && typeof agent.model.select === 'function') {
        try { agent.model.select(rec.original) } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
  })

  ctx.on('agent/disposed', ({ agent }) => {
    try {
      const sessionId = agent?.session?.id
      if (sessionId) { specialistActive.delete(sessionId); directDispatched.delete(sessionId) }
    } catch { /* ignore */ }
  })
}

/** Host 插件入口。 */
export function apply(ctx) {
  loadState()
  installHttp(ctx)
  installInjection(ctx)
}

export const name = 'multi-model'
