import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createStorage } from '../lib/storage.js'

function ioError (code, message = code) {
  return Object.assign(new Error(message), { code })
}

/** Standalone storage regressions; importing this file does not run tests. */
export async function runStorageTests () {
  const stage = fs.mkdtempSync(join(tmpdir(), 'dsh-forge-storage-'))
  let passed = 0
  let nextCase = 0
  const check = (name, run) => {
    run()
    passed += 1
    console.log(`PASS storage: ${name}`)
  }
  const fixture = () => {
    const home = join(stage, `case-${nextCase++}`)
    const storage = createStorage({ home })
    return {
      home,
      storage,
      config: join(storage.root, 'config.json'),
      child: join(storage.root, 'children', 'child-1.json'),
    }
  }
  const assertPathError = (run, file, { cause, code } = {}) => {
    assert.throws(run, error => {
      assert.equal(error.path, file)
      assert.ok(error.message.includes(file), 'message includes the affected path')
      if (cause !== undefined) assert.equal(error.cause, cause)
      if (code !== undefined) assert.equal(error.code, code)
      return true
    })
  }
  const spec = { systemPrompt: 'persona', canDelegate: false, model: 'provider/model', extra: { retained: true } }

  try {
    check('missing config/spec return undefined without creating directories', () => {
      const { storage } = fixture()
      assert.equal(storage.readConfig(), undefined)
      assert.equal(storage.readSpec('child-1'), undefined)
      assert.equal(fs.existsSync(storage.root), false)
    })

    check('config and child specs round-trip and preserve extra fields', () => {
      const { storage } = fixture()
      const config = { models: [], arbitrary: { value: 42 } }
      storage.writeConfig(config)
      storage.writeSpec('child-1', spec)
      assert.deepEqual(storage.readConfig(), config)
      assert.deepEqual(storage.readSpec('child-1'), spec)
      storage.writeConfig({ replaced: true })
      storage.writeSpec('child-1', { ...spec, canDelegate: true })
      assert.deepEqual(storage.readConfig(), { replaced: true })
      assert.equal(storage.readSpec('child-1').canDelegate, true)
    })

    check('home is captured once, independent of later environment changes', () => {
      const previous = process.env.DSH_HOME
      try {
        process.env.DSH_HOME = join(stage, 'captured')
        const storage = createStorage()
        process.env.DSH_HOME = join(stage, 'redirected')
        storage.writeConfig({ captured: true })
        assert.equal(storage.root, join(stage, 'captured', 'subagent-forge'))
        assert.equal(fs.existsSync(join(stage, 'redirected')), false)
        assert.deepEqual(storage.readConfig(), { captured: true })
        delete process.env.DSH_HOME
        assert.equal(createStorage().root, join(homedir(), '.dsh', 'subagent-forge'))
      } finally {
        if (previous === undefined) delete process.env.DSH_HOME
        else process.env.DSH_HOME = previous
      }
      assert.throws(() => createStorage({ home: '' }), TypeError)
      assert.throws(() => createStorage({ home: null }), TypeError)
      assert.equal(createStorage({ home: '.' }).root, join(resolve('.'), 'subagent-forge'))
    })

    check('malformed config JSON is reported, never treated as a missing file', () => {
      const { storage, config } = fixture()
      fs.mkdirSync(storage.root, { recursive: true })
      fs.writeFileSync(config, '{broken', 'utf8')
      assertPathError(() => storage.readConfig(), config)
      assert.equal(fs.readFileSync(config, 'utf8'), '{broken')
    })

    check('config reads reject null, arrays, and primitive JSON', () => {
      const { storage, config } = fixture()
      fs.mkdirSync(storage.root, { recursive: true })
      for (const value of [null, [], true, 1, 'text']) {
        fs.writeFileSync(config, JSON.stringify(value), 'utf8')
        assertPathError(() => storage.readConfig(), config)
      }
      fs.writeFileSync(config, '{}', 'utf8')
      assert.deepEqual(storage.readConfig(), {})
    })

    check('spec reads validate required fields and reject corrupted JSON', () => {
      const { storage, child } = fixture()
      fs.mkdirSync(dirname(child), { recursive: true })
      for (const value of [null, [], {}, { systemPrompt: 'x' }, { canDelegate: false },
        { systemPrompt: 1, canDelegate: false }, { systemPrompt: '', canDelegate: 'false' }]) {
        fs.writeFileSync(child, JSON.stringify(value), 'utf8')
        assertPathError(() => storage.readSpec('child-1'), child)
      }
      fs.writeFileSync(child, '{broken', 'utf8')
      assertPathError(() => storage.readSpec('child-1'), child)
      fs.writeFileSync(child, JSON.stringify({ ...spec, futureVersionField: ['allowed'] }), 'utf8')
      assert.deepEqual(storage.readSpec('child-1'), { ...spec, futureVersionField: ['allowed'] })
    })

    check('read errors preserve cause, code, and path; only ENOENT is absent', () => {
      const { home, config, child } = fixture()
      for (const code of ['EACCES', 'EPERM', 'EIO', 'ENOTDIR']) {
        const cause = ioError(code)
        const storage = createStorage({ home, fs: { ...fs, readFileSync () { throw cause } } })
        assertPathError(() => storage.readConfig(), config, { cause, code })
        assertPathError(() => storage.readSpec('child-1'), child, { cause, code })
      }
      const missing = createStorage({ home, fs: { ...fs, readFileSync () { throw ioError('ENOENT') } } })
      assert.equal(missing.readConfig(), undefined)
      assert.equal(missing.readSpec('child-1'), undefined)
    })

    check('invalid child ids are rejected before any filesystem operation', () => {
      const { home } = fixture()
      const forbiddenFs = new Proxy({}, { get () { throw new Error('filesystem must not be accessed') } })
      const storage = createStorage({ home, fs: forbiddenFs })
      for (const id of ['', '.', '..', '../child', '..\\child', 'a/b', 'a\\b', '/absolute',
        'C:drive', 'child:stream', 'a\0b', 'child.json', ' leading', null, undefined, 42,
        'CON', 'con', 'PrN', 'AUX', 'nul', 'COM1', 'com9', 'LPT1', 'lpt9']) {
        assert.throws(() => storage.readSpec(id), /Invalid childId/u)
        assert.throws(() => storage.writeSpec(id, spec), /Invalid childId/u)
        assert.throws(() => storage.removeSpec(id), /Invalid childId/u)
      }
    })

    check('atomic writes create an exclusive same-directory temp and flush before rename', () => {
      const { home, config } = fixture()
      const calls = []
      let temporary
      const traced = {
        ...fs,
        mkdirSync (...args) { calls.push('mkdir'); return fs.mkdirSync(...args) },
        openSync (file, flags, mode) {
          calls.push('open')
          temporary = file
          assert.equal(flags, 'wx')
          assert.equal(mode, 0o600)
          assert.equal(dirname(file), dirname(config))
          assert.notEqual(file, config)
          return fs.openSync(file, flags, mode)
        },
        writeFileSync (fd, ...args) {
          calls.push('write')
          assert.equal(typeof fd, 'number')
          return fs.writeFileSync(fd, ...args)
        },
        fsyncSync (...args) { calls.push('fsync'); return fs.fsyncSync(...args) },
        closeSync (...args) { calls.push('close'); return fs.closeSync(...args) },
        renameSync (from, to) {
          calls.push('rename')
          assert.equal(from, temporary)
          assert.equal(to, config)
          return fs.renameSync(from, to)
        },
      }
      createStorage({ home, fs: traced }).writeConfig({ atomic: true })
      assert.deepEqual(calls, ['mkdir', 'open', 'write', 'fsync', 'close', 'rename'])
      assert.equal(fs.existsSync(temporary), false)
      assert.deepEqual(JSON.parse(fs.readFileSync(config, 'utf8')), { atomic: true })
    })

    for (const target of ['config', 'spec']) {
      for (const step of ['mkdirSync', 'openSync', 'writeFileSync', 'fsyncSync', 'closeSync', 'renameSync']) {
        check(`${target}: ${step} failure preserves original and cleans owned temp`, () => {
          const { home, storage, config, child } = fixture()
          const file = target === 'config' ? config : child
          const oldValue = target === 'config' ? { original: true } : spec
          if (target === 'config') storage.writeConfig(oldValue)
          else storage.writeSpec('child-1', oldValue)
          const original = fs.readFileSync(file, 'utf8')
          const cause = ioError('EIO', `injected ${step}`)
          let failed = false
          let closes = 0
          const injected = {
            ...fs,
            closeSync (...args) { closes += 1; return fs.closeSync(...args) },
            [step] (...args) {
              if (!failed) {
                failed = true
                if (step === 'writeFileSync') fs.writeFileSync(args[0], 'partial output', 'utf8')
                throw cause
              }
              if (step === 'closeSync') closes += 1
              return fs[step](...args)
            },
          }
          const faulty = createStorage({ home, fs: injected })
          assertPathError(() => {
            if (target === 'config') faulty.writeConfig({ replacement: true })
            else faulty.writeSpec('child-1', { ...spec, systemPrompt: 'replacement' })
          }, file, { cause, code: 'EIO' })
          assert.equal(fs.readFileSync(file, 'utf8'), original, 'original remains byte-for-byte intact')
          assert.deepEqual(fs.readdirSync(dirname(file)), [basename(file)], 'no temporary files survive')
          if (['writeFileSync', 'fsyncSync', 'closeSync'].includes(step)) assert.equal(closes, 1, 'owned fd is closed on failure')
        })
      }
    }

    check('failed writes to absent targets never publish a partial file', () => {
      const { home, config } = fixture()
      const cause = ioError('ENOSPC')
      const storage = createStorage({ home, fs: {
        ...fs,
        writeFileSync (fd) { fs.writeFileSync(fd, 'partial'); throw cause },
      } })
      assertPathError(() => storage.writeConfig({ next: true }), config, { cause, code: 'ENOSPC' })
      assert.equal(fs.existsSync(config), false)
      assert.deepEqual(fs.readdirSync(storage.root), [])
    })

    check('exclusive-create failure never deletes a temporary file it does not own', () => {
      const { home, config } = fixture()
      let occupied
      const storage = createStorage({ home, fs: {
        ...fs,
        openSync (file, flags, mode) {
          occupied = file
          fs.writeFileSync(file, 'another writer owns this', { flag: 'wx' })
          return fs.openSync(file, flags, mode)
        },
      } })
      assertPathError(() => storage.writeConfig({ next: true }), config, { code: 'EEXIST' })
      assert.equal(fs.existsSync(config), false)
      assert.equal(fs.readFileSync(occupied, 'utf8'), 'another writer owns this')
    })

    check('cleanup failures are reported without replacing the original failure', () => {
      const { home, storage, config } = fixture()
      storage.writeConfig({ original: true })
      const cause = ioError('EIO', 'write failed')
      const cleanup = ioError('EPERM', 'cleanup failed')
      const faulty = createStorage({ home, fs: {
        ...fs,
        writeFileSync () { throw cause },
        unlinkSync () { throw cleanup },
      } })
      assert.throws(() => faulty.writeConfig({ next: true }), error => {
        assert.equal(error.cause, cause)
        assert.equal(error.code, 'EIO')
        assert.equal(error.path, config)
        assert.equal(error.cleanupErrors.length, 1)
        assert.equal(error.cleanupErrors[0].cause, cleanup)
        assert.equal(dirname(error.cleanupErrors[0].path), dirname(config))
        return true
      })
      assert.deepEqual(storage.readConfig(), { original: true })
    })

    check('validation and serialization failures leave the original untouched', () => {
      const { storage, config, child } = fixture()
      storage.writeConfig({ original: true })
      storage.writeSpec('child-1', spec)
      const beforeConfig = fs.readFileSync(config, 'utf8')
      const beforeSpec = fs.readFileSync(child, 'utf8')
      const circular = {}; circular.self = circular
      for (const value of [null, [], 'bad', undefined, circular, { toJSON: () => null }]) {
        assertPathError(() => storage.writeConfig(value), config)
      }
      for (const value of [{}, { ...spec, canDelegate: 'no' }, { ...spec, toJSON: () => ({}) }]) {
        assertPathError(() => storage.writeSpec('child-1', value), child)
      }
      assert.equal(fs.readFileSync(config, 'utf8'), beforeConfig)
      assert.equal(fs.readFileSync(child, 'utf8'), beforeSpec)
      assert.deepEqual(fs.readdirSync(storage.root).sort(), ['children', 'config.json'])
      assert.deepEqual(fs.readdirSync(dirname(child)), ['child-1.json'])
    })

    check('removeSpec is idempotent and does not remove unrelated files', () => {
      const { storage } = fixture()
      storage.writeConfig({ keep: true })
      storage.writeSpec('child-1', spec)
      storage.writeSpec('child-2', spec)
      storage.removeSpec('child-1')
      storage.removeSpec('child-1')
      assert.equal(storage.readSpec('child-1'), undefined)
      assert.deepEqual(storage.readSpec('child-2'), spec)
      assert.deepEqual(storage.readConfig(), { keep: true })
    })

    check('removeSpec access errors preserve cause, code, and path', () => {
      const { home, child } = fixture()
      const cause = ioError('EACCES')
      const storage = createStorage({ home, fs: { ...fs, unlinkSync () { throw cause } } })
      assertPathError(() => storage.removeSpec('child-1'), child, { cause, code: 'EACCES' })
    })

    console.log(`\n${passed} storage checks passed`)
    return { passed }
  } finally {
    fs.rmSync(stage, { recursive: true, force: true })
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  await runStorageTests()
}
