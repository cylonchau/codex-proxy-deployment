// Codex 上游直连代理:将 CODEX_HOME/auth.json 的登录凭证转成标准 OpenAI 兼容 API。
// - POST /v1/responses:直接透传至上游 Responses API(默认 https://chatgpt.com/backend-api/codex/responses),
//   完整保留客户端的 tools / function_call / function_call_output / SSE 事件流,不再在服务端启动 codex exec,
//   因此 VS Code 官方 Codex 扩展及本地 Skill 都在客户端本机目录执行。
// - POST /v1/chat/completions:轻量协议转换(Chat Completions <-> Responses API),供 Open WebUI 等客户端使用,
//   同时支持流式输出、reasoning_content、图片输入与 function tools / tool_calls。
// - GET /v1/models / GET /v1/usage / codex-usage 伪模型保持兼容。
// 无第三方依赖,仅用 Node 内置模块。
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { randomUUID, createHash } from 'node:crypto'

const env = process.env
const csv = (s) => (s || '').split(',').map((x) => x.trim()).filter(Boolean)
const PORT = Number(env.PORT || 8000)
const API_KEY = env.API_KEY || ''
const CODEX_HOME = env.CODEX_HOME || '/root/.codex'
const DEFAULT_MODEL = env.CODEX_DEFAULT_MODEL || 'codex'
const UPSTREAM_DEFAULT_MODEL = env.CODEX_UPSTREAM_DEFAULT_MODEL || ''
const EXTRA_MODELS = csv(env.CODEX_MODELS)
const TIMEOUT_MS = Number(env.CODEX_TIMEOUT_MS || 600000)
const MAX_CONCURRENCY = Number(env.MAX_CONCURRENCY || 8)
const QUEUE_TIMEOUT_MS = Number(env.QUEUE_TIMEOUT_MS || 300000)
const ALL_EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']
const USAGE_MODEL = 'codex-usage' // 伪模型:选中后发任意消息,返回账号额度,不耗额度
const CHATGPT_RESPONSES_URL = env.CODEX_UPSTREAM_URL || 'https://chatgpt.com/backend-api/codex/responses'
const OPENAI_RESPONSES_URL = env.CODEX_UPSTREAM_URL || 'https://api.openai.com/v1/responses'
const OAUTH_TOKEN_URL = env.CODEX_OAUTH_TOKEN_URL || 'https://auth.openai.com/oauth/token'
const OAUTH_CLIENT_ID = env.CODEX_OAUTH_CLIENT_ID || 'app_EMoamEEZ73f0CkXaXp7hrann'
const CLIENT_VERSION = env.CODEX_CLIENT_VERSION || env.CODEX_VERSION || '0.180.0'
const DEFAULT_INSTRUCTIONS = env.CODEX_DEFAULT_INSTRUCTIONS || 'You are a helpful assistant.'

// 子进程(codex debug models)不能拿到网关密钥
const { API_KEY: _hidden, ...CHILD_ENV } = env

const json = (res, code, body) => {
  res.writeHead(code, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}
const err = (res, code, message, type = 'invalid_request_error') => json(res, code, { error: { message, type, code: null } })
const sha = (s) => createHash('sha256').update(String(s)).digest('hex').slice(0, 16)
const isSys = (m) => m.role === 'system' || m.role === 'developer'

const readBody = (req) =>
  new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (c) => {
      size += c.length
      if (size > 50 * 1024 * 1024) {
        reject(new Error('request body too large'))
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })

const partText = (content) => {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((p) => (p?.type === 'text' || p?.type === 'input_text' || p?.type === 'output_text' ? p.text : ''))
    .filter(Boolean)
    .join('\n')
}

// ---------- 认证与自动续期 ----------
const authFilePath = () => path.join(CODEX_HOME, 'auth.json')
const hasAuth = () => fs.existsSync(authFilePath())
const LOGIN_HINT = 'Codex 还没有登录。请在服务器上运行 ./ops.sh login 完成登录。'

const readAuth = () => {
  if (!hasAuth()) throw new Error(LOGIN_HINT)
  return JSON.parse(fs.readFileSync(authFilePath(), 'utf8'))
}

const decodeJwtPayload = (token) => {
  try {
    const parts = String(token || '').split('.')
    if (parts.length < 2) return null
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/')
    const pad = b64.length % 4 ? '='.repeat(4 - (b64.length % 4)) : ''
    return JSON.parse(Buffer.from(b64 + pad, 'base64').toString('utf8'))
  } catch {
    return null
  }
}

const tokenExpiresSoon = (token, marginMs = 120000) => {
  const payload = decodeJwtPayload(token)
  if (!payload || typeof payload.exp !== 'number') return false
  return payload.exp * 1000 - Date.now() < marginMs
}

const extractAccountId = (auth) => {
  if (auth?.tokens?.account_id) return auth.tokens.account_id
  if (auth?.account_id) return auth.account_id
  const payload = decodeJwtPayload(auth?.tokens?.access_token || auth?.access_token)
  return payload?.['https://api.openai.com/auth']?.chatgpt_account_id || ''
}

let refreshInFlight = null
const refreshAccessToken = (staleToken) => {
  if (refreshInFlight) return refreshInFlight
  refreshInFlight = (async () => {
    const auth = readAuth()
    const t = auth.tokens || {}
    // 另一个并发请求已经刷新过且当前 token 有效,直接复用,避免触发 refresh_token_reused
    if (t.access_token && t.access_token !== staleToken && !tokenExpiresSoon(t.access_token, 60000)) {
      return auth
    }
    if (!t.refresh_token) throw new Error('Codex 登录已失效且缺少 refresh_token,请在服务器上重新运行 ./ops.sh login。')
    const r = await fetch(OAUTH_TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'refresh_token',
        client_id: OAUTH_CLIENT_ID,
        refresh_token: t.refresh_token,
      }),
      signal: AbortSignal.timeout(15000),
    })
    const text = await r.text()
    if (!r.ok) {
      throw new Error(`Codex 登录令牌刷新失败(HTTP ${r.status}),请在服务器上重新运行 ./ops.sh login。(${text.slice(0, 160)})`)
    }
    const j = JSON.parse(text)
    if (!j.access_token) throw new Error('Codex 令牌刷新响应缺少 access_token,请重新运行 ./ops.sh login。')
    auth.tokens = {
      ...t,
      access_token: j.access_token,
      ...(j.refresh_token ? { refresh_token: j.refresh_token } : {}),
      ...(j.id_token ? { id_token: j.id_token } : {}),
    }
    auth.last_refresh = new Date().toISOString()
    try {
      const f = authFilePath()
      const tmp = `${f}.tmp.${process.pid}`
      fs.writeFileSync(tmp, JSON.stringify(auth, null, 2), { mode: 0o600 })
      fs.renameSync(tmp, f)
    } catch (e) {
      console.error('[auth] write refreshed auth.json failed:', e.message)
    }
    return auth
  })().finally(() => {
    refreshInFlight = null
  })
  return refreshInFlight
}

const getAuthContext = async () => {
  let auth = readAuth()
  const accessToken = auth?.tokens?.access_token || auth?.access_token || ''
  const refreshToken = auth?.tokens?.refresh_token || auth?.refresh_token || ''
  if (accessToken) {
    if (tokenExpiresSoon(accessToken) && refreshToken) {
      try {
        auth = await refreshAccessToken(accessToken)
      } catch (e) {
        console.error('[auth] proactive refresh failed:', e.message)
      }
    }
    const finalToken = auth?.tokens?.access_token || auth?.access_token || accessToken
    return {
      mode: 'chatgpt',
      accessToken: finalToken,
      accountId: extractAccountId(auth),
      refreshToken: auth?.tokens?.refresh_token || auth?.refresh_token || refreshToken,
      upstreamUrl: CHATGPT_RESPONSES_URL,
    }
  }
  const apiKey = auth?.OPENAI_API_KEY || auth?.api_key || ''
  if (apiKey) {
    return {
      mode: 'api_key',
      accessToken: apiKey,
      accountId: '',
      refreshToken: '',
      upstreamUrl: OPENAI_RESPONSES_URL,
    }
  }
  console.error('[auth] auth.json present but missing token fields; keys:', Object.keys(auth || {}))
  throw new Error(LOGIN_HINT)
}

const friendlyError = (message) => {
  if (!hasAuth()) return LOGIN_HINT
  if (/unauthorized|invalid_token|token_expired|refresh_token/i.test(String(message))) {
    return `Codex 登录已失效,请在服务器上重新运行 ./ops.sh login。(${String(message).slice(0, 180)})`
  }
  return String(message || 'upstream error')
}

// ---------- 模型 ----------
const mapModels = (arr) =>
  arr
    .filter((m) => m && m.slug && m.visibility === 'list')
    .map((m) => ({
      id: m.slug,
      name: m.display_name || m.slug,
      efforts: (m.supported_reasoning_levels || []).map((r) => (typeof r === 'string' ? r : r?.effort)).filter(Boolean),
    }))

let modelCache = { mtime: 0, list: [] }
let catalog = null // { at, list }
const loadCodexModels = () => {
  if (catalog && hasAuth()) return catalog.list
  try {
    const f = path.join(CODEX_HOME, 'models_cache.json')
    const st = fs.statSync(f)
    if (st.mtimeMs !== modelCache.mtime) {
      const j = JSON.parse(fs.readFileSync(f, 'utf8'))
      modelCache = { mtime: st.mtimeMs, list: mapModels(Array.isArray(j) ? j : j.models || []) }
    }
  } catch {
    /* 缓存还没生成 */
  }
  return modelCache.list
}

const fetchLiveModels = async () => {
  const ctx = await getAuthContext()
  if (ctx.mode !== 'chatgpt') return []
  const headers = {
    authorization: `Bearer ${ctx.accessToken}`,
    'user-agent': `codex_cli_rs/${CLIENT_VERSION} (Linux; x86_64)`,
    originator: 'codex_cli_rs',
  }
  if (ctx.accountId) headers['chatgpt-account-id'] = ctx.accountId
  const url = `https://chatgpt.com/backend-api/codex/models?client_version=${encodeURIComponent(CLIENT_VERSION)}`
  const r = await fetch(url, { headers, signal: AbortSignal.timeout(10000) })
  if (!r.ok) return []
  const j = await r.json()
  return mapModels(Array.isArray(j) ? j : j.models || [])
}

let modelsRefreshing = null
const refreshModels = () => {
  if (modelsRefreshing) return modelsRefreshing
  modelsRefreshing = (async () => {
    let list = []
    try {
      list = await fetchLiveModels()
    } catch {
      /* 下面尝试 codex debug models 兜底 */
    }
    if (!list.length) {
      list = await new Promise((resolve) => {
        execFile('codex', ['debug', 'models'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 30000, env: CHILD_ENV }, (e, stdout) => {
          try {
            if (!e) {
              const j = JSON.parse(stdout)
              return resolve(mapModels(Array.isArray(j) ? j : j.models || []))
            }
          } catch {
            /* 保持旧结果 */
          }
          resolve([])
        })
      })
    }
    if (list.length) catalog = { at: Date.now(), list }
  })().finally(() => {
    modelsRefreshing = null
  })
  return modelsRefreshing
}

const listModels = () => {
  const out = []
  const seen = new Set()
  const push = (id, name, efforts) => {
    if (!id || seen.has(id)) return
    seen.add(id)
    out.push({ id, object: 'model', created: 0, owned_by: 'codex', name: name || id, ...(efforts?.length ? { reasoning_efforts: efforts } : {}) })
  }
  for (const m of loadCodexModels()) push(m.id, m.name, m.efforts)
  for (const id of EXTRA_MODELS) push(id)
  push(DEFAULT_MODEL, DEFAULT_MODEL === 'codex' ? 'Codex (default model)' : undefined)
  push(USAGE_MODEL, 'Codex quota (send any message)')
  return out
}

const resolveModel = (requested) => {
  const m = String(requested || '').trim()
  if (m && m !== 'codex') return m
  if (UPSTREAM_DEFAULT_MODEL) return UPSTREAM_DEFAULT_MODEL
  const loaded = loadCodexModels()
  if (loaded.length) return loaded[0].id
  if (DEFAULT_MODEL && DEFAULT_MODEL !== 'codex') return DEFAULT_MODEL
  return 'gpt-5.2-codex'
}

const pickEffort = (body, model) => {
  const raw = body.reasoning_effort ?? body.reasoning?.effort
  if (typeof raw !== 'string' || !raw) return null
  const v = raw.toLowerCase()
  const m = loadCodexModels().find((x) => x.id === model)
  if (m?.efforts.length) return m.efforts.includes(v) ? v : null
  return ALL_EFFORTS.includes(v) ? v : null
}

// ---------- 用户识别 & 并发队列 ----------
const safeId = (v, fallback) => {
  const s = String(v ?? '').trim()
  if (!s) return fallback
  return /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/.test(s) ? s : sha(s)
}
const oneLine = (s) => String(s || '').replace(/[\r\n\t]+/g, ' ').slice(0, 80)

const identify = (req, body) => {
  const h = req.headers
  const rawUser = h['x-openwebui-user-id'] || body?.user || ''
  return {
    userId: safeId(rawUser, 'anonymous'),
    label: oneLine(h['x-openwebui-user-email'] || h['x-openwebui-user-name'] || rawUser || 'anonymous'),
    chatId: h['x-openwebui-chat-id'] ? safeId(h['x-openwebui-chat-id'], '') : '',
  }
}

let active = 0
let waiters = []
const acquireSlot = () => {
  let waiter
  const promise = new Promise((resolve, reject) => {
    const grant = () => {
      active++
      resolve(() => {
        active--
        const next = waiters.shift()
        if (next) {
          clearTimeout(next.timer)
          next.grant()
        }
      })
    }
    if (active < MAX_CONCURRENCY) return grant()
    waiter = {
      grant,
      timer: setTimeout(() => {
        waiters = waiters.filter((x) => x !== waiter)
        reject(new Error('queue timeout'))
      }, QUEUE_TIMEOUT_MS),
    }
    waiters.push(waiter)
  })
  const cancel = () => {
    if (!waiter) return
    clearTimeout(waiter.timer)
    waiters = waiters.filter((x) => x !== waiter)
  }
  return { promise, cancel }
}

// ---------- 上游请求与 SSE 解析 ----------
const buildUpstreamHeaders = (ctx, clientHeaders = {}) => {
  const headers = {
    authorization: `Bearer ${ctx.accessToken}`,
    'content-type': 'application/json',
    accept: 'text/event-stream',
  }
  if (ctx.mode === 'chatgpt') {
    if (ctx.accountId) headers['chatgpt-account-id'] = ctx.accountId
    headers['originator'] = clientHeaders['originator'] || 'codex_cli_rs'
    headers['user-agent'] = clientHeaders['user-agent'] || `codex_cli_rs/${CLIENT_VERSION} (Linux; x86_64)`
    for (const k of ['version', 'session_id', 'x-codex-turn-metadata', 'openai-beta']) {
      if (clientHeaders[k]) headers[k] = clientHeaders[k]
    }
  }
  return headers
}

const callUpstream = async (payload, clientHeaders, signal) => {
  let ctx = await getAuthContext()
  const doFetch = (c) =>
    fetch(c.upstreamUrl, {
      method: 'POST',
      headers: buildUpstreamHeaders(c, clientHeaders),
      body: JSON.stringify(payload),
      signal,
    })

  let upstreamRes = await doFetch(ctx)
  if (upstreamRes.status === 401 && ctx.mode === 'chatgpt' && ctx.refreshToken) {
    try {
      await upstreamRes.body?.cancel?.()
    } catch {
      /* ignore */
    }
    const refreshed = await refreshAccessToken(ctx.accessToken)
    ctx = {
      ...ctx,
      accessToken: refreshed.tokens.access_token,
      accountId: extractAccountId(refreshed) || ctx.accountId,
      refreshToken: refreshed.tokens.refresh_token || ctx.refreshToken,
    }
    upstreamRes = await doFetch(ctx)
  }
  return { upstreamRes, ctx }
}

const parseSseBuffer = (state, chunkStr, onEvent) => {
  state.buf += chunkStr
  let idx
  while ((idx = state.buf.indexOf('\n')) >= 0) {
    const rawLine = state.buf.slice(0, idx)
    state.buf = state.buf.slice(idx + 1)
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    if (line === '') {
      if (state.dataLines.length) {
        const data = state.dataLines.join('\n')
        const ev = state.event || ''
        state.event = ''
        state.dataLines = []
        onEvent(ev, data)
      } else {
        state.event = ''
      }
      continue
    }
    if (line.startsWith(':')) continue
    if (line.startsWith('event:')) state.event = line.slice(6).trim()
    else if (line.startsWith('data:')) state.dataLines.push(line.slice(5).trimStart())
  }
}

const flushSseBuffer = (state, onEvent) => {
  if (state.buf) parseSseBuffer(state, '\n\n', onEvent)
  else if (state.dataLines.length) {
    const data = state.dataLines.join('\n')
    const ev = state.event || ''
    state.event = ''
    state.dataLines = []
    onEvent(ev, data)
  }
}

const readUpstreamSse = async (upstreamRes, onEvent, onRawChunk = null) => {
  const decoder = new TextDecoder('utf-8')
  const state = { buf: '', event: '', dataLines: [] }
  const reader = upstreamRes.body.getReader()
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      if (onRawChunk) onRawChunk(value)
      parseSseBuffer(state, decoder.decode(value, { stream: true }), onEvent)
    }
    const tail = decoder.decode()
    if (tail) parseSseBuffer(state, tail, onEvent)
    flushSseBuffer(state, onEvent)
  } finally {
    reader.releaseLock()
  }
}

// ---------- 账号额度 ----------
const normWindow = (minutes, usedPercent, resetsAt, resetsIn) =>
  minutes == null && usedPercent == null
    ? null
    : { window_minutes: minutes, used_percent: usedPercent, resets_at: resetsAt ?? null, resets_in_seconds: resetsIn ?? (resetsAt ? Math.max(0, resetsAt - Date.now() / 1000) : null) }

const fetchLiveUsage = async () => {
  const ctx = await getAuthContext()
  if (ctx.mode !== 'chatgpt') throw new Error('当前不是 ChatGPT 登录,没有额度接口')
  const headers = { Authorization: `Bearer ${ctx.accessToken}`, 'User-Agent': 'codex-cli' }
  if (ctx.accountId) headers['ChatGPT-Account-Id'] = ctx.accountId
  const r = await fetch('https://chatgpt.com/backend-api/wham/usage', { headers, signal: AbortSignal.timeout(8000) })
  if (!r.ok) throw new Error(`额度接口返回 HTTP ${r.status}`)
  const j = await r.json()
  const rl = j.rate_limit || {}
  const w = (x) => (x ? normWindow(Math.round((x.limit_window_seconds || 0) / 60), x.used_percent, x.reset_at, x.reset_after_seconds) : null)
  return {
    source: 'live',
    plan: j.plan_type || null,
    limit_reached: !!rl.limit_reached,
    primary: w(rl.primary_window),
    secondary: w(rl.secondary_window),
    credits: j.credits ? { has_credits: !!j.credits.has_credits, unlimited: !!j.credits.unlimited, balance: j.credits.balance ?? null } : null,
  }
}

let usageCache = { at: 0, data: null }
const getUsage = async () => {
  if (!hasAuth()) throw new Error(LOGIN_HINT)
  if (usageCache.data && Date.now() - usageCache.at < 30000) return usageCache.data
  const data = await fetchLiveUsage()
  usageCache = { at: Date.now(), data }
  return data
}

const fmtDur = (sec) => {
  if (sec == null) return '?'
  const s = Math.max(0, Math.round(sec))
  const d = Math.floor(s / 86400)
  const h = Math.floor((s % 86400) / 3600)
  const m = Math.floor((s % 3600) / 60)
  return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`
}
const winLabel = (min) => (!min ? '窗口 / window' : min === 10080 ? '每周 / weekly' : min % 1440 === 0 ? `${min / 1440} 天 / ${min / 1440}-day` : `${min / 60} 小时 / ${min / 60}-hour`)

const usageText = (u) => {
  const lines = [`**Codex 额度 / quota** · ${u.plan || '?'} 套餐${u.limit_reached ? ' · ⚠️ 已达上限 / limit reached' : ''}`, '']
  for (const w of [u.primary, u.secondary]) {
    if (w) lines.push(`- ${winLabel(w.window_minutes)}:已用 / used **${w.used_percent}%** · ${fmtDur(w.resets_in_seconds)} 后重置 / resets in`)
  }
  if (u.credits) lines.push(`- 额外点数 / credits:${u.credits.unlimited ? '无限 / unlimited' : u.credits.has_credits ? u.credits.balance : '无 / none'}`)
  lines.push('', '_数据:实时 / live_')
  lines.push('_这是 ChatGPT 账号的总额度,所有用户共用。 / Account-wide quota, shared by all users._')
  return lines.join('\n')
}

const respondText = (res, body, text) => {
  const id = `chatcmpl-${randomUUID()}`
  const created = Math.floor(Date.now() / 1000)
  const model = body.model
  if (body.stream === true) {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
    const c = (delta, finish = null) => `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
    res.write(c({ role: 'assistant', content: '' }))
    res.write(c({ content: text }))
    res.write(c({}, 'stop'))
    return res.end('data: [DONE]\n\n')
  }
  json(res, 200, { id, object: 'chat.completion', created, model, choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } })
}

const usageChat = async (res, body) => {
  const last = [...body.messages].reverse().find((m) => m.role === 'user')
  if (/^\s*###\s*Task:/i.test(partText(last?.content))) return respondText(res, body, 'Codex quota')
  try {
    return respondText(res, body, usageText(await getUsage()))
  } catch (e) {
    return respondText(res, body, `⚠️ ${e.message || e}`)
  }
}

// ---------- /v1/responses 直连透传(VS Code Codex 扩展 / Codex CLI)----------
const prepareResponsesPayload = (body, mode) => {
  const payload = { ...body }
  payload.model = resolveModel(body.model)

  if (typeof payload.input === 'string') {
    payload.input = [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: payload.input }] }]
  } else if (payload.input == null) {
    payload.input = []
  }

  if (payload.reasoning_effort && !payload.reasoning) {
    const effort = pickEffort(body, payload.model)
    if (effort) payload.reasoning = { effort }
  }
  delete payload.reasoning_effort

  if (mode === 'chatgpt') {
    payload.store = false
    payload.stream = true
    if (typeof payload.instructions !== 'string' || !payload.instructions.trim()) {
      payload.instructions = DEFAULT_INSTRUCTIONS
    }
    // ChatGPT Codex 后端为无状态接口,拒绝这些 OpenAI Platform 专属字段
    delete payload.previous_response_id
    delete payload.max_output_tokens
    delete payload.max_completion_tokens
    delete payload.temperature
    delete payload.top_p
    delete payload.user
    delete payload.safety_identifier
    delete payload.prompt_cache_retention
  }
  return payload
}

const forwardUpstreamError = async (res, upstreamRes) => {
  let raw = ''
  try {
    raw = await upstreamRes.text()
  } catch {
    /* ignore */
  }
  if (upstreamRes.status === 401) {
    return err(res, 401, friendlyError(raw || 'unauthorized'), 'authentication_error')
  }
  const ct = upstreamRes.headers.get('content-type') || ''
  if (ct.includes('application/json') && raw.trim().startsWith('{')) {
    res.writeHead(upstreamRes.status, { 'content-type': 'application/json' })
    return res.end(raw)
  }
  return err(res, upstreamRes.status || 502, raw.slice(0, 500) || `upstream HTTP ${upstreamRes.status}`, 'upstream_error')
}

const responses = async (req, res) => {
  let body
  try {
    body = JSON.parse(await readBody(req))
  } catch (e) {
    return err(res, 400, `invalid JSON body: ${e.message}`)
  }

  const who = identify(req, body)
  const wantStream = body.stream === true
  const t0 = Date.now()

  const ac = new AbortController()
  const timeout = setTimeout(() => ac.abort(new Error('upstream timeout')), TIMEOUT_MS)
  let clientGone = false
  let slotWait = acquireSlot()
  res.on('close', () => {
    if (!res.writableEnded) {
      clientGone = true
      slotWait?.cancel()
      ac.abort(new Error('client disconnected'))
    }
  })

  let release
  let queueMs = 0
  try {
    const tw = Date.now()
    release = await slotWait.promise
    queueMs = Date.now() - tw
    slotWait = null
  } catch {
    clearTimeout(timeout)
    return err(res, 429, `服务繁忙,排队超过 ${Math.round(QUEUE_TIMEOUT_MS / 1000)} 秒`, 'rate_limit_error')
  }
  if (clientGone) {
    clearTimeout(timeout)
    release()
    return
  }

  let finalResponse = null
  let usage = null
  let ok = false
  let model = resolveModel(body.model)
  try {
    const ctxPreview = await getAuthContext()
    const payload = prepareResponsesPayload(body, ctxPreview.mode)
    model = payload.model

    const { upstreamRes } = await callUpstream(payload, req.headers, ac.signal)
    if (!upstreamRes.ok) {
      console.error(`[codex] responses upstream HTTP ${upstreamRes.status} model=${model}`)
      return await forwardUpstreamError(res, upstreamRes)
    }

    const ct = upstreamRes.headers.get('content-type') || ''
    if (!ct.includes('text/event-stream')) {
      const raw = await upstreamRes.text()
      ok = true
      res.writeHead(200, { 'content-type': ct || 'application/json' })
      return res.end(raw)
    }

    if (wantStream) {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      })
      await readUpstreamSse(
        upstreamRes,
        (_evName, data) => {
          if (!data || data === '[DONE]') return
          try {
            const j = JSON.parse(data)
            if (j.type === 'response.completed' || j.type === 'response.incomplete') {
              finalResponse = j.response || null
              usage = finalResponse?.usage || null
              ok = j.type === 'response.completed'
            } else if (j.type === 'response.failed') {
              finalResponse = j.response || null
              ok = false
            }
          } catch {
            /* ignore non-JSON SSE */
          }
        },
        (rawChunk) => {
          if (!clientGone) res.write(rawChunk)
        },
      )
      if (!clientGone && !res.writableEnded) res.end()
    } else {
      let failureMsg = ''
      await readUpstreamSse(upstreamRes, (_evName, data) => {
        if (!data || data === '[DONE]') return
        try {
          const j = JSON.parse(data)
          if (j.type === 'response.completed' || j.type === 'response.incomplete') {
            finalResponse = j.response || null
            usage = finalResponse?.usage || null
            ok = true
          } else if (j.type === 'response.failed') {
            finalResponse = j.response || null
            failureMsg = j.response?.error?.message || j.error?.message || 'response failed'
          } else if (j.type === 'error') {
            failureMsg = j.error?.message || j.message || failureMsg
          }
        } catch {
          /* ignore */
        }
      })
      if (clientGone) return
      if (!finalResponse) {
        return err(res, 502, friendlyError(failureMsg || 'upstream stream ended without response.completed'), 'upstream_error')
      }
      json(res, 200, finalResponse)
    }
  } catch (e) {
    if (!clientGone) {
      const msg = friendlyError(e.message || e)
      console.error(`[codex] responses error: ${msg}`)
      if (!res.headersSent) err(res, 502, msg, 'upstream_error')
      else if (!res.writableEnded) res.end()
    }
  } finally {
    clearTimeout(timeout)
    release()
    console.log(
      JSON.stringify({
        t: new Date().toISOString(),
        ep: 'responses',
        user: who.label,
        uid: who.userId,
        model,
        stream: wantStream,
        queue_ms: queueMs,
        ms: Date.now() - t0,
        in: usage?.input_tokens ?? null,
        out: usage?.output_tokens ?? null,
        ok,
        aborted: clientGone || undefined,
      }),
    )
  }
}

// ---------- /v1/chat/completions 协议适配(Open WebUI 等)----------
const toResponsesUserContent = (content) => {
  if (typeof content === 'string') return [{ type: 'input_text', text: content }]
  if (!Array.isArray(content)) return [{ type: 'input_text', text: '' }]
  const parts = []
  for (const p of content) {
    if (!p) continue
    if (p.type === 'text' || p.type === 'input_text') {
      parts.push({ type: 'input_text', text: String(p.text || '') })
    } else if (p.type === 'image_url') {
      const url = typeof p.image_url === 'string' ? p.image_url : p.image_url?.url
      if (url) parts.push({ type: 'input_image', image_url: url })
    } else if (p.type === 'input_image' && p.image_url) {
      parts.push({ type: 'input_image', image_url: p.image_url })
    }
  }
  return parts.length ? parts : [{ type: 'input_text', text: '' }]
}

const chatToResponsesPayload = (body, mode) => {
  const msgs = body.messages || []
  const sysTexts = msgs.filter(isSys).map((m) => partText(m.content)).filter(Boolean)
  const input = []

  for (const m of msgs) {
    if (!m || isSys(m)) continue
    if (m.role === 'user') {
      input.push({ type: 'message', role: 'user', content: toResponsesUserContent(m.content) })
    } else if (m.role === 'assistant') {
      const txt = partText(m.content)
      if (txt) {
        input.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: txt }] })
      }
      if (Array.isArray(m.tool_calls)) {
        for (const tc of m.tool_calls) {
          if (!tc) continue
          input.push({
            type: 'function_call',
            call_id: tc.id || `call_${randomUUID().slice(0, 12)}`,
            name: tc.function?.name || tc.name || '',
            arguments: typeof tc.function?.arguments === 'string' ? tc.function.arguments : JSON.stringify(tc.function?.arguments ?? {}),
          })
        }
      }
    } else if (m.role === 'tool') {
      input.push({
        type: 'function_call_output',
        call_id: m.tool_call_id || m.call_id || '',
        output: typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? ''),
      })
    }
  }

  const model = resolveModel(body.model)
  const payload = {
    model,
    instructions: sysTexts.length ? sysTexts.join('\n\n') : DEFAULT_INSTRUCTIONS,
    input,
    stream: true,
    store: false,
  }

  const effort = pickEffort(body, model)
  if (effort) payload.reasoning = { effort, summary: 'auto' }

  if (Array.isArray(body.tools) && body.tools.length) {
    payload.tools = body.tools.map((t) => {
      if (t?.type === 'function' && t.function) {
        return {
          type: 'function',
          name: t.function.name,
          ...(t.function.description != null ? { description: t.function.description } : {}),
          ...(t.function.parameters != null ? { parameters: t.function.parameters } : {}),
          ...(t.function.strict != null ? { strict: t.function.strict } : {}),
        }
      }
      return t
    })
  }
  if (body.tool_choice != null) {
    if (typeof body.tool_choice === 'string') {
      payload.tool_choice = body.tool_choice
    } else if (body.tool_choice?.type === 'function' && body.tool_choice.function?.name) {
      payload.tool_choice = { type: 'function', name: body.tool_choice.function.name }
    } else {
      payload.tool_choice = body.tool_choice
    }
  }
  if (typeof body.parallel_tool_calls === 'boolean') payload.parallel_tool_calls = body.parallel_tool_calls

  if (mode !== 'chatgpt') {
    if (typeof body.max_completion_tokens === 'number') payload.max_output_tokens = body.max_completion_tokens
    else if (typeof body.max_tokens === 'number') payload.max_output_tokens = body.max_tokens
  }
  return payload
}

const chat = async (req, res) => {
  let body
  try {
    body = JSON.parse(await readBody(req))
  } catch (e) {
    return err(res, 400, `invalid JSON body: ${e.message}`)
  }
  if (!Array.isArray(body.messages) || !body.messages.length) return err(res, 400, 'messages is required')
  if (body.model === USAGE_MODEL) return await usageChat(res, body)

  const who = identify(req, body)
  const reqModel = body.model || DEFAULT_MODEL
  const stream = body.stream === true
  const wantUsage = stream && body.stream_options?.include_usage === true
  const id = `chatcmpl-${randomUUID()}`
  const created = Math.floor(Date.now() / 1000)
  const t0 = Date.now()

  const ac = new AbortController()
  const timeout = setTimeout(() => ac.abort(new Error('upstream timeout')), TIMEOUT_MS)
  let clientGone = false
  let slotWait = acquireSlot()
  res.on('close', () => {
    if (!res.writableEnded) {
      clientGone = true
      slotWait?.cancel()
      ac.abort(new Error('client disconnected'))
    }
  })

  let release
  let queueMs = 0
  try {
    const tw = Date.now()
    release = await slotWait.promise
    queueMs = Date.now() - tw
    slotWait = null
  } catch {
    clearTimeout(timeout)
    return err(res, 429, `服务繁忙,排队超过 ${Math.round(QUEUE_TIMEOUT_MS / 1000)} 秒`, 'rate_limit_error')
  }
  if (clientGone) {
    clearTimeout(timeout)
    release()
    return
  }

  let upstreamModel = resolveModel(reqModel)
  let usage = null
  let ok = false
  let failure = ''
  const textParts = []
  const reasoningParts = []
  const toolCalls = [] // [{ id, type: 'function', function: { name, arguments }, _itemId, _hasDelta }]
  const toolIndexByItemId = new Map()
  const toolIndexByOutputIdx = new Map()

  const chunk = (delta, finish = null) =>
    `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model: reqModel, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
  let sentRole = false
  const send = (delta) => {
    if (!stream || clientGone) return
    if (!sentRole) {
      res.write(chunk({ role: 'assistant', content: '' }))
      sentRole = true
    }
    res.write(chunk(delta))
  }

  try {
    const ctxPreview = await getAuthContext()
    const payload = chatToResponsesPayload(body, ctxPreview.mode)
    upstreamModel = payload.model

    const { upstreamRes } = await callUpstream(payload, req.headers, ac.signal)
    if (!upstreamRes.ok) {
      console.error(`[codex] chat upstream HTTP ${upstreamRes.status} model=${upstreamModel}`)
      return await forwardUpstreamError(res, upstreamRes)
    }

    if (stream) {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      })
    }

    await readUpstreamSse(upstreamRes, (_evName, data) => {
      if (!data || data === '[DONE]') return
      let ev
      try {
        ev = JSON.parse(data)
      } catch {
        return
      }
      if (ev.type === 'response.output_text.delta' && typeof ev.delta === 'string') {
        textParts.push(ev.delta)
        send({ content: ev.delta })
      } else if ((ev.type === 'response.reasoning_summary_text.delta' || ev.type === 'response.reasoning_text.delta') && typeof ev.delta === 'string') {
        reasoningParts.push(ev.delta)
        send({ reasoning_content: ev.delta })
      } else if (ev.type === 'response.output_item.added' && ev.item?.type === 'function_call') {
        const idx = toolCalls.length
        const callId = ev.item.call_id || ev.item.id || `call_${randomUUID().slice(0, 12)}`
        const name = ev.item.name || ''
        toolCalls.push({ id: callId, type: 'function', function: { name, arguments: '' }, _itemId: ev.item.id, _hasDelta: false })
        if (ev.item.id) toolIndexByItemId.set(ev.item.id, idx)
        if (typeof ev.output_index === 'number') toolIndexByOutputIdx.set(ev.output_index, idx)
        send({ tool_calls: [{ index: idx, id: callId, type: 'function', function: { name, arguments: '' } }] })
      } else if (ev.type === 'response.function_call_arguments.delta' && typeof ev.delta === 'string') {
        const idx =
          (ev.item_id != null && toolIndexByItemId.has(ev.item_id) ? toolIndexByItemId.get(ev.item_id) : undefined) ??
          (typeof ev.output_index === 'number' && toolIndexByOutputIdx.has(ev.output_index) ? toolIndexByOutputIdx.get(ev.output_index) : undefined) ??
          toolCalls.length - 1
        if (idx >= 0 && toolCalls[idx]) {
          toolCalls[idx]._hasDelta = true
          toolCalls[idx].function.arguments += ev.delta
          send({ tool_calls: [{ index: idx, function: { arguments: ev.delta } }] })
        }
      } else if (ev.type === 'response.output_item.done' && ev.item?.type === 'function_call') {
        let idx =
          (ev.item.id && toolIndexByItemId.has(ev.item.id) ? toolIndexByItemId.get(ev.item.id) : undefined) ??
          (typeof ev.output_index === 'number' && toolIndexByOutputIdx.has(ev.output_index) ? toolIndexByOutputIdx.get(ev.output_index) : undefined)
        const argsStr = typeof ev.item.arguments === 'string' ? ev.item.arguments : JSON.stringify(ev.item.arguments ?? {})
        if (idx == null) {
          idx = toolCalls.length
          const callId = ev.item.call_id || ev.item.id || `call_${randomUUID().slice(0, 12)}`
          const name = ev.item.name || ''
          toolCalls.push({ id: callId, type: 'function', function: { name, arguments: argsStr }, _itemId: ev.item.id, _hasDelta: true })
          send({ tool_calls: [{ index: idx, id: callId, type: 'function', function: { name, arguments: argsStr } }] })
        } else if (!toolCalls[idx]._hasDelta && argsStr) {
          toolCalls[idx].function.arguments = argsStr
          send({ tool_calls: [{ index: idx, function: { arguments: argsStr } }] })
        }
      } else if (ev.type === 'response.completed' || ev.type === 'response.incomplete') {
        usage = ev.response?.usage || null
        ok = true
      } else if (ev.type === 'response.failed') {
        failure = ev.response?.error?.message || ev.error?.message || 'response failed'
      } else if (ev.type === 'error') {
        failure = ev.error?.message || ev.message || failure || 'upstream error'
      }
    })

    if (clientGone) return
    const u = usage
      ? {
          prompt_tokens: usage.input_tokens ?? 0,
          completion_tokens: usage.output_tokens ?? 0,
          total_tokens: usage.total_tokens ?? (usage.input_tokens ?? 0) + (usage.output_tokens ?? 0),
        }
      : { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }

    if (!ok && !textParts.length && !toolCalls.length) {
      const msg = friendlyError(failure || 'empty response from upstream')
      if (stream) {
        send({ content: `⚠️ codex 出错:${msg}` })
        res.write(chunk({}, 'stop'))
        return res.end('data: [DONE]\n\n')
      }
      return err(res, 502, msg, 'upstream_error')
    }

    ok = true
    const finishReason = toolCalls.length ? 'tool_calls' : 'stop'
    if (stream) {
      res.write(chunk({}, finishReason))
      if (wantUsage) {
        res.write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model: reqModel, choices: [], usage: u })}\n\n`)
      }
      return res.end('data: [DONE]\n\n')
    }

    const content = textParts.join('')
    const message = { role: 'assistant', content: content || (toolCalls.length ? null : '') }
    if (reasoningParts.length) message.reasoning_content = reasoningParts.join('')
    if (toolCalls.length) {
      message.tool_calls = toolCalls.map(({ id: tcId, type, function: fn }) => ({ id: tcId, type, function: fn }))
    }
    json(res, 200, { id, object: 'chat.completion', created, model: reqModel, choices: [{ index: 0, message, finish_reason: finishReason }], usage: u })
  } catch (e) {
    if (!clientGone) {
      const msg = friendlyError(e.message || e)
      console.error(`[codex] chat error: ${msg}`)
      if (stream && res.headersSent) {
        send({ content: `⚠️ codex 出错:${msg}` })
        res.write(chunk({}, 'stop'))
        res.end('data: [DONE]\n\n')
      } else if (!res.headersSent) {
        err(res, 502, msg, 'upstream_error')
      }
    }
  } finally {
    clearTimeout(timeout)
    release()
    console.log(
      JSON.stringify({
        t: new Date().toISOString(),
        ep: 'chat',
        user: who.label,
        uid: who.userId,
        chat: who.chatId || null,
        model: upstreamModel,
        stream,
        queue_ms: queueMs,
        ms: Date.now() - t0,
        in: usage?.input_tokens ?? null,
        out: usage?.output_tokens ?? null,
        tools: toolCalls.length || undefined,
        ok,
        aborted: clientGone || undefined,
      }),
    )
  }
}

// ---------- HTTP 服务与优雅退出 ----------
const DRAIN_MS = Number(env.DRAIN_MS || 120000)
let inflight = 0
let draining = false

const server = http.createServer(async (req, res) => {
  inflight++
  res.on('close', () => inflight--)
  if (draining) res.setHeader('connection', 'close')
  const p = (req.url || '').split('?')[0]
  if (p === '/health' || p === '/healthz') {
    return json(res, 200, { ok: true, mode: 'direct-proxy', running: active, queued: waiters.length, auth: hasAuth() })
  }
  if (API_KEY) {
    const got = (req.headers.authorization || '').replace(/^Bearer\s+/i, '')
    if (got !== API_KEY) return err(res, 401, 'invalid api key', 'authentication_error')
  }
  try {
    if (req.method === 'GET' && (p === '/v1/models' || p === '/models')) {
      if (hasAuth() && (!catalog || Date.now() - catalog.at > 3600000)) await refreshModels()
      return json(res, 200, { object: 'list', data: listModels() })
    }
    if (req.method === 'GET' && (p === '/v1/usage' || p === '/usage')) {
      try {
        const u = await getUsage()
        return json(res, 200, { ...u, text: usageText(u) })
      } catch (e) {
        return err(res, 502, String(e.message || e), 'upstream_error')
      }
    }
    if (req.method === 'POST' && (p === '/v1/responses' || p === '/responses')) return await responses(req, res)
    if (req.method === 'POST' && (p === '/v1/chat/completions' || p === '/chat/completions')) return await chat(req, res)
    return err(res, 404, `not found: ${req.method} ${p}`)
  } catch (e) {
    console.error(e)
    if (!res.headersSent) err(res, 500, String(e.message || e), 'server_error')
  }
})

// 明确拒绝 WebSocket 升级,让新版 Codex 客户端立刻回退到 HTTP SSE(/v1/responses),避免连接挂起
server.on('upgrade', (_req, socket) => {
  socket.write('HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
  socket.destroy()
})

const drain = (sig) => {
  if (draining) return
  draining = true
  console.log(`${sig}: draining ${inflight} in-flight request(s), up to ${Math.round(DRAIN_MS / 1000)}s`)
  server.close()
  server.closeIdleConnections?.()
  const poll = setInterval(() => {
    server.closeIdleConnections?.()
    if (inflight === 0) {
      clearInterval(poll)
      console.log('drained, exiting')
      process.exit(0)
    }
  }, 300)
  setTimeout(() => {
    console.log(`drain timeout, exiting with ${inflight} request(s) still running`)
    process.exit(0)
  }, DRAIN_MS)
}
process.on('SIGTERM', () => drain('SIGTERM'))
process.on('SIGINT', () => drain('SIGINT'))

server.listen(PORT, '0.0.0.0', () =>
  console.log(`codex-api listening on :${PORT}, mode=direct-proxy, models=${listModels().length}, auth=${hasAuth()}`),
)
