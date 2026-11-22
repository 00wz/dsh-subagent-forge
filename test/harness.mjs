/** Small synchronous effect model: real ownership/disposers, duplicate checks,
 * exact Agent identity, and deterministic failure injection (not a DSH runtime).
 */
function once (fn) {
  let active = true
  return () => { if (active) { active = false; return fn() } }
}

function owner () {
  const effects = []
  return {
    own (fn) { const dispose = once(fn); effects.push(dispose); return dispose },
    effect (setup) { return this.own(setup()) },
    dispose () {
      const errors = []
      for (const dispose of effects.splice(0).reverse()) {
        try { dispose() } catch (error) { errors.push(error) }
      }
      if (errors.length) throw new AggregateError(errors, 'test owner disposal failed')
    },
  }
}

export function makeCtx ({ llm, withWebServer = true } = {}) {
  const root = owner()
  const registered = new Map()
  const guards = []
  const restrictions = []
  const routes = []
  const logs = []
  const activations = []
  const agents = []
  const listeners = new Map()
  const builtins = new Set(['subagent', 'subagent_fork', 'list_subagent_models', 'workflow', 'read', 'some_other_delegator'])
  const ctx = {
    registered, guards, restrictions, routes, logs, activations, liveAgents: agents,
    fail: () => {},
    tools: {
      register (tool) {
        ctx.fail('register', tool.name)
        if (registered.has(tool.name)) throw new Error(`duplicate tool ${tool.name}`)
        registered.set(tool.name, tool)
        return root.own(() => {
          if (registered.get(tool.name) === tool) registered.delete(tool.name)
          ctx.fail('unregister', tool.name)
        })
      },
      guard (predicate) {
        ctx.fail('guard')
        guards.push(predicate)
        return root.own(() => { const at = guards.indexOf(predicate); if (at >= 0) guards.splice(at, 1) })
      },
    },
    agents: { list: () => [...agents] },
    subagents: {
      async startActivation (spec) {
        ctx.fail('activation', spec)
        if (spec.parent === undefined || !Array.isArray(spec.prompt) || spec.request !== undefined) throw new Error('activation requires flat DSH rc2+ fields')
        activations.push(spec)
        return { childId: spec.childId }
      },
    },
    systemPrompt: { getSectionOrder: () => 1 },
    logger: { info: text => logs.push(`info: ${text}`), warn: text => logs.push(`warn: ${text}`) },
    effect: setup => root.effect(setup),
    on (name, listener) {
      const set = listeners.get(name) ?? new Set()
      listeners.set(name, set)
      set.add(listener)
      return root.own(() => set.delete(listener))
    },
    emit (name, payload) { for (const listener of [...listeners.get(name) ?? []]) listener(payload) },
    get (service) {
      if (service === 'llm') return llm
      if (service === 'webServer') return ctx.webServer
      return undefined
    },
    inject (deps, callback) {
      const scopedOwner = owner()
      const scoped = { ...ctx, effect: setup => scopedOwner.effect(setup) }
      const dispose = root.own(() => scopedOwner.dispose())
      try { if (deps.every(dep => ctx.get(dep) !== undefined)) callback(scoped) } catch (error) { dispose(); throw error }
      // Cordis inject returns a Fiber & PromiseLike<Fiber>, not a function.
      return { dispose }
    },
    dispose: () => root.dispose(),
    makeAgent (id, { announce = true, presetPersona } = {}) {
      const own = owner()
      const masks = []
      const sections = new Map()
      if (presetPersona !== undefined) sections.set('deployment:persona-prefix', { text: presetPersona })
      const agent = {
        id, masks, sections,
        ctx: {
          effect: setup => own.effect(setup),
          tools: {
            restrict (filter) {
              ctx.fail('restrict', { agent, filter })
              if (filter.deny.some(name => !registered.has(name) && !builtins.has(name))) throw new Error('tools.restrict() names unknown global tool')
              const record = { ...filter }
              masks.push(record)
              return own.own(() => { const at = masks.indexOf(record); if (at >= 0) masks.splice(at, 1) })
            },
          },
          systemPrompt: {
            getSectionOrder: () => 1,
            section (section) {
              ctx.fail('persona', { agent, section })
              if (sections.has(section.name)) throw new Error(`duplicate section ${section.name}`)
              sections.set(section.name, section)
              return own.own(() => { if (sections.get(section.name) === section) sections.delete(section.name) })
            },
          },
        },
        dispose: once(() => {
          own.dispose()
          const at = agents.indexOf(agent)
          if (at >= 0) agents.splice(at, 1)
          ctx.emit('agent/disposed', { agent })
        }),
      }
      agents.push(agent)
      if (announce) {
        try { ctx.emit('agent/created', { agent }) } catch (error) { agent.dispose(); throw error }
      }
      return agent
    },
  }
  ctx.webServer = withWebServer ? {
    register (route) {
      ctx.fail('route')
      routes.push(route)
      return once(() => { const at = routes.indexOf(route); if (at >= 0) routes.splice(at, 1) })
    },
  } : undefined
  return ctx
}
