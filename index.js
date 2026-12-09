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

function sanitizeSessionEntry(entry) {
  const out = { enabled: entry?.enabled === true }
  const guide = sanitizeRoute(entry?.guide)
  const monitor = sanitizeRoute(entry?.monitor)
  if (guide) out.guide = guide
  if (monitor) out.monitor = monitor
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
    // 跳过插件注入的指令消息（项目准则、多模型协作等），只取真正的用户输入。
    if (m.source?.kind === SOURCE_KIND) continue
    if (m.source && m.source.form === 'instructions') continue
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
    : '你是「指导模型」。请基于给定的项目状态与用户指令，输出一份供「工作模型」直接执行的详细修改/执行方案（步骤、涉及文件、注意事项、验证方式）。若确实缺少必要信息，先单独输出一行 "REQUEST_FILES: 相对路径1, 相对路径2"（最多 6 个），此时不要输出方案；信息充分时直接给出方案，不要再请求文件。'
  if (guideline) {
    return `${base}\n\n以下是本对话的《项目准则》，你必须严格遵守：\n<project-guidelines>\n${guideline}\n</project-guidelines>`
  }
  return base
}

function buildGuidePrompt(listing, instruction, fileContents) {
  const parts = []
  parts.push('项目状态（当前工作目录文件清单，供参考）：')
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

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', '.cache', 'out', 'target', 'coverage'])

function listWorkingFiles(ctx, agent) {
  const root = resolveWorkingDir(ctx, agent)
  const lines = []
  let count = 0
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

function readFilesBounded(ctx, agent, relPaths) {
  const root = resolveWorkingDir(ctx, agent)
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

async function orchestrate(ctx, sessionId, cfg, instruction, agent, signal) {
  const monitorRoute = cfg.monitor && cfg.monitor.provider ? cfg.monitor : null
  const guideRoute = cfg.guide && cfg.guide.provider ? cfg.guide : null
  if (!guideRoute) return null

  const guideline = readProjectGuideline(sessionId)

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
  const listing = listWorkingFiles(ctx, agent)
  let plan = ''
  try {
    let result = await runModel(ctx, guideRoute, systemFor('guide', guideline), buildGuidePrompt(listing, instruction), signal)
    let window = await contextWindowOf(ctx, guideRoute)
    recordUsage(sessionId, 'guide', result.usage, window)
    let text = String(result.text || '').trim()
    const requested = parseRequestFiles(text)
    if (requested.length > 0) {
      const contents = readFilesBounded(ctx, agent, requested)
      result = await runModel(ctx, guideRoute, systemFor('guide', guideline), buildGuidePrompt(listing, instruction, contents), signal)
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
  const header = [
    '【多模型协作 · 指导模型方案】',
    `监控判定：${verdict || '未配置监控模型（按重要指令流程处理）'}`,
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
            if (patch.enabled === true) {
              const merged = { ...(sessionConfig(sessionId) || {}), ...patch }
              const guide = sanitizeRoute(merged.guide)
              if (!guide) { sendJson(response, 400, { ok: false, error: '开启多模型协作模式时必须选择指导模型' }); return }
            }
            const next = updateSessionConfig(sessionId, patch)
            sendJson(response, 200, { ok: true, enabled: next.enabled === true, guide: next.guide || null, monitor: next.monitor || null })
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
      if (!Array.isArray(decision.messages) || decision.messages.length === 0) return decision
      const instruction = extractInstruction(decision.messages)
      if (!instruction) return decision
      const digest = digestOf(`${sessionId}|${payload.turn}|${instruction}`)
      if (batchHas(decision.messages, digest) || surfaceHas(agent, digest)) return decision
      const result = await orchestrate(ctx, sessionId, cfg, instruction, agent, payload.signal)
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
      if (status === 'idle') { activeMap.set(sessionId, null); return }
      if (status === 'running') {
        const current = activeMap.get(sessionId)
        if (current !== 'monitor' && current !== 'guide') activeMap.set(sessionId, 'worker')
      }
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
