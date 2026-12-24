import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'

// A real context notice, not an unknown Session event. Only the producer-owned
// source is machine-readable. Never derive authority by parsing message text.
const KIND = 'subagent-forge/init'
const KEY = 'subagent-forge/session-signing'
const DENY = Object.freeze({ canDelegate: false, systemPrompt: '' })

// Host-only SessionData projection. Do not persist a second copy of the role
// in the projection cache, or treat a cached authorization as authoritative.
export const forgeState = {
  key: 'subagentForgeInitV1',
  init: (header, cut) => ({ cut, child: header.origin === 'subagent', started: false }),
  apply (state, event) {
    if (!state.child || state.invalid || event.seq < state.cut) return state
    if (event.type === 'subagent/descriptor') {
      if (state.descriptor) return { ...state, invalid: 'multiple child descriptors' }
      return { ...state, descriptor: event.data }
    }
    if (event.type === 'turn/start' && !state.started) return { ...state, started: true }
    if (event.type !== 'agent/inbox/spliced') return state
    for (const msg of event.data.inserted) {
      const source = msg.source
      if (source?.kind !== KIND) continue
      if (state.init) {
        // An interrupted claim can return this same immutable message to the inbox.
        if (state.id === msg.id && state.init.mac === source.mac && state.init.version === source.version &&
            state.init.systemPrompt === source.systemPrompt && state.init.canDelegate === source.canDelegate) continue
        return { ...state, invalid: 'conflicting initialization messages' }
      }
      if (state.descriptor?.mode !== 'continuable' || state.started || event.data.target !== 'next-step' ||
          msg.role !== 'user' || typeof msg.id !== 'string' || source.version !== 1 ||
          typeof source.systemPrompt !== 'string' || typeof source.canDelegate !== 'boolean' ||
          typeof source.mac !== 'string' || !/^[a-f0-9]{64}$/u.test(source.mac)) {
        return { ...state, invalid: 'malformed, late or unsupported initialization' }
      }
      state = { ...state, id: msg.id, init: source }
    }
    return state
  },
}

// One local owner secret for all sessions. ID-independent to support copies.
// This authenticates the assignment only, not the rest of an imported log.
function decodeKey (record) {
  if (record === undefined) return undefined
  if (record?.kind !== 'grant' || typeof record.payload?.key !== 'string' || !/^[0-9a-f]{64}$/u.test(record.payload.key)) {
    throw new Error('Invalid Subagent Forge signing credential. Restore it rather than replacing it.')
  }
  return Buffer.from(record.payload.key, 'hex')
}

export async function registerState (ctx) {
  const handle = await ctx.sessionData.register(forgeState)
  const key = decodeKey(await ctx.credentials.readRecord(KEY))
  return { handle, key }
}

async function getOrCreateKey (credentials) {
  await credentials.modifyRecord(KEY, async current => current === undefined
    ? { kind: 'grant', payload: { key: randomBytes(32).toString('hex') } }
    : undefined)
  const key = decodeKey(await credentials.readRecord(KEY))
  if (!key) throw new Error('Subagent Forge could not persist its signing credential')
  return key
}

function tag (key, header, descriptor, id, spec) {
  const fields = [KIND, 1, header.createdAt, descriptor.provider, descriptor.label, id, spec.systemPrompt, spec.canDelegate]
  return createHmac('sha256', key).update(JSON.stringify(fields)).digest()
}

export function createAgentState (ctx, storage, options) {
  const pending = new Map()
  const active = new WeakMap()
  let key = options.key
  let generating

  function read (agent) {
    if (active.has(agent)) return active.get(agent)
    const session = agent.session
    if (session?.header.origin !== 'subagent') return undefined
    if (pending.get(agent.id)?.ready === false) return DENY
    const state = options.handle.stateOf(session)
    if (state.invalid) throw new Error(`Subagent Forge: ${state.invalid}`)
    let spec
    if (state.init) {
      if (!key || !timingSafeEqual(tag(key, session.header, state.descriptor, state.id, state.init), Buffer.from(state.init.mac, 'hex'))) {
        throw new Error('Subagent Forge: untrusted role or delegation assignment. Restore the original DSH signing credential or start a new child.')
      }
      spec = { systemPrompt: state.init.systemPrompt, canDelegate: state.init.canDelegate }
    } else {
      // Version 1 sidecars remain read-only. Missing data must not expand the
      // capabilities of an unrecognized child. Ordinary roots are unaffected.
      spec = storage.readSpec(agent.id) ?? DENY
    }
    active.set(agent, spec)
    return spec
  }

  async function initialize (agent, source, ticket) {
    const session = agent.session
    const { descriptor, started, init, invalid, child } = options.handle.stateOf(session)
    if (source !== 'startup' || !child || init || invalid || started || ticket.claimed ||
        session.header.parentSession !== ticket.parentId || descriptor?.mode !== 'continuable' ||
        descriptor.provider !== ticket.provider || descriptor.label !== ticket.name) {
      throw new Error('Subagent Forge: unexpected child startup or identity')
    }
    ticket.claimed = true
    if (!key) {
      generating ??= getOrCreateKey(ctx.credentials).finally(() => { generating = undefined })
      key = await generating
    }
    ticket.signal.throwIfAborted()
    const id = randomUUID()
    const mac = tag(key, session.header, descriptor, id, ticket.spec).toString('hex')
    agent.inject({ id, role: 'user', source: { kind: KIND, version: 1, ...ticket.spec, mac },
      content: [{ type: 'text', text: ticket.spec.canDelegate
        ? 'Forge: you may delegate subtasks within the available tools and policy.'
        : 'Forge: complete this assignment yourself. Delegation is disabled.' }] })
    const state = options.handle.stateOf(session)
    if (state.id !== id || state.invalid) throw new Error('Subagent Forge: initialization was not committed')
    await ctx.sessions.flush(session)
    ticket.signal.throwIfAborted()
    ticket.ready = true
  }

  return {
    read,
    initializing: agent => pending.get(agent.id)?.ready === false,
    prepare (agent, source) {
      const ticket = pending.get(agent.id)
      if (ticket) return initialize(agent, source, ticket)
    },
    async launch (request, spec) {
      const parent = read(request.parent)
      if (parent && !parent.canDelegate) throw new Error('Subagent Forge: this child cannot delegate')
      const provider = ctx.subagents.getProvider(request.provider)
      if (provider?.continuable !== true) throw new Error('Subagent Forge requires a local continuable provider')
      const childId = randomUUID()
      const ticket = {
        ready: false, parentId: request.parent.id, name: request.name, signal: request.signal, provider: request.provider,
        spec: { systemPrompt: provider.inheritsParentContext ? parent?.systemPrompt ?? '' : spec.systemPrompt, canDelegate: spec.canDelegate },
      }
      pending.set(childId, ticket)
      try {
        const activation = await ctx.subagents.startActivation({ ...request, childId })
        if (!ticket.ready || activation.childId !== childId) {
          await activation.dispose?.()
          throw new Error('Subagent Forge: the provider did not initialize the requested child')
        }
        return activation
      } finally { pending.delete(childId) }
    },
  }
}
