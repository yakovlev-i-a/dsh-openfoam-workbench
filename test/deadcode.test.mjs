// Refactor guard: an export nobody imports is dead weight that rots silently.
// The v0.9.41 surface cut left ~60 of them and three releases passed before a
// manual audit noticed, so the check now runs on every `node --test` and in CI.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { exportsOf, findDeadExports } from '../scripts/check-dead-exports.mjs'

test('the repository has no dead exports', () => {
  const dead = findDeadExports()
  assert.deepEqual(
    dead,
    [],
    `exports mentioned nowhere outside their own file:\n${dead.map((d) => `  ${d.file}  ${d.name}`).join('\n')}\n` +
      'Drop the `export` keyword, or add a real consumer.',
  )
})

test('exportsOf reads declarations and re-export lists', () => {
  const names = exportsOf(
    [
      'export const A = 1',
      'export let B = 2',
      'export function C() {}',
      'export async function D() {}',
      'export class E {}',
      'export { F, G as H }',
    ].join('\n'),
  )
  assert.deepEqual(names.sort(), ['A', 'B', 'C', 'D', 'E', 'F', 'H'])
})

test('a symbol used in another file is not dead, one used only locally is', () => {
  const root = mkdtempSync(join(tmpdir(), 'ofw-deadcode-'))
  mkdirSync(join(root, 'lib'), { recursive: true })
  mkdirSync(join(root, 'test'), { recursive: true })
  writeFileSync(
    join(root, 'lib/a.js'),
    [
      'export const used = 1',
      'export const localOnly = 2',
      'export const prefixOfUsed = 3',
      'const y = localOnly + prefixOfUsed',
      'export { y }',
    ].join('\n'),
  )
  writeFileSync(join(root, 'lib/b.js'), "import { used } from './a.js'\nexport const z = used\n")
  writeFileSync(join(root, 'test/c.test.mjs'), 'z\n')

  const dead = findDeadExports(root).map((d) => `${d.file}:${d.name}`).sort()
  // `localOnly` and `prefixOfUsed` are mentioned only in their own file; `y` is
  // exported and unused; `z` lives in lib and is mentioned by a test.
  assert.deepEqual(dead, ['lib/a.js:localOnly', 'lib/a.js:prefixOfUsed', 'lib/a.js:y'])
})

test('a substring does not count as a use', () => {
  const root = mkdtempSync(join(tmpdir(), 'ofw-deadcode-'))
  mkdirSync(join(root, 'lib'), { recursive: true })
  writeFileSync(join(root, 'lib/a.js'), 'export const timer = 1\n')
  writeFileSync(join(root, 'lib/b.js'), 'const timerValue = 2\nconst xtimer = 3\n')
  assert.deepEqual(findDeadExports(root), [{ file: 'lib/a.js', name: 'timer' }])
})
