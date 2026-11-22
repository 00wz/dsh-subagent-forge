import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Readable } from 'node:stream'
import { createForge, apply } from '../index.js'
import { createStorage } from '../lib/storage.js'
import { makeCtx } from './harness.mjs'

async function request (route, { method = 'GET', body, host = '127.0.0.1:52856', headers = {}, encrypted = false } = {}) {
  const req = new Readable({ read () {} })
  req.method = method
  req.url = '/subagent-forge/config'
  req.headers = { host, 'content-type': 'application/json', ...headers }
  req.socket = { encrypted }
  let status
  let text
  const pending = route.handler(req, { writeHead: value => { status = value }, end: value => { text = value } })
  if (body !== undefined) req.push(JSON.stringify(body))
  req.push(null)
  await pending
  return { status, body: JSON.parse(text) }
}

export async function runBackendTests () {
  const stage = mkdtempSync(join(tmpdir(), 'dsh-forge-backend-'))
  let passed = 0
  let counter = 0
  const contexts = []
  function fixture (options = {}) {
    const storage = createStorage({ home: join(stage, `case-${counter++}`) })
    const ctx = makeCtx(options)
    contexts.push(ctx)
    return { ctx, storage, configFile: join(storage.root, 'config.json') }
  }
  async function check (label, test) {
    await test()
    passed += 1
    console.log(`PASS backend: ${label}`)
  }
  const base = { models: [{ route: 'provider/model', description: 'test route' }] }
  const noEffects = ctx => {
    assert.equal(ctx.registered.size, 0)
    assert.equal(ctx.guards.length, 0)
    assert.equal(ctx.routes.length, 0)
  }
  try {
    await check('restrictions and persona have dual ownership and reconfigure releases old masks', () => {
      const { ctx, storage } = fixture()
      storage.writeSpec('existing', { canDelegate: true, systemPrompt: 'custom persona' })
      const agent = ctx.makeAgent('existing')
      const instance = createForge(ctx, base, { storage })
      assert.equal(agent.masks.length, 3)
      assert.equal(agent.sections.get('deployment:persona-prefix').text, 'custom persona')
      instance.reconfigure({ ...base, blockBuiltinDelegation: false })
      assert.equal(agent.masks.length, 0)
      assert.equal(agent.sections.size, 1, 'persona replaced without duplicates')
      instance.reconfigure(base)
      assert.equal(agent.masks.length, 3, 'restrictions do not accumulate')
      instance.dispose()
      instance.dispose()
      assert.equal(agent.masks.length, 0)
      assert.equal(agent.sections.size, 0)
      noEffects(ctx)
      assert.equal(instance.currentConfig(), undefined)
      assert.throws(() => instance.reconfigure(base), /disposed/u)
      agent.dispose()
    })

    await check('agent disposal, same-id replacement and reload use exact object identity', () => {
      const { ctx, storage } = fixture()
      storage.writeSpec('child', { canDelegate: false, systemPrompt: 'persisted persona' })
      let instance = createForge(ctx, base, { storage })
      const old = ctx.makeAgent('child')
      assert.equal(old.masks.length, 6)
      old.dispose()
      assert.equal(old.masks.length, 0)
      assert.equal(old.sections.size, 0)
      const resumed = ctx.makeAgent('child')
      old.dispose()
      assert.equal(resumed.masks.length, 6)
      instance.dispose()
      assert.equal(resumed.masks.length, 0)
      assert.equal(resumed.sections.size, 0)
      instance = createForge(ctx, base, { storage })
      assert.equal(resumed.sections.get('deployment:persona-prefix').text, 'persisted persona')
      assert.equal(resumed.masks.length, 6)
      resumed.dispose()
      noEffectsAfterAgentOnly(ctx)
      instance.dispose()
      noEffects(ctx)
    })

    function noEffectsAfterAgentOnly (ctx) {
      assert.equal(ctx.registered.size, 2, 'disposing a child must not dispose Forge globally')
      assert.equal(ctx.guards.length, 2)
    }

    await check('preset persona fallback is cleaned without removing the preset section', () => {
      const { ctx, storage } = fixture()
      storage.writeSpec('child', { canDelegate: true, systemPrompt: 'addition' })
      const agent = ctx.makeAgent('child', { presetPersona: 'preset' })
      const instance = createForge(ctx, base, { storage })
      assert.equal(agent.sections.get('subagent-forge:persona').text, 'addition')
      instance.dispose()
      assert.equal(agent.sections.size, 1)
      assert.equal(agent.sections.get('deployment:persona-prefix').text, 'preset')
      agent.dispose()
    })

    await check('partial tool registration failure removes first tool and guards', () => {
      const { ctx, storage } = fixture()
      ctx.fail = (operation, name) => { if (operation === 'register' && name === 'fork_agent') throw new Error('second register failed') }
      assert.throws(() => createForge(ctx, base, { storage }), /second register failed/u)
      noEffects(ctx)
    })

    await check('partial per-agent restriction failure rolls back all effects', () => {
      const { ctx, storage } = fixture()
      const agent = ctx.makeAgent('existing')
      let calls = 0
      ctx.fail = operation => { if (operation === 'restrict' && ++calls === 2) throw new Error('restrict failed') }
      assert.throws(() => createForge(ctx, base, { storage }), /restrict failed/u)
      assert.equal(agent.masks.length, 0)
      assert.equal(agent.sections.size, 0)
      noEffects(ctx)
      agent.dispose()
    })

    await check('persona failure is not mistaken for a duplicate or silently ignored', () => {
      const { ctx, storage } = fixture()
      storage.writeSpec('child', { canDelegate: false, systemPrompt: 'persona' })
      const agent = ctx.makeAgent('child')
      ctx.fail = operation => { if (operation === 'persona') throw new Error('persona IO failure') }
      assert.throws(() => createForge(ctx, base, { storage }), /persona IO failure/u)
      assert.equal(agent.masks.length, 0)
      assert.equal(agent.sections.size, 0)
      noEffects(ctx)
      agent.dispose()
    })

    await check('candidate mount failure restores committed tools and agent policy', () => {
      const { ctx, storage } = fixture()
      storage.writeConfig(base)
      storage.writeSpec('child', { canDelegate: false, systemPrompt: 'persona' })
      const agent = ctx.makeAgent('child')
      const instance = createForge(ctx, base, { storage })
      ctx.fail = (operation, name) => { if (operation === 'register' && name === 'new_fork') throw new Error('candidate failed') }
      assert.throws(() => instance.reconfigure({ ...base, toolName: 'new_spawn', forkToolName: 'new_fork' }), /candidate failed/u)
      assert.deepEqual([...ctx.registered.keys()], ['spawn_agent', 'fork_agent'])
      assert.equal(ctx.guards.length, 2)
      assert.equal(agent.masks.length, 6)
      assert.equal(agent.sections.size, 1)
      assert.equal(instance.currentConfig().toolName, 'spawn_agent')
      assert.deepEqual(storage.readConfig(), base)
      instance.dispose()
      agent.dispose()
    })

    await check('persistence failure restores previous runtime and leaves saved bytes untouched', () => {
      const { ctx, storage, configFile } = fixture()
      storage.writeConfig(base)
      const original = readFileSync(configFile, 'utf8')
      const brokenStore = { ...storage, writeConfig () { throw new Error('disk failure') } }
      const instance = createForge(ctx, base, { storage: brokenStore })
      assert.throws(() => instance.reconfigure({ ...base, toolName: 'other_spawn' }), /disk failure/u)
      assert.equal(readFileSync(configFile, 'utf8'), original)
      assert.equal(instance.currentConfig().toolName, 'spawn_agent')
      assert.deepEqual([...ctx.registered.keys()], ['spawn_agent', 'fork_agent'])
      assert.equal(ctx.guards.length, 2)
      instance.dispose()
      noEffects(ctx)
    })

    await check('rollback failure is explicit and degraded instance cannot accept more changes', () => {
      const { ctx, storage } = fixture()
      const instance = createForge(ctx, base, { storage })
      ctx.fail = (operation, name) => {
        if (operation === 'register' && (name === 'new_fork' || name === 'spawn_agent')) throw new Error(`cannot register ${name}`)
      }
      assert.throws(() => instance.reconfigure({ ...base, toolName: 'new_spawn', forkToolName: 'new_fork' }), /rollback failed/u)
      assert.equal(instance.currentConfig(), undefined)
      assert.throws(() => instance.reconfigure(base), /unavailable/u)
      instance.dispose()
      noEffects(ctx)
    })

    await check('validation rejects colliding names and malformed routes before touching registrations', () => {
      const { ctx, storage } = fixture()
      const instance = createForge(ctx, base, { storage })
      const before = ctx.registered.get('spawn_agent')
      for (const candidate of [
        { ...base, toolName: 'same', forkToolName: 'same' },
        { ...base, toolName: 'subagent' },
        { ...base, blockedTools: ['spawn_agent'] },
        { models: [{ route: 'invalid' }] },
      ]) assert.throws(() => instance.reconfigure(candidate), error => error.code === 'FORGE_INVALID_CONFIG')
      assert.equal(ctx.registered.get('spawn_agent'), before)
      assert.equal(storage.readConfig(), undefined)
      instance.dispose()
    })

    await check('failed activation removes provisional spec while successful activation keeps it', async () => {
      const { ctx, storage } = fixture()
      const instance = createForge(ctx, base, { storage })
      let rejectedId
      ctx.fail = (operation, spec) => {
        if (operation === 'activation') {
          rejectedId = spec.childId
          assert.ok(storage.readSpec(rejectedId), 'spec is present during agent/created admission')
          throw new Error('ACTIVATION_LIMIT_REACHED')
        }
      }
      const tool = ctx.registered.get('spawn_agent')
      const exec = { agent: { id: 'parent' }, signal: new AbortController().signal }
      await assert.rejects(() => tool.execute({ description: 'rejected', can_delegate: false }, exec), /ACTIVATION_LIMIT_REACHED/u)
      assert.equal(storage.readSpec(rejectedId), undefined)
      ctx.fail = () => {}
      const started = await tool.execute({ description: 'accepted', system_prompt: 'persona', can_delegate: false }, exec)
      assert.deepEqual(storage.readSpec(started.subagentId).systemPrompt, 'persona')
      assert.equal(readdirSync(join(storage.root, 'children')).length, 1)
      instance.dispose()
    })

    await check('failed spec cleanup reports both failures rather than hiding activation error', async () => {
      const { ctx, storage } = fixture()
      const instance = createForge(ctx, base, { storage: { ...storage, removeSpec () { throw new Error('unlink failed') } } })
      ctx.fail = operation => { if (operation === 'activation') throw new Error('start failed') }
      await assert.rejects(() => ctx.registered.get('spawn_agent').execute({ description: 'x', can_delegate: false }, {
        agent: { id: 'parent' }, signal: new AbortController().signal,
      }), error => error instanceof AggregateError && error.errors.map(item => item.message).join(',') === 'start failed,unlink failed')
      instance.dispose()
    })

    await check('corrupted or invalid saved configuration never mounts or reseeds', async () => {
      for (const text of ['{broken', '{"models":"invalid"}']) {
        const { ctx, storage, configFile } = fixture({ llm: { listProviders: () => [{ id: 'provider' }], listModels: async () => [{ id: 'model' }] } })
        mkdirSync(storage.root, { recursive: true })
        writeFileSync(configFile, text)
        assert.throws(() => createForge(ctx, base, { storage }))
        await new Promise(resolve => setTimeout(resolve, 5))
        assert.equal(readFileSync(configFile, 'utf8'), text)
        noEffects(ctx)
      }
    })

    await check('corrupt child spec fails closed for guard and agent initialization', () => {
      const { ctx, storage } = fixture()
      const instance = createForge(ctx, base, { storage })
      mkdirSync(join(storage.root, 'children'), { recursive: true })
      writeFileSync(join(storage.root, 'children', 'bad.json'), '{bad')
      assert.throws(() => ctx.guards.at(-1)({ name: 'spawn_agent', agent: { id: 'bad' } }), /parse\/validate/u)
      assert.throws(() => ctx.makeAgent('bad'), /parse\/validate/u)
      assert.equal(ctx.liveAgents.length, 0)
      instance.dispose()
    })

    await check('instance state, storage home, config snapshots and HTTP are isolated', async () => {
      const a = fixture()
      const b = fixture()
      const left = createForge(a.ctx, { ...base, emptyPrompt: 'left' }, { storage: a.storage })
      const right = createForge(b.ctx, { ...base, emptyPrompt: 'right' }, { storage: b.storage })
      left.reconfigure({ ...base, emptyPrompt: 'left changed' })
      const leaked = left.currentConfig()
      leaked.models[0].route = 'mutated/route'
      assert.equal(left.currentConfig().models[0].route, 'provider/model')
      assert.equal(right.currentConfig().emptyPrompt, 'right')
      assert.equal(b.storage.readConfig(), undefined)
      assert.equal((await request(a.ctx.routes[0])).body.value.emptyPrompt, 'left changed')
      assert.equal((await request(b.ctx.routes[0])).body.value.emptyPrompt, 'right')
      left.dispose()
      assert.equal(right.currentConfig().emptyPrompt, 'right')
      right.dispose()
    })

    await check('HTTP distinguishes validation from infrastructure failure and rejects stale handlers', async () => {
      const { ctx, storage } = fixture()
      const instance = createForge(ctx, base, { storage: { ...storage, writeConfig () { throw new Error('read-only filesystem') } } })
      const route = ctx.routes[0]
      assert.equal((await request(route, { method: 'POST', body: { value: { ...base, toolName: 'same', forkToolName: 'same' } } })).status, 400)
      assert.equal((await request(route, { method: 'POST', body: { value: base } })).status, 500)
      assert.equal((await request(route, { host: 'evil.example' })).status, 403)
      assert.equal((await request(route, { host: '127.evil.example' })).status, 403)
      instance.dispose()
      assert.equal((await request(route)).status, 503)
    })

    await check('pending discovery and scheduled retry cannot write after unload', async () => {
      let resolveModels
      const pending = new Promise(resolve => { resolveModels = resolve })
      const { ctx, storage } = fixture({ llm: { listProviders: () => [{ id: 'provider' }], listModels: () => pending } })
      const instance = createForge(ctx, {}, { storage })
      instance.dispose()
      resolveModels([{ id: 'model' }])
      await instance.ready
      assert.equal(storage.readConfig(), undefined)
      noEffects(ctx)
      const other = fixture({ llm: { listProviders: () => [] } })
      const retry = createForge(other.ctx, {}, { storage: other.storage, seedIntervalMs: 2 })
      await retry.ready
      retry.dispose()
      await new Promise(resolve => setTimeout(resolve, 10))
      assert.equal(existsSync(join(other.storage.root, 'config.json')), false)
      noEffects(other.ctx)
    })

    await check('user save wins over an in-flight initial discovery', async () => {
      let complete
      const { ctx, storage } = fixture({ llm: { listProviders: () => [{ id: 'provider' }], listModels: () => new Promise(resolve => { complete = resolve }) } })
      const instance = createForge(ctx, {}, { storage })
      instance.reconfigure({ models: [] })
      complete([{ id: 'model' }])
      await instance.ready
      assert.deepEqual(instance.currentConfig().models, [])
      assert.deepEqual(storage.readConfig().models, [])
      instance.dispose()
    })

    await check('unload invalidates deferred preflight and stale captured tool callbacks', async () => {
      let finish
      let adapterSignal
      const { ctx, storage } = fixture({ llm: { resolveCallConfig: (_value, signal) => {
        adapterSignal = signal
        return new Promise(resolve => { finish = resolve })
      } } })
      const instance = createForge(ctx, base, { storage })
      const tool = ctx.registered.get('spawn_agent')
      const args = { description: 'pending', can_delegate: false, model_id: 'provider/model' }
      const exec = { agent: { id: 'parent' }, signal: new AbortController().signal }
      const pending = tool.execute(args, exec)
      instance.dispose()
      assert.equal(adapterSignal.aborted, true)
      finish()
      await assert.rejects(() => pending, /no longer active/u)
      await assert.rejects(() => tool.execute(args, exec), /no longer active/u)
      assert.equal(ctx.activations.length, 0)
      assert.equal(existsSync(join(storage.root, 'children')), false)
      noEffects(ctx)
    })

    await check('reconfigure and rollback invalidate old preflight but leave a working new generation', async () => {
      for (const failSave of [false, true]) {
        let finish
        let adapterSignal
        const { ctx, storage } = fixture({ llm: { resolveCallConfig: (_value, signal) => {
          adapterSignal = signal
          return new Promise(resolve => { finish = resolve })
        } } })
        const instance = createForge(ctx, base, { storage: failSave
          ? { ...storage, writeConfig () { throw new Error('disk failed') } } : storage })
        const stale = ctx.registered.get('spawn_agent')
        const exec = { agent: { id: 'parent' }, signal: new AbortController().signal }
        const pending = stale.execute({ description: 'old', can_delegate: false, model_id: 'provider/model' }, exec)
        if (failSave) assert.throws(() => instance.reconfigure({ ...base, emptyPrompt: 'new' }), /disk failed/u)
        else instance.reconfigure({ ...base, emptyPrompt: 'new' })
        assert.equal(adapterSignal.aborted, true)
        finish()
        await assert.rejects(() => pending, /no longer active/u)
        assert.equal(ctx.activations.length, 0)
        assert.equal(existsSync(join(storage.root, 'children')), false)
        const started = await ctx.registered.get('spawn_agent').execute({ description: 'new', can_delegate: false }, exec)
        assert.ok(storage.readSpec(started.subagentId))
        instance.dispose()
      }
    })

    await check('generation and caller cancellation reach unpublished activation admission', async () => {
      const { ctx, storage } = fixture()
      let signal
      let cancel
      ctx.subagents.startActivation = async spec => {
        signal = spec.signal
        return new Promise((_resolve, reject) => {
          cancel = () => reject(spec.signal.reason)
          spec.signal.addEventListener('abort', cancel, { once: true })
        })
      }
      const instance = createForge(ctx, base, { storage })
      const pending = ctx.registered.get('spawn_agent').execute({ description: 'starting', can_delegate: false }, {
        agent: { id: 'parent' }, signal: new AbortController().signal,
      })
      await Promise.resolve()
      instance.dispose()
      assert.equal(signal.aborted, true)
      await assert.rejects(() => pending, /no longer active/u)
      assert.equal(readdirSync(join(storage.root, 'children')).length, 0)
      const other = fixture()
      let finish
      let passedSignal
      other.ctx.subagents.startActivation = async spec => {
        passedSignal = spec.signal
        return new Promise((_resolve, reject) => {
          finish = () => reject(spec.signal.reason)
          spec.signal.addEventListener('abort', finish, { once: true })
        })
      }
      const live = createForge(other.ctx, base, { storage: other.storage })
      const caller = new AbortController()
      const call = other.ctx.registered.get('spawn_agent').execute({ description: 'cancel', can_delegate: false }, {
        agent: { id: 'parent' }, signal: caller.signal,
      })
      await Promise.resolve()
      caller.abort(new Error('caller stopped'))
      assert.equal(passedSignal.aborted, true)
      await assert.rejects(() => call, /caller stopped/u)
      assert.equal(readdirSync(join(other.storage.root, 'children')).length, 0)
      live.dispose()
    })

    await check('candidate cleanup failure enters degraded mode instead of claiming a verified rollback', () => {
      const { ctx, storage } = fixture()
      const instance = createForge(ctx, base, { storage: { ...storage, writeConfig () { throw new Error('disk failed') } } })
      ctx.fail = (operation, name) => { if (operation === 'unregister' && name === 'new_spawn') throw new Error('teardown failed') }
      assert.throws(() => instance.reconfigure({ ...base, toolName: 'new_spawn' }), /rollback failed/u)
      assert.equal(instance.currentConfig(), undefined)
      assert.throws(() => instance.reconfigure(base), /unavailable/u)
      instance.dispose()
      noEffects(ctx)
    })

    await check('HTTP POST rejects cross-origin/simple-content requests while preserving JSON clients', async () => {
      const { ctx, storage } = fixture()
      const instance = createForge(ctx, base, { storage })
      const route = ctx.routes[0]
      const body = { value: base }
      for (const origin of ['https://evil.example', 'null', 'http://127.0.0.1:9999', 'invalid']) {
        assert.equal((await request(route, { method: 'POST', body, headers: { origin } })).status, 403)
      }
      assert.equal((await request(route, { method: 'POST', body, headers: { 'sec-fetch-site': 'cross-site' } })).status, 403)
      assert.equal((await request(route, { method: 'POST', body, headers: { 'content-type': 'text/plain' } })).status, 415)
      assert.equal(storage.readConfig(), undefined, 'rejected writes have no side effects')
      assert.equal((await request(route, { method: 'POST', body, headers: { origin: 'http://127.0.0.1:52856', 'content-type': 'application/json; charset=utf-8' } })).status, 200)
      assert.equal((await request(route, { method: 'POST', body })).status, 200, 'nonbrowser no-Origin JSON remains supported')
      assert.equal((await request(route, { method: 'POST', body, encrypted: true, headers: { origin: 'https://127.0.0.1:52856' } })).status, 200)
      instance.dispose()
    })

    await check('Fiber-shaped inject disposal is joined and async errors are reported without skipping global cleanup', async () => {
      const { ctx, storage } = fixture()
      const inject = ctx.inject
      let finish
      let calls = 0
      ctx.inject = (...args) => {
        const fiber = inject(...args)
        return { dispose () {
          calls += 1
          fiber.dispose()
          return new Promise(resolve => { finish = resolve })
        } }
      }
      const instance = createForge(ctx, base, { storage })
      const stopped = instance.dispose()
      assert.ok(stopped instanceof Promise)
      assert.equal(instance.dispose(), stopped, 'repeated disposal joins the same teardown')
      noEffects(ctx)
      finish()
      await stopped
      assert.equal(calls, 1)
      const other = fixture()
      const originalInject = other.ctx.inject
      other.ctx.inject = (...args) => {
        const fiber = originalInject(...args)
        return { dispose () { fiber.dispose(); return Promise.reject(new Error('fiber cleanup failed')) } }
      }
      const live = createForge(other.ctx, base, { storage: other.storage })
      await assert.rejects(() => live.dispose(), error => error instanceof AggregateError && error.errors[0] instanceof AggregateError)
      noEffects(other.ctx)
    })

    await check('initialization arms owner cleanup first and observes rejected asynchronous teardown', async () => {
      const { ctx, storage } = fixture()
      const originalEffect = ctx.effect
      let ownerArmed = false
      ctx.effect = setup => { ownerArmed = true; return originalEffect(setup) }
      ctx.fail = operation => { if (operation === 'register') assert.equal(ownerArmed, true) }
      const originalInject = ctx.inject
      ctx.inject = (...args) => {
        const fiber = originalInject(...args)
        return { dispose () { fiber.dispose(); return Promise.reject(new Error('asynchronous fiber failure')) } }
      }
      const originalOn = ctx.on
      ctx.on = (name, listener) => {
        if (name === 'agent/disposed') throw new Error('late listener acquisition failed')
        return originalOn(name, listener)
      }
      const logged = []
      ctx.logger.warn = error => logged.push(error)
      const unhandled = []
      const trap = error => unhandled.push(error)
      process.on('unhandledRejection', trap)
      try {
        assert.throws(() => createForge(ctx, base, { storage }), /late listener acquisition failed/u)
        noEffects(ctx)
        await new Promise(resolve => setImmediate(resolve))
        assert.equal(unhandled.length, 0)
        assert.equal(logged.length, 1)
        assert.ok(logged[0] instanceof AggregateError)
        assert.equal(logged[0].errors[0].message, 'late listener acquisition failed')
        assert.ok(logged[0].errors[1] instanceof AggregateError)
      } finally { process.removeListener('unhandledRejection', trap) }
      const other = fixture()
      other.ctx.effect = () => { throw new Error('owner effect unavailable') }
      assert.throws(() => createForge(other.ctx, base, { storage: other.storage }), /owner effect unavailable/u)
      noEffects(other.ctx)
    })

    await check('Cordis apply returns void and plugin context disposal owns instance effects', () => {
      const { ctx } = fixture()
      const before = process.env.DSH_HOME
      process.env.DSH_HOME = join(stage, 'apply')
      try {
        assert.equal(apply(ctx, base), undefined)
        assert.equal(ctx.registered.size, 2)
        ctx.dispose()
        noEffects(ctx)
      } finally {
        if (before === undefined) delete process.env.DSH_HOME
        else process.env.DSH_HOME = before
      }
    })
  } finally {
    for (const ctx of contexts) ctx.dispose()
    rmSync(stage, { recursive: true, force: true })
  }
  console.log(`\n${passed} backend checks passed`)
  return { passed }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await runBackendTests()
