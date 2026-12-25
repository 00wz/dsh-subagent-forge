import { BUILTIN_LAUNCHERS, delegationTools, effectiveBlockedTools } from './config.js'
import { buildTool, buildModelTool } from './tools.js'

export function once (callback) {
  let done = false
  let result
  return () => {
    if (done) return result
    done = true
    result = callback()
    return result
  }
}

/** Drain every effect even when one teardown fails. */
export function disposeAll (disposers) {
  const errors = []
  const pending = []
  const finish = () => {
    if (errors.length > 0) {
      const error = new AggregateError(errors, 'Forge effect cleanup failed')
      error.code = 'FORGE_CLEANUP_FAILED'
      throw error
    }
  }
  for (const dispose of disposers.splice(0).reverse()) {
    try {
      const result = dispose()
      if (result !== undefined && typeof result?.then === 'function') {
        pending.push(Promise.resolve(result).catch(error => { errors.push(error) }))
      }
    } catch (error) { errors.push(error) }
  }
  return pending.length > 0 ? Promise.all(pending).then(finish) : finish()
}

function persona (agent, text) {
  if (typeof text !== 'string' || text.trim().length === 0) return undefined
  const prompt = agent.ctx.systemPrompt
  const order = prompt.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX')
  try {
    return prompt.section({ name: 'deployment:persona-prefix', order, text, interpolate: false })
  } catch (error) {
    // A preset can already own the same scope's persona. Do not disguise other failures.
    if (!/duplicate|already (?:registered|exists)/iu.test(error.message)) throw error
    return prompt.section({ name: 'subagent-forge:persona', order: order + 0.5, text, interpolate: false })
  }
}

/** Own all global and per-Agent effects for one configuration generation. */
export function mount (ctx, config, state) {
  const disposers = []
  const agents = new Map()
  const blocked = effectiveBlockedTools(config)
  const blockedSet = new Set(blocked)
  const delegation = delegationTools(config)
  const delegationNames = new Set(delegation)
  let disposed = false
  const lifetime = new AbortController()
  const lease = {
    signal: lifetime.signal,
    assertActive () { lifetime.signal.throwIfAborted() },
  }

  // DSH couples guidance to tool visibility, but dsh-tool-subagent registers
  // depth separately. Shadow only its inherited launch contexts, not discovery,
  // workflow, unrelated blocked tools, or the child's identity and permissions.
  const warned = new Set()
  function restrictDelegation (scope, deny, owned) {
    if (!deny.length) return
    owned.push(once(scope.tools.restrict({ deny })))
    for (const name of BUILTIN_LAUNCHERS) {
      if (!deny.includes(name)) continue
      const key = `tool:${name}:depth`
      try {
        owned.push(once(scope.systemPrompt.context({
          name: key, order: scope.systemPrompt.getContextOrder('SUBAGENT_DELEGATION'), text: '',
        })))
      } catch (error) {
        // A same-scope owner or incompatible prompt API must not take down
        // agent creation or undo the restriction. Never remove another owner.
        if (warned.has(key)) continue
        warned.add(key)
        ctx.logger?.warn(`subagent-forge: cannot override ${key}; tool remains blocked but depth guidance may persist: ${error.message}`)
      }
    }
  }

  function syncAgent (agent) {
    if (disposed || agents.has(agent) || state.initializing(agent)) return
    const spec = state.read(agent)
    const names = [...new Set([...blocked, ...spec !== undefined && spec.canDelegate !== true ? delegation : []])]
    const entry = {}
    agents.set(agent, entry)
    try {
      entry.dispose = agent.ctx.effect(() => {
        const owned = []
        const cleanup = once(() => {
          agents.delete(agent)
          return disposeAll(owned)
        })
        try {
          restrictDelegation(agent.ctx, names, owned)
          const disposePersona = persona(agent, spec?.systemPrompt)
          if (disposePersona !== undefined) owned.push(once(disposePersona))
        } catch (error) {
          try { cleanup() } catch (cleanupError) { throw Object.assign(new AggregateError([error, cleanupError], 'Agent registration and cleanup failed'), { code: 'FORGE_CLEANUP_FAILED' }) }
          throw error
        }
        return cleanup
      })
    } catch (error) {
      agents.delete(agent)
      throw error
    }
  }

  const dispose = once(() => {
    disposed = true
    lifetime.abort(new Error('Forge tool generation is no longer active'))
    const owned = [...disposers, ...[...agents.values()].map(entry => entry.dispose)]
    agents.clear()
    disposers.length = 0
    return disposeAll(owned)
  })
  try {
    if (blocked.length > 0) disposers.push(once(ctx.tools.guard(execution => blockedSet.has(execution.name)
      ? `Blocked by subagent-forge: ${execution.name} is not available in this deployment.`
      : undefined)))
    disposers.push(once(ctx.tools.guard((execution) => {
      if (!delegationNames.has(execution.name) || execution.agent === undefined) return undefined
      const spec = state.read(execution.agent)
      if (spec === undefined || spec.canDelegate === true) return undefined
      return 'Blocked by subagent-forge: this subagent was started without `can_delegate`, so it cannot delegate further.'
    })))
    disposers.push(once(ctx.tools.register(buildTool(ctx, config, state, {
      toolName: config.toolName, provider: config.subagentProvider, inheritsContext: false,
    }, lease))))
    disposers.push(once(ctx.tools.register(buildTool(ctx, config, state, {
      toolName: config.forkToolName, provider: config.forkProvider, inheritsContext: true,
    }, lease))))
    disposers.push(once(ctx.tools.register(buildModelTool(ctx, config))))
    for (const agent of ctx.agents.list()) syncAgent(agent)
    return {
      dispose,
      syncAgent,
      detachAgent (agent) { agents.get(agent)?.dispose() },
    }
  } catch (error) {
    try { dispose() } catch (cleanupError) { throw Object.assign(new AggregateError([error, cleanupError], 'Forge mount and cleanup failed'), { code: 'FORGE_CLEANUP_FAILED' }) }
    throw error
  }
}
