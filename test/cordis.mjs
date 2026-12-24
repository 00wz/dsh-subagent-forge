import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createForge } from '../index.js'
import { createStorage } from '../lib/storage.js'
import { makeCtx } from './harness.mjs'

/** Optional installed-runtime integration. The caller supplies the installation's
 * actual Cordis Context; no package dependency or peer stub is added to Forge.
 * Run through the ASAR-aware Electron runtime in Desktop, not ordinary Node.
 */
export async function runCordisTests (Context) {
  const stage = mkdtempSync(join(tmpdir(), 'dsh-forge-cordis-'))
  let passed = 0
  try {
    for (const [webAvailable, ownerOnly] of [[false, false], [true, false], [false, true], [true, true]]) {
      const core = new Context()
      const fixture = makeCtx()
      core.provide('tools', fixture.tools)
      core.provide('agents', fixture.agents)
      core.provide('subagents', fixture.subagents)
      core.provide('systemPrompt', fixture.systemPrompt)
      if (webAvailable) core.provide('webServer', fixture.webServer)
      let instance
      const plugin = core.plugin(ctx => {
        instance = createForge(ctx, { models: [{ route: 'provider/model', description: '' }] }, {
          storage: createStorage({ home: join(stage, webAvailable ? 'active' : 'pending') }),
        })
      })
      try {
        await plugin
        await new Promise(resolve => setImmediate(resolve))
        assert.equal(fixture.registered.size, 3)
        assert.equal(fixture.routes.length, webAvailable ? 1 : 0)
        if (ownerOnly) await plugin.dispose()
        else {
          const teardown = instance.dispose()
          assert.ok(teardown instanceof Promise, 'actual inject Fiber disposal is asynchronous')
          await teardown
        }
        assert.equal(instance.currentConfig(), undefined)
        assert.equal(fixture.routes.length, 0)
        assert.equal(fixture.registered.size, 0)
        assert.equal(fixture.guards.length, 0)
        if (!webAvailable) {
          core.provide('webServer', fixture.webServer)
          await new Promise(resolve => setImmediate(resolve))
          assert.equal(fixture.routes.length, 0, 'disposed pending injection cannot activate later')
        }
        await plugin.dispose()
        await core.fiber.dispose()
        passed += 1
        console.log(`PASS installed Cordis: ${webAvailable ? 'active' : 'pending'} webServer injection and ${ownerOnly ? 'owner unload' : 'explicit awaited disposal'}`)
      } finally {
        await plugin.dispose()
        await core.fiber.dispose()
        fixture.dispose()
      }
    }
    console.log(`\n${passed} installed Cordis checks passed`)
    return { passed }
  } finally { rmSync(stage, { recursive: true, force: true }) }
}
