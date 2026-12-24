import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildModelTool, buildTool } from '../lib/tools.js'

const models = [
  { route: 'local/family/fast', description: 'Quick edits' },
  { route: 'cloud/large', description: 'Подробный анализ' },
]
const args = { name: 'reviewer-2', can_delegate: false }

function fixture (llm, routes = models) {
  const config = { toolName: 'spawn_agent', forkToolName: 'fork_agent', emptyPrompt: 'Begin.', models: routes }
  const ctx = { get: key => { assert.equal(key, 'llm'); return llm } }
  const calls = []
  const state = {
    async launch (spec, init) {
      calls.push({ spec, init })
      return { childId: 'private-id', name: `editor/${spec.name}` }
    },
  }
  const lifetime = new AbortController()
  const lease = { signal: lifetime.signal, assertActive: () => lifetime.signal.throwIfAborted() }
  const caller = new AbortController()
  const exec = { agent: { id: 'editor-id' }, signal: caller.signal }
  return {
    spawn: buildTool(ctx, config, state, { toolName: config.toolName, provider: 'spawn', inheritsContext: false }, lease),
    fork: buildTool(ctx, config, state, { toolName: config.forkToolName, provider: 'fork', inheritsContext: true }, lease),
    list: buildModelTool(ctx, config), exec, calls, state, caller, lifetime,
  }
}

test('closed launch schemas require name and can_delegate; no model catalog is sent eagerly', () => {
  const { spawn, fork, list } = fixture()
  for (const tool of [spawn, fork, list]) {
    assert.equal(tool.host, 'independent')
    assert.equal(tool.parameters.additionalProperties, false)
    const schema = JSON.stringify({ description: tool.description, parameters: tool.parameters })
    for (const row of models) {
      assert.ok(!schema.includes(row.route))
      assert.ok(!schema.includes(row.description))
    }
  }
  for (const tool of [spawn, fork]) {
    assert.deepEqual(tool.parameters.required, ['name', 'can_delegate'])
    const fields = tool.parameters.properties
    for (const key of ['description', 'agent_preset', 'workspaceId']) assert.ok(!(key in fields))
    assert.match(fields.model_id.description, /list_forge_models/)
  }
  assert.ok('system_prompt' in spawn.parameters.properties)
  assert.ok(!('system_prompt' in fork.parameters.properties))
  assert.equal(list.name, 'list_forge_models')
  assert.deepEqual(list.parameters.properties, {})
})

test('spawn passes the original cwd and separates launch from private role and grant', async () => {
  const { spawn, exec, calls } = fixture(undefined, [])
  const input = { ...args, cwd: '../workspace', system_prompt: 'Review.', prompt: 'Check the patch.' }
  const result = await spawn.execute(input, exec)
  assert.equal(calls.length, 1)
  const { spec, init } = calls[0]
  assert.deepEqual(spec, {
    provider: 'spawn', parent: exec.agent, name: args.name, label: args.name,
    cwd: input.cwd, delivery: 'parent', prompt: [{ type: 'text', text: input.prompt }], signal: spec.signal,
  })
  assert.equal(spec.signal.aborted, false)
  assert.deepEqual(init, { systemPrompt: input.system_prompt, canDelegate: false })
  assert.deepEqual(result, { kind: 'activation', name: 'editor/reviewer-2' })
  assert.deepEqual(spawn.output.presentationMeta(input, result), result)
  assert.deepEqual(spawn.output.render(input, result), [{ type: 'text', text: 'started subagent editor/reviewer-2' }])
})

test('fork forwards its own grant and leaves inherited role, cwd and route to the runtime', async () => {
  const { fork, calls, exec } = fixture()
  await assert.rejects(fork.execute({ ...args, system_prompt: 'No' }, exec), /system_prompt/)
  const result = await fork.execute({ name: 'a'.repeat(32), can_delegate: true }, exec)
  assert.equal(calls.length, 1)
  const { spec, init } = calls[0]
  assert.equal(spec.provider, 'fork')
  assert.equal(spec.label, spec.name)
  assert.deepEqual(spec.prompt, [{ type: 'text', text: 'Begin.' }])
  assert.deepEqual(init, { systemPrompt: '', canDelegate: true })
  for (const key of ['agentOptions', 'cwd', 'workspaceId', 'agentPreset', 'childId']) assert.ok(!(key in spec))
  assert.deepEqual(fork.output.presentationMeta(args, result), { kind: 'activation', name: `editor/${spec.name}` })
})

test('invalid names, missing grants and missing parent never reach launch', async () => {
  const { spawn, calls, exec } = fixture()
  for (const name of [undefined, '', null, 2, 'lead', 'A', '0x', '-a', 'a_b', 'a/b', 'тест', 'agent ', 'a'.repeat(33)]) {
    await assert.rejects(spawn.execute({ ...args, name }, exec), /name/)
  }
  for (const field of ['description', 'agent_preset', 'workspaceId']) {
    await assert.rejects(spawn.execute({ ...args, [field]: 'ignored?' }, exec), /does not accept/)
  }
  await assert.rejects(spawn.execute({ name: 'agent' }, exec), /can_delegate/)
  await assert.rejects(spawn.execute(args, { signal: exec.signal }), /calling agent/)
  assert.equal(calls.length, 0)
})

test('discovery lists only configured routes, respects custom descriptions and tolerates a failed lookup', async () => {
  const lookedUp = []
  const { list, exec } = fixture({
    async resolveModelInfo (provider, model, signal) {
      lookedUp.push([provider, model, signal])
      if (provider === 'cloud') throw new Error('provider offline')
      return { reasoning: { defaultEffort: 'low', efforts: [{ id: 'low' }, { id: 'high' }] } }
    },
  })
  const result = await list.execute({}, exec)
  assert.deepEqual(lookedUp, [['local', 'family/fast', exec.signal], ['cloud', 'large', exec.signal]])
  assert.match(result, /local\/family\/fast — Quick edits\n  reasoning_effort: low \(default\), high/)
  assert.match(result, /cloud\/large — Подробный анализ \(model metadata unavailable\)/)
  assert.deepEqual(list.output.render({}, result), [{ type: 'text', text: result }])
})

test('empty allowlist still permits inheritance, not explicit overrides', async () => {
  const { spawn, list, exec, calls } = fixture(undefined, [])
  assert.match(await list.execute({}, exec), /inherit/)
  await assert.rejects(spawn.execute({ ...args, model_id: 'p/m' }, exec), /no models/)
  await spawn.execute(args, exec)
  assert.equal(calls.length, 1)
  assert.ok(!('agentOptions' in calls[0].spec))
})

test('explicit selection is preflighted for both launch modes, with no discovery dependency', async () => {
  const checks = []
  const { fork, spawn, exec, calls } = fixture({
    async resolveCallConfig (value, signal) {
      checks.push({ value, signal })
      if (value.reasoningEffort === 'wrong') throw new Error('unsupported effort')
    },
  })
  await assert.rejects(spawn.execute({ ...args, model_id: 'other/model' }, exec), /list_forge_models/)
  await assert.rejects(fork.execute({ ...args, reasoning_effort: 'high' }, exec), /requires/)
  await assert.rejects(spawn.execute({ ...args, model_id: models[0].route, model: models[1].route }, exec), /conflicting/)
  await assert.rejects(fork.execute({ ...args, reasoning_effort: 'low', effort: 'high' }, exec), /conflicting/)
  assert.equal(checks.length, 0)
  await spawn.execute({ ...args, model_id: models[0].route, reasoning_effort: 'high' }, exec)
  await fork.execute({ ...args, model: models[1].route, effort: 'low' }, exec)
  await assert.rejects(spawn.execute({ ...args, model_id: models[0].route, reasoning_effort: 'wrong' }, exec), /unsupported effort/)
  assert.equal(calls.length, 2)
  assert.deepEqual(calls.map(({ spec }) => spec.agentOptions), [
    { provider: 'local', model: 'family/fast', reasoningEffort: 'high' },
    { provider: 'cloud', model: 'large', reasoningEffort: 'low' },
  ])
  for (const [i, { spec }] of calls.entries()) {
    assert.deepEqual(checks[i].value, spec.agentOptions)
    assert.equal(checks[i].signal, spec.signal)
  }
})

test('cancellation and registration replacement during preflight prevent launch', async () => {
  for (const key of ['caller', 'lifetime']) {
    const f = fixture({ resolveCallConfig: async () => f[key].abort(new Error('stale')) })
    await assert.rejects(f.spawn.execute({ ...args, model_id: models[0].route }, f.exec), /stale/)
    assert.equal(f.calls.length, 0)
  }
  const f = fixture({ resolveModelInfo: async () => f.caller.abort(new Error('stop listing')) })
  await assert.rejects(f.list.execute({}, f.exec), /stop listing/)
})

test('the launcher owns rollback and DSH duplicate-name diagnostics propagate', async () => {
  const { state, spawn, exec } = fixture()
  const duplicate = Object.assign(new Error('name already taken'), { code: 'DUPLICATE_AGENT_NAME' })
  state.launch = async () => { throw duplicate }
  await assert.rejects(spawn.execute(args, exec), error => error === duplicate)
})
