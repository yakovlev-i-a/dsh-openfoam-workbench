// Guards for the bundled skill catalog: valid frontmatter, real tool references,
// bounded sizes. A broken SKILL.md used to disappear from the catalog silently.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { apply } from '../lib/index.js'
import { parseSkillMd, SKILLS_DIR } from '../lib/skills.js'
import { setSessionCwd } from '../lib/runtime.js'

// The session workspace comes from DSH's workingDirectory service; in tests the
// runtime setter stands in for it.
const cwdOf = (dir, extra = {}) => { setSessionCwd(dir); return extra }

const skillDirs = () => readdirSync(SKILLS_DIR, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort()
const skillText = (name) => readFileSync(join(SKILLS_DIR, name, 'SKILL.md'), 'utf8')

test('every bundled skill has valid frontmatter, a kebab-case name and a bounded body', () => {
  const names = skillDirs()
  assert.ok(names.length >= 11, `expected at least 11 skills, got ${names.length}`)
  const seen = new Set()
  for (const dir of names) {
    const s = parseSkillMd(skillText(dir))
    assert.ok(s, `${dir}: frontmatter with name/description is required`)
    assert.match(s.name, /^openfoam-[a-z0-9-]+$/, `${dir}: name must be openfoam-kebab-case`)
    assert.equal(s.name, dir, `${dir}: name must match the directory`)
    assert.ok(!seen.has(s.name), `${dir}: duplicate skill name`)
    seen.add(s.name)
    assert.ok(s.description.length >= 40 && s.description.length <= 500, `${dir}: description length ${s.description.length}`)
    assert.match(s.description, /Use (when|for|to|it when|before|after)/i, `${dir}: description needs a trigger phrase ("Use when …")`)
    assert.ok(Buffer.byteLength(s.content) <= 8192, `${dir}: body is ${Buffer.byteLength(s.content)} bytes (max 8192)`)
    assert.ok(s.content.split('\n').length >= 10, `${dir}: body looks empty`)
  }
})

test('skills only reference tools that are actually registered', () => {
  const tools = {}
  apply({ systemPrompt: { section() {} }, skills: { register() {} }, tools: { register(t) { tools[t.name] = t } } }, {  })
  const known = new Set(Object.keys(tools))
  const unknown = []
  for (const dir of skillDirs()) {
    for (const m of skillText(dir).matchAll(/openfoam_[a-z0-9_]+/g)) {
      if (!known.has(m[0])) unknown.push(`${dir}: ${m[0]}`)
    }
  }
  assert.deepEqual(unknown, [], 'skills reference unregistered tools')
})

test('the catalog is an index: one description per skill, short enough for DSH to show', () => {
  // DSH truncates a catalog description at 500 chars (dsh-tool-skill,
  // DEFAULT_CATALOG_DESCRIPTION_MAX_LENGTH) and imposes no total budget, so a total
  // byte cap would punish the wrong thing (docs/design.md §4). We only report the
  // size, and fail on a jump that means descriptions stopped being index entries.
  let catalog = 0
  const rows = []
  for (const dir of skillDirs()) {
    const s = parseSkillMd(skillText(dir))
    assert.ok(s.description.length <= 500, `${dir}: description is ${s.description.length} chars — DSH cuts it at 500`)
    catalog += s.name.length + s.description.length + 6
    rows.push(`${dir} ${s.description.length}`)
  }
  assert.ok(catalog < 16384, `the catalog grew to ${catalog} bytes for ${rows.length} skills — a description is no longer an index entry\n${rows.join('\n')}`)
})

test('no two descriptions compete for trigger words without an ownership boundary', () => {
  // Overlap between skills is not a style problem: it makes the model choose between
  // two procedures, and a model choosing invents a third. Sharing trigger words is
  // allowed exactly when one description hands the other the territory by name
  // ("… not figures — see openfoam-viz"), which is why the boundary belongs near the
  // start: DSH truncates the tail.
  const STOP = new Set(
    ('a an and or of the to in on for with by from at as is are be it its this that when use used using ' +
      'user want wants need needs not no only than then so such both each other into over under per via ' +
      'openfoam cfd file files case cases skill skills you your e.g i.e').split(' '),
  )
  const words = (text) => new Set((text.toLowerCase().match(/[a-z][a-z0-9.+-]{2,}/g) || []).filter((w) => !STOP.has(w)))
  const skills = skillDirs().map((dir) => {
    const s = parseSkillMd(skillText(dir))
    return { dir, name: s.name, description: s.description, words: words(s.description) }
  })
  const problems = []
  for (let i = 0; i < skills.length; i++) {
    for (let j = i + 1; j < skills.length; j++) {
      const a = skills[i]
      const b = skills[j]
      const shared = [...a.words].filter((w) => b.words.has(w))
      if (shared.length < 3) continue
      const names = (from, to) => from.description.includes(to.name)
      if (!names(a, b) && !names(b, a)) {
        problems.push(
          `${a.dir} <-> ${b.dir} share ${shared.length} trigger words (${shared.join(', ')}) and neither description names the other — write the boundary into one of them`,
        )
      }
    }
  }
  assert.deepEqual(problems, [], problems.join('\n'))
})

test('parseSkillMd rejects a SKILL.md without name/description frontmatter', () => {
  assert.equal(parseSkillMd('# no frontmatter\n'), null)
  assert.equal(parseSkillMd('---\nname: x\n---\nbody\n'), null)
  const ok = parseSkillMd('---\nname: openfoam-demo\ndescription: Use when testing.\n---\n\nbody\n')
  assert.equal(ok.name, 'openfoam-demo')
  assert.equal(ok.content, 'body')
})
