import { normalizeModels, parseRoute } from './config.js'

function formatTokens (value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined
  if (value >= 1048576) return `${(value / 1048576).toFixed(1).replace(/\.0$/u, '')}M`
  if (value >= 1024) return `${Math.round(value / 1024)}k`
  return String(value)
}

function modelFacts (model, info) {
  const modalities = Array.isArray(model?.inputModalities) && model.inputModalities.length > 0
    ? model.inputModalities
    : Array.isArray(info?.inputModalities) && info.inputModalities.length > 0 ? info.inputModalities : ['text']
  const parts = [modalities.includes('image') ? 'text+image' : 'text only']
  const context = formatTokens(info?.contextWindow ?? info?.context?.contextWindow ?? model?.contextWindow)
  const output = formatTokens(info?.maxTokens ?? info?.defaultMaxTokens ?? model?.maxTokens)
  if (context !== undefined) parts.push(`${context} context`)
  if (output !== undefined) parts.push(`${output} output`)
  return parts.join(' · ')
}

/** Read only advertised facts; a failing provider does not hide the others. */
export async function discoverModels (ctx) {
  const llm = ctx.get('llm')
  if (llm === undefined) return undefined
  const found = []
  for (const provider of llm.listProviders()) {
    let models
    try { models = await llm.listModels(provider.id) } catch (error) {
      ctx.logger?.warn(`subagent-forge: cannot list the models of provider "${provider.id}": ${error?.message ?? error}`)
      continue
    }
    for (const model of Array.isArray(models) ? models : []) {
      if (typeof model?.id !== 'string' || model.id.trim().length === 0) continue
      let info
      try { info = await llm.resolveModelInfo(provider.id, model.id) } catch { /* facts are optional */ }
      const declared = typeof model.description === 'string' ? model.description.trim() : ''
      found.push({ route: `${provider.id}/${model.id}`, description: declared || modelFacts(model, info) })
    }
  }
  return normalizeModels(found)
}

/** Enrich only Forge-authorized routes; provider metadata is advisory. */
async function modelLine (llm, entry, signal) {
  const { provider, model } = parseRoute(entry.route)
  const label = entry.description ? `${entry.route} — ${entry.description}` : entry.route
  if (typeof llm?.resolveModelInfo !== 'function') return label
  let info
  try { info = await llm.resolveModelInfo(provider, model, signal) } catch {
    signal?.throwIfAborted()
    return `${label} (model metadata unavailable)`
  }
  const reasoning = info?.reasoning
  if (!reasoning?.efforts?.length) return label
  const efforts = reasoning.efforts.map(({ id }) => id === reasoning.defaultEffort ? `${id} (default)` : id)
  return `${label}\n  reasoning_effort: ${efforts.join(', ')}`
}

export async function listForgeModels (ctx, config, signal) {
  signal?.throwIfAborted()
  if (!config.models.length) return 'No explicit models configured. Omit `model_id` and `reasoning_effort` to inherit the parent selection.'
  const llm = ctx.get('llm')
  const lines = []
  // Preserve allowlist order and bound simultaneous metadata requests.
  const batchSize = 4
  for (let i = 0; i < config.models.length; i += batchSize) {
    const batch = config.models.slice(i, i + batchSize)
    lines.push(...await Promise.all(batch.map(entry => modelLine(llm, entry, signal))))
    signal?.throwIfAborted()
  }
  return lines.join('\n')
}

export async function resolveSelection (ctx, config, args, signal) {
  const requested = args.model_id ?? args.model
  const effort = args.reasoning_effort ?? args.effort
  if (args.model_id !== undefined && args.model !== undefined && args.model_id !== args.model) {
    throw new Error('conflicting `model_id` and `model`')
  }
  if (args.reasoning_effort !== undefined && args.effort !== undefined && args.reasoning_effort !== args.effort) {
    throw new Error('conflicting `reasoning_effort` and `effort`')
  }
  if (effort !== undefined && requested === undefined) {
    throw new Error('`reasoning_effort` requires `model_id`; an inherited route keeps the parent effort')
  }
  if (requested === undefined) return undefined
  if (config.models.length === 0) {
    throw new Error('no models are allowed yet: configure Forge models or omit `model_id` to inherit the parent route')
  }
  const entry = config.models.find(candidate => candidate.route === requested)
  if (entry === undefined) throw new Error(`model_id "${requested}" is not allowed; see \`list_forge_models\` or omit \`model_id\` to inherit the parent route`)
  const route = parseRoute(entry.route)
  const llm = ctx.get('llm')
  if (llm === undefined) throw new Error('cannot resolve the selected model: the `llm` service is unavailable')
  await llm.resolveCallConfig({ provider: route.provider, model: route.model, ...effort === undefined ? {} : { reasoningEffort: effort } }, signal)
  return { route, effort }
}
