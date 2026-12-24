import { sanitize } from './config.js'
import { discoverModels } from './models.js'
import { disposeAll, once } from './registration.js'

const PREFIX = '/subagent-forge'
const MAX_BYTES = 256 * 1024

function send (res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
  })
  res.end(text)
}

function localOrigin (req) {
  try {
    const raw = String(req.headers.host ?? '')
    if (!raw || /[\\/?#@]/u.test(raw)) return undefined
    const url = new URL(`${req.socket?.encrypted ? 'https:' : 'http:'}//${raw}`)
    if (url.hostname === 'localhost' || url.hostname === '[::1]') return url.origin
    const parts = url.hostname.split('.')
    if (parts.length === 4 && parts[0] === '127' && parts.every(part => /^\d{1,3}$/u.test(part) && Number(part) <= 255)) return url.origin
  } catch { /* invalid Host */ }
  return undefined
}

function readBody (req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      size += buffer.length
      if (size > MAX_BYTES) {
        // Drain without retaining more data; destroying the socket would also
        // prevent the client from receiving the 413 response.
        if (size - buffer.length <= MAX_BYTES) {
          reject(Object.assign(new Error('request body is too large'), { code: 'FORGE_TOO_LARGE' }))
        }
        return
      }
      chunks.push(buffer)
    })
    req.on('end', () => {
      if (size > MAX_BYTES) return
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))) } catch (error) { reject(error) }
    })
    req.on('error', reject)
    req.on('aborted', () => reject(new Error('request was aborted')))
  })
}

/** The page owns only models. Never persist defaults, legacy overrides, or
 * permission settings from a stale browser snapshot over the Loader entry. */
export async function saveModels (ctx, instance, value) {
  const current = instance.currentConfig()
  if (current === undefined) throw Object.assign(new Error('the plugin is not active'), { code: 'FORGE_INACTIVE' })
  if (!Array.isArray(value?.models) || Object.keys(value).some(key => key !== 'models') ||
    value.models.some(row => typeof row?.route !== 'string' ||
      (row.description !== undefined && typeof row.description !== 'string') ||
      Object.keys(row).some(key => key !== 'route' && key !== 'description'))) {
    throw Object.assign(new Error('expected only models: [{ route, description }]'), { code: 'FORGE_INVALID_CONFIG' })
  }
  const { models } = sanitize({ ...current, models: value.models })
  const entry = ctx.fiber?.entry
  const editor = ctx.get('configEditor')
  if (entry == null || typeof editor?.edit !== 'function') {
    throw Object.assign(new Error('Config Editor is unavailable in this profile'), { code: 'FORGE_NO_EDITOR' })
  }
  // edit resolves after reconciliation; the instance serving this POST can be
  // disposed by then. Use the validated write, not a read from that instance.
  await editor.edit(entry, raw => ({ ...raw, models }))
  return { models }
}

function createHandler (ctx, target, instance) {
  return async (req, res, peer) => {
    const origin = localOrigin(req)
    if (origin === undefined || peer?.principal?.kind !== 'owner' || peer.signal?.aborted) return send(res, 403, { error: 'not allowed' })
    const config = instance.currentConfig()
    if (config === undefined) return send(res, 503, { error: 'the plugin is not active' })
    const path = new URL(req.url ?? '/', 'http://localhost').pathname.slice(PREFIX.length) || '/'
    if (path === '/config' && req.method === 'GET') return send(res, 200, { value: { models: config.models } })
    if (path === '/catalog' && req.method === 'GET') {
      try {
        const models = await discoverModels(target)
        if (models === undefined) return send(res, 503, { error: 'the `llm` service is unavailable' })
        if (instance.currentConfig() === undefined) return send(res, 503, { error: 'the plugin is not active' })
        return send(res, 200, { value: { models } })
      } catch (error) { return send(res, 503, { error: `cannot read model catalog: ${error.message}` }) }
    }
    if (path === '/config' && req.method === 'POST') {
      // Host validation is not CSRF protection. Browsers must send a same-origin
      // JSON request; deliberate nonbrowser JSON clients may omit Origin.
      if (req.headers['sec-fetch-site'] === 'cross-site' ||
        (req.headers.origin !== undefined && req.headers.origin !== origin)) {
        return send(res, 403, { error: 'cross-origin configuration writes are not allowed' })
      }
      if (String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase() !== 'application/json') {
        return send(res, 415, { error: 'configuration writes require application/json' })
      }
      try {
        let body
        try { body = await readBody(req) } catch (error) {
          if (error.code === 'FORGE_TOO_LARGE') return send(res, 413, { error: error.message })
          return send(res, 400, { error: 'invalid JSON request' })
        }
        if (body?.value === null || typeof body?.value !== 'object' || Array.isArray(body.value)) {
          return send(res, 400, { error: 'the request body must be {"value": {…}}' })
        }
        if (peer.signal?.aborted) return send(res, 403, { error: 'not allowed' })
        return send(res, 200, { value: await saveModels(ctx, instance, body.value) })
      } catch (error) {
        const code = error?.code
        if (code === 'FORGE_INVALID_CONFIG') return send(res, 400, { code, error: error.message })
        if (code === 'FORGE_NO_EDITOR' || code === 'FORGE_INACTIVE') return send(res, 503, { code, error: error.message })
        return send(res, 500, { error: `cannot update configuration: ${error?.message ?? String(error)}` })
      }
    }
    return send(res, 404, { error: 'not found' })
  }
}

/** ctx.inject returns a Fiber (not a disposer). Own both the immediate route
 * releases and that fiber's asynchronous disposal, including pending injection. */
export function registerSettingsBridge (ctx, instance) {
  let closed = false
  const routes = new Set()
  const fiber = ctx.inject(['webServer'], (scoped) => {
    if (closed || instance.currentConfig() === undefined) return
    const target = scoped ?? ctx
    const webServer = target.get('webServer') ?? target.webServer
    if (webServer === undefined || typeof webServer.register !== 'function') return
    target.effect(() => {
      // The injected webServer scope owns the route, but only the original
      // plugin scope owns the Loader entry that Config Editor may modify.
      const release = once(webServer.register({ kind: 'prefix', path: PREFIX, auth: 'required', handler: createHandler(ctx, target, instance) }))
      routes.add(release)
      return once(() => { routes.delete(release); return release() })
    })
  })
  return once(() => {
    closed = true
    const cleanup = [() => fiber.dispose(), ...routes]
    routes.clear()
    return disposeAll(cleanup)
  })
}
