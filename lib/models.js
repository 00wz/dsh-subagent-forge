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

export async function resolveSelection (ctx, config, args, signal) {
  const requested = args.model_id ?? args.model
  const effort = args.reasoning_effort ?? args.effort
  if (effort !== undefined && requested === undefined) {
    throw new Error('`reasoning_effort` requires `model_id`; an inherited route keeps the parent effort')
  }
  if (requested === undefined) return undefined
  const wanted = String(requested)
  if (config.models.length === 0) {
    throw new Error('no models are allowed yet: add routes in Settings → Built-in plugins → Subagent forge, or omit `model_id` to inherit the parent route')
  }
  const entry = config.models.find(candidate => candidate.route === wanted)
  if (entry === undefined) throw new Error(`model_id "${wanted}" is not allowed; allowed routes: ${config.models.map(candidate => candidate.route).join(', ')}`)
  const route = parseRoute(entry.route)
  const llm = ctx.get('llm')
  if (llm === undefined) throw new Error('cannot resolve the selected model: the `llm` service is unavailable')
  await llm.resolveCallConfig({ provider: route.provider, model: route.model, ...effort === undefined ? {} : { reasoningEffort: effort } }, signal)
  return { route, effort }
}
