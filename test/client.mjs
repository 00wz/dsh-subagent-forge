/**
 * Execute the shipped browser module without a DOM, npm dependencies, or preview.
 * The harness implements only the hooks Page uses. State updates are batched
 * until render(), so invoking captured handlers exercises pre-rerender races.
 * Fetch completion is controlled independently of AbortSignal: an aborted
 * transport can still return, exposing missing stale-response guards.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const CLIENT = fileURLToPath(new URL('../client.js', import.meta.url))
const SOURCE = readFileSync(CLIENT, 'utf8')
const CONFIG = '/subagent-forge/config'
const CATALOG = '/subagent-forge/catalog'
const CONFIG_SLOT = 'plugins.bundle.config'
const PACKAGE = 'dsh-subagent-forge'
const copy = (value) => JSON.parse(JSON.stringify(value))
const equalDeps = (a, b) => a !== undefined && b !== undefined && a.length === b.length && a.every((item, at) => Object.is(item, b[at]))
const BASE = {
  models: [{ route: 'provider/base', description: 'Original description' }],
}

function deferred () {
  let resolve
  let reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

function createHarness (language = 'en') {
  const hooks = []
  const effects = new Set()
  const requests = []
  const setters = []
  const timers = []
  const locales = new Map()
  let cursor = 0
  let tree
  let dirty = true
  let mounted = true
  let page
  let slot
  let module

  const React = {
    createElement (type, props, ...children) {
      return { type, props: { ...props, children } }
    },
    useState (initial) {
      const at = cursor++
      if (hooks[at] === undefined) {
        const item = { kind: 'state', value: typeof initial === 'function' ? initial() : initial, pending: [] }
        item.set = (update) => {
          setters.push({ afterUnmount: !mounted, update })
          item.pending.push(update)
          dirty = true
        }
        hooks[at] = item
      }
      const item = hooks[at]
      assert.equal(item.kind, 'state', 'hook order stays stable')
      for (const update of item.pending.splice(0)) item.value = typeof update === 'function' ? update(item.value) : update
      return [item.value, item.set]
    },
    useRef (initial) {
      const at = cursor++
      if (hooks[at] === undefined) hooks[at] = { kind: 'ref', value: { current: initial } }
      assert.equal(hooks[at].kind, 'ref', 'hook order stays stable')
      return hooks[at].value
    },
    useCallback (callback, deps) {
      const at = cursor++
      if (hooks[at] === undefined || !equalDeps(hooks[at].deps, deps)) hooks[at] = { kind: 'callback', value: callback, deps }
      assert.equal(hooks[at].kind, 'callback', 'hook order stays stable')
      return hooks[at].value
    },
    useEffect (setup, deps) {
      const at = cursor++
      const previous = hooks[at]
      if (previous === undefined) hooks[at] = { kind: 'effect', setup, deps, cleanup: undefined }
      else {
        assert.equal(previous.kind, 'effect', 'hook order stays stable')
        previous.setup = setup
      }
      if (previous === undefined || !equalDeps(previous.deps, deps)) {
        hooks[at].deps = deps
        effects.add(at)
      }
    },
  }

  const fetch = (url, options = {}) => {
    const pending = deferred()
    const request = {
      url, options, ...pending,
      respond (value, status = 200) {
        pending.resolve({ ok: status >= 200 && status < 300, status, json: async () => value })
      },
      invalidJson () {
        pending.resolve({ ok: true, status: 200, json: async () => { throw new SyntaxError('invalid JSON') } })
      },
    }
    requests.push(request)
    return pending.promise
  }
  const sandbox = {
    window: { __ModuleLoader__: { load (spec) { assert.equal(module, undefined); module = spec } } },
    fetch, AbortController, console,
    setTimeout (callback, delay) {
      timers.push({ callback, delay })
      throw new Error('Unexpected timer: the applied POST value must not be polled')
    },
    clearTimeout () {},
  }
  vm.runInNewContext(SOURCE, sandbox, { filename: CLIENT, timeout: 1000 })
  assert.equal(module?.id, 'dsh-subagent-forge', 'execute the actual loader registration')
  const plugin = module.factory((id) => {
    assert.equal(id, 'react', 'browser module needs no extra dependency')
    return React
  })
  const localeEffects = []
  let mountSlot
  let detachSlot
  plugin.apply({
    effect (callback) { localeEffects.push(callback()) },
    locale: {
      register (namespace, language, dictionary) {
        const key = `${namespace}/${language}`
        locales.set(key, dictionary)
        return () => locales.delete(key)
      },
      bind (namespace) { return (key) => locales.get(`${namespace}/${language}`)?.[key] ?? key },
    },
    slots: {
      inject (name, callback) {
        assert.equal(name, CONFIG_SLOT)
        assert.equal(mountSlot, undefined, 'only one slot is injected')
        mountSlot = callback
      },
      register (metadata, callback) {
        assert.equal(metadata.name, CONFIG_SLOT)
        assert.equal(metadata.key, PACKAGE, 'form belongs to the Forge bundle detail')
        assert.equal(metadata.id, undefined, 'a keyed slot must not be registered as a list entry')
        assert.equal(typeof callback, 'function')
        slot = callback
        return () => { slot = undefined }
      },
    },
  })
  assert.equal(slot, undefined, 'component waits for its owning slot')
  assert.equal(requests.length, 0, 'loading the module does not query settings')
  assert.equal(locales.get('subagent-forge/ru')?.save, 'Сохранить')
  detachSlot = mountSlot()
  assert.equal(typeof slot, 'function', 'capture Page through the real slots callback')
  assert.equal(slot({ view: 'summary' }), null, 'summary views never mount the settings form')
  page = slot({ view: 'page' })
  assert.equal(typeof page.type, 'function', 'the bundle detail gets the actual Page component')

  function render () {
    assert.equal(mounted, true, 'cannot render an unmounted component')
    let renders = 0
    do {
      assert.ok(++renders < 30, 'state/effect rendering converges')
      dirty = false
      cursor = 0
      tree = page.type(page.props)
      assert.equal(cursor, hooks.length, 'all hooks are visited')
      for (const at of [...effects]) {
        effects.delete(at)
        hooks[at].cleanup?.()
        hooks[at].cleanup = hooks[at].setup()
      }
    } while (dirty)
    return tree
  }

  function cleanup () {
    for (const hook of hooks) {
      if (hook.kind !== 'effect') continue
      hook.cleanup?.()
      hook.cleanup = undefined
    }
  }

  return {
    requests, setters, timers,
    render,
    get tree () { return tree },
    get state () { return hooks.find((item) => item.kind === 'state')?.value },
    get nodes () {
      const found = []
      const walk = (node) => {
        if (Array.isArray(node)) return node.forEach(walk)
        if (node === null || typeof node !== 'object') return
        found.push(node)
        walk(node.props?.children)
      }
      walk(tree)
      return found
    },
    elements (type) { return this.nodes.filter((node) => node.type === type) },
    button (label) {
      const found = this.elements('button').find((node) => text(node) === label)
      assert.ok(found, `button ${JSON.stringify(label)} exists`)
      return found
    },
    replayEffects () {
      // StrictMode's setup → cleanup → setup retains hook state and refs.
      cleanup()
      for (const hook of hooks) if (hook.kind === 'effect') hook.cleanup = hook.setup()
      render()
    },
    unmount () {
      mounted = false
      cleanup()
      detachSlot()
      assert.equal(slot, undefined, 'collapsing the owner releases the registration')
      for (const dispose of localeEffects.reverse()) dispose()
      assert.equal(locales.size, 0, 'unload releases both dictionaries')
    },
  }
}

function text (node) {
  if (Array.isArray(node)) return node.map(text).join('')
  if (node === null || node === undefined || typeof node === 'boolean') return ''
  return typeof node === 'object' ? text(node.props?.children) : String(node)
}

async function settle (harness) {
  // All network and JSON responses are promises controlled by this test, not
  // real I/O or clocks. Drain their continuations and the resulting hook work.
  for (let step = 0; step < 12; step += 1) await Promise.resolve()
  harness.render()
  for (let step = 0; step < 12; step += 1) await Promise.resolve()
  harness.render()
}

async function loaded (value = BASE) {
  const harness = createHarness()
  harness.render()
  assert.equal(harness.requests.length, 1, 'mount loads once')
  assert.equal(harness.requests[0].url, CONFIG)
  harness.requests[0].respond({ value: copy(value) })
  await settle(harness)
  assert.equal(harness.state.phase, 'ready')
  return harness
}

function editDescription (harness, value = 'Edited description') {
  harness.elements('textarea')[0].props.onChange({ target: { value } })
  harness.render()
  assert.equal(harness.state.dirty, true, 'editing marks the draft dirty')
}

function assertLocked (harness) {
  const controls = harness.nodes.filter((node) => ['input', 'textarea', 'button'].includes(node.type))
  assert.ok(controls.length > 0, 'the busy form still renders its controls')
  for (const node of controls) assert.equal(node.props.disabled, true, `${node.type} ${text(node)} is locked`)
}

function capturedCallbacks (harness) {
  return {
    route: harness.elements('input')[0].props.onChange,
    description: harness.elements('textarea')[0].props.onChange,
    add: harness.button('Add model').props.onClick,
    remove: harness.button('Remove').props.onClick,
    save: harness.button('Save').props.onClick,
    discover: harness.button('Add models from my providers').props.onClick,
  }
}

function invokeCaptured (captured) {
  captured.route({ target: { value: 'provider/forbidden-edit' } })
  captured.description({ target: { value: 'Forbidden edit while busy' } })
  captured.add()
  captured.remove()
  void captured.save()
  void captured.discover()
}

let passed = 0
async function test (label, scenario) {
  await scenario()
  passed += 1
  console.log(`PASS ${label}`)
}

await test('load runs through the real module/slot/component and exposes the configuration', async () => {
  const h = createHarness()
  h.render()
  assert.match(text(h.tree), /Loading/u)
  assert.equal(h.requests.length, 1)
  assert.equal(h.requests[0].url, CONFIG)
  assert.equal(h.requests[0].options.signal.aborted, false)
  assert.equal(h.requests[0].options.method ?? 'GET', 'GET')
  h.requests[0].respond({ value: copy(BASE) })
  await settle(h)
  assert.deepEqual(copy(h.state.value), BASE)
  assert.equal(h.state.dirty, false)
  const save = h.button('Save').props
  assert.equal(save.disabled, true)
  assert.equal(save.style.color, 'var(--dsw-alias-label-primary-foreground)')
  assert.equal(save.style.background, 'var(--dsw-alias-button-primary-fill)')
  assert.equal(h.elements('input')[0].props.value, 'provider/base')
  assert.equal(h.elements('textarea')[0].props.value, 'Original description')
  assert.match(text(h.tree), /list_forge_models/u)
  assert.match(text(h.tree), /unique name.*can_delegate/u)
  h.unmount()
})

await test('Russian model settings only post models; errors keep the draft available for retry', async () => {
  const h = createHarness('ru')
  h.render()
  h.requests[0].respond({ value: { ...BASE, blockBuiltinDelegation: false, toolName: 'legacy' } })
  await settle(h)
  assert.match(text(h.tree), /list_forge_models/u)
  assert.match(text(h.tree), /имя.*can_delegate/u)
  assert.equal(h.elements('input')[0].props['aria-label'], 'ID модели')
  h.elements('input')[0].props.onChange({ target: { value: 'bad' } })
  h.render()
  await h.button('Сохранить').props.onClick()
  h.render()
  assert.match(h.state.error, /Укажите ID каждой модели/u)
  assert.equal(h.requests.length, 1, 'invalid route never reaches the host')
  h.elements('input')[0].props.onChange({ target: { value: 'provider/model' } })
  h.render()
  const models = copy(h.state.value.models)
  const saving = h.button('Сохранить').props.onClick()
  assert.deepEqual(JSON.parse(h.requests[1].options.body), { value: { models } })
  h.requests[1].respond({ code: 'FORGE_NO_EDITOR', error: 'unavailable' }, 503)
  await saving
  h.render()
  assert.match(h.state.error, /недоступен редактор настроек DSH/u)
  assert.equal(h.state.dirty, true)
  const retry = h.button('Сохранить').props.onClick()
  h.requests[2].respond({ value: { models } })
  await retry
  h.render()
  assert.match(h.state.message, /Список сохранён в настройках DSH/u)
  assert.equal(h.state.dirty, false)
  h.unmount()
})

await test('two valid changes from the same text handler before rerender keep the latest value', async () => {
  const h = await loaded()
  const change = h.elements('input')[0].props.onChange
  change({ target: { value: 'provider/first' } })
  change({ target: { value: 'provider/second' } })
  h.render()
  assert.equal(h.state.value.models[0].route, 'provider/second', 'a text edit must not invalidate the next valid text edit')
  assert.equal(h.state.dirty, true)
  const describe = h.elements('textarea')[0].props.onChange
  describe({ target: { value: 'First description' } })
  describe({ target: { value: 'Second description' } })
  h.render()
  assert.equal(h.state.value.models[0].description, 'Second description')
  h.unmount()
})

await test('route and description edits from one render both survive before rerender', async () => {
  const h = await loaded()
  const route = h.elements('input')[0].props.onChange
  const description = h.elements('textarea')[0].props.onChange
  route({ target: { value: 'provider/edited' } })
  description({ target: { value: 'Edited together without a rerender' } })
  h.render()
  assert.deepEqual(copy(h.state.value.models), [{ route: 'provider/edited', description: 'Edited together without a rerender' }])
  assert.equal(h.state.dirty, true)
  h.unmount()
})

await test('removing a row invalidates stale index callbacks before and after rerender', async () => {
  const remaining = { route: 'provider/remaining', description: 'Never edit me through the removed row' }
  const h = await loaded({ ...BASE, models: [...BASE.models, remaining] })
  const removedRoute = h.elements('input')[0].props.onChange
  const removedDescription = h.elements('textarea')[0].props.onChange
  const remove = h.elements('button').find((node) => text(node) === 'Remove').props.onClick
  remove()
  removedRoute({ target: { value: 'provider/stale-before-render' } })
  removedDescription({ target: { value: 'Stale before render' } })
  h.render()
  assert.deepEqual(copy(h.state.value.models), [remaining], 'old index 0 cannot target the row shifted into index 0')
  removedRoute({ target: { value: 'provider/stale-after-render' } })
  removedDescription({ target: { value: 'Stale after render' } })
  h.render()
  assert.deepEqual(copy(h.state.value.models), [remaining])
  assert.equal(h.state.dirty, true)
  h.unmount()
})

await test('save locks every control and rejects captured callbacks before rerender', async () => {
  const h = await loaded()
  editDescription(h)
  const draft = copy(h.state.value)
  const captured = capturedCallbacks(h)
  const saving = captured.save()
  invokeCaptured(captured)
  assert.equal(h.requests.length, 2, 'the synchronous lock prevents extra save/discover requests')
  h.render()
  assert.equal(h.state.phase, 'saving')
  assertLocked(h)
  assert.deepEqual(copy(h.state.value), draft, 'captured edits/add/remove cannot mutate the draft')
  assert.equal(h.state.dirty, true)
  invokeCaptured(captured)
  h.render()
  assert.deepEqual(copy(h.state.value), draft, 'old callbacks also stay locked after rerender')
  assert.equal(h.requests.length, 2)
  assert.deepEqual(JSON.parse(h.requests[1].options.body), { value: { models: draft.models } })
  h.requests[1].respond({ value: { ...draft, toolName: 'server-applied-tool', appliedByServer: true } })
  await saving
  await settle(h)
  assert.deepEqual(copy(h.state.value), draft, 'only the acknowledged models belong to this editor')
  assert.equal(h.state.dirty, false)
  assert.equal(h.state.phase, 'ready')
  assert.equal(h.state.error, '')
  assert.match(h.state.message, /Saved/u)
  assert.equal(h.requests.filter((r) => r.options.method === 'POST').length, 1)
  assert.equal(h.requests.filter((r) => (r.options.method ?? 'GET') === 'GET').length, 1, 'only the initial GET; never poll')
  assert.equal(h.timers.length, 0, 'save needs no polling timer')
  const clean = copy(h.state.value)
  invokeCaptured(captured)
  h.render()
  assert.deepEqual(copy(h.state.value), clean, 'stale callbacks cannot overwrite the newly applied value')
  assert.equal(h.state.dirty, false)
  assert.equal(h.requests.length, 2)
  h.unmount()
})

await test('save normalizes whitespace/blank/duplicate routes and accepts normalized applied values', async () => {
  const h = await loaded()
  h.elements('input')[0].props.onChange({ target: { value: ' provider/base ' } })
  h.render()
  h.button('Add model').props.onClick()
  h.render()
  h.elements('input')[1].props.onChange({ target: { value: 'provider/base' } })
  h.render()
  h.elements('textarea')[1].props.onChange({ target: { value: 'Duplicate must lose' } })
  h.render()
  h.button('Add model').props.onClick()
  h.render()
  h.elements('input')[2].props.onChange({ target: { value: '   ' } })
  h.render()
  const saving = h.button('Save').props.onClick()
  const sent = JSON.parse(h.requests[1].options.body).value
  assert.deepEqual(sent.models, BASE.models, 'trim routes; discard blank and duplicate rows, first row wins')
  h.requests[1].respond({ value: { ...sent, models: [{ route: 'provider/base', description: 'Original description' }] } })
  await saving
  await settle(h)
  assert.deepEqual(copy(h.state.value.models), BASE.models)
  assert.equal(h.elements('input').length, 1)
  assert.equal(h.state.dirty, false)
  assert.equal(h.requests.length, 2)
  h.unmount()
})

const saveFailures = [
  ['HTTP failure', (r) => r.respond({ error: 'write denied' }, 503), /write denied/u],
  ['network rejection', (r) => r.reject(new Error('transport disconnected')), /transport disconnected/u],
  ['invalid JSON', (r) => r.invalidJson(), /invalid response/u],
  ['missing value', (r) => r.respond({ unrelated: true }), /invalid response/u],
  ['malformed models', (r) => r.respond({ value: { models: [{ route: 42 }] } }), /string route/u],
  ['different applied models', (r) => r.respond({ value: { models: [{ route: 'provider/other', description: '' }] } }), /different model list/u],
]
for (const [label, fail, expected] of saveFailures) {
  await test(`save ${label} keeps the draft dirty and reports an explicit error`, async () => {
    const h = await loaded()
    editDescription(h)
    const draft = copy(h.state.value)
    const saving = h.button('Save').props.onClick()
    fail(h.requests[1])
    await saving
    await settle(h)
    assert.equal(h.state.phase, 'ready')
    assert.equal(h.state.dirty, true)
    assert.deepEqual(copy(h.state.value), draft)
    assert.match(h.state.error, expected)
    assert.equal(text(h.nodes.find(node => node.props?.role === 'alert')), h.state.error)
    assert.equal(h.state.message, '')
    assert.equal(h.button('Save').props.disabled, false, 'a failed save can be retried')
    assert.equal(h.requests.length, 2, 'a failure does not start GET polling')
    h.unmount()
  })
}

await test('discover locks all controls, rejects captured duplicate operations, and merges unique routes', async () => {
  const h = await loaded()
  editDescription(h, 'Keep my edited description')
  const draft = copy(h.state.value)
  const captured = capturedCallbacks(h)
  const discovering = captured.discover()
  invokeCaptured(captured)
  assert.equal(h.requests.length, 2)
  assert.equal(h.requests[1].url, CATALOG)
  h.render()
  assert.equal(h.state.phase, 'discovering')
  assertLocked(h)
  assert.deepEqual(copy(h.state.value), draft)
  assert.equal(h.state.dirty, true)
  invokeCaptured(captured)
  h.requests[1].respond({ value: { models: [
    { route: 'provider/base', description: 'Do not overwrite the local description' },
    { route: ' provider/new ', description: 'New model' },
    { route: 'provider/new', description: 'Duplicate must lose' },
    { route: ' ', description: 'Discard blank' },
  ] } })
  await discovering
  await settle(h)
  assert.deepEqual(copy(h.state.value.models), [
    ...draft.models,
    { route: 'provider/new', description: 'New model' },
  ])
  assert.equal(h.state.phase, 'ready')
  assert.equal(h.state.dirty, true)
  assert.equal(h.state.error, '')
  assert.match(h.state.message, /added to the draft.*Save/u)
  assert.equal(text(h.nodes.find(node => node.props?.role === 'status')), h.state.message)
  assert.equal(h.requests.length, 2)
  const merged = copy(h.state.value)
  invokeCaptured(captured)
  h.render()
  assert.deepEqual(copy(h.state.value), merged, 'callbacks from before applied discovery cannot mutate the merged form')
  assert.equal(h.requests.length, 2, 'old save/discover callbacks cannot start work after a newer form was applied')
  assert.equal(h.state.dirty, true)
  h.unmount()
})

await test('discover with no new models does not mark a clean draft dirty', async () => {
  const h = await loaded()
  const discovering = h.button('Add models from my providers').props.onClick()
  h.requests[1].respond({ value: { models: copy(BASE.models) } })
  await discovering
  await settle(h)
  assert.equal(h.state.dirty, false)
  assert.deepEqual(copy(h.state.value), BASE)
  assert.match(h.state.message, /already in the list/u)
  h.unmount()
})

for (const [label, fail] of [
  ['network error', (r) => r.reject(new Error('catalog unavailable'))],
  ['malformed value', (r) => r.respond({ value: { models: null } })],
]) {
  await test(`discover ${label} preserves the dirty draft`, async () => {
    const h = await loaded()
    editDescription(h)
    const draft = copy(h.state.value)
    const discovering = h.button('Add models from my providers').props.onClick()
    fail(h.requests[1])
    await discovering
    await settle(h)
    assert.equal(h.state.phase, 'ready')
    assert.deepEqual(copy(h.state.value), draft)
    assert.equal(h.state.dirty, true)
    assert.match(h.state.error, /Could not read the provider catalog/u)
    h.unmount()
  })
}

await test('malformed load response reports an error and Retry successfully loads', async () => {
  const h = createHarness()
  h.render()
  h.requests[0].respond({ value: { models: 'not an array' } })
  await settle(h)
  assert.equal(h.state.phase, 'error')
  assert.match(h.state.error, /models must be an array/u)
  const retry = h.button('Retry').props.onClick
  const retrying = retry()
  void retry()
  assert.equal(h.requests.length, 2, 'captured Retry is also synchronously locked')
  h.requests[1].respond({ value: copy(BASE) })
  await retrying
  await settle(h)
  assert.equal(h.state.phase, 'ready')
  assert.deepEqual(copy(h.state.value), BASE)
  void retry()
  assert.equal(h.requests.length, 2, 'stale Retry cannot replace an already loaded draft')
  h.unmount()
})

for (const operation of ['load', 'save', 'discover']) {
  for (const completion of ['success', 'error']) {
    await test(`unmount aborts ${operation}; stale ${completion} never calls setState`, async () => {
      let h
      let pending
      if (operation === 'load') {
        h = createHarness()
        h.render()
      } else {
        h = await loaded()
        editDescription(h)
        pending = h.button(operation === 'save' ? 'Save' : 'Add models from my providers').props.onClick()
      }
      const request = h.requests.at(-1)
      assert.ok(request.options.signal, 'every operation forwards an AbortSignal')
      assert.equal(request.options.signal.aborted, false)
      h.unmount()
      assert.equal(request.options.signal.aborted, true, 'cleanup aborts the in-flight fetch')
      const count = h.setters.length
      if (completion === 'error') request.reject(new Error('late failure after unmount'))
      else request.respond({ value: operation === 'save' ? JSON.parse(request.options.body).value : copy(BASE) })
      if (pending !== undefined) await pending
      for (let step = 0; step < 20; step += 1) await Promise.resolve()
      assert.equal(h.setters.length, count, 'neither late success nor late error invokes setState')
      assert.equal(h.setters.filter((entry) => entry.afterUnmount).length, 0)
    })
  }
}

for (const completion of ['success', 'error']) {
  for (const order of ['old-first', 'new-first']) {
    await test(`StrictMode cleanup/setup ignores old load ${completion} (${order})`, async () => {
      const h = createHarness()
      h.render()
      const old = h.requests[0]
      h.replayEffects()
      assert.equal(old.options.signal.aborted, true)
      assert.equal(h.requests.length, 2, 'effect setup after cleanup starts a fresh load')
      const newer = { ...BASE, models: [{ route: 'provider/newest', description: 'Newest response' }] }
      const completeOld = () => completion === 'success'
        ? old.respond({ value: { ...BASE, models: [{ route: 'provider/stale', description: 'Stale response' }] } })
        : old.reject(new Error('stale load error'))
      if (order === 'old-first') {
        const count = h.setters.length
        completeOld()
        await settle(h)
        assert.equal(h.setters.length, count, 'aborted load cannot set state while the new load is pending')
        assert.equal(h.state.phase, 'loading')
        h.requests[1].respond({ value: copy(newer) })
        await settle(h)
      } else {
        h.requests[1].respond({ value: copy(newer) })
        await settle(h)
        const count = h.setters.length
        completeOld()
        await settle(h)
        assert.equal(h.setters.length, count, 'old response cannot overwrite a newer successful load')
      }
      assert.equal(h.state.phase, 'ready')
      assert.equal(h.state.error, '')
      assert.deepEqual(copy(h.state.value), newer)
      h.unmount()
    })
  }
}

console.log(`\n${passed} client checks passed`)
