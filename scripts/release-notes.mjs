// Keep the tag, published package and GitHub release notes in sync.
import { readFileSync } from 'node:fs'

const read = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8')
const pkg = JSON.parse(read('package.json'))
const tag = process.argv[2]
if (pkg.name !== 'dsh-subagent-forge' || pkg.private || !pkg.dsh?.bundle?.patch) {
  throw Error('Expected a publishable dsh-subagent-forge bundle')
}
if (!/^v\d+\.\d+\.\d+$/u.test(tag) || tag !== `v${pkg.version}`) {
  throw Error(`Expected stable tag v${pkg.version}, got ${tag}`)
}
const section = read('CHANGELOG.md').replaceAll('\r\n', '\n').split(/^## /mu)
  .slice(1).find(part => part.split('\n', 1)[0].trim() === pkg.version)
const notes = section?.slice(section.indexOf('\n') + 1).trim()
if (!notes || notes === pkg.version) throw Error(`Missing changelog entry for ${tag}`)
process.stdout.write(notes + '\n')
