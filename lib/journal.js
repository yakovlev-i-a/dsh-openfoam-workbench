// `cases/JOURNAL.md` answers the question the directory listing cannot: what each
// variant IS, where it came from, and how it differs from its source. The creation
// line is written by the tool that creates the case; every later difference is
// written by `dict_set`, because a clone changes nothing and the difference is
// exactly the edit. Leaf module: node builtins + workspacepaths.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative } from 'node:path'
import { findWorkspaceRoot } from './workspacepaths.js'

export const JOURNAL_HEADER = `# Case journal

One section per case in \`cases/\`: what it is (the purpose), where it came from, and
every difference from that source. The plugin writes the "created" line and each
\`dict_set\` change; the purpose line comes from the tool that created the case.

## Reading this file

- a section is named after the case directory;
- \`dict_set\` lines are \`file · entry: old → new\`, in the order they were applied;
- the machine undo record stays in \`<case>/.openfoam-changes/\`; this journal is
  history, not a rollback mechanism.
`

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** The journal file of a workspace, whether or not it exists yet. */
export function journalFile(root) {
  return join(root, 'cases', 'JOURNAL.md')
}

/** A workspace that owns `caseDir`, or null when the case is not a variant under cases/. */
function owningWorkspace(caseDir) {
  const found = findWorkspaceRoot(caseDir)
  const root = found || (basename(dirname(caseDir)) === 'cases' ? dirname(dirname(caseDir)) : null)
  if (!root) return null
  const rel = relative(root, caseDir)
  if (!rel || rel.startsWith('..')) return null
  if (rel.split(/[\\/]/)[0] !== 'cases') return null
  return root
}

function stamp() {
  return new Date().toISOString()
}

/**
 * Append bullets to the section of `caseDir`. The section is created at the end of
 * the file when missing; an existing one gets the new lines right after its last
 * bullet, so a file holding several cases stays grouped.
 */
export function appendCaseEntry(caseDir, texts) {
  const root = owningWorkspace(caseDir)
  if (!root) return null
  const bullets = (Array.isArray(texts) ? texts : [texts]).filter(Boolean).map((t) => `- ${stamp()} · ${String(t)}`)
  if (!bullets.length) return null

  const file = journalFile(root)
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    mkdirSync(join(root, 'cases'), { recursive: true })
    text = JOURNAL_HEADER
  }
  if (!text.endsWith('\n')) text += '\n'

  const name = basename(caseDir)
  const header = `## ${name}`
  const sectionRe = new RegExp('^##\\s+' + escapeRe(name) + '\\s*$', 'm')
  const found = sectionRe.exec(text)
  let next
  if (!found) {
    next = text.replace(/\s*$/, '\n') + `\n${header}\n\n${bullets.join('\n')}\n`
  } else {
    const bodyStart = found.index + found[0].length
    const rest = text.slice(bodyStart)
    const nextHeader = rest.search(/^##\s/m)
    if (nextHeader < 0) {
      next = text.replace(/\s*$/, '\n') + bullets.join('\n') + '\n'
    } else {
      const at = bodyStart + nextHeader
      next = text.slice(0, at) + bullets.join('\n') + '\n' + text.slice(at)
    }
  }
  const tmp = file + '.tmp'
  writeFileSync(tmp, next)
  renameSync(tmp, file)
  return { file, section: name, appended: bullets.length }
}

/** Journal one line for a case; silently does nothing outside a workspace's cases/. */
export function journalCase(caseDir, text) {
  return appendCaseEntry(caseDir, [text])
}

/** Does the journal already describe this case? Used by the audit. */
export function journaledCases(root) {
  const file = journalFile(root)
  if (!existsSync(file)) return null
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return null
  }
  const names = new Set()
  for (const m of text.matchAll(/^##\s+(.+?)\s*$/gm)) names.add(m[1])
  return names
}
