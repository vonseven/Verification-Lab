import { after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync, realpathSync } from 'node:fs'
import { join, dirname, basename } from 'node:path'
import { ROOT, InputError } from '../src/config.mjs'

const read = name => readFileSync(join(ROOT, name), 'utf8')
const runs = join(ROOT, 'runs')
mkdirSync(runs, { recursive: true })
assert.equal(realpathSync(runs), runs)
const root = mkdtempSync(join(runs, 's1-tests-'))
after(() => {
  assert.equal(dirname(realpathSync(root)), runs)
  assert.match(basename(root), /^s1-tests-[a-zA-Z0-9]{6}$/)
  rmSync(root, { recursive: true })
})
function save(name, content) {
  const file = join(root, name)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content)
}

function rejects(action, pattern) {
  assert.throws(action, error => {
    assert.ok(error instanceof InputError)
    assert.match(error.message, pattern)
    assert.doesNotMatch(error.message, /PRIVATE_CANARY/)
    return true
  })
}

export { read, save, root, rejects }
