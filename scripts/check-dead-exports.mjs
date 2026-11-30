#!/usr/bin/env node
// Dead-export guard.
//
// An `export` that no other file mentions is either dead code or a missing
// import, and both rot silently: the v0.9.41 surface cut left ~60 of them, and
// nothing noticed for three releases. This walks `lib/`, `lib/tools/` and
// `client.js`, collects every exported name, and looks for that name as a
// whole word in the rest of the source tree (lib, test, scripts, client.js).
//
// The rule is deliberately one-sided: it only reports a symbol that is written
// as an export and mentioned nowhere else, so a common word (`name`, `inject`)
// is never flagged — a false negative costs nothing, a false positive teaches
// people to ignore the check.
//
//   node scripts/check-dead-exports.mjs          # human output, exit 1 on a find
//   node scripts/check-dead-exports.mjs --json   # machine readable
//   node scripts/check-dead-exports.mjs --list   # every export and its uses
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const SEARCH_DIRS = ['lib', 'test', 'scripts']
const ENTRY_FILE = 'client.js'

// Exports consumed by the DSH loader by contract, not by a visible import.
// Keep this list short and explain every entry — it is the only place where
// "unused" is legitimate.
const ALLOWED = new Map([
  ['lib/index.js:name', 'read by the plugin loader from the bundle entry'],
  ['lib/index.js:inject', 'read by the plugin loader from the bundle entry'],
  ['lib/index.js:apply', 'called by the plugin loader on mount'],
  ['lib/index.js:Config', 'the settings schema the host reads from the entry'],
])

/** Every .js file under dir, recursively. */
function walk(dir) {
  const out = []
  let entries
  try { entries = readdirSync(dir) } catch { return out }
  for (const name of entries) {
    if (name === 'node_modules' || name.startsWith('.')) continue
    const p = join(dir, name)
    const st = statSync(p)
    if (st.isDirectory()) out.push(...walk(p))
    else if (name.endsWith('.js') || name.endsWith('.mjs')) out.push(p)
  }
  return out
}

/** Exported names of one file: `export function x`, `export const x`, `export { a, b as c }`. */
export function exportsOf(text) {
  const names = new Set()
  const decl = /^export\s+(?:async\s+)?(?:function|const|let|class)\s+([A-Za-z_$][\w$]*)/gm
  for (const m of text.matchAll(decl)) names.add(m[1])
  for (const m of text.matchAll(/^export\s*\{([^}]*)\}/gm)) {
    for (const part of m[1].split(',')) {
      const t = part.trim()
      if (!t) continue
      const as = /\bas\s+([A-Za-z_$][\w$]*)$/.exec(t)
      names.add(as ? as[1] : t.split(/\s+/)[0])
    }
  }
  return [...names]
}

/** Does `word` appear as a whole identifier anywhere in `text`? */
function mentions(text, word) {
  return new RegExp(`(^|[^A-Za-z0-9_$])${word.replace(/[$]/g, '\\$')}([^A-Za-z0-9_$]|$)`, 'm').test(text)
}

/**
 * Find exports mentioned nowhere outside their own file.
 * @returns {{file: string, name: string}[]}
 */
export function findDeadExports(root = ROOT) {
  const files = [...SEARCH_DIRS.flatMap((d) => walk(join(root, d)))]
  const entry = join(root, ENTRY_FILE)
  try { if (statSync(entry).isFile()) files.push(entry) } catch { /* no client half */ }

  const sources = new Map(files.map((f) => [f, readFileSync(f, 'utf8')]))
  const exported = files.filter((f) => relative(root, f).startsWith('lib'))
  const dead = []
  for (const file of exported) {
    const rel = relative(root, file).split('\\').join('/')
    for (const name of exportsOf(sources.get(file))) {
      if (ALLOWED.has(`${rel}:${name}`)) continue
      let used = false
      for (const [other, text] of sources) {
        if (other === file) continue
        if (mentions(text, name)) { used = true; break }
      }
      if (!used) dead.push({ file: rel, name })
    }
  }
  return dead
}

const invokedDirectly = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]
if (invokedDirectly) {
  const dead = findDeadExports()
  if (process.argv.includes('--json')) {
    process.stdout.write(JSON.stringify({ ok: dead.length === 0, dead }, null, 2) + '\n')
  } else if (process.argv.includes('--list')) {
    for (const d of dead) console.log(`dead  ${d.file}  ${d.name}`)
    console.log(`${dead.length} dead export(s), ${ALLOWED.size} allowed by contract`)
  } else if (dead.length === 0) {
    console.log('no dead exports: every export is mentioned outside its own file')
  } else {
    for (const d of dead) console.error(`dead export: ${d.file}  ${d.name}`)
    console.error(
      `\n${dead.length} export(s) are mentioned nowhere outside their own file.` +
        '\nDrop the `export` keyword (the symbol stays, its callers in the same file still work),' +
        '\nor add a real consumer. If the host loads it by contract, add it to ALLOWED with a reason.',
    )
  }
  process.exit(dead.length === 0 ? 0 : 1)
}
