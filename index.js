import { cloneConfig, sanitize } from './lib/config.js'
import { createStorage } from './lib/storage.js'
import { discoverModels } from './lib/models.js'
import { mount, once, disposeAll } from './lib/registration.js'
import { registerSettingsBridge } from './lib/http.js'

import { createAgentState, registerState } from './lib/agent-state.js'

export const name = 'subagent-forge'
export const inject = ['tools', 'subagents', 'systemPrompt', 'agents', 'sessionData', 'sessions', 'credentials']
export { discoverModels } from './lib/models.js'

/**
 * Create one explicitly owned Forge instance. The store captures its home here;
 * config, registrations, discovery, and HTTP never use another instance's state.
 * Options allow deterministic testing without importing Harness internals.
 */
export function createForge (ctx, baseConfig, options = {}) {
  const storage = options.storage ?? createStorage()
  // A deliberately empty configured allowlist means inherit-only. Config Editor
  // owns saved settings; older snapshots are a fallback until the first edit.
  const saved = baseConfig?.models === undefined ? storage.readConfig() : undefined
  const autoDiscover = saved === undefined && baseConfig?.models === undefined
  let config = sanitize(saved === undefined ? baseConfig : { ...baseConfig, ...saved })
  const state = createAgentState(ctx, storage, options)
  let mounted
  let disposed = false
  let degraded = false
  let revision = 0
  let timer
  const owned = []

  function requireActive () {
    if (disposed) throw new Error('Forge instance is disposed')
    if (degraded) throw new Error('Forge instance is unavailable after failed rollback; reload the plugin')
  }

  const instance = {
    currentConfig () { return disposed || degraded ? undefined : cloneConfig(config) },
    reconfigure (value) {
      requireActive()
      const candidate = sanitize(value) // no effects before full validation
      const previous = config
      let next
      try {
        // The registry forbids duplicate same-layer names, so old must leave first.
        mounted.dispose()
        mounted = undefined
        next = mount(ctx, candidate, state)
        // Discovery refreshes this instance only; user writes go through the
        // Host config editor and Loader remounts the plugin with the new list.
      } catch (error) {
        const failures = [error]
        if (error.code === 'FORGE_CLEANUP_FAILED') degraded = true
        if (next !== undefined) {
          try { next.dispose() } catch (cleanupError) {
            degraded = true // cleanup failure means candidate residue cannot be ruled out
            failures.push(cleanupError)
          }
        }
        try { mounted = mount(ctx, previous, state) } catch (rollbackError) {
          degraded = true
          failures.push(rollbackError)
        }
        if (degraded && mounted !== undefined) {
          try { mounted.dispose() } catch (cleanupError) { failures.push(cleanupError) }
          mounted = undefined
        }
        if (failures.length > 1) throw new AggregateError(failures, degraded
          ? 'Forge reconfiguration failed and rollback failed; reload the plugin'
          : 'Forge reconfiguration failed; previous configuration restored with cleanup errors')
        throw error
      }
      mounted = next
      config = candidate
      revision += 1
      clearTimeout(timer)
      timer = undefined
      return cloneConfig(config)
    },
    dispose: once(() => {
      disposed = true
      revision += 1
      clearTimeout(timer)
      timer = undefined
      const cleanup = [...owned]
      owned.length = 0
      if (mounted !== undefined) cleanup.push(mounted.dispose)
      mounted = undefined
      return disposeAll(cleanup)
    }),
  }

  async function seed (attempt = 0) {
    if (disposed || degraded || config.models.length > 0 || storage.readConfig() !== undefined) return
    const generation = revision
    const models = await discoverModels(ctx)
    if (disposed || degraded || revision !== generation || config.models.length > 0 || storage.readConfig() !== undefined) return
    if (models === undefined || models.length === 0) {
      if (attempt >= (options.seedAttempts ?? 60)) return
      timer = setTimeout(() => {
        timer = undefined
        void seed(attempt + 1).catch(logSeedFailure)
      }, options.seedIntervalMs ?? 250)
      timer.unref?.()
      return
    }
    // Discovery no longer changes any tool schema. Update the shared catalog
    // without canceling a launch that was admitted during provider startup.
    config.models = sanitize({ ...config, models }).models
    ctx.logger?.info(`subagent-forge: seeded the model allowlist with ${models.length} route(s) advertised by the live providers`)
  }

  function logSeedFailure (error) {
    ctx.logger?.warn(`subagent-forge: allowlist initialization failed (saved data was not replaced): ${error.message}`)
  }

  try {
    // Arm owner cleanup before acquiring any effect. Cordis can now join an
    // asynchronous injected Fiber teardown even when later setup fails.
    ctx.effect(() => instance.dispose)
    mounted = mount(ctx, config, state)
    owned.push(once(registerSettingsBridge(ctx, instance)))
    owned.push(once(ctx.on('agent/created', ({ agent, source }) => {
      requireActive()
      const initializing = state.prepare(agent, source)
      if (initializing) return initializing.then(() => {
        requireActive()
        mounted.syncAgent(agent)
      })
      mounted.syncAgent(agent)
    })))
    owned.push(once(ctx.on('agent/disposed', ({ agent }) => mounted?.detachAgent(agent))))
  } catch (error) {
    let cleanup
    try { cleanup = instance.dispose() } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Forge initialization and cleanup failed')
    }
    // A synchronous factory must report its setup error synchronously. Retain
    // asynchronous cleanup failures too, without creating an unhandled rejection.
    if (cleanup !== undefined && typeof cleanup?.then === 'function') {
      void Promise.resolve(cleanup).catch(cleanupError => {
        const failure = new AggregateError([error, cleanupError], 'Forge initialization and asynchronous cleanup failed')
        try { ctx.logger?.warn(failure) } catch { /* logging must not create another rejected task */ }
      })
    }
    throw error
  }
  if (autoDiscover && config.models.length === 0) {
    instance.ready = seed().catch(logSeedFailure)
  } else instance.ready = Promise.resolve()
  return instance
}

/** Cordis owns the instance cleanup through ctx.effect; apply returns no object. */
export async function apply (ctx, baseConfig) {
  const options = await registerState(ctx)
  createForge(ctx, baseConfig, options)
}
