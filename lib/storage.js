import * as nodeFs from 'node:fs'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'

function assertObject (value, label) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${label} must be a JSON object`)
  }
}

function assertSpec (value) {
  assertObject(value, 'child spec')
  if (typeof value.systemPrompt !== 'string' || typeof value.canDelegate !== 'boolean') {
    throw new TypeError('child spec must contain systemPrompt (string) and canDelegate (boolean)')
  }
}

function contextualError (operation, path, cause) {
  const error = new Error(`Storage ${operation} failed for "${path}": ${cause?.message ?? cause}`, { cause })
  error.path = path
  if (typeof cause?.code === 'string') error.code = cause.code
  return error
}

/**
 * Synchronous, plugin-owned JSON storage. The resolved home is captured once;
 * later environment or working-directory changes cannot redirect this instance.
 * fs is a node:fs-compatible synchronous namespace, injectable for failure tests.
 */
export function createStorage ({ home = process.env.DSH_HOME ?? join(homedir(), '.dsh'), fs = nodeFs } = {}) {
  if (typeof home !== 'string' || home.length === 0) throw new TypeError('storage home must be a non-empty string')
  const root = join(resolve(home), 'subagent-forge')
  const configFile = join(root, 'config.json')
  const childrenDir = join(root, 'children')

  function specFile (childId) {
    // Session ids need neither path separators nor punctuation. A whitelist also
    // rejects Windows drive prefixes, alternate streams, dot traversal and NUL.
    if (typeof childId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/u.test(childId)
      || /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/iu.test(childId)) {
      throw new TypeError(`Invalid childId for storage "${childrenDir}": use letters, digits, underscores or hyphens, starting with a letter or digit, and not a reserved device name`)
    }
    return join(childrenDir, `${childId}.json`)
  }

  function readJson (file, validate) {
    let text
    try {
      text = fs.readFileSync(file, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') return undefined
      throw contextualError('read', file, error)
    }
    try {
      const value = JSON.parse(text)
      validate(value)
      return value
    } catch (error) {
      throw contextualError('parse/validate', file, error)
    }
  }

  function writeJson (file, value, validate) {
    let temp
    let fd
    let ownsTemp = false
    try {
      validate(value)
      const text = JSON.stringify(value, null, 2)
      if (typeof text !== 'string') throw new TypeError('value cannot be serialized as a JSON object')
      // Validate the serialized representation too: a custom toJSON must not
      // persist an array, null, or an invalid child spec behind an object input.
      validate(JSON.parse(text))
      const dir = dirname(file)
      fs.mkdirSync(dir, { recursive: true })
      temp = join(dir, `.${basename(file)}.${randomUUID()}.tmp`)
      fd = fs.openSync(temp, 'wx', 0o600)
      ownsTemp = true
      fs.writeFileSync(fd, text, 'utf8')
      fs.fsyncSync(fd)
      fs.closeSync(fd)
      fd = undefined
      fs.renameSync(temp, file)
      ownsTemp = false
    } catch (cause) {
      const error = contextualError('write', file, cause)
      const cleanupErrors = []
      if (fd !== undefined) {
        try { fs.closeSync(fd) } catch (cleanup) {
          cleanupErrors.push(contextualError('close temporary file', temp, cleanup))
        }
      }
      if (ownsTemp) {
        try { fs.unlinkSync(temp) } catch (cleanup) {
          if (cleanup?.code !== 'ENOENT') cleanupErrors.push(contextualError('remove temporary file', temp, cleanup))
        }
      }
      if (cleanupErrors.length > 0) error.cleanupErrors = cleanupErrors
      throw error
    }
  }

  return Object.freeze({
    root,
    readConfig () {
      return readJson(configFile, value => assertObject(value, 'configuration'))
    },
    writeConfig (value) {
      writeJson(configFile, value, candidate => assertObject(candidate, 'configuration'))
    },
    readSpec (childId) {
      return readJson(specFile(childId), assertSpec)
    },
    writeSpec (childId, spec) {
      writeJson(specFile(childId), spec, assertSpec)
    },
    removeSpec (childId) {
      const file = specFile(childId)
      try {
        fs.unlinkSync(file)
      } catch (error) {
        if (error?.code !== 'ENOENT') throw contextualError('remove', file, error)
      }
    },
  })
}
