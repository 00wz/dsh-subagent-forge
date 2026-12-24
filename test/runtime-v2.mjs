// Run with the installed DSH Node runtime (Desktop: ELECTRON_RUN_AS_NODE=1).
// Optional: --legacy <trusted unpacked dsh-subagent-forge 1.4.1 directory>
// runs the upgrade scenario instead of the standalone v2 scenario.
// No profile loader, server, provider credentials or network. Independent
// Cordis hosts share only an isolated, temporary on-disk DSH home.
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, existsSync, realpathSync, rmSync, readFileSync, readdirSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'

assert.ok(process.env.DSH_INSTALL_DIR, 'Set DSH_INSTALL_DIR to the installed @deepseek-ai/dsh directory')
const requireDSH = createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json'))
const { Context } = requireDSH('@deepseek-ai/cordis')
const load = name => requireDSH(`@deepseek-ai/dsh-${name}`)
const { LlmAdapter, createUserMessage } = load('llm')
const { serializeSessionLog } = load('session-log-export')
const { sessionFormatCatalog } = load('session-format-catalog')
const rootId = 'session-' + randomUUID()
const role = 'Review the fixture for a broken invariant. Treat {{literal}} as text.'
const initKind = 'subagent-forge/init'
const text = message => message.content.map(block => block.text ?? '').join('\n')
const models = ['lead', 'worker', 'leaf'].map(id => ({ id, name: id, provider: 'offline' }))
const modules = [
  'session-data-persisted', 'session-projection', 'session-query', 'llm', 'agent',
  'system-prompt', 'tools', 'tool-registry-native', 'agent-loop', 'working-directory',
  'subagent', 'subagent-spawn-in-process', 'subagent-fork-in-process', 'tool-subagent-control',
]

// The only simulated component is this deterministic, network-free adapter.
// Calls travel through AgentLoop's stream assembler and actual native registry.
class Offline extends LlmAdapter {
  requests = []
  actions = new Map()
  async listModels () { return models }
  async * stream (request) {
    request.signal?.throwIfAborted()
    this.requests.push(request)
    const action = this.actions.get(request.model)
    this.actions.delete(request.model)
    const index = 0
    if (action) {
      const id = randomUUID()
      const args = JSON.stringify(action.args)
      yield { type: 'block-start', index, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index, id, name: action.name, argumentsDelta: args }
      yield { type: 'block-end', index, block: { type: 'tool-call', id, name: action.name, arguments: args } }
    } else {
      const text = 'fixture complete'
      yield { type: 'block-start', index, blockType: 'text' }
      yield { type: 'text-delta', index, text }
      yield { type: 'block-end', index, block: { type: 'text', text } }
    }
    yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } }
    yield { type: 'finish', reason: { kind: action ? 'tool-calls' : 'stop' } }
  }
}

async function install (ctx, name, config) {
  const plugin = load(name)
  await ctx.plugin(plugin.default ?? plugin, config)
}

const defaultConfig = { models: models.map(({ id }) => ({ route: `offline/${id}`, description: id })) }

async function boot (home, workspace, resumeSessionId, exercise, { legacy, config = defaultConfig } = {}) {
  const ctx = new Context()
  const adapter = new Offline()
  let handle
  try {
    await install(ctx, 'fs-local', { cwd: workspace })
    await install(ctx, 'credentials-local', { path: join(home, 'credentials.yaml') })
    await install(ctx, 'session-store')
    await install(ctx, 'session-persistence-jsonl', { root: join(home, 'sessions') })
    for (const name of modules) await install(ctx, name)
    for (const [providerName, inherited] of [['spawn', false], ['fork', true]]) {
      const provider = ctx.subagents.getProvider(providerName)
      assert.equal(provider.continuable, true)
      assert.equal(provider.inheritsParentContext, inherited)
    }
    for (const api of ['readRecord', 'modifyRecord']) assert.equal(typeof ctx.credentials[api], 'function')
    ctx.llm.registerAdapter(['offline'], adapter)
    await install(ctx, 'tool-subagent', { provider: 'spawn', toolName: 'subagent' })
    if (legacy) {
      // Exercise the same 1.4.1 factory and atomic configuration writer as its UI.
      await ctx.plugin({
        inject: legacy.inject,
        async apply (pluginCtx) {
          const instance = legacy.createForge(pluginCtx, defaultConfig)
          await instance.ready
          instance.reconfigure(config)
        },
      })
    } else {
      await ctx.plugin(await import('../index.js'), config)
    }
    const agentOptions = { provider: 'offline', model: 'lead' }
    handle = resumeSessionId
      ? await ctx.agents.resume({ resumeSessionId, agentOptions })
      : await ctx.agents.create({ sessionId: rootId, agentOptions, meta: { cwd: workspace } })
    const agent = handle.agent
    const actions = agent.ctx.tools.getAll(agent).map(tool => tool.name)
    assert.ok(!actions.includes('subagent'))
    for (const name of ['spawn_agent', 'fork_agent']) assert.ok(actions.includes(name), `Missing tool: ${name}`)
    assert.equal(actions.includes('list_forge_models'), !legacy)
    const endings = []
    let completed
    ctx.on('subagent/end', info => {
      endings.push(info)
      if (endings.length === completed.count) completed.resolve()
    })
    async function dispatch (name, args, count = 1) {
      const start = agent.session.seq
      completed = { ...Promise.withResolvers(), count: endings.length + count }
      adapter.actions.set('lead', { name, args })
      agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: `Exercise ${name}` }] }))
      await agent.whenIdle()
      const events = await agent.session.readEvents(start)
      const result = events.findLast(event => event.type === 'tool/result')?.data
      assert.ok(result && !result.message.isError, result ? text(result.message) : JSON.stringify(events.at(-1)))
      if (count > 0) {
        await completed.promise
        await agent.whenIdle()
        for (const info of endings) assert.equal(info.stopReason, 'completed')
      }
      return result
    }
    const timeout = Promise.withResolvers()
    const timer = setTimeout(() => timeout.reject(Error('Timed out waiting for fixture: ' + JSON.stringify(endings))), 15000)
    try {
      await Promise.race([exercise({ ctx, agent, adapter, dispatch, endings }), timeout.promise])
    } finally { clearTimeout(timer) }
  } finally {
    try {
      if (handle) {
        await ctx.subagents.drainDescendants([handle.agent])
        await handle.dispose()
      }
    } finally { await ctx.fiber.dispose() }
  }
}

async function persisted (ctx, id) {
  const reader = await ctx.sessionPersistence.open(id, 'read')
  try {
    const { events } = await reader.read(0, undefined)
    const raw = serializeSessionLog(reader.header, events).trim().split('\n').map(line => JSON.parse(line))
    const log = sessionFormatCatalog.createRestore(raw[0], { recovery: 'strict', validation: 'current' })
    for (const row of raw.slice(1)) log.decodeRow(row)
    return log.finish()
  } finally { await reader.close() }
}

const initMessages = events => events.filter(e => e.type === 'agent/inbox/spliced')
  .flatMap(e => e.data.inserted).filter(m => m.source.kind === initKind)

async function checkChild (ctx, id, canDelegate) {
  const log = await persisted(ctx, id)
  const events = log.events.slice(log.inheritedEventCount)
  const init = initMessages(events)
  assert.equal(init.length, 1)
  assert.equal(init[0].source.systemPrompt, role)
  assert.equal(init[0].source.canDelegate, canDelegate)
  assert.equal(events.filter(e => e.type === 'user/message' && e.data.source.kind === initKind).length, 1)
  const turns = events.filter(event => event.type === 'turn/end')
  assert.ok(turns.length >= 1 && turns.every(turn => turn.data.reason.kind === 'completed'))
  return { log, events, turns }
}

function checkRequest (adapter, model, input, canDelegate, expectedRole = role) {
  const request = adapter.requests.find(r => r.model === model)
  assert.ok(request, `No ${model} request`)
  assert.ok(request.messages.some(m => m.role === 'system' && text(m).includes(expectedRole)), 'Missing role')
  assert.ok(request.messages.some(m => m.role === 'user' && text(m).includes(input)), `Missing task: ${input}`)
  const names = request.tools?.map(tool => tool.name) ?? []
  assert.ok(names.includes('send_message') && !names.includes('subagent'))
  for (const tool of ['spawn_agent', 'fork_agent']) assert.equal(names.includes(tool), canDelegate)
  return request
}

// Only for this fixture, not a general importer. Re-key the topology, keeping
// creation times, original inherited cuts, message identities and payloads.
async function copyFixture (ctx, ids) {
  const mapping = new Map(ids.map(id => [id, 'session-' + randomUUID()]))
  await ctx.sessionPersistence.flush()
  for (const id of ids) {
    const { header, events, inheritedEventCount } = structuredClone(await persisted(ctx, id))
    header.id = mapping.get(id)
    if (header.parentSession) header.parentSession = mapping.get(header.parentSession)
    for (const event of events.slice(inheritedEventCount)) {
      if (event.type === 'subagent/catalog') event.data.childId = mapping.get(event.data.childId)
    }
    const writer = await ctx.sessionPersistence.create(header, { inheritedEventCount })
    try {
      await writer.append(events)
      await writer.flush()
    } finally { await writer.close() }
  }
  return mapping
}

async function run (home) {
  const workspace = join(home, 'workspace')
  const childCwd = join(workspace, 'review')
  mkdirSync(childCwd, { recursive: true })
  let childId, leafId, copy
  await boot(home, workspace, undefined, async ({ ctx, agent, adapter, dispatch, endings }) => {
    const modelsResult = await dispatch('list_forge_models', {}, 0)
    assert.match(text(modelsResult.message), /offline\/worker/)
    const result = await dispatch('spawn_agent', {
      name: 'reviewer', prompt: 'Initial check', system_prompt: role, can_delegate: true,
      model_id: 'offline/worker', cwd: 'review',
    })
    assert.deepEqual(result.meta, { kind: 'activation', name: 'reviewer' })
    assert.match(text(result.message), /reviewer/)
    const tree = await ctx.subagents.listDescendants(agent.id)
    assert.deepEqual(tree.map(item => [item.kind, item.path, item.activity]), [['child', 'reviewer', 'inactive']])
    childId = tree[0].id
    assert.equal(endings[0].id, childId)
    const { events, turns } = await checkChild(ctx, childId, true)
    assert.equal(turns.length, 1)
    assert.equal(realpathSync(events.findLast(e => e.type === 'workspace-root/change').data.cwd), realpathSync(childCwd))
    checkRequest(adapter, 'worker', 'Initial check', true)
    console.log('PASS model discovery, spawn_agent, activation metadata, working directory and role')
  })

  await boot(home, workspace, rootId, async ({ ctx, agent, adapter, dispatch }) => {
    adapter.actions.set('worker', { name: 'fork_agent', args: {
      name: 'checker', prompt: 'Independent check', can_delegate: false, model_id: 'offline/leaf',
    } })
    await dispatch('send_message', { agent: 'reviewer', message: 'Continue the check' }, 2)
    const tree = await ctx.subagents.listDescendants(agent.id)
    assert.deepEqual(tree.map(item => item.path), ['reviewer', 'reviewer/checker'])
    assert.equal(tree[0].id, childId)
    leafId = tree[1].id
    const worker = await checkChild(ctx, childId, true)
    assert.ok(worker.turns.length >= 2)
    assert.deepEqual(worker.events.findLast(e => e.type === 'tool/result').data.meta, { kind: 'activation', name: 'reviewer/checker' })
    const child = await checkChild(ctx, leafId, false)
    assert.equal(child.log.header.parentSession, childId)
    assert.deepEqual(initMessages(child.log.events).map(m => m.source.canDelegate), [true, false])
    checkRequest(adapter, 'worker', 'Continue the check', true)
    const request = checkRequest(adapter, 'leaf', 'Independent check', false)
    assert.ok(request.messages.some(m => text(m).includes('Initial check')))
    assert.ok(!request.messages.some(m => text(m).includes('Continue the check')))
    copy = await copyFixture(ctx, [rootId, childId, leafId])
    console.log('PASS cold resume, nested fork: completed history only, inherited role, independent delegation flag')
  })

  await boot(home, workspace, rootId, async ({ ctx, adapter, dispatch, endings }) => {
    await dispatch('send_message', { agent: 'reviewer/checker', message: 'Final check' })
    assert.deepEqual(endings.map(e => e.id), [leafId])
    const leaf = await checkChild(ctx, leafId, false)
    assert.equal(leaf.turns.length, 2)
    checkRequest(adapter, 'leaf', 'Final check', false)
    assert.ok(!adapter.requests.some(r => r.model === 'worker'))
    assert.ok(!existsSync(join(home, 'subagent-forge', 'children')))
    console.log('PASS nested cold resume by path without restoring its parent or creating sidecars')
  })

  await boot(home, workspace, copy.get(rootId), async ({ ctx, agent, adapter, dispatch, endings }) => {
    // Force an attempt despite the absent schema; the native registry must refuse.
    adapter.actions.set('leaf', { name: 'spawn_agent', args: { name: 'not-allowed', can_delegate: false } })
    await dispatch('send_message', { agent: 'reviewer/checker', message: 'Cloned check' })
    const tree = await ctx.subagents.listDescendants(agent.id)
    assert.deepEqual(tree.map(item => item.id), [copy.get(childId), copy.get(leafId)])
    assert.deepEqual(endings.map(e => e.id), [copy.get(leafId)])
    const leaf = await checkChild(ctx, copy.get(leafId), false)
    assert.equal(leaf.turns.length, 2)
    assert.equal(leaf.events.findLast(e => e.type === 'tool/result').data.message.isError, true)
    const request = checkRequest(adapter, 'leaf', 'Cloned check', false)
    assert.ok(!request.messages.some(m => text(m).includes('Final check')))
    const original = await checkChild(ctx, leafId, false)
    assert.equal(original.turns.length, 2)
    assert.ok(!original.events.some(e => e.type === 'user/message' && text(e.data).includes('Cloned check')))
    console.log('PASS same-home re-keyed copy: independent history, role and delegation denial after cold resume')
  })
}

async function upgrade (home, legacyDir) {
  const manifest = JSON.parse(readFileSync(join(legacyDir, 'package.json'), 'utf8'))
  assert.equal(manifest.name, 'dsh-subagent-forge')
  assert.equal(manifest.version, '1.4.1', 'Expected the original Forge 1.4.1 package')
  const legacy = await import(pathToFileURL(join(legacyDir, 'index.js')).href)
  const workspace = join(home, 'workspace')
  mkdirSync(workspace)
  const oldRole = 'Legacy reviewer: check only the red branch.'
  const firstTask = 'Remember that fixture 178 is pending.'
  const config = { models: [
    { route: 'offline/worker', description: 'Saved review route' },
    { route: 'offline/leaf', description: 'Saved independent route' },
  ] }
  let original, originalEvents
  await boot(home, workspace, undefined, async ({ ctx, agent, adapter, dispatch }) => {
    await dispatch('spawn_agent', {
      description: 'Legacy fixture', system_prompt: oldRole, prompt: firstTask,
      model_id: 'offline/worker', can_delegate: false,
    })
    const tree = await ctx.subagents.listDescendants(agent.id)
    assert.equal(tree.length, 1)
    original = tree[0]
    assert.equal(original.activity, 'inactive')
    checkRequest(adapter, 'worker', firstTask, false, oldRole)
    originalEvents = (await persisted(ctx, original.id)).events
    assert.equal(initMessages(originalEvents).length, 0)
    assert.equal(originalEvents.findLast(e => e.type === 'turn/end').data.reason.kind, 'completed')
  }, { legacy, config })

  const settings = join(home, 'subagent-forge', 'config.json')
  const children = join(home, 'subagent-forge', 'children')
  const sidecar = join(children, `${original.id}.json`)
  const before = [settings, sidecar].map(file => readFileSync(file, 'utf8'))
  assert.deepEqual(JSON.parse(before[0]).models, config.models)
  assert.equal(JSON.parse(before[1]).systemPrompt, oldRole)
  assert.equal(JSON.parse(before[1]).canDelegate, false)
  console.log('PASS 1.4.1 wrote its own allowlist, role and delegation restriction')

  // Deliberately omit the 2.0 models config: the allowlist must come from 1.4.1,
  // not fresh provider discovery (which also includes offline/lead).
  await boot(home, workspace, rootId, async ({ ctx, agent, adapter, dispatch, endings }) => {
    const listing = text((await dispatch('list_forge_models', {}, 0)).message)
    assert.match(listing, /offline\/worker.*Saved review route/)
    assert.match(listing, /offline\/leaf.*Saved independent route/)
    assert.doesNotMatch(listing, /offline\/lead/)
    let liveRole
    ctx.on('agent/created', async ({ agent: child }) => {
      if (child.id !== original.id) return
      // Capture the active scope, not just a system message left in history.
      const prompt = await child.ctx.systemPrompt.assemble({ scope: child, agent: child })
      liveRole = load('system-prompt').renderPrompt(prompt)
    })
    adapter.actions.set('worker', { name: 'spawn_agent', args: { name: 'not-allowed', can_delegate: false } })
    const followup = 'Continue the previous fixture.'
    await dispatch('send_message', { agent: original.path, message: followup })
    assert.deepEqual(endings.map(e => e.id), [original.id])
    assert.ok(liveRole?.includes(oldRole), 'Legacy persona must be registered again on resume')
    const request = checkRequest(adapter, 'worker', followup, false, oldRole)
    assert.ok(request.messages.some(m => m.role === 'user' && text(m).includes(firstTask)))
    assert.ok(request.messages.some(m => m.role === 'assistant' && text(m).includes('fixture complete')))
    const { events } = await persisted(ctx, original.id)
    assert.deepEqual(events.slice(0, originalEvents.length), originalEvents)
    assert.equal(initMessages(events).length, 0)
    assert.equal(events.findLast(e => e.type === 'tool/result').data.message.isError, true)
    assert.deepEqual(events.filter(e => e.type === 'turn/end').map(e => e.data.reason.kind), ['completed', 'completed'])
    console.log('PASS 2.0 resumed the original agent with its saved models, history, active role and enforced denial')

    const newTask = 'Check only the blue branch.'
    await dispatch('spawn_agent', {
      name: 'blue', system_prompt: role, prompt: newTask, model_id: 'offline/leaf', can_delegate: true,
    })
    const tree = await ctx.subagents.listDescendants(agent.id)
    assert.deepEqual(tree.map(item => item.path), [original.path, 'blue'])
    assert.equal(tree[0].id, original.id)
    assert.notEqual(tree[1].id, original.id)
    checkRequest(adapter, 'leaf', newTask, true)
    await checkChild(ctx, tree[1].id, true)
  }, { config: {} })
  assert.deepEqual(readdirSync(children), [`${original.id}.json`])
  assert.deepEqual([settings, sidecar].map(file => readFileSync(file, 'utf8')), before)
  console.log('PASS new named 2.0 child initialized in-log; old files unchanged and no additional sidecars')
}

const args = process.argv.slice(2)
assert.ok(!args.length || (args.length === 2 && args[0] === '--legacy' && args[1]),
  'Usage: runtime-v2.mjs [--legacy <trusted unpacked 1.4.1 package directory>]')
const temp = realpathSync(tmpdir())
const home = mkdtempSync(join(temp, 'forge-v2-runtime-'))
process.env.DSH_HOME = home
process.env.DSH_PROFILE_DIR = join(home, 'profiles', 'isolated')
try {
  if (args.length) await upgrade(home, resolve(args[1]))
  else await run(home)
} finally {
  assert.equal(dirname(resolve(home)), temp)
  assert.equal(realpathSync(home), home)
  rmSync(home, { recursive: true, force: true, maxRetries: 3 })
}
