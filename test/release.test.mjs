// Release hygiene: every published number and description must agree with the tree.
//
// The rule this file enforces (docs/design.md §5): the tree is the source of truth,
// and a number that no test can verify must not be published at all. Tool and skill
// counts come from test/fixtures/inventory.json, which is regenerated from a live
// apply() run; a test-count claim anywhere is rejected, because the suite cannot
// know its own size.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { execFileSync } from 'node:child_process'

const root = new URL('..', import.meta.url)
const pkg = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'))
const readme = readFileSync(new URL('README.md', root), 'utf8')
const changelog = readFileSync(new URL('CHANGELOG.md', root), 'utf8')
const inventory = JSON.parse(readFileSync(new URL('test/fixtures/inventory.json', root), 'utf8'))
const expected = { tool: inventory.tools.length, skill: inventory.skills.length }

// A count claim is "<number>" followed, within a short gap, by its unit. The gap is
// kept short and free of sentence punctuation so that "26×13 — while other plugins'
// skills keep…" or "500 chars … `dsh-tool-skill`" are not read as claims. A decimal
// ("Pre-1.0:") must not produce a number at all.
const UNIT_RE = /(?<![A-Za-zА-Яа-я])(tools?|инструмент\w*|skills?|скилл\w*|навык\w*|tests?|тест\w*)/i
const GAP_BREAKERS = /[—–:;)`|*]/

function kindOf(unit) {
  if (/^(tools?|инструмент)/i.test(unit)) return 'tool'
  if (/^(tests?|тест)/i.test(unit)) return 'test'
  return 'skill'
}

/** Lines that talk about the past (a release tag) or about a change (an arrow) may
 *  quote old numbers: they are history, not a promise about the current tree. */
function exempt(line) {
  return /\bv\d+\.\d+\.\d+\b/.test(line) || /→|->/.test(line)
}

/** Every "<number> … <unit>" claim on a non-historical line. */
function claims(text) {
  const out = []
  for (const line of text.split('\n')) {
    if (exempt(line)) continue
    for (const m of line.matchAll(/(?<![\d.])(\d+)([^0-9]{0,24})/g)) {
      if (GAP_BREAKERS.test(m[2])) continue
      const unit = UNIT_RE.exec(m[2])
      if (unit) out.push({ number: Number(m[1]), kind: kindOf(unit[1]), unit: unit[1] })
    }
  }
  return out
}

function assertClaims(text, source) {
  for (const claim of claims(text)) {
    if (claim.kind === 'test') {
      assert.fail(
        `${source} publishes a test count ("${claim.number} ${claim.unit}"). No test can verify the suite's own size, ` +
          'so this number rots silently — keep test counts in CHANGELOG.md (a version-tagged history) instead.',
      )
    }
    assert.equal(
      claim.number,
      expected[claim.kind],
      `${source} is stale: "${claim.number} ${claim.unit}" but the bundle ships ${expected[claim.kind]} ${claim.kind}(s)`,
    )
  }
}

test('the README status line reports the package version and the shipped surface', () => {
  const m = /\*\*v(\d+\.\d+\.\d+) · (\d+) tools · (\d+) skills\*\*/.exec(readme)
  assert.ok(m, 'the README must keep the "**vX.Y.Z · N tools · N skills**" status line')
  assert.equal(m[1], pkg.version, 'bump package.json and README together')
  assert.equal(Number(m[2]), expected.tool, 'the status line tool count is stale')
  assert.equal(Number(m[3]), expected.skill, 'the status line skill count is stale')
})

test('the CHANGELOG documents the released version', () => {
  assert.match(changelog, new RegExp(`^## v${pkg.version.replace(/\./g, '\\.')}`, 'm'))
})

test('the published tarball carries the CHANGELOG and licence files', () => {
  for (const file of ['CHANGELOG.md', 'README.md', 'LICENSE', 'NOTICE', 'cordis.patch.yml', 'CORE.md', 'client.js', 'docs']) {
    assert.ok(pkg.files.includes(file), `package.json files must include ${file}`)
  }
})

test('the marketplace index pins a real commit that carries its own version', () => {
  const index = JSON.parse(readFileSync(new URL('market/index.json', root), 'utf8'))
  const plugin = index.plugins[0]
  assert.equal(plugin.name, pkg.name)
  const version = plugin.versions[0]
  assert.equal(version.source.type, 'git')
  assert.match(version.source.commit, /^[0-9a-f]{40}$/)
  let indexedPkg
  try {
    indexedPkg = JSON.parse(execFileSync('git', ['show', version.source.commit + ':package.json'], { cwd: root, encoding: 'utf8' }))
  } catch {
    // A shallow clone cannot see release commits; CI fetches the full history
    // (fetch-depth: 0), so only a genuinely unknown commit is a failure.
    let shallow = false
    try { shallow = execFileSync('git', ['rev-parse', '--is-shallow-repository'], { cwd: root, encoding: 'utf8' }).trim() === 'true' } catch {}
    if (shallow) return
    assert.fail(`market/index.json pins ${version.source.commit}, which is not in this repository`)
  }
  assert.equal(indexedPkg.version, version.version, 'the index must describe the version that commit actually carries')
  // When HEAD is the tagged release commit, the index must already point at it:
  // that is the state a Discover user installs.
  let tags = ''
  try { tags = execFileSync('git', ['tag', '--points-at', 'HEAD'], { cwd: root, encoding: 'utf8' }) } catch {}
  if (tags.split('\n').map((t) => t.trim()).includes('v' + pkg.version)) {
    assert.equal(version.version, pkg.version, 'regenerate market/index.json for this tagged release')
  }
})

test('the published descriptions carry the current tool and skill counts', () => {
  assertClaims(pkg.description || '', 'package.json description')
  // The index is regenerated after the release commit and tagged; only then must
  // its description match (during the release window it still describes HEAD~1).
  let tags = ''
  try { tags = execFileSync('git', ['tag', '--points-at', 'HEAD'], { cwd: root, encoding: 'utf8' }) } catch {}
  if (tags.split('\n').map((t) => t.trim()).includes('v' + pkg.version)) {
    const index = JSON.parse(readFileSync(new URL('market/index.json', root), 'utf8'))
    const description = index.plugins[0].description
    assert.equal(description.en, pkg.description, 'market/index.json was generated from an older description')
    assertClaims(description.ru || '', 'market/index.json ru description')
  }
})

test('the README intro and the status line agree with the registry', () => {
  const intro = /plugin for OpenFOAM: (\d+) tools/.exec(readme)
  assert.ok(intro, 'the README intro must state the tool count')
  const status = /· (\d+) tools ·/.exec(readme)
  assert.ok(status)
  assert.equal(intro[1], status[1], 'the intro and the status line disagree')
})

test('the plugin-card locale files state the current tool and skill counts', () => {
  // DSH reads locale/<language>.json meta.description and shows it as the bundle's
  // card text (dsh-app-boot registers it), so a stale number is visible in the
  // plugin list. Scan every string in the file, not only meta.description.
  for (const language of ['en', 'ru']) {
    const tree = JSON.parse(readFileSync(new URL(`locale/${language}.json`, root), 'utf8'))
    const meta = tree.meta
    assert.ok(meta && typeof meta.description === 'string' && meta.description.trim(), `locale/${language}.json needs meta.description`)
    const all = JSON.stringify(tree)
    assert.ok(claims(all).length > 0, `locale/${language}.json should state the tool or skill count`)
    assertClaims(all, `locale/${language}.json`)
  }
})

test('every number a doc page publishes agrees with the tree', () => {
  const docs = readdirSync(new URL('docs', root)).filter((f) => f.endsWith('.md'))
  assert.ok(docs.length > 0, 'docs/ should hold the long-form pages')
  for (const file of docs) {
    const text = readFileSync(new URL(`docs/${file}`, root), 'utf8')
    assertClaims(text, `docs/${file}`)
  }
})

test('the README publishes no number the tests cannot verify', () => {
  assertClaims(readme, 'README.md')
})
