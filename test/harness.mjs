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
  const records = new Map()
  const ctx = {
    registered, guards, restrictions, routes, logs, activations, liveAgents: agents,
    fiber: { entry: { id: 'subagent-forge' } },
    configEditor: {
      async edit (entry, change) {
        if (entry !== ctx.fiber.entry) throw Error('incorrect config owner')
        ctx.edited = change(ctx.edited ?? {})
        return ctx.edited
      },
    },
    credentials: {
      readRecord: async key => records.get(key),
      async modifyRecord (key, change) {
        const next = await change(records.get(key))
        if (next !== undefined && !records.has(key)) records.set(key, next)
      },
    },
    sessions: { async flush (session) { ctx.fail('flush', session) } },
    sessionData: {
      register: async def => ({ stateOf: session => session.events.reduce(def.apply, def.init(session.header, session.cut)) }),
    },
    async announce (agent, source) {
      for (const listener of [...listeners.get('agent/created') ?? []]) await listener({ agent, source })
    },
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
      getProvider: name => ({ continuable: true, inheritsParentContext: name === 'fork' }),
      async startActivation (spec) {
        ctx.fail('activation', spec)
        if (spec.parent === undefined || !Array.isArray(spec.prompt) || spec.request !== undefined) throw new Error('activation requires flat DSH rc2+ fields')
        const name = spec.parent.path ? `${spec.parent.path}/${spec.name}` : spec.name
        if (agents.some(a => a.path === name)) throw Error('DUPLICATE_AGENT_NAME')
        const agent = ctx.makeAgent(spec.childId, { announce: false })
        agent.path = name
        agent.session.header.parentSession = spec.parent.id
        if (spec.provider === 'fork') {
          agent.session.events = structuredClone(spec.parent.session?.events ?? [])
          agent.session.cut = agent.session.events.length
        }
        agent.append('subagent/descriptor', { mode: 'continuable', provider: spec.provider, label: spec.label })
        try { await ctx.announce(agent, 'startup') } catch (error) { agent.dispose(); throw error }
        agent.append('turn/start', { turn: 1 })
        activations.push(spec)
        return { childId: spec.childId, name, dispose: agent.dispose }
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
      if (service === 'configEditor') return ctx.configEditor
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
    makeAgent (id, { announce = true, presetPersona, origin = 'subagent', session } = {}) {
      const own = owner()
      const masks = []
      const contexts = new Map()
      const sections = new Map()
      if (presetPersona !== undefined) sections.set('deployment:persona-prefix', { text: presetPersona })
      const agent = {
        id, masks, sections, contexts,
        session: session ?? { header: { id, origin, createdAt: Date.now() }, events: [], cut: 0 },
        append (type, data) { this.session.events.push({ type, data, seq: this.session.events.length, time: Date.now() }) },
        inject (msg) { this.append('agent/inbox/spliced', { target: 'next-step', start: 0, inserted: [msg] }) },
        ctx: {
          effect: setup => own.effect(setup),
          tools: {
            restrict (filter) {
              ctx.fail('restrict', { agent, filter })
              // DSH accepts deny names before a preset or provider offers them.
              if (filter.deny.includes('run_code')) throw new Error('reserved tool')
              const record = { ...filter }
              masks.push(record)
              return own.own(() => { const at = masks.indexOf(record); if (at >= 0) masks.splice(at, 1) })
            },
          },
          systemPrompt: {
            getSectionOrder: () => 1,
            getContextOrder: key => key === 'SUBAGENT_DELEGATION' ? 120 : undefined,
            context (entry) {
              ctx.fail('context', { agent, entry })
              if (contexts.has(entry.name)) throw new Error(`duplicate context ${entry.name}`)
              contexts.set(entry.name, entry)
              return own.own(() => { if (contexts.get(entry.name) === entry) contexts.delete(entry.name) })
            },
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
