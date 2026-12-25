import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createForge, apply } from '../index.js'
import { createStorage } from '../lib/storage.js'
import { registerState } from '../lib/agent-state.js'
import { makeCtx } from './harness.mjs'

export async function runBackendTests () {
  const tmp = realpathSync(tmpdir())
  const stage = mkdtempSync(join(tmp, 'dsh-forge-backend-'))
  const base = { models: [{ route: 'provider/model', description: 'test route' }] }
  let passed = 0
  async function check (label, run) {
    const ctx = makeCtx()
    const storage = createStorage({ home: join(stage, `scope-${passed}`) })
    const options = { ...await registerState(ctx), storage }
    const boot = () => createForge(ctx, base, options)
    try {
      await run({ ctx, boot, storage, options })
      console.log(`PASS host: ${label}`)
      passed++
    } finally {
      ctx.dispose()
      assert.equal(ctx.registered.size, 0)
      assert.equal(ctx.guards.length, 0)
      assert.equal(ctx.routes.length, 0)
    }
  }
  try {
    await check('legacy role, per-agent restrictions, reconfiguration and dual cleanup', ({ ctx, boot, storage }) => {
      storage.writeSpec('prior', { systemPrompt: 'review', canDelegate: false })
      const child = ctx.makeAgent('prior')
      const instance = boot()
      const tools = () => child.masks.flatMap(m => m.deny)
      assert.equal(child.sections.get('deployment:persona-prefix').text, 'review')
      assert.deepEqual(new Set(tools()), new Set(['subagent', 'subagent_fork', 'list_subagent_models', 'spawn_agent', 'fork_agent', 'list_forge_models', 'workflow']))
      instance.reconfigure({ ...base, blockBuiltinDelegation: false })
      assert.ok(tools().includes('subagent'), 'per-child restriction still applies')
      assert.equal(child.sections.size, 1)
      assert.equal(child.session.events.length, 0)
      child.dispose()
      assert.equal(child.masks.length, 0)
      assert.equal(child.sections.size, 0)
      const replacement = ctx.makeAgent('prior')
      child.dispose()
      assert.equal(replacement.sections.size, 1)
      awaitableCleanup(instance)
      assert.equal(replacement.sections.size, 0)
      assert.equal(replacement.masks.length, 0)
      assert.throws(() => instance.reconfigure(base), /disposed/u)
    })
    function awaitableCleanup (instance) { assert.equal(instance.dispose(), instance.dispose()) }
    await check('only hidden DSH launchers lose their depth context, including across live switches', ({ ctx, boot, storage }) => {
      storage.writeSpec('worker', { systemPrompt: '', canDelegate: true })
      const worker = ctx.makeAgent('worker')
      const leaf = ctx.makeAgent('leaf')
      const app = boot()
      const depth = ['tool:subagent:depth', 'tool:subagent_fork:depth']
      function checkScope (agent, hidden) {
        assert.deepEqual([...agent.contexts.keys()], hidden ? depth : [])
        for (const { order, text } of agent.contexts.values()) {
          assert.equal(order, 120)
          assert.equal(text, '')
        }
        for (const name of ['subagent', 'subagent_fork']) {
          assert.equal(agent.masks.some(mask => mask.deny.includes(name)), hidden)
          assert.equal(ctx.guards.some(guard => guard({ agent, name })), hidden)
        }
      }
      checkScope(worker, true)
      checkScope(leaf, true)
      app.reconfigure({ ...base, blockBuiltinDelegation: false })
      checkScope(worker, false)
      checkScope(leaf, true)
      app.reconfigure({ ...base, blockedTools: ['unrelated', 'subagent'], toolName: 'custom_spawn' })
      checkScope(worker, true)
      assert.ok(worker.masks.some(mask => mask.deny.includes('unrelated')))
      leaf.dispose()
      assert.equal(leaf.contexts.size, 0)
      checkScope(worker, true)
      app.dispose()
      checkScope(worker, false)
    })
    await check('preset fallback, normal roots and unknown children', ({ ctx, boot, storage }) => {
      storage.writeSpec('known', { systemPrompt: 'additional', canDelegate: true })
      const root = ctx.makeAgent('lead', { origin: 'root' })
      const orphan = ctx.makeAgent('missing')
      const known = ctx.makeAgent('known', { presetPersona: 'preset' })
      const live = boot()
      const guard = ctx.guards.at(-1)
      assert.equal(guard({ name: 'spawn_agent', agent: root }), undefined)
      assert.equal(guard({ name: 'spawn_agent', agent: known }), undefined)
      assert.match(guard({ name: 'workflow', agent: orphan }), /cannot delegate/u)
      assert.equal(known.sections.get('subagent-forge:persona').text, 'additional')
      live.dispose()
      assert.equal(known.sections.size, 1)
      assert.equal(known.sections.get('deployment:persona-prefix').text, 'preset')
    })
    await check('an agent-local context conflict preserves its owner and cannot weaken policy', ({ ctx, boot }) => {
      const child = ctx.makeAgent('unknown')
      const other = { name: 'tool:subagent:depth', order: 120, text: 'Private policy' }
      child.ctx.systemPrompt.context(other)
      const app = boot()
      assert.equal(child.contexts.get(other.name), other)
      assert.equal(child.contexts.get('tool:subagent_fork:depth').text, '')
      assert.ok(ctx.logs.some(line => line.includes(other.name)))
      assert.ok(child.masks.some(mask => mask.deny.includes('spawn_agent')))
      assert.ok(ctx.guards.some(guard => guard({ agent: child, name: 'subagent' })))
      assert.equal(ctx.makeAgent('sibling').contexts.get(other.name).text, '')
      app.dispose()
      assert.deepEqual([...child.contexts.values()], [other])
    })
    await check('partial acquisition rolls back tools, masks and role', ({ ctx, boot, storage }) => {
      storage.writeSpec('agent', { systemPrompt: 'review', canDelegate: false })
      const agent = ctx.makeAgent('agent')
      for (const stage of ['register', 'restrict', 'persona']) {
        ctx.fail = (op, value) => { if (op === stage && (op !== 'register' || value === 'list_forge_models')) throw Error('acquisition failed') }
        assert.throws(boot, /acquisition failed/u)
        assert.equal(ctx.registered.size, 0)
        assert.equal(agent.masks.length, 0)
        assert.equal(agent.contexts.size, 0)
        assert.equal(agent.sections.size, 0)
        assert.equal(ctx.guards.length, 0)
      }
    })
    await check('invalid tool settings do not mutate a live instance', ({ ctx, boot }) => {
      const app = boot()
      const tool = ctx.registered.get('spawn_agent')
      for (const opts of [{ toolName: 'subagent' }, { toolName: 'list_forge_models' }, { forkToolName: 'spawn_agent' },
        { blockedTools: ['list_forge_models'] }, { models: [{ route: 'bad' }] }]) {
        assert.throws(() => app.reconfigure(opts), { code: 'FORGE_INVALID_CONFIG' })
        assert.equal(ctx.registered.get('spawn_agent'), tool)
      }
      const snapshot = app.currentConfig()
      snapshot.models[0].route = 'different/name'
      assert.equal(app.currentConfig().models[0].route, 'provider/model')
    })
    await check('failed replacement restores old registrations and denies stale launches', async ({ ctx, boot }) => {
      const app = boot()
      const before = ctx.registered.get('spawn_agent')
      ctx.fail = (op, name) => { if (op === 'register' && name === 'new_fork') throw Error('bad mount') }
      assert.throws(() => app.reconfigure({ ...base, forkToolName: 'new_fork' }), /bad mount/u)
      assert.deepEqual([...ctx.registered.keys()], ['spawn_agent', 'fork_agent', 'list_forge_models'])
      await assert.rejects(before.execute({}, {}), /no longer active/u)
      ctx.fail = (op, name) => { if (op === 'register' && ['new_fork', 'spawn_agent'].includes(name)) throw Error('bad mount') }
      assert.throws(() => app.reconfigure({ ...base, toolName: 'new_spawn', forkToolName: 'new_fork' }), /rollback failed/u)
      assert.equal(app.currentConfig(), undefined)
      assert.equal(ctx.registered.size, 0)
    })
    await check('cancel pending route preflight on unload', async ({ ctx, options }) => {
      let release
      let signal
      const host = makeCtx({ llm: { resolveCallConfig: (_, s) => { signal = s; return new Promise(resolve => { release = resolve }) } } })
      const app = createForge(host, base, options)
      const pending = host.registered.get('spawn_agent').execute({ name: 'wait', model_id: 'provider/model', can_delegate: false }, { agent: {}, signal: new AbortController().signal })
      app.dispose()
      assert.equal(signal.aborted, true)
      release()
      await assert.rejects(pending, /no longer active/u)
      assert.equal(host.activations.length, 0)
      host.dispose()
    })
    await check('cancellation during activation and failed flush never publish a child or write sidecars', async ({ ctx, boot, storage }) => {
      const app = boot()
      const args = { name: 'worker', can_delegate: false }
      const tool = ctx.registered.get('spawn_agent')
      const exec = { agent: { id: 'root' }, signal: new AbortController().signal }
      ctx.fail = op => { if (op === 'flush') throw Error('disk error') }
      await assert.rejects(tool.execute(args, exec), /disk error/u)
      assert.equal(ctx.liveAgents.length, 0)
      assert.equal(ctx.activations.length, 0)
      ctx.subagents.startActivation = spec => new Promise((resolve, reject) => {
        spec.signal.addEventListener('abort', () => reject(spec.signal.reason), { once: true })
      })
      const pending = tool.execute(args, exec)
      await Promise.resolve()
      app.dispose()
      await assert.rejects(pending, /no longer active/u)
      assert.equal(existsSync(storage.root), false)
    })
    await check('join asynchronous cleanup and remove listeners once', async ({ ctx, boot }) => {
      const inject = ctx.inject
      let calls = 0
      ctx.inject = (...args) => {
        const fiber = inject(...args)
        return { async dispose () { calls++; fiber.dispose(); throw Error('fiber teardown') } }
      }
      const app = boot()
      const p = app.dispose()
      assert.equal(app.dispose(), p)
      await assert.rejects(p, AggregateError)
      assert.equal(calls, 1)
    })
    await check('Cordis apply waits for the SessionData registration before mounting', async ({ ctx }) => {
      const before = process.env.DSH_HOME
      process.env.DSH_HOME = join(stage, 'isolated')
      try {
        await apply(ctx, base)
        assert.equal(ctx.registered.size, 3)
        assert.equal(ctx.guards.length, 2)
      } finally {
        if (before === undefined) delete process.env.DSH_HOME
        else process.env.DSH_HOME = before
      }
    })
  } finally {
    assert.equal(dirname(resolve(stage)), tmp)
    assert.equal(realpathSync(stage), stage)
    rmSync(stage, { recursive: true, force: true })
  }
  return { passed }
}
