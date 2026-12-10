// Regenerate test/fixtures/inventory.json: the model-facing surface (every tool's name,
// description hash and parameter hash, the core prompt section and the skill catalog).
// Run it after an intentional change to that surface — never to make a failing
// inventory test pass without reading what changed.
//   node scripts/regen-inventory.mjs
import { createHash } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { apply } from '../lib/index.js'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const sha = (v) => createHash('sha256').update(typeof v === 'string' ? v : JSON.stringify(v)).digest('hex').slice(0, 16)
const tools = {}
let section = null
const skills = []
apply(
  { systemPrompt: { section: (s) => { section = s } }, skills: { register: (s) => skills.push(s) }, tools: { register: (t) => { tools[t.name] = t } } },
  { caseRoots: [] },
)
const out = {
  tools: Object.keys(tools).sort().map((n) => ({ name: n, description: sha(String(tools[n].description || '')), parameters: sha(tools[n].parameters || {}) })),
  section: { name: section.name, order: section.order, interpolate: section.interpolate, text: sha(section.text()) },
  skills: skills.map((s) => ({ name: s.name, description: sha(String(s.description || '')) })).sort((a, b) => a.name.localeCompare(b.name)),
}
writeFileSync(join(root, 'test', 'fixtures', 'inventory.json'), JSON.stringify(out, null, 2) + '\n')
console.log(`inventory: ${out.tools.length} tools, ${out.skills.length} skills`)
