import { randomUUID } from 'node:crypto'
import { resolveSelection } from './models.js'

function modelLines (config) {
  if (config.models.length === 0) return ['Allowed models: none configured yet; omit `model_id` to inherit your own route.']
  return [
    'Allowed models — pass one of these `model_id` values verbatim as `model_id` (the value, not its description):',
    ...config.models.map(entry => `- model_id: ${entry.route}${entry.description?.length > 0 ? `\n  description: ${entry.description}` : ''}`),
  ]
}

function toolDescription (config, inheritsContext) {
  const common = [
    'The child runs in a separate session; you receive its result, not its intermediate steps.',
    'A child can start its own subagents only when you pass `can_delegate: true`; a child that receives the grant decides the same question for its children. Pass `true` when the child’s task may need decomposition, and `false` only for a terminal, single-shot task that must be done alone.',
    config.blockBuiltinDelegation ? 'This tool replaces the built-in delegation tools; they are disabled.' : 'Built-in delegation tools are not blocked by this plugin.',
  ]
  const fresh = [
    'Start a subagent you configure completely: you write its system prompt, optionally its first user message, pick its `model_id` and reasoning effort from the allowed list, and decide whether it may start subagents of its own.',
    'The child starts fresh and does not see this conversation. Put durable role and rules into `system_prompt`, and the concrete task into `prompt`.',
  ]
  const fork = [
    'Start a subagent seeded with this conversation: it receives every completed turn so far, but not the current in-flight one, so build on that context instead of restating it.',
    'Its system prompt and tool set are inherited, so it takes no custom `system_prompt`; use it when the subtask needs this conversation’s context without spending this conversation’s context on the work.',
  ]
  return [...inheritsContext ? fork : fresh, ...modelLines(config), ...common].join('\n')
}

function parameters (inheritsContext) {
  const properties = {
    description: { type: 'string', description: 'A short (3-5 word) label for the delegated task, for display.' },
    prompt: { type: 'string', description: inheritsContext
      ? 'The task for the child. It already sees the completed turns, so state only what is new.'
      : 'The first user message for the child. Omit to start it from the configured bootstrap text.' },
    model_id: { type: 'string', description: 'One of the `model_id` values listed under "Allowed models" — the exact string, not its description. Omit to inherit the parent route.' },
    model: { type: 'string', description: 'Deprecated alias of `model_id`; prefer `model_id`.' },
    reasoning_effort: { type: 'string', description: 'Reasoning effort id advertised for the chosen model. Requires `model_id`.' },
    effort: { type: 'string', description: 'Alias of `reasoning_effort`.' },
    can_delegate: { type: 'boolean', description: 'Whether this child may start its own subagents. Pass `true` when the task may need decomposition — research, multi-file work, anything you would split yourself; pass `false` only for a terminal, single-shot task that must be done alone. The flag bounds recursion; it is not a default to opt out of delegation.' },
    cwd: { type: 'string', description: 'Initial child working directory. Relative paths use your current directory; omitted inherits it.' },
  }
  if (!inheritsContext) properties.system_prompt = { type: 'string', description: 'Durable role and rules for this child only. It replaces the inherited persona for that session; the parent keeps its own.' }
  return { type: 'object', additionalProperties: false, properties, required: ['description', 'can_delegate'] }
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

/** Definitions capture their instance's store and registration-generation lease. */
export function buildTool (ctx, config, storage, options, lease) {
  const { toolName, inheritsContext } = options
  return {
    name: toolName,
    description: toolDescription(config, inheritsContext),
    parameters: parameters(inheritsContext),
    output: {
      schema: {
        type: 'object', additionalProperties: false,
        properties: { kind: { type: 'string', const: 'activation' }, subagentId: { type: 'string' } },
        required: ['kind', 'subagentId'],
      },
      render: (_args, value) => [{ type: 'text', text: `started subagent ${value.subagentId}` }],
    },
    isConcurrencySafe: () => true,
    async execute (args, exec) {
      lease.assertActive()
      const parent = exec.agent
      if (parent === undefined) throw new Error(`${toolName} requires a calling agent`)
      if (inheritsContext && args.system_prompt !== undefined) {
        throw new Error(`${toolName} inherits this conversation's system prompt and does not accept \`system_prompt\`; use ${config.toolName} for a child with its own prompt`)
      }
      const pending = combineSignals([exec.signal, lease.signal])
      try {
        pending.signal.throwIfAborted()
        const selection = await resolveSelection(ctx, config, args, pending.signal)
        // Adapter preflight may ignore cancellation. Recheck ownership after await
        // and before any provisional state or activation can be published.
        lease.assertActive()
        pending.signal.throwIfAborted()
        const childId = randomUUID()
        storage.writeSpec(childId, {
          systemPrompt: inheritsContext || typeof args.system_prompt !== 'string' ? '' : args.system_prompt,
          canDelegate: args.can_delegate === true,
          model: args.model_id ?? args.model ?? null,
          tool: toolName,
          createdAt: Date.now(),
        })
        let activation
        try {
          // DSH >=0.2.2-rc.2 only: task fields are top-level, never `request`.
          activation = await ctx.subagents.startActivation({
            provider: options.provider, childId, label: args.description, parent,
            prompt: [{ type: 'text', text: args.prompt ?? config.emptyPrompt }],
            ...args.cwd === undefined ? {} : { cwd: args.cwd },
            ...selection === undefined ? {} : { agentOptions: {
              provider: selection.route.provider, model: selection.route.model,
              ...selection.effort === undefined ? {} : { reasoningEffort: selection.effort },
            } },
            signal: pending.signal, delivery: 'parent',
          })
        } catch (error) {
          try { storage.removeSpec(childId) } catch (cleanupError) {
            throw new AggregateError([error, cleanupError], 'Subagent start failed and its provisional spec could not be removed')
          }
          throw error
        }
        return { kind: 'activation', subagentId: activation.childId }
      } finally { pending.dispose() }
    },
  }
}
