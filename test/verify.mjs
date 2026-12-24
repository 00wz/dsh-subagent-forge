// Run entirely under temporary homes. Real DSH integration is in runtime-v2.mjs.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, realpathSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { makeCtx } from './harness.mjs'
import { runStorageTests } from './storage.mjs'
import { runBackendTests } from './backend.mjs'
import { createForge } from '../index.js'
import { createStorage } from '../lib/storage.js'
import { registerState } from '../lib/agent-state.js'

const pkg = dirname(dirname(fileURLToPath(import.meta.url)))
const tmp = realpathSync(tmpdir())
const dir = mkdtempSync(join(tmp, 'dsh-forge-v2-'))
const routes = [{ route: 'local/a', description: 'fast' }]
const testLlm = {
  listProviders: () => [{ id: 'local' }],
  listModels: async () => [{ id: 'a', description: 'fast' }],
  resolveModelInfo: async () => ({}), resolveCallConfig: async () => {},
}
const signal = new AbortController().signal
let checks = 0
async function check (title, run) {
  const ctx = makeCtx({ llm: testLlm })
  const storage = createStorage({ home: join(dir, `fixture-${checks}`) })
  async function boot (config = { models: routes }) {
    return createForge(ctx, config, { storage, ...await registerState(ctx) })
  }
  try { await run({ ctx, storage, boot }); console.log(`PASS Forge 2: ${title}`); checks++ } finally { ctx.dispose() }
}
const launch = (ctx, agent, name, extra = {}) => ctx.registered.get('spawn_agent').execute({ name, can_delegate: false, system_prompt: 'Review {{literal}}', ...extra }, { agent, signal })
const source = event => event.type === 'agent/inbox/spliced' && event.data.inserted[0]?.source.kind === 'subagent-forge/init'
const init = agent => agent.session.events.slice(agent.session.cut).find(source).data.inserted[0].source
const root = ctx => ctx.makeAgent('root', { origin: 'root' })
try {
  await check('package, client registration, capacity and dependency-free Host', () => {
    const read = name => readFileSync(join(pkg, name), 'utf8')
    const meta = JSON.parse(read('package.json'))
    assert.match(meta.version, /^2\.\d+\.\d+$/u)
    assert.notEqual(meta.private, true)
    assert.ok(read('CHANGELOG.md').split('\n').includes(`## ${meta.version}`))
    assert.equal(meta.name, read('client.js').split('__ModuleLoader__.load(')[1].match(/\bid:\s*'([^']+)'/u)[1])
    assert.match(read('cordis.patch.yml'), /maxActiveSubagents: 64/u)
    assert.doesNotMatch(read('index.js'), /from\s+['"]@deepseek-ai\//u)
  })
  await check('same-profile copy under new IDs, no sidecar or duplicate notification', async ({ ctx, boot, storage }) => {
    const app = await boot()
    const lead = root(ctx)
    const result = await launch(ctx, lead, 'reviewer', { cwd: 'review', model_id: 'local/a', reasoning_effort: 'high' })
    assert.deepEqual(result, { kind: 'activation', name: 'reviewer' })
    const request = ctx.activations[0]
    assert.equal(request.name, request.label)
    assert.equal(request.cwd, 'review')
    assert.deepEqual(request.agentOptions, { provider: 'local', model: 'a', reasoningEffort: 'high' })
    const original = ctx.liveAgents.at(-1)
    const clone = structuredClone(original.session)
    clone.header.id = 'new-child'
    clone.header.parentSession = 'new-root'
    assert.equal(init(original).canDelegate, false)
    assert.ok(!JSON.stringify(clone.events).includes(request.childId))
    assert.equal(existsSync(storage.root), false)
    original.dispose()
    await app.dispose()
    await boot()
    const copy = ctx.makeAgent('new-child', { session: clone })
    const persona = copy.sections.get('deployment:persona-prefix')
    assert.equal(persona.text, 'Review {{literal}}')
    assert.equal(persona.interpolate, false)
    assert.equal(clone.events.filter(source).length, 1)
    assert.ok(copy.masks.some(mask => mask.deny.includes('list_forge_models')))
    await assert.rejects(launch(ctx, copy, 'forbidden'), /cannot delegate/)
    assert.equal(ctx.activations.length, 1)
  })
  await check('nested fork preserves parent role but applies only its own grant', async ({ ctx, boot }) => {
    await boot()
    await launch(ctx, root(ctx), 'editor', { can_delegate: true })
    const editor = ctx.liveAgents.at(-1)
    const result = await ctx.registered.get('fork_agent').execute({ name: 'checker', can_delegate: false }, { agent: editor, signal })
    assert.equal(result.name, 'editor/checker')
    const child = ctx.liveAgents.at(-1)
    assert.equal(child.session.events.filter(source).length, 2)
    assert.equal(init(child).systemPrompt, init(editor).systemPrompt)
    assert.equal(init(child).canDelegate, false)
    assert.equal(init(editor).canDelegate, true)
    assert.equal(child.sections.get('deployment:persona-prefix').text, 'Review {{literal}}')
    assert.match(ctx.guards.at(-1)({ agent: child, name: 'workflow' }), /cannot delegate/)
    assert.equal(ctx.guards.at(-1)({ agent: editor, name: 'workflow' }), undefined)
    await assert.rejects(launch(ctx, editor, 'checker'), /DUPLICATE_AGENT_NAME/)
    const other = structuredClone(child.session)
    other.header.origin = 'root'
    const independent = ctx.makeAgent('independent', { session: other })
    assert.equal(independent.sections.size, 0, 'a normal fork does not claim another child’s assignment')
  })
  await check('missing credential, altered roles or grants and late insertion fail closed', async ({ ctx, boot, storage }) => {
    await boot()
    await launch(ctx, root(ctx), 'leaf')
    const original = ctx.liveAgents.at(-1)
    const foreign = makeCtx()
    try {
      createForge(foreign, { models: [] }, { storage, ...await registerState(foreign) })
      assert.throws(() => foreign.makeAgent('other', { session: structuredClone(original.session) }), /untrusted/)
    } finally { foreign.dispose() }
    for (const patch of [{ systemPrompt: 'changed' }, { canDelegate: true }, { version: 123 }, { mac: null }]) {
      const clone = structuredClone(original.session)
      Object.assign(init({ session: clone }), patch)
      assert.throws(() => ctx.makeAgent('invalid', { session: clone }), /untrusted|unsupported/)
    }
    const extra = structuredClone(original.session)
    const duplicate = structuredClone(extra.events.find(source))
    duplicate.seq = extra.events.length
    extra.events.push(duplicate)
    assert.equal(ctx.makeAgent('retry', { session: extra }).sections.size, 1, 'same message can return after interrupted delivery')
    duplicate.data.inserted[0].id = 'unrelated'
    assert.throws(() => ctx.makeAgent('conflict', { session: extra }), /conflicting/)
    const late = structuredClone(original.session)
    late.events.push({ ...late.events.splice(1, 1)[0], seq: 3 })
    assert.throws(() => ctx.makeAgent('late', { session: late }), /late/)
  })
  await check('concurrent launches keep role and grant private to the assigned child', async ({ ctx, boot }) => {
    await boot()
    const lead = root(ctx)
    const calls = Array.from({ length: 10 }, (_, i) => launch(ctx, lead, 'worker-' + i, { can_delegate: i % 2 === 0, system_prompt: `role-${i}` }))
    await Promise.all(calls)
    for (const agent of ctx.liveAgents.slice(1)) {
      const i = Number(agent.path.split('-')[1])
      assert.equal(init(agent).systemPrompt, `role-${i}`)
      assert.equal(init(agent).canDelegate, i % 2 === 0)
    }
  })
  await check('legacy model list, explicit empty override, no hidden configuration writes', async ({ ctx, boot, storage }) => {
    storage.writeConfig({ models: [{ route: 'legacy/only', description: 'legacy' }] })
    const first = await boot({})
    assert.equal(first.currentConfig().models[0].route, 'legacy/only')
    await first.dispose()
    const next = await boot({ models: [] })
    await next.ready
    assert.deepEqual(next.currentConfig().models, [])
    assert.equal(storage.readConfig().models[0].route, 'legacy/only')
    assert.match(await ctx.registered.get('list_forge_models').execute({}, { signal }), /inherit/)
  })
  await check('unsaved first discovery is in memory and updates cannot be overwritten by late discovery', async ({ ctx, storage, boot }) => {
    const app = await boot({})
    await app.ready
    assert.deepEqual(app.currentConfig().models, routes)
    assert.equal(existsSync(storage.root), false)
    await app.dispose()
    let release
    const other = makeCtx({ llm: { ...testLlm, listModels: () => new Promise(resolve => { release = resolve }) } })
    const late = createForge(other, {}, { storage, ...await registerState(other) })
    late.reconfigure({ models: [] })
    release([{ id: 'new' }])
    await late.ready
    assert.deepEqual(late.currentConfig().models, [])
    other.dispose()
  })
  console.log(`${checks} Forge 2 checks passed`)
  await runStorageTests()
  await runBackendTests()
} finally {
  assert.equal(dirname(resolve(dir)), tmp)
  assert.equal(realpathSync(dir), dir)
  rmSync(dir, { recursive: true, force: true })
}
