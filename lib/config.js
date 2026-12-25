/** Configuration validation is pure and runs before registrations or disk writes. */
export const BUILTIN_LAUNCHERS = ['subagent', 'subagent_fork']
export const REPLACED_TOOLS = [...BUILTIN_LAUNCHERS, 'list_subagent_models']
const DEFAULTS = {
  toolName: 'spawn_agent', forkToolName: 'fork_agent',
  subagentProvider: 'spawn', forkProvider: 'fork', blockBuiltinDelegation: true,
  blockedTools: [], models: [], extraDelegationTools: ['workflow'],
  emptyPrompt: 'Begin the task described in your system prompt.',
}

export function normalizeModels (models) {
  const seen = new Set()
  const result = []
  for (const entry of Array.isArray(models) ? models : []) {
    const route = typeof entry?.route === 'string' ? entry.route.trim() : ''
    if (route.length === 0 || seen.has(route)) continue
    seen.add(route)
    result.push({ route, description: typeof entry?.description === 'string' ? entry.description : '' })
  }
  return result
}

export function parseRoute (route) {
  const slash = route.indexOf('/')
  if (slash <= 0 || slash === route.length - 1) throw new Error(`model route "${route}" must be "provider/model"`)
  return { provider: route.slice(0, slash), model: route.slice(slash + 1) }
}

export function delegationTools (config) {
  return [...new Set([config.toolName, config.forkToolName, 'list_forge_models', ...REPLACED_TOOLS, ...config.extraDelegationTools])]
}

export function effectiveBlockedTools (config) {
  return config.blockBuiltinDelegation ? [...new Set([...REPLACED_TOOLS, ...config.blockedTools])] : []
}

function validate (raw = {}) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('configuration must be an object')
  const value = {}
  for (const [key, fallback] of Object.entries(DEFAULTS)) {
    value[key] = raw[key] === undefined ? (Array.isArray(fallback) ? [...fallback] : fallback) : raw[key]
  }
  for (const key of ['toolName', 'forkToolName', 'subagentProvider', 'forkProvider', 'emptyPrompt']) {
    if (typeof value[key] !== 'string' || value[key].trim().length === 0) throw new Error(`\`${key}\` must be a non-empty string`)
    if (key !== 'emptyPrompt') value[key] = value[key].trim()
  }
  if (new Set([value.toolName, value.forkToolName, 'list_forge_models']).size !== 3) throw new Error('Forge tool names must be distinct')
  if (typeof value.blockBuiltinDelegation !== 'boolean') throw new Error('`blockBuiltinDelegation` must be a boolean')
  for (const key of ['blockedTools', 'extraDelegationTools']) {
    if (!Array.isArray(value[key]) || value[key].some(name => typeof name !== 'string' || name.trim().length === 0)) {
      throw new Error(`\`${key}\` must be an array of non-empty tool names`)
    }
    value[key] = [...new Set(value[key].map(name => name.trim()))]
  }
  const blocked = effectiveBlockedTools(value)
  if ([value.toolName, value.forkToolName, 'list_forge_models'].some(name => blocked.includes(name))) {
    throw new Error('Forge tool names must not collide with blocked tool names')
  }
  if (!Array.isArray(value.models)) throw new Error('`models` must be an array of { route, description }')
  value.models = normalizeModels(value.models)
  for (const entry of value.models) parseRoute(entry.route)
  return value
}

export function sanitize (raw) {
  try { return validate(raw) } catch (error) {
    error.code = 'FORGE_INVALID_CONFIG'
    throw error
  }
}

/** Never leak mutable internal configuration through the public instance API. */
export function cloneConfig (value) {
  return JSON.parse(JSON.stringify(value))
}
