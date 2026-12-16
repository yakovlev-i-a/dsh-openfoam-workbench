// `cases/CASES.md` answers the question the directory listing cannot: what each
// variant IS, where it came from, and how it differs from its source. The creation
// line is written by the tool that creates the case; every later difference is
// written by `dict_set`, because a clone changes nothing and the difference is
// exactly the edit. Leaf module: node builtins + workspacepaths.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative, sep } from 'node:path'
import { findWorkspaceRoot } from './workspacepaths.js'

export const JOURNAL_HEADER = `# Case register

One section per case in \`cases/\`: what it is, where it came from, and every
difference from that source. The first three lines of a section are its identity —
\`origin\` (how the directory came to exist), \`purpose\` (what the case is for) and
\`created\` — and every later line is history: the edits, in the order they were
applied.

## Reading this file

- a section is named after the case directory, so a directory without one is drift
  that \`openfoam_workspace_audit\` reports;
- \`origin: …\` says which tool (or which manual copy) produced the tree, and what it
  was produced from — that is the lineage a reproduction needs;
- \`purpose: …\` is one sentence: the question this variant answers. "no purpose
  recorded" is an honest value and the audit keeps asking for a real one;
- \`series: …\` groups variants that belong to one study (a paper, a sweep) without a
  second directory level: \`cases/\` is flat, and the register is the index;
- \`role: mother\` marks the validated setup a sweep starts from (\`variant\` a run of that
  sweep, \`scratch\` anything else). The role replaces a seed directory: the reference is a
  real case with a history, so what happens to it is recorded;
- history lines are \`<time> · …\` in the order they happened, of two kinds: an edit
  (\`<file> · <entry>: <old> → <new>\`) and a run (\`run <id|cluster> · <status> ·
  t=<…> · <wall> [· site: <…>] · <command>\`);
- the machine undo record stays in \`<case>/.openfoam-changes/\`; this register is
  history, not a rollback mechanism;
- why a decision was made lives in the workspace \`JOURNAL.md\` (\`## Research log\`),
  not here: this file records what happened to each case.
`



function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * The case register of a workspace, whether or not it exists yet. `CASES.md` is
 * the current name; `JOURNAL.md` is what older workspaces carry and is written
 * until `openfoam_workspace_init` renames it.
 */
export function journalFile(root) {
  const next = join(root, 'cases', 'CASES.md')
  const legacy = join(root, 'cases', 'JOURNAL.md')
  if (!existsSync(next) && existsSync(legacy)) return legacy
  return next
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

/** Write through a temporary file; a read-only workspace is a message, not a throw. */
function writeJournal(file, text) {
  const tmp = file + '.tmp'
  try {
    writeFileSync(tmp, text)
    renameSync(tmp, file)
    return { file, ok: true }
  } catch (e) {
    const code = e && e.code ? e.code : ''
    const why = code === 'EROFS' || code === 'EACCES'
      ? 'the workspace is read-only for this process — the journal can only be written from a session whose workspace is that directory'
      : String((e && e.message) || e)
    return { file, ok: false, error: why, code }
  }
}

/**
 * The journal keys a case by its path inside `cases/`, not by its directory name.
 *
 * A bundle that arrives as `cases/zhang2014/{gas_m15,fluid,…}` produced a section
 * called `gas_m15`, which collides with any future top-level variant of the same
 * name and cannot be mapped back to a directory: the journal said `gas_m15`, the
 * audit looked for `zhang2014/gas_m15`.
 */
function sectionName(root, caseDir) {
  const rel = relative(join(root, 'cases'), caseDir).split(sep).join('/')
  return rel && !rel.startsWith('..') ? rel : basename(caseDir)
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

  const name = sectionName(root, caseDir)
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
  const wrote = writeJournal(file, next)
  if (!wrote.ok) return { file, section: name, appended: 0, ...wrote }
  return { file, section: name, appended: bullets.length }
}

/** States a run never leaves: the ones worth a line in the case history. */
export const TERMINAL_RUN_STATES = new Set(['success', 'interrupted', 'stopped', 'failed'])

/**
 * Journal one finished run in the owning case's section, next to the edits. A run the
 * plugin started is keyed by \`run <id>\` (idempotent across snapshots and restarts); a
 * run it did not start (a cluster run) is keyed by \`run cluster · <status> · <command>\`
 * so a repeat of the same record does not stack copies.
 */
export function appendRunEntry(caseDir, snap = {}) {
  const root = owningWorkspace(caseDir)
  if (!root) return null
  const file = journalFile(root)
  let existing = ''
  try { existing = existsSync(file) ? readFileSync(file, 'utf8') : '' } catch { /* first write */ }
  const id = snap.runId || 'cluster'
  const status = String(snap.status || '?')
  const t = snap.lastTime == null || snap.lastTime === '' ? 't=?' : `t=${snap.lastTime}`
  const wall = Number.isFinite(Number(snap.durationMs)) ? `${Math.max(0, Math.round(Number(snap.durationMs) / 1000))} s` : '?'
  const tail = String(snap.command || '').replace(/\s+/g, ' ').trim()
  const parts = [`run ${id}`, status, t, wall]
  if (snap.site) parts.push(`site: ${snap.site}`)
  const text = parts.join(' · ') + (tail ? ` · ${tail}` : '')
  // A local run is keyed by its id (robust to the time/wall changing across a
  // restart); a cluster run has no id, so the whole line is the key.
  const dedupKey = snap.runId ? `run ${snap.runId}` : text
  if (existing.includes(dedupKey)) return { file, section: sectionName(root, caseDir), appended: 0, duplicate: true }
  return appendCaseEntry(caseDir, [text])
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

/**
 * Give a case its identity block: origin, purpose, created.
 *
 * The creation tools write one line ("created from X") and that was all a section
 * ever held, so ten cases from a manual `cp -r` produced ten empty sections and one
 * of them had no purpose at all. The identity is three named lines, written once,
 * replaceable on purpose — and readable by the audit.
 */
export function recordCaseBlock(caseDir, { purpose = null, origin = null, series = null, role = null, note = null, at = null, replace = false } = {}) {
  const root = owningWorkspace(caseDir)
  if (!root) return null
  const file = journalFile(root)
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    mkdirSync(join(root, 'cases'), { recursive: true })
    text = JOURNAL_HEADER
  }
  if (!text.endsWith('\n')) text += '\n'

  const name = sectionName(root, caseDir)
  const stampAt = at || stamp()
  let sectionRe = new RegExp('^##\\s+' + escapeRe(name) + '\\s*$', 'm')
  if (!sectionRe.test(text)) {
    // A section written before the key was the path inside cases/ used the bare
    // directory name: `## gas_m15` for `cases/zhang2014/gas_m15`. Rename it instead
    // of leaving the history on a name that maps to no directory.
    const legacy = new RegExp('^##\\s+' + escapeRe(basename(caseDir)) + '\\s*$', 'm')
    if (name !== basename(caseDir) && legacy.test(text)) {
      text = text.replace(legacy, `## ${name}`)
      sectionRe = new RegExp('^##\\s+' + escapeRe(name) + '\\s*$', 'm')
    } else {
      text = text.replace(/\s*$/, '\n') + `\n## ${name}\n`
    }
  }

  const found = sectionRe.exec(text)
  const bodyStart = found.index + found[0].length
  const rest = text.slice(bodyStart)
  const nextHeader = rest.search(/^##\s/m)
  const bodyEnd = nextHeader < 0 ? text.length : bodyStart + nextHeader
  const lines = text.slice(bodyStart, bodyEnd).split('\n')

  const setField = (key, value) => {
    if (value == null || value === '') return false
    const line = `- ${key}: ${String(value).replace(/\s+/g, ' ').trim()}`
    const idx = lines.findIndex((l) => new RegExp('^-\\s+' + key + ':', 'i').test(l))
    if (idx >= 0) {
      if (lines[idx].trim() === line) return false
      // An identity line is not rewritten behind the user's back: it changes when
      // the caller says `replace` or when the value is a placeholder.
      if (!replace && !/no purpose recorded|not recorded|unknown|—/i.test(lines[idx])) return false
      lines[idx] = line
      return true
    }
    const firstHistory = lines.findIndex((l) => /^-\s+\d{4}-\d\d-\d\dT/.test(l))
    const at2 = firstHistory < 0 ? lines.length : firstHistory
    lines.splice(at2, 0, line)
    return true
  }

  let changed = false
  for (const [key, value] of [['origin', origin], ['role', role], ['series', series], ['purpose', purpose], ['created', stampAt], ['note', note]]) {
    if (setField(key, value)) changed = true
  }
  if (!changed) return { file, section: name, changed: false }
  const body = lines.join('\n').replace(/^\n+/, '\n')
  const next = text.slice(0, bodyStart) + body + text.slice(bodyEnd)
  const wrote = writeJournal(file, next)
  if (!wrote.ok) return { file, section: name, changed: false, ...wrote }
  return { file, section: name, changed: true }
}

/**
 * What the journal says versus what `cases/` holds.
 *
 * The audit read only the section names, so ten cases in a directory and one
 * section in the file was reported as `ok` — the drift the user sees first was the
 * one the checker ignored.
 */
export function journalState(root) {
  const dir = join(root, 'cases')
  const present = []
  const series = []
  const isCase = (p) => existsSync(join(p, 'system', 'controlDict'))
  const walk = (base, depth) => {
    let entries = []
    try { entries = readdirSync(base, { withFileTypes: true }) } catch { return false }
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith('.')) continue
      const p = join(base, e.name)
      const rel = relative(dir, p).split(sep).join('/')
      if (isCase(p)) { present.push(rel); continue }
      // A directory that holds cases is a series: not a case itself, but a thing
      // the journal has to name, or its runs are invisible.
      const before = present.length
      if (depth < 3) walk(p, depth + 1)
      if (present.length > before) series.push(rel)
    }
    return false
  }
  walk(dir, 1)

  const file = journalFile(root)
  let text = null
  try { text = readFileSync(file, 'utf8') } catch { text = null }
  const sections = new Map()
  if (text) {
    const parts = text.split(/^##\s+/m).slice(1)
    for (const part of parts) {
      const nl = part.indexOf('\n')
      const name = (nl < 0 ? part : part.slice(0, nl)).trim()
      if (!name || /^(Reading this file|Renders)/i.test(name)) continue
      const body = nl < 0 ? '' : part.slice(nl + 1)
      const rawLines = body.split('\n').map((l) => l.trim()).filter(Boolean)
      const lines = rawLines
      const field = (key) => {
        const m = lines.map((l) => new RegExp('^-\\s+' + key + ':\\s*(.*)$', 'i').exec(l)).find(Boolean)
        return m ? m[1].trim() : null
      }
      // Everything below the `role:` line happened after the role was declared, so a
      // reference setup that keeps changing is visible without timestamps.
      const roleAt = rawLines.findIndex((l) => /^-\s+role:/i.test(l))
      const afterRole = roleAt < 0 ? 0 : rawLines.slice(roleAt + 1).filter((l) => /^-\s+\d{4}-\d\d-\d\dT/.test(l)).length
      sections.set(name, {
        name,
        origin: field('origin'),
        role: field('role'),
        entriesAfterRole: afterRole,
        series: field('series'),
        purpose: field('purpose'),
        created: field('created'),
        entries: lines.filter((l) => /^-\s+\d{4}-\d\d-\d\dT/.test(l)).length,
      })
    }
  }
  const unrecorded = present.filter((n) => !sections.has(n))
  const stale = [...sections.keys()].filter((n) => !present.includes(n))
  const missingPurpose = [...sections.values()]
    .filter((s) => present.includes(s.name))
    .filter((s) => !s.purpose || /no purpose recorded|not recorded|unknown/i.test(s.purpose))
    .map((s) => s.name)
  const unrecordedSeries = series.filter((n) => !sections.has(n))
  return {
    file: text ? file : null,
    present,
    series,
    sections: [...sections.values()].sort((a, b) => a.name.localeCompare(b.name)),
    unrecorded,
    unrecordedSeries,
    stale,
    missingPurpose,
  }
}
