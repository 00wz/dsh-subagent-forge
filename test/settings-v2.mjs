// Exercise the real prefix handler with a scoped webServer and a Loader double.
// This test never opens the DSH profile or registers a network listener.
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { registerSettingsBridge, saveModels } from '../lib/http.js'

const owner = { principal: { kind: 'owner' } }
const old = { models: [{ route: 'old/route', description: 'legacy' }], blockBuiltinDelegation: false }
const desired = { models: [{ route: 'provider/new', description: 'тест' }] }

function fixture () {
  const entry = { id: 'forge' }
  const raw = { toolName: 'custom_spawn', blockBuiltinDelegation: true, futureSetting: { keep: true } }
  let config = old
  let route
  const writes = []
  const instance = {
    currentConfig: () => config,
    reconfigure: () => assert.fail('settings must never reconfigure the old instance'),
  }
  const editor = {
    async edit (target, change) {
      assert.equal(target, entry)
      writes.push(change(raw, {}))
      config = undefined // Loader retires the old instance before resolving.
    },
  }
  const webServer = { register (value) { route = value; return () => { route = undefined } } }
  const ctx = {
    fiber: { entry },
    get: key => key === 'configEditor' ? editor : undefined,
    inject (dependencies, mount) {
      assert.deepEqual(dependencies, ['webServer'])
      let dispose
      mount({
        fiber: {},
        get: key => key === 'webServer' ? webServer : undefined,
        effect: setup => { dispose = setup() },
      })
      return { dispose }
    },
  }
  const release = registerSettingsBridge(ctx, instance)
  assert.equal(route.auth, 'required')
  async function request (value, { peer = owner, headers, url = '/config', text } = {}) {
    const req = new Readable({ read () {} })
    req.method = value === undefined ? 'GET' : 'POST'
    req.url = route.path + url
    req.headers = { host: '127.0.0.1:8080', origin: 'http://127.0.0.1:8080', 'content-type': 'application/json', ...headers }
    let status
    let body
    const result = route.handler(req, {
      writeHead (value) { status = value },
      end (data) { body = JSON.parse(data) },
    }, peer)
    if (value !== undefined) req.push(text ?? JSON.stringify({ value }))
    req.push(null)
    await result
    return { status, body }
  }
  return { ctx, instance, raw, writes, editor, request, release }
}

{
  const f = fixture()
  assert.deepEqual(await f.request(), { status: 200, body: { value: { models: old.models } } })
  let finish
  const deferred = new Promise(resolve => { finish = resolve })
  let started
  const editing = new Promise(resolve => { started = resolve })
  const edit = f.editor.edit
  f.editor.edit = async (...args) => { await edit(...args); started(); await deferred }
  let completed = false
  const pending = f.request({ models: [
    { route: ' ' }, { route: ' provider/new ', description: 'тест' }, { route: 'provider/new' },
  ] }).then(result => { completed = true; return result })
  await editing
  assert.equal(completed, false)
  assert.deepEqual(f.writes, [{ ...f.raw, ...desired }], 'keep raw Loader fields, not effective legacy overrides')
  assert.equal(f.instance.currentConfig(), undefined)
  await f.release()
  finish()
  assert.deepEqual(await pending, { status: 200, body: { value: desired } })
  console.log('PASS model-only write uses owner Loader entry and survives asynchronous remount')
}
{
  const f = fixture()
  for (const peer of [null, { principal: { kind: 'member' } }, { ...owner, signal: { aborted: true } }]) {
    assert.equal((await f.request(undefined, { peer })).status, 403)
    assert.equal((await f.request(undefined, { peer, url: '/catalog' })).status, 403)
    assert.equal((await f.request(desired, { peer })).status, 403)
  }
  for (const headers of [{ host: 'example.com' }, { origin: 'null' }, { 'sec-fetch-site': 'cross-site' }]) {
    assert.equal((await f.request(desired, { headers })).status, 403)
  }
  assert.equal((await f.request(desired, { headers: { 'content-type': 'text/plain' } })).status, 415)
  assert.equal((await f.request(desired, { text: 'not JSON' })).status, 400)
  assert.equal((await f.request(desired, { text: 'x'.repeat(256 * 1024 + 1) })).status, 413)
  for (const invalid of [null, [], {}, { ...desired, canDelegate: true }, { ...desired, blockedTools: [] },
    { models: 'bad' }, { models: [null] }, { models: [{ route: 'no-provider' }] },
    { models: [{ route: 'p/m', description: 1 }] }, { models: [{ route: 'p/m', canDelegate: true }] }]) {
    assert.equal((await f.request(invalid)).status, 400)
  }
  assert.equal(f.writes.length, 0)
  await f.release()
  console.log('PASS access, origin, size, payload and policy validation reject writes before editing')
}
{
  const f = fixture()
  f.ctx.fiber.entry = undefined
  assert.equal((await f.request(desired)).body.code, 'FORGE_NO_EDITOR')
  f.ctx.fiber.entry = {}
  f.ctx.get = () => undefined
  assert.equal((await f.request(desired)).status, 503)
  assert.equal(f.writes.length, 0)
  await f.release()
}
{
  const f = fixture()
  f.editor.edit = async () => { throw new Error('higher layer overrides models') }
  const result = await f.request(desired)
  assert.equal(result.status, 500)
  assert.match(result.body.error, /higher layer overrides models/u)
  assert.equal(f.instance.currentConfig(), old)
  await f.release()
}
{
  const f = fixture()
  assert.deepEqual(await saveModels(f.ctx, f.instance, { models: [] }), { models: [] })
  assert.deepEqual(f.writes, [{ ...f.raw, models: [] }])
  await assert.rejects(saveModels(f.ctx, f.instance, desired), { code: 'FORGE_INACTIVE' })
  assert.equal(f.writes.length, 1)
  await f.release()
  console.log('PASS unavailable, rejected, empty-list and retired-instance scenarios')
}
