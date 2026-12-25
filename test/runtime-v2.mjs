// Run with the installed DSH Node runtime (Desktop: ELECTRON_RUN_AS_NODE=1).
// Optional: --legacy <1.4.1 directory> or --backport <1.4.1 directory> <1.4.2 directory>
// runs an upgrade scenario instead. Only use trusted unpacked Forge packages.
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
const models = ['lead', 'worker', 'middle', 'leaf'].map(id => ({ id, name: id, provider: 'offline' }))
const modules = [
  'session-data-persisted', 'session-projection', 'session-query', 'llm', 'agent',
  'system-prompt', 'tools', 'tool-registry-native', 'agent-loop', 'working-directory',
  'subagent', 'subagent-spawn-in-process', 'subagent-fork-in-process',
]
const builtins = ['subagent', 'subagent_fork', 'list_subagent_models']
const forgeTools = ['spawn_agent', 'fork_agent', 'list_forge_models']
const unrelated = 'tool:fixture:depth'

// Match the delegation rows of the shipped Standard preset. In particular these
// contributions belong to the inherited preset, not the Host or the Agent.
async function installPreset (ctx, nativeControl) {
  const { Loader } = requireDSH('@deepseek-ai/cordis-plugin-loader')
  const baseUrl = pathToFileURL(join(process.env.DSH_INSTALL_DIR, 'package.json')).href
  await ctx.plugin(Loader, { baseUrl })
  await install(ctx, 'agent-preset-registry', { default: 'standard' })
  const preset = ctx.extend({ baseUrl })
  const control = { id: 'tool-subagent-control', name: '@deepseek-ai/dsh-tool-subagent-control', config: { interrupt: false } }
  if (nativeControl) await install(preset, 'agent-preset', { id: 'no-launchers', plugins: [control] })
  await install(preset, 'agent-preset', { id: 'standard', plugins: [
    control,
    { id: 'tool-subagent', name: '@deepseek-ai/dsh-tool-subagent', config: {
      provider: 'spawn', toolName: 'subagent', modelSelection: true, modelDiscovery: true,
      ...nativeControl && { allowedAgentPresets: ['no-launchers'] },
    } },
    { id: 'tool-subagent-fork', name: '@deepseek-ai/dsh-tool-subagent', config: {
      provider: 'fork', toolName: 'subagent_fork',
    } },
  ] })
  assert.deepEqual(await ctx.agentPresets.resolve('standard'), { id: 'standard' })
}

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

async function boot (home, workspace, resumeSessionId, exercise, { legacy, backport, config = defaultConfig } = {}) {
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
    await installPreset(ctx, !config)
    // A different owner at the same order with a similar name must survive.
    // Vary its value by boot and agent to force a fresh snapshot after resume/fork.
    adapter.marker = `Unrelated runtime fact ${randomUUID()}`
    ctx.systemPrompt.context({
      name: unrelated, order: ctx.systemPrompt.getContextOrder('SUBAGENT_DELEGATION'),
      text: ({ agent }) => `${adapter.marker} ${agent.id}`,
    })
    let plugin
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
    } else if (config) {
      plugin = ctx.plugin(backport ?? await import('../index.js'), config)
      await plugin
    }
    const agentOptions = { provider: 'offline', model: 'lead' }
    const setup = async agentCtx => { await ctx.agentPresets.mount(agentCtx, 'standard') }
    handle = resumeSessionId
      ? await ctx.agents.resume({ resumeSessionId, agentOptions, setup })
      : await ctx.agents.create({ sessionId: rootId, agentOptions, meta: { cwd: workspace }, setup })
    const agent = handle.agent
    const actions = agent.ctx.tools.getAll(agent).map(tool => tool.name)
    for (const name of builtins) assert.equal(actions.includes(name), !config || config.blockBuiltinDelegation === false, name)
    for (const name of ['spawn_agent', 'fork_agent']) assert.equal(actions.includes(name), !!config, name)
    assert.equal(actions.includes('list_forge_models'), !!config && !legacy && !backport)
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
      await Promise.race([exercise({ ctx, agent, adapter, dispatch, endings, plugin }), timeout.promise])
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

function checkSchemas (request, native, forge) {
  const names = request.tools?.map(tool => tool.name) ?? []
  assert.ok(names.includes('send_message'))
  for (const tool of builtins) assert.equal(names.includes(tool), native, tool)
  for (const tool of forgeTools) assert.equal(names.includes(tool), forge, tool)
}

function checkRequest (adapter, model, input, id, canDelegate, { expectedRole = role, native = false, legacy = false } = {}) {
  const request = adapter.requests.find(r => r.model === model)
  assert.ok(request, `No ${model} request`)
  assert.ok(request.messages.some(m => m.role === 'system' && text(m).includes(expectedRole)), 'Missing role')
  assert.ok(request.messages.some(m => m.role === 'user' && text(m).includes(input)), `Missing task: ${input}`)
  checkSchemas(request, native, canDelegate)
  // 1.4.1 is intentionally the inconsistent starting point of the upgrade.
  checkContext(adapter, request, id, native || legacy)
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

// Learn the native contributions from the installed DSH, not from an English
// warning string or the current spelling of the two context registration keys.
let launcherSections, otherSections
function snapshot (adapter, request, id) {
  const current = request.messages.findLast(m => m.role === 'user' && m.source?.kind === 'runtime-context' && m.source.form === 'snapshot')
  assert.ok(current, 'Missing runtime context')
  const marker = `${adapter.marker} ${id}`
  assert.ok(text(current).includes(marker), 'Missing unrelated context or stale snapshot')
  assert.equal(current.source.sections.find(s => s.name === unrelated)?.text, marker)
  for (const section of current.source.sections) assert.ok(section.text.trim() && text(current).includes(section.text), section.name)
  return current
}

function checkContext (adapter, request, id, native) {
  const current = snapshot(adapter, request, id)
  const names = current.source.sections.map(s => s.name)
  for (const name of otherSections) assert.ok(names.includes(name), `Lost unrelated section: ${name}`)
  const keys = launcherSections.map(s => s.name)
  assert.deepEqual(names.filter(n => keys.includes(n)), native ? keys : [], text(current))
  if (!native) {
    for (const section of launcherSections) assert.ok(!text(current).includes(section.text), `Leaked text: ${section.name}`)
  }
}

async function control (home) {
  const workspace = join(home, 'workspace')
  mkdirSync(workspace, { recursive: true })
  await boot(home, workspace, undefined, async ({ adapter, dispatch, endings }) => {
    async function child (args, native) {
      const start = adapter.requests.length
      const prompt = `Native control ${endings.length}`
      await dispatch('subagent', { description: 'Check native delegation', prompt, ...args })
      const request = adapter.requests.slice(start).find(r => r.messages.some(m => m.role === 'user' && text(m).includes(prompt)))
      assert.ok(request, 'No native child request')
      checkSchemas(request, native, false)
      return snapshot(adapter, request, endings.at(-1).id).source.sections
    }
    const baseline = await child({ agent_preset: 'no-launchers' }, false)
    otherSections = baseline.map(s => s.name)
    const standard = await child({}, true)
    launcherSections = standard.filter(s => !otherSections.includes(s.name))
    const keys = launcherSections.map(s => s.name)
    assert.equal(keys.length, 2, `Expected two native depth contributions: ${keys}`)
    console.log('PASS without Forge: scoped native launchers add', keys.join(', '))
  }, { config: null })
}

async function coexist (home) {
  const workspace = join(home, 'workspace')
  mkdirSync(workspace, { recursive: true })
  await boot(home, workspace, undefined, async ({ adapter, dispatch, endings }) => {
    for (const [model, canDelegate] of [['leaf', false], ['worker', true]]) {
      const prompt = `Coexistence check: ${model}`
      await dispatch('spawn_agent', {
        name: model, system_prompt: role, prompt, can_delegate: canDelegate, model_id: `offline/${model}`,
      })
      checkRequest(adapter, model, prompt, endings.at(-1).id, canDelegate, { native: canDelegate })
    }
    checkSchemas(adapter.requests[0], true, true)
    console.log('PASS blockBuiltinDelegation:false keeps native schemas and depth only for a delegating sibling')
  }, { config: { ...defaultConfig, blockBuiltinDelegation: false } })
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
    checkSchemas(adapter.requests[0], false, true)
    checkRequest(adapter, 'worker', 'Initial check', childId, true)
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
    checkRequest(adapter, 'worker', 'Continue the check', childId, true)
    const request = checkRequest(adapter, 'leaf', 'Independent check', leafId, false)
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
    checkRequest(adapter, 'leaf', 'Final check', leafId, false)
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
    const request = checkRequest(adapter, 'leaf', 'Cloned check', copy.get(leafId), false)
    assert.ok(!request.messages.some(m => text(m).includes('Final check')))
    const original = await checkChild(ctx, leafId, false)
    assert.equal(original.turns.length, 2)
    assert.ok(!original.events.some(e => e.type === 'user/message' && text(e.data).includes('Cloned check')))
    console.log('PASS same-home re-keyed copy: independent history, role and delegation denial after cold resume')
  })
}

async function unload (home) {
  const workspace = join(home, 'workspace')
  mkdirSync(workspace, { recursive: true })
  await boot(home, workspace, undefined, async ({ plugin, adapter, dispatch, endings }) => {
    await dispatch('spawn_agent', {
      name: 'reviewer', prompt: 'Before unload', system_prompt: role, can_delegate: true, model_id: 'offline/worker',
    })
    const id = endings[0].id
    checkRequest(adapter, 'worker', 'Before unload', id, true)
    await plugin.dispose()
    adapter.requests.length = 0
    await dispatch('send_message', { agent: 'reviewer', message: 'After unload' })
    assert.equal(endings[1].id, id)
    checkSchemas(adapter.requests[0], true, false)
    const request = adapter.requests.find(r => r.model === 'worker')
    checkSchemas(request, true, false)
    checkContext(adapter, request, id, true)
    await dispatch('subagent', { description: 'Native after unload', prompt: 'Use the native launcher' })
    console.log('PASS unloading Forge restores native launch, schemas and depth in the same host')
  })
}

async function loadRelease (dir, version) {
  const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
  assert.equal(manifest.name, 'dsh-subagent-forge')
  assert.equal(manifest.version, version)
  return import(pathToFileURL(join(dir, 'index.js')).href)
}

// Reproduce lead → A → B → C. Inspect the input seen by each model, not just
// whether an adapter ignoring its instructions can force a successful launch.
async function depthThree (home, backport) {
  const workspace = join(home, 'workspace')
  mkdirSync(workspace, { recursive: true })
  const task = (name, model, grant) => ({
    ...(backport ? { description: name } : { name }),
    prompt: `Check layer ${name}`, can_delegate: grant, model_id: `offline/${model}`,
  })
  await boot(home, workspace, undefined, async ({ ctx, agent, adapter, dispatch }) => {
    adapter.actions.set('worker', { name: 'spawn_agent', args: task('b', 'middle', true) })
    adapter.actions.set('middle', { name: 'fork_agent', args: task('c', 'leaf', false) })
    adapter.actions.set('leaf', { name: 'spawn_agent', args: task('forbidden', 'leaf', false) })
    await dispatch('spawn_agent', task('a', 'worker', true), 3)
    const tree = await ctx.subagents.listDescendants(agent.id)
    assert.deepEqual(tree.map(item => item.depth), [1, 2, 3])
    assert.deepEqual(tree.map(item => item.parentId), [agent.id, tree[0].id, tree[1].id])
    if (!backport) assert.deepEqual(tree.map(item => item.path), ['a', 'a/b', 'a/b/c'])
    for (const [i, model] of ['worker', 'middle', 'leaf'].entries()) {
      const requests = adapter.requests.filter(request => request.model === model)
      assert.ok(requests.length, `No ${model} request`)
      for (const request of requests) {
        checkContext(adapter, request, tree[i].id, false)
        const tools = request.tools.map(tool => tool.name)
        assert.ok(tools.includes('send_message'))
        for (const name of builtins) assert.ok(!tools.includes(name))
        for (const name of ['spawn_agent', 'fork_agent']) assert.equal(tools.includes(name), i < 2)
      }
      const log = await persisted(ctx, tree[i].id)
      assert.equal(log.header.delegationDepth, i + 1)
      const calls = log.events.slice(log.inheritedEventCount).filter(e => e.type === 'tool/result')
      assert.equal(calls.length, 1)
      assert.equal(!!calls[0].data.message.isError, i === 2)
    }
    console.log(`PASS Forge ${backport ? '1.x' : '2.x'}: lead → A → B → C, no hidden-tool hints; C cannot launch D`)
  }, { backport })
}

async function checkBackport (home, legacyDir, nextDir) {
  const legacy = await loadRelease(legacyDir, '1.4.1')
  const backport = await loadRelease(nextDir, '1.4.2')
  const workspace = join(home, 'workspace')
  mkdirSync(workspace)
  let worker
  function checkWorker (adapter, before) {
    const request = adapter.requests.find(r => r.model === 'worker')
    const names = request.tools.map(tool => tool.name)
    for (const name of builtins) assert.ok(!names.includes(name))
    for (const name of ['spawn_agent', 'fork_agent']) assert.ok(names.includes(name))
    assert.ok(!names.includes('list_forge_models'))
    checkContext(adapter, request, worker.id, before)
  }
  await boot(home, workspace, undefined, async ({ ctx, agent, adapter, dispatch }) => {
    await dispatch('spawn_agent', {
      description: 'Existing worker', prompt: 'Remember the task', can_delegate: true, model_id: 'offline/worker',
    })
    worker = (await ctx.subagents.listDescendants(agent.id))[0]
    checkWorker(adapter, true)
  }, { legacy })
  const sidecar = join(home, 'subagent-forge', 'children', `${worker.id}.json`)
  const before = readFileSync(sidecar, 'utf8')
  await boot(home, workspace, rootId, async ({ ctx, agent, adapter, dispatch }) => {
    adapter.actions.set('worker', { name: 'spawn_agent', args: {
      description: 'Nested worker', prompt: 'Finish directly', can_delegate: false, model_id: 'offline/leaf',
    } })
    adapter.actions.set('leaf', { name: 'spawn_agent', args: { description: 'Forbidden', can_delegate: false } })
    await dispatch('send_message', { agent: worker.path, message: 'Resume and delegate' }, 2)
    checkWorker(adapter, false)
    const tree = await ctx.subagents.listDescendants(agent.id)
    assert.equal(tree.length, 2)
    assert.equal(tree[0].id, worker.id)
    const leaf = await persisted(ctx, tree[1].id)
    assert.equal(leaf.header.parentSession, worker.id)
    assert.equal(leaf.events.findLast(e => e.type === 'tool/result').data.message.isError, true)
    const request = adapter.requests.find(r => r.model === 'leaf')
    checkSchemas(request, false, false)
    checkContext(adapter, request, tree[1].id, false)
  }, { backport })
  assert.equal(readFileSync(sidecar, 'utf8'), before)
  console.log('PASS 1.4.1 → 1.4.2 resumes the granted worker, permits nested spawn and denies the leaf')
  await depthThree(join(home, 'three'), backport)
}

async function upgrade (home, legacyDir) {
  const legacy = await loadRelease(legacyDir, '1.4.1')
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
    checkRequest(adapter, 'worker', firstTask, original.id, false, { expectedRole: oldRole, legacy: true })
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
    const request = checkRequest(adapter, 'worker', followup, original.id, false, { expectedRole: oldRole })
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
    checkRequest(adapter, 'leaf', newTask, tree[1].id, true)
    await checkChild(ctx, tree[1].id, true)
  }, { config: {} })
  assert.deepEqual(readdirSync(children), [`${original.id}.json`])
  assert.deepEqual([settings, sidecar].map(file => readFileSync(file, 'utf8')), before)
  console.log('PASS new named 2.0 child initialized in-log; old files unchanged and no additional sidecars')
}

const args = process.argv.slice(2)
assert.ok(
  !args.length || (args.length === 2 && args[0] === '--legacy' && args[1]) ||
    (args.length === 3 && args[0] === '--backport' && args[1] && args[2]),
  'Usage: runtime-v2.mjs [--legacy <1.4.1> | --backport <1.4.1> <1.4.2>]',
)
const temp = realpathSync(tmpdir())
const home = mkdtempSync(join(temp, 'forge-v2-runtime-'))
process.env.DSH_HOME = home
process.env.DSH_PROFILE_DIR = join(home, 'profiles', 'isolated')
try {
  await control(join(home, 'native'))
  if (args[0] === '--legacy') await upgrade(home, resolve(args[1]))
  else if (args[0] === '--backport') await checkBackport(home, resolve(args[1]), resolve(args[2]))
  else {
    await run(home)
    await depthThree(join(home, 'three'))
    await coexist(join(home, 'coexist'))
    await unload(join(home, 'unload'))
  }
} finally {
  assert.equal(dirname(resolve(home)), temp)
  assert.equal(realpathSync(home), home)
  rmSync(home, { recursive: true, force: true, maxRetries: 3 })
}
