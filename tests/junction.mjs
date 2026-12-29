import { test } from 'node:test'
import { symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { root, save, read, rejects } from './workspace.mjs'
import { readProject } from '../src/config.mjs'

test('项目目录联接不能跨项目读配置', () => {
  save('projects/library/project.yaml', read('templates/project.yaml'))
  symlinkSync(join(root, 'projects/library'), join(root, 'projects/alias'), 'junction')
  rejects(() => readProject('alias', root), /链接|联接/)
})
