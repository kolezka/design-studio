import { spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, watchFile, unwatchFile } from 'node:fs'
import { request } from 'node:http'
import { join } from 'node:path'

/** Where the canvas is served inside the DSH web app: `/design-studio/<session id>/`. */
export const CANVAS_PREFIX = '/design-studio'

const SERVICES = ['webServer', 'connection', 'sessions', 'workingDirectory']
const CANVAS_ADDRESS = /http:\/\/127\.0\.0\.1:(\d+)\//
const CANVAS_PAGE = /^\/(\?|$)/
const DRAFT_SANDBOX = 'sandbox allow-scripts'
const PASSED_HEADERS = ['content-type', 'cache-control', 'content-security-policy', 'x-content-type-options']
const IDLE_MS = 5 * 60_000
const MAX_PROMPT = 8000
const MAX_BODY = 64 * 1024
const DRAFT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/
const WORKSPACE_PATH = '/api/workspace'
/** Accepted prompt ids remembered across all sessions, oldest dropped first. */
const ACCEPTED = 1000
// Keyed by session and prompt id: a retry after a lost response is acknowledged, not steered again.
const accepted = new Map()
/** Must match ADAPTER_KEY_ENV in src/cli/canvas.ts. */
const ADAPTER_KEY_ENV = 'DESIGN_STUDIO_CANVAS_KEY'

/**
 * Serves each session's design canvas under the DSH origin, behind the DSH login.
 * The canvas itself stays a loopback-only Bun process; this only forwards to it.
 */
export function serveCanvas(ctx, pluginRoot) {
  // The root agent of each session, so a prompt typed on its canvas can steer it.
  const agents = new Map()
  ctx.on?.('agent/created', ({ agent }) => {
    if (agent?.session?.header?.origin !== 'subagent') agents.set(agent.session.header.id, agent)
  })
  ctx.on?.('agent/disposed', ({ agent }) => {
    if (agents.get(agent?.session?.header?.id) === agent) agents.delete(agent.session.header.id)
  })
  ctx.inject(SERVICES, (sub) => {
    sub.effect(() => {
      const canvases = new Canvases(join(pluginRoot, 'bin', 'design-studio'))
      const unregister = sub.webServer.register({
        kind: 'prefix',
        path: CANVAS_PREFIX,
        // A failure here must end this one response, not reach the host as an unhandled rejection.
        handler: (req, res) => respond(sub, canvases, agents, req, res).catch(() => (res.headersSent ? res.destroy() : end(res, 500))),
      })
      return () => {
        unregister()
        canvases.stopAll()
      }
    }, 'design-studio: canvas route')
  })
}

async function respond(ctx, canvases, agents, req, res) {
  const rejection = ctx.connection.requestRejection(req)
  if (rejection !== undefined) return end(res, rejection)

  const url = new URL(String(req.url), 'http://localhost')
  const match = /^\/design-studio\/([^/]+)(\/.*)$/.exec(url.pathname)
  if (match !== null && match[2] === '/api/prompt') return prompt(ctx, agents, sessionIdFrom(match[1]), req, res)
  const workspace = match !== null && match[2] === WORKSPACE_PATH
  if (workspace) {
    const refusal = workspaceRefusal(req)
    if (refusal !== undefined) return end(res, ...refusal)
  } else if (req.method !== 'GET' && req.method !== 'HEAD') return end(res, 405, 'method not allowed', { allow: 'GET, HEAD' })
  if (match === null) return end(res, 404, 'not found')
  const session = ctx.sessions.get(sessionIdFrom(match[1]))
  if (session === undefined) return end(res, 404, 'unknown session')
  if (match[2] === '/api/chat') {
    // DSH shows the agent's answers in its own chat, so the canvas only needs to know it can send.
    return json(res, 200, { transport: agents.has(sessionIdFrom(match[1])) ? 'dsh' : null, messages: [] })
  }

  const base = join(ctx.workingDirectory.get(session), '.design')
  const id = sessionIdFrom(match[1])
  if (!/^[\w-]+$/.test(id)) return end(res, 404, 'invalid session')
  let root, brief
  const selection = join(base, 'sessions', id)
  try {
    brief = readFileSync(selection, 'utf8')
    if (brief === '@legacy') root = base
    else if (/^[a-z0-9][a-z0-9-]{0,79}$/.test(brief)) root = join(base, 'briefs', brief)
    else return end(res, 500, 'Invalid active design brief.')
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  const path = match[2]
  if (!root || !existsSync(join(root, 'drafts'))) {
    if (path !== '/') return end(res, 404, 'not found')
    return end(res, 200, emptyPage(root), { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  }

  let body
  if (workspace && req.method === 'POST') {
    body = await readBody(req, MAX_BODY)
    if (body === null) return end(res, 413, 'request too large')
  }
  let canvas
  try {
    canvas = await canvases.use(root)
  } catch (error) {
    return end(res, 502, `The design canvas did not start: ${error.message}`)
  }
  // Only the workspace route carries the canvas key, which the adapter alone holds; a browser-sent token is never passed on.
  if (workspace) forward(canvas, path + url.search, req, res, { key: canvas.key, body })
  else forward(canvas, path + url.search, req, res)
  if (path === '/events') {
    const changed = () => {
      let current
      try { current = readFileSync(selection, 'utf8') } catch { /* Missing or unreadable: recheck through the authenticated page. */ }
      if (current === brief || res.destroyed) return
      if (!res.headersSent) res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end('event: brief-changed\ndata: reload\n\n')
    }
    watchFile(selection, { persistent: false, interval: 500 }, changed)
    res.once('close', () => unwatchFile(selection, changed))
    changed()
  }
}

/**
 * A prompt typed on the canvas: it steers the session's agent, waking it when idle.
 * Only the canvas page on this origin may send one, as JSON, which a cross-site form cannot.
 */
async function prompt(ctx, agents, id, req, res) {
  if (req.method !== 'POST') return end(res, 405, 'method not allowed', { allow: 'POST' })
  if (req.headers.origin === undefined || req.headers.origin !== originOf(req)) return end(res, 403, 'forbidden origin')
  if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) return end(res, 415, 'expected JSON')
  if (ctx.sessions.get(id) === undefined) return end(res, 404, 'unknown session')
  const body = await readBody(req, MAX_BODY)
  let value
  try {
    value = JSON.parse(body ?? '')
  } catch {
    return json(res, 400, { ok: false, error: 'Invalid prompt.' })
  }
  const read = readPrompt(value)
  if (read === null) return json(res, 400, { ok: false, error: 'Invalid prompt.' })
  // From here to the steer nothing awaits, so a concurrent duplicate sees the record below.
  const key = `${id}\0${read.id}`
  const fingerprint = JSON.stringify([read.text, read.context])
  const seen = accepted.get(key)
  if (seen !== undefined) {
    if (seen !== fingerprint) return json(res, 409, { ok: false, error: 'A different prompt already used this id.' })
    return json(res, 200, { ok: true, transport: 'dsh', duplicate: true })
  }
  const agent = agents.get(id)
  // Not recorded: nothing was sent, so a retry with the same id may still go through.
  if (agent === undefined) return json(res, 503, { ok: false, error: 'This session has no running agent.' })
  agent.steer({ id: randomUUID(), role: 'user', content: [{ type: 'text', text: `${steerHeading(read.context)}\n${read.text}` }], source: { kind: 'user' } })
  accepted.set(key, fingerprint)
  if (accepted.size > ACCEPTED) accepted.delete(accepted.keys().next().value)
  return json(res, 200, { ok: true, transport: 'dsh' })
}

/** The same checks as `readPromptRequest` in src/shared/chat.ts, which this plain-JavaScript host cannot import. */
function readPrompt(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  if (typeof value.id !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(value.id) || typeof value.text !== 'string') return null
  const text = value.text.trim()
  const context = value.context
  if (!text || text.length > MAX_PROMPT || context === null || typeof context !== 'object' || Array.isArray(context)) return null
  // Exactly one scope: a project prompt that also names a draft is ambiguous and refused.
  if ('scope' in context) {
    if (context.scope !== 'project' || 'target' in context || 'draft' in context || 'version' in context) return null
    return { id: value.id, text, context: { scope: 'project' } }
  }
  if (!isDraftName(context.target) || !isDraftName(context.draft) || !Number.isSafeInteger(context.version) || context.version < 0) return null
  return { id: value.id, text, context: { target: context.target, draft: context.draft, version: context.version } }
}

/** Only a string: `String(undefined)` is "undefined", which the name pattern would accept. */
function isDraftName(value) {
  return typeof value === 'string' && DRAFT_NAME.test(value)
}

/** The agent learns the scope from the adapter's own line, not only from text the page wrote. */
function steerHeading(context) {
  if (context.scope === 'project') return 'Message from the design canvas (scope: project, no draft open):'
  return `Message from the design canvas (draft ${context.target}/${context.draft} v${context.version}):`
}

function originOf(req) {
  const forwarded = String(req.headers['x-forwarded-proto'] ?? '').split(',')[0].trim()
  const protocol = forwarded || (req.socket?.encrypted ? 'https' : 'http')
  return `${protocol}://${req.headers.host}`
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let body = ''
    req.setEncoding('utf8')
    req.on('data', (chunk) => {
      body += chunk
      if (body.length > limit) {
        req.destroy()
        resolve(null)
      }
    })
    req.on('end', () => resolve(body))
    req.on('error', reject)
  })
}

function json(res, status, value) {
  return end(res, status, JSON.stringify(value), { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
}

/** The session id from the address, or '' (no such session) when it is not valid percent-encoding. */
function sessionIdFrom(segment) {
  try {
    return decodeURIComponent(segment)
  } catch {
    return ''
  }
}

/**
 * Who may read or change completion state: the DSH login already passed, and the call must come
 * from the canvas page on this origin. A POST needs a matching Origin and a JSON body, which a
 * cross-site form cannot send; a GET is refused when the browser says another site made it.
 */
function workspaceRefusal(req) {
  if (req.method === 'GET' || req.method === 'HEAD') {
    if (req.headers.origin !== undefined && req.headers.origin !== originOf(req)) return [403, 'forbidden origin']
    if (req.headers['sec-fetch-site'] === 'cross-site') return [403, 'forbidden origin']
    return undefined
  }
  if (req.method !== 'POST') return [405, 'method not allowed', { allow: 'GET, HEAD, POST' }]
  if (req.headers.origin === undefined || req.headers.origin !== originOf(req)) return [403, 'forbidden origin']
  if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) return [415, 'expected JSON']
  return undefined
}

function forward(canvas, path, req, res, { key, body } = {}) {
  const authority = `127.0.0.1:${canvas.port}`
  const headers = { host: authority, accept: req.headers.accept ?? '*/*' }
  if (key !== undefined) {
    // The canvas checks Origin against its own loopback host, which is what a page served by it would send.
    headers['x-design-studio-token'] = key
    headers.origin = `http://${authority}`
    if (body !== undefined) {
      headers['content-type'] = 'application/json'
      headers['content-length'] = Buffer.byteLength(body)
    }
  }
  const upstream = request(
    { host: '127.0.0.1', port: canvas.port, method: req.method, path, headers },
    (reply) => {
      const headers = {}
      for (const name of PASSED_HEADERS) if (reply.headers[name] !== undefined) headers[name] = reply.headers[name]
      // Drafts are scripted HTML and must never run with the DSH origin, so only the canvas page itself is left unsandboxed.
      if (!CANVAS_PAGE.test(path)) headers['content-security-policy'] = DRAFT_SANDBOX
      res.writeHead(reply.statusCode ?? 502, headers)
      reply.pipe(res)
    },
  )
  upstream.on('error', () => (res.headersSent ? res.destroy() : end(res, 502, 'The design canvas is not answering.')))
  res.on('close', () => {
    upstream.destroy()
    canvas.release()
  })
  upstream.end(body)
}

function end(res, status, body = '', headers = { 'content-type': 'text/plain; charset=utf-8' }) {
  res.writeHead(status, headers)
  res.end(body)
}

/**
 * No drafts in this session's brief yet. The user can ask about the project or ask for the first
 * variant; both go to the same authenticated `api/prompt` as a project prompt. It never looks
 * for legacy drafts, and it reloads only once drafts exist and the user is not typing.
 */
function emptyPage(root) {
  const where = (root ? join(root, 'drafts') : 'design-studio brief new <slug>').replace(/[&<>"]/g, (char) => `&#${char.charCodeAt(0)};`)
  return `<!doctype html><meta charset="utf-8"><title>Design Studio</title>
<body data-empty-canvas style="font:14px system-ui;margin:2rem;max-width:40rem;color:#555;color-scheme:light dark">
<p>No drafts yet. Describe the first variant, or ask a question about the project.</p>
<form id="chat"><label for="message">Message</label><br>
<textarea id="message" rows="4" style="width:100%;box-sizing:border-box;font:inherit" maxlength="${MAX_PROMPT}"></textarea>
<p><button id="firstVariant" type="submit" value="new-variant">Create the first variant</button>
<button id="ask" type="submit" value="question">Ask about the project</button></p>
<p id="status" role="status" aria-live="polite"></p></form>
<p><code>${where}</code></p>
<script>
const form = document.getElementById('chat'), message = document.getElementById('message'), status = document.getElementById('status')
let sending = false
// Counts every edit, and every edit, focus or send: a reply or refresh check is stale once either moved.
let edits = 0, activity = 0
// The id of a prompt the adapter may have steered without the reply arriving, so a retry is not steered twice.
let unconfirmed = null
message.addEventListener('input', () => { edits++; activity++ })
message.addEventListener('focus', () => activity++)
function messageId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => b.toString(16).padStart(2, '0')).join('')
}
function promptText(newVariant, description) {
  if (!newVariant) return 'About this design project (no draft open):\\n' + description
  return ['Please create the first variant of this design project: a new design direction as new drafts, each with "variant" set in meta.json.', 'Do not change existing drafts.', 'Direction: ' + description].join('\\n')
}
form.addEventListener('submit', async (event) => {
  event.preventDefault()
  const description = message.value.trim()
  if (!description || sending) return
  sending = true
  activity++
  const sentEdits = edits
  status.textContent = 'Sending...'
  try {
    const text = promptText(event.submitter?.value === 'new-variant', description)
    if (unconfirmed?.text !== text) unconfirmed = { id: messageId(), text }
    const response = await fetch('api/prompt', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: unconfirmed.id, text, context: { scope: 'project' } }) })
    const result = await response.json().catch(() => ({}))
    if (!response.ok || !result.ok) throw new Error(result.error || 'HTTP ' + response.status)
    unconfirmed = null
    // Text typed while it was sending is a new message, even if it matches the sent one again.
    if (edits === sentEdits) message.value = ''
    status.textContent = 'Sent to the agent.'
  } catch (error) {
    // The text stays in the box for a retry.
    status.textContent = 'Not sent: ' + error.message
  } finally {
    sending = false
  }
})
const busy = () => sending || message.value.trim() || document.activeElement === message
setInterval(async () => {
  if (busy()) return
  const before = activity
  try {
    const page = await fetch(location.href, { cache: 'no-store' })
    const ready = page.ok && !(await page.text()).includes('data-empty-canvas')
    // The user may have typed, focused or sent while the check was out; the next tick tries again.
    if (ready && !busy() && activity === before) location.reload()
  } catch {}
}, 5000)
</script>`
}

/** One `design-studio canvas` process per `.design` folder, stopped when nobody has it open. */
class Canvases {
  #cli
  #running = new Map()

  constructor(cli) {
    this.#cli = cli
  }

  async use(root) {
    const entry = this.#running.get(root) ?? this.#start(root)
    const port = await entry.port
    clearTimeout(entry.idle)
    entry.clients += 1
    return { port, key: entry.key, release: () => this.#release(entry) }
  }

  stopAll() {
    for (const entry of this.#running.values()) {
      clearTimeout(entry.idle)
      entry.child.kill()
    }
    this.#running.clear()
  }

  #start(root) {
    // A fresh key per child: it reaches the canvas only through its environment, never a page or a log.
    const key = randomBytes(24).toString('hex')
    const child = spawn('bun', [this.#cli, 'canvas', '--dir', root, '--port', '0', '--no-channel'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, [ADAPTER_KEY_ENV]: key },
    })
    const forget = () => {
      if (this.#running.get(root) === entry) this.#running.delete(root)
    }
    const entry = { child, key, clients: 0, idle: undefined, port: undefined, forget }
    entry.port = new Promise((resolve, reject) => {
      let printed = ''
      let complaint = ''
      child.stdout.on('data', (chunk) => {
        printed += chunk
        const address = CANVAS_ADDRESS.exec(printed)
        if (address !== null) resolve(Number(address[1]))
      })
      child.stderr.on('data', (chunk) => (complaint += chunk))
      child.on('error', (error) => {
        forget()
        reject(error)
      })
      child.on('exit', (code) => {
        forget()
        reject(new Error(complaint.trim() || `it exited with code ${code}`))
      })
    })
    // A failed start is reported to the request that asked; this keeps it from also crashing the host.
    entry.port.catch(() => {})
    this.#running.set(root, entry)
    return entry
  }

  #release(entry) {
    entry.clients -= 1
    if (entry.clients > 0) return
    entry.idle = setTimeout(() => {
      // Forget it first, so a request arriving now starts a fresh canvas instead of reaching a dying one.
      entry.forget()
      entry.child.kill()
    }, IDLE_MS)
    entry.idle.unref()
  }
}
