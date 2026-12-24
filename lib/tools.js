import { listForgeModels, resolveSelection } from './models.js'

// DSH's raw schema subset does not support `pattern`. Match dsh-subagent's
// segment rules here; the runtime reserves names and detects sibling collisions.
const AGENT_NAME = /^[a-z][a-z0-9-]{0,31}$/u

function parameters (inheritsContext) {
  const properties = {
    name: { type: 'string', description: 'Choose a meaningful, sibling-unique task name such as `network-review`, not `agent-1`. Used in the UI and for messages. 1–32 lowercase ASCII letters, digits or hyphens; start with a letter, not `lead`.' },
    prompt: { type: 'string', description: 'First task. Omit to use the configured bootstrap message.' },
    can_delegate: { type: 'boolean', description: 'Allow this child to start subagents. Use true for work that may need decomposition, false for a task it must do alone.' },
    cwd: { type: 'string', description: 'Initial directory. Relative to your current directory; omit to inherit it.' },
    model_id: { type: 'string', description: 'Exact provider/model from `list_forge_models`. Omit to inherit your route and effort without listing models.' },
    reasoning_effort: { type: 'string', description: 'Effort ID for the explicit `model_id`, as listed by `list_forge_models`.' },
    model: { type: 'string', description: 'Legacy alias of `model_id`.' },
    effort: { type: 'string', description: 'Alias of `reasoning_effort`.' },
  }
  if (!inheritsContext) properties.system_prompt = { type: 'string', description: 'Role and standing instructions for this child only.' }
  return { type: 'object', additionalProperties: false, properties, required: ['name', 'can_delegate'] }
}

/** Discovery is separate so the launch schemas do not grow with the allowlist. */
export function buildModelTool (ctx, config) {
  return {
    name: 'list_forge_models',
    host: 'independent',
    description: 'List the allowed Forge model IDs, descriptions and advertised reasoning efforts for explicit child model selection.',
    parameters: { type: 'object', additionalProperties: false, properties: {} },
    output: {
      schema: { type: 'string' },
      render: (_args, text) => [{ type: 'text', text }],
    },
    isConcurrencySafe: () => true,
    execute: (_args, exec) => listForgeModels(ctx, config, exec.signal),
  }
}

/** Forward caller cancellation and the registration generation's lifetime. */
function combineSignals (sources) {
  const controller = new AbortController()
  const cleanups = []
  for (const source of sources) {
    if (source.aborted) controller.abort(source.reason)
    else {
      const abort = () => controller.abort(source.reason)
      source.addEventListener('abort', abort, { once: true })
      cleanups.push(() => source.removeEventListener('abort', abort))
    }
  }
  return { signal: controller.signal, dispose () { for (const cleanup of cleanups) cleanup() } }
}

/** The launch state owns child identity, initialization and rollback. */
export function buildTool (ctx, config, state, options, lease) {
  const { toolName, inheritsContext } = options
  const schema = parameters(inheritsContext)
  return {
    name: toolName,
    host: 'independent',
    description: (inheritsContext
      ? 'Start a child with your completed turns and role, excluding the current turn.'
      : 'Start a fresh child without your conversation history.') +
      ' Returns its full name immediately for `send_message`; completion is reported automatically.',
    parameters: schema,
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: { kind: { type: 'string', const: 'activation' }, name: { type: 'string' } },
        required: ['kind', 'name'],
      },
      render: (_args, value) => [{ type: 'text', text: `started subagent ${value.name}` }],
      presentationMeta: (_args, value) => ({ kind: value.kind, name: value.name }),
    },
    isConcurrencySafe: () => true,
    async execute (args, exec) {
      lease.assertActive()
      const parent = exec.agent
      if (parent === undefined) throw new Error(`${toolName} requires a calling agent`)
      // Object schemas are closed. Also enforce this on direct and nested dispatch.
      for (const field of Object.keys(args)) {
        if (!Object.hasOwn(schema.properties, field) && field !== 'system_prompt') {
          throw new Error(`${toolName} does not accept \`${field}\``)
        }
      }
      const { name, can_delegate: canDelegate } = args
      if (typeof name !== 'string' || name === 'lead' || !AGENT_NAME.test(name)) {
        throw new Error('`name` must match [a-z][a-z0-9-]{0,31} and cannot be `lead`')
      }
      if (typeof canDelegate !== 'boolean') throw new Error('`can_delegate` must be true or false')
      if (inheritsContext && args.system_prompt !== undefined) {
        throw new Error(`${toolName} inherits this conversation's system prompt and does not accept \`system_prompt\`; use ${config.toolName} for a child with its own prompt`)
      }
      const pending = combineSignals([exec.signal, lease.signal])
      try {
        pending.signal.throwIfAborted()
        const selection = await resolveSelection(ctx, config, args, pending.signal)
        // Adapter preflight may ignore cancellation. Recheck before launching.
        lease.assertActive()
        pending.signal.throwIfAborted()
        const activation = await state.launch({
          provider: options.provider, name, label: name, parent,
          prompt: [{ type: 'text', text: args.prompt ?? config.emptyPrompt }],
          ...args.cwd === undefined ? {} : { cwd: args.cwd },
          ...selection === undefined ? {} : { agentOptions: {
            provider: selection.route.provider, model: selection.route.model,
            ...selection.effort === undefined ? {} : { reasoningEffort: selection.effort },
          } },
          signal: pending.signal, delivery: 'parent',
        }, {
          systemPrompt: inheritsContext ? '' : args.system_prompt ?? '',
          canDelegate,
        })
        return { kind: 'activation', name: activation.name }
      } finally { pending.dispose() }
    },
  }
}
