import { after } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync, rmdirSync, unlinkSync, realpathSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname, basename } from 'node:path'
import { ROOT, InputError } from '../src/config.mjs'

const read = name => readFileSync(join(ROOT, name), 'utf8')
// 单测临时目录统一建在系统临时目录，绝不污染母版或用户工作区的 runs/ 目录（OPT-S05）
const tmpBase = realpathSync(tmpdir())
const root = mkdtempSync(join(tmpBase, 'vl-test-'))
const depLinks = []

function linkDeps(dir) {
  const src = join(ROOT, 'node_modules')
  const dest = join(dir, 'node_modules')
  if (existsSync(src) && !existsSync(dest)) {
    symlinkSync(src, dest, 'junction')
    depLinks.push(dest)
  }
}

after(() => {
  for (const link of depLinks) {
    try { rmdirSync(link) } catch { try { unlinkSync(link) } catch {} }
  }
  assert.equal(dirname(realpathSync(root)), tmpBase)
  assert.match(basename(root), /^vl-test-[a-zA-Z0-9]{6}$/)
  rmSync(root, { recursive: true, force: true })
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

export { read, save, root, rejects, linkDeps }
