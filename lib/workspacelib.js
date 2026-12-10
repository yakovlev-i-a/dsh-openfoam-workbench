// The workspace is the one directory a session is pointed at: a project tree the
// user sets in DSH. It is `caseRoots[0]` when a profile pins one, and the process
// cwd when it does not — which is why a fresh session used to invent a different
// layout in every task. These helpers materialise and audit ONE fixed skeleton,
// recorded in WORKSPACE.md, so the next session reads it instead of deciding again.
//
// The rule the skeleton encodes: anything runnable is a case and lives in `cases/`;
// anything compiled with wmake lives in `src/` (or, for a case-local model, in
// `cases/<case>/customModels/`). `refs/` belongs to the user and is never written.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { basename, isAbsolute, join, relative, resolve } from 'node:path'
import { FIGURES_HEADER, figureState } from './figures.js'
import { JOURNAL_HEADER, journalFile, journalState } from './journal.js'
import { RUNBOOK_HEADER } from './runbook.js'

const WORKSPACE_MARKER = 'WORKSPACE.md'

/** The task modes the first message can select. The layout itself does not depend on it. */
export const WORKSPACE_MODES = ['calculation', 'solver', 'library', 'case-local-model']

const COMMON_DIRS = ['refs', 'cases', 'scripts', 'postprocessing', 'dist']
const CODE_DIRS = ['src']

// The map written into WORKSPACE.md. It is the document a later session reads.
const LAYOUT_ROWS = [
  ['WORKSPACE.md', 'this file: the project brief, the layout map and the task history'],
  ['refs/', 'reference papers, code fragments, upstream libraries and a donor case you must not touch (refs/<study>/seed/) — never written by init'],
  ['cases/', 'every runnable calculation and variant, one case directory each'],
  ['dist/', 'packages you hand over (archives built by a script): generated, never edited, never a second copy of src/'],
  ['src/', 'your solver / library repositories (wmake targets), present in code modes'],
  ['scripts/', 'shared helper scripts'],
  ['postprocessing/', 'figures; every file is described in postprocessing/figures.md'],
  ['runbook.md', 'what was launched, with which parameters, and how it ended'],
]

/** Top-level names the skeleton defines; audit accepts them and nothing else. */
const KNOWN_DIRS = new Set([...COMMON_DIRS, ...CODE_DIRS])
const KNOWN_FILES = new Set([WORKSPACE_MARKER, 'runbook.md'])
// Entries the rest of the plugin writes, or a human puts there on purpose.
const TOLERATED = new Set(['.git', '.gitignore', '.DS_Store', '.openfoam-runs', 'node_modules', 'downloads', 'README.md', 'docs'])



/**
 * Absolute workspace root plus its containment check: an explicit argument, else
 * caseRoots[0], else cwd. `openfoam_case_clone` already refuses a destination
 * outside every configured caseRoot; the workspace tools follow the same rule, so
 * `workspace_init(root: "/etc")` cannot create a skeleton on the system tree even
 * when the file sandbox would not be the thing saying no.
 */
export function resolveWorkspaceRoot(cfg, p, { defaultRoot = null } = {}) {
  const configured = Array.isArray(cfg.caseRoots) ? cfg.caseRoots.filter(Boolean).map((r) => resolve(String(r))) : []
  const session = typeof defaultRoot === 'string' && defaultRoot.startsWith('/') ? resolve(defaultRoot) : null
  const roots = [...new Set([...(session ? [session] : []), ...configured])]
  if (!roots.length) roots.push(resolve(process.cwd()))
  // A relative `root` is relative to where the session is; without a session
  // directory the configured root keeps its old meaning.
  const base = session || roots[0]
  const raw = p && String(p).trim() ? String(p).trim() : ''
  const root = raw && isAbsolute(raw) ? resolve(raw) : resolve(base, raw)
  const inside = roots.some((r) => {
    const rel = relative(r, root)
    return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
  })
  if (!inside) {
    return {
      ok: false,
      error: `workspace root ${root} is outside every configured caseRoot (${roots.join(', ')})`,
      hint: 'write inside a caseRoot, or add the tree to Settings → caseRoots',
      roots,
    }
  }
  return { ok: true, root, bases: roots }
}

/**
 * The tools that create a case or a repository, and the argument naming its target.
 * A workspace layout that lives only in the prompt is advice; this table lets the
 * pre-execute seam turn it into an invariant.
 */
const CREATING = {
  openfoam_clone_tutorial: 'dest',
  openfoam_case_clone: 'dst',
  openfoam_case_scaffold: 'casePath',
  openfoam_clone_solver: 'dest',
}

// Where a created tree may land: a runnable case or the code wing. A donor case is not
// created at all — it is copied into failures of refs/ by hand and cloned out of there.
const WINGS = new Set(['cases', 'src'])

/**
 * Judge one case-creating tool call against the workspace skeleton.
 *
 * `warn` never blocks: the caller attaches `reason` to the tool result, so the
 * model reads it at the moment it matters. `deny` refuses the call and redirects —
 * to the right wing when the skeleton exists, to `openfoam_workspace_init` when it
 * does not. A call outside every configured caseRoot is left alone: `case_clone`
 * already refuses it with its own message.
 */
export function evaluateWorkspaceCall({ toolName, args, cfg, mode = 'warn', cwd = null }) {
  const key = CREATING[toolName]
  if (!key) return { decision: 'allow' }
  const raw = args && args[key]
  if (!raw || typeof raw !== 'string' || !raw.trim()) return { decision: 'allow' }

  const configured = Array.isArray(cfg.caseRoots) ? cfg.caseRoots.filter(Boolean).map((r) => resolve(String(r))) : []
  // The skeleton lives where the session works. Judging a call against an older
  // configured root is how a creation in a fresh workspace was "allowed" into a
  // different project.
  const root = typeof cwd === 'string' && cwd.startsWith('/') ? resolve(cwd) : (configured.length ? configured[0] : resolve(process.cwd()))
  const target = isAbsolute(raw) ? resolve(raw) : resolve(root, raw)
  const rel = relative(root, target)
  if (rel.startsWith('..') || isAbsolute(rel)) return { decision: 'allow' }

  const first = rel ? rel.split(/[\\/]/)[0] : ''
  if (WINGS.has(first)) return { decision: 'allow' }

  const wing = toolName === 'openfoam_clone_solver' ? 'src' : 'cases'
  const noun = wing === 'src' ? 'repository' : 'case'
  const declared = existsSync(join(root, 'cases')) || existsSync(join(root, 'WORKSPACE.md'))
  const shown = rel || '.'
  const reason = declared
    ? `this workspace keeps ${wing === 'src' ? 'repositories' : 'cases'} in ${wing}/: "${shown}" is outside it — create ${wing}/${basename(target)} instead`
    : `no workspace skeleton yet: call openfoam_workspace_init first, then create the ${noun} in ${wing}/ (got "${shown}")`
  return { decision: mode === 'deny' ? 'deny' : 'warn', reason, redirect: declared ? toolName : 'openfoam_workspace_init' }
}

/** A directory is an OpenFOAM case when it carries system/controlDict. */
function isCaseDir(dir) {
  try {
    return statSync(dir).isDirectory() && existsSync(join(dir, 'system', 'controlDict'))
  } catch {
    return false
  }
}

function safeList(dir) {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

function isDir(p) {
  try {
    return statSync(p).isDirectory()
  } catch {
    return false
  }
}

/** Which wing the tree already uses, grounded in what is on disk (never guessed). */
export function detectWorkspaceMode(root) {
  const src = join(root, 'src')
  if (isDir(src)) {
    for (const name of safeList(src)) {
      const target = readMakeTarget(join(src, name, 'Make', 'files'))
      if (target) return target
    }
  }
  const atRoot = readMakeTarget(join(root, 'Make', 'files'))
  if (atRoot) return atRoot
  const cases = join(root, 'cases')
  if (isDir(cases)) {
    for (const name of safeList(cases)) {
      if (isCaseDir(join(cases, name))) return 'calculation'
    }
  }
  if (isCaseDir(root)) return 'calculation'
  return null
}

/** `EXE = …` is a solver, `LIB = …` a library; a `Make/files` with neither is unknown. */
function readMakeTarget(filesPath) {
  if (!existsSync(filesPath)) return null
  let text = ''
  try {
    text = readFileSync(filesPath, 'utf8')
  } catch {
    return null
  }
  if (/^\s*EXE\s*=/m.test(text)) return 'solver'
  if (/^\s*LIB\s*=/m.test(text)) return 'library'
  return null
}

function readMarkerMode(markerPath) {
  try {
    const m = readFileSync(markerPath, 'utf8').match(/^mode:\s*(\S+)/m)
    return m ? m[1] : null
  } catch {
    return null
  }
}

function writeAtomic(path, text) {
  const tmp = path + '.tmp'
  writeFileSync(tmp, text)
  renameSync(tmp, path)
}

function markerTemplate({ root, mode, now }) {
  return [
    `# Workspace — ${basename(root) || root}`,
    '',
    `mode: ${mode}`,
    `created: ${now.toISOString()}`,
    '',
    '## Layout',
    ...LAYOUT_ROWS.map(([p, purpose]) => `- \`${p}\` — ${purpose}`),
    '',
    '## Tasks',
    '',
  ].join('\n')
}

function setModeLine(text, mode) {
  if (/^mode:.*$/m.test(text)) return text.replace(/^mode:.*$/m, `mode: ${mode}`)
  return `mode: ${mode}\n` + text
}

/** Append one task line, skipping an exact repeat of the previous one. */
function appendTask(path, { mode, task, now }) {
  let text = readFileSync(path, 'utf8')
  const lines = text.split('\n')
  const last = [...lines].reverse().find((l) => l.startsWith('- '))
  const lastTask = last ? last.replace(/^- \S+ \[[^\]]*\]\s*/, '') : null
  if (lastTask === task) return false
  if (!/^## Tasks\s*$/m.test(text)) text += '\n## Tasks\n'
  if (!text.endsWith('\n')) text += '\n'
  writeAtomic(path, text + `- ${now.toISOString()} [${mode}] ${task}\n`)
  return true
}

/**
 * Materialise (or adopt) the fixed workspace skeleton. Idempotent and
 * non-destructive: existing files are never overwritten, and `refs/` is never
 * written at all.
 */
export function workspaceInit({ root, mode = null, task = null, now = new Date() }) {
  try {
    mkdirSync(root, { recursive: true })
  } catch (e) {
    return { ok: false, error: 'cannot create workspace root: ' + String(e.message || e), root }
  }

  const dirsCreated = []
  const dirsPresent = []
  const wanted = [...COMMON_DIRS, ...(mode === 'solver' || mode === 'library' ? CODE_DIRS : [])]
  for (const name of wanted) {
    const p = join(root, name)
    if (existsSync(p)) {
      dirsPresent.push(name + '/')
      continue
    }
    try {
      mkdirSync(p, { recursive: true })
      dirsCreated.push(name + '/')
    } catch (e) {
      return { ok: false, error: `cannot create ${name}/: ` + String(e.message || e), root, dirsCreated }
    }
  }

  const filesCreated = []

  const figures = join(root, 'postprocessing', 'figures.md')
  if (!existsSync(figures)) {
    writeAtomic(figures, FIGURES_HEADER)
    filesCreated.push('postprocessing/figures.md')
  }

  const runbook = join(root, 'runbook.md')
  if (!existsSync(runbook)) {
    writeAtomic(runbook, RUNBOOK_HEADER)
    filesCreated.push('runbook.md')
  }

  const journal = journalFile(root)
  if (!existsSync(journal)) {
    writeAtomic(journal, JOURNAL_HEADER)
    filesCreated.push('cases/JOURNAL.md')
  }

  const markerPath = join(root, WORKSPACE_MARKER)
  const previousMode = existsSync(markerPath) ? readMarkerMode(markerPath) : null
  const effectiveMode = mode || previousMode || 'unset'
  let markerCreated = false
  if (!existsSync(markerPath)) {
    writeAtomic(markerPath, markerTemplate({ root, mode: effectiveMode, now }))
    markerCreated = true
    filesCreated.push(WORKSPACE_MARKER)
  } else if (mode && previousMode !== mode) {
    writeAtomic(markerPath, setModeLine(readFileSync(markerPath, 'utf8'), mode))
  }
  if (task) appendTask(markerPath, { mode: effectiveMode, task: String(task), now })

  return {
    ok: true,
    root,
    marker: WORKSPACE_MARKER,
    mode: effectiveMode,
    detectedMode: detectWorkspaceMode(root),
    markerCreated,
    dirsCreated,
    dirsPresent,
    filesCreated,
    layout: LAYOUT_ROWS.map(([name, purpose]) => ({ name, purpose, present: existsSync(join(root, name.replace(/\/$/, ''))) })),
    hint:
      'every runnable case goes to cases/ (case_clone the validated case, then one dict_set override), and the case a sweep starts from is marked role: mother in the journal; ' +
      'only wmake targets go to src/; run openfoam_workspace_audit before reporting',
  }
}

/**
 * Read the workspace the way the skeleton defines it and report every drift a
 * later session would have to guess about: a case outside cases/, an unknown
 * top-level folder, a missing marker, a code mode without src/.
 */
export function workspaceAudit({ root }) {
  if (!existsSync(root) || !isDir(root)) {
    return { ok: false, error: 'workspace root does not exist: ' + root, root }
  }
  const findings = []
  const add = (rule, severity, path, message, fix) => findings.push({ rule, severity, path, message, fix })

  const markerPath = join(root, WORKSPACE_MARKER)
  const markerPresent = existsSync(markerPath)
  const mode = markerPresent ? readMarkerMode(markerPath) : null
  const detectedMode = detectWorkspaceMode(root)

  if (!markerPresent) {
    add('no-marker', 'warn', WORKSPACE_MARKER, 'the layout is not recorded, so a fresh session will invent one', 'run openfoam_workspace_init')
  }
  if (!existsSync(join(root, 'cases'))) {
    add('no-cases', 'warn', 'cases/', 'no cases/ directory: every calculation and variant must live in cases/', 'run openfoam_workspace_init')
  }
  if ((mode === 'solver' || mode === 'library') && !existsSync(join(root, 'src'))) {
    add('no-src', 'warn', 'src/', `mode is ${mode} but src/ is missing: wmake targets have no home`, 'run openfoam_workspace_init with the same mode')
  }
  if (isCaseDir(root)) {
    add(
      'case-at-root',
      'warn',
      '.',
      'the workspace root is itself an OpenFOAM case; variants and shared tooling cannot live beside it',
      'create cases/<name>/ and move the case there',
    )
  }

  // A directory inside cases/ that holds cases is reported once, by
  // `cases-nested-series`, not twice: `cases-entry-not-a-case` is for a stray
  // directory, not for a bundle that has its own finding with a migration path.
  let skippedSeries = null
  try {
    if (existsSync(join(root, 'cases'))) skippedSeries = new Set(journalState(root).series || [])
  } catch { skippedSeries = null }

  for (const name of safeList(root)) {
    const p = join(root, name)
    if (name === 'mother-case') {
      add('legacy-mother-case', 'info', 'mother-case/', 'mother-case/ is a legacy directory: this layout keeps no seed tree, because a reference setup is a real case and a donor is read-only material', 'move a runnable reference to cases/ and mark it role: mother with openfoam_case_record; move a donor that must stay byte-identical to refs/<study>/seed/; then remove the directory')
      continue
    }
    if (KNOWN_DIRS.has(name) || KNOWN_FILES.has(name) || TOLERATED.has(name)) {
      if (name === 'cases') auditCases(p, add, { skip: skippedSeries })
      continue
    }
    if (isDir(p) && isCaseDir(p)) {
      add('case-outside-cases', 'warn', name + '/', 'an OpenFOAM case lives outside cases/', 'move it to cases/' + name + '/ (openfoam_case_clone copies it)')
    } else {
      add('unknown-top-level', 'info', name, 'not part of the workspace skeleton', 'move it into cases/, src/, scripts/ or refs/ — or document it in WORKSPACE.md')
    }
  }

  const casesDir = join(root, 'cases')
  if (existsSync(casesDir)) {
    const journal = journalState(root)
    if (!journal.file) {
      add('no-journal', 'warn', 'cases/JOURNAL.md', 'no case journal: nothing records what each variant is or how it differs', 'run openfoam_workspace_init — the next clone or dict_set creates it too')
    }
    // A case on disk with no section is the drift the user sees first, and it used
    // to be `info`, which does not move the verdict: ten cases against one section
    // was reported as `ok`.
    // `cases/` is one level: a bundle of runs belongs in refs/ verbatim, and the
    // grouping belongs in the journal (`series:`), not in a second directory.
    for (const study of journal.unrecordedSeries || []) {
      const runs = journal.present.filter((n) => n.startsWith(study + '/'))
      add('cases-nested-series', 'warn', `cases/${study}/`, `a directory of ${runs.length} case${runs.length === 1 ? '' : 's'} sits inside cases/: the layout is one level, so nothing says whether cases/${study}/ is a case or a bundle`, `flatten the runs to cases/<name> (e.g. cases/${study}_${(runs[0] || 'run').split('/').pop()}) and record the study as series="${study}" in each block (openfoam_case_record series=…); a bundle that must stay verbatim belongs in refs/${study}/`)
    }
    for (const s of journal.sections) {
      if (String(s.role || '').toLowerCase() !== 'mother') continue
      if (!s.entriesAfterRole) continue
      add('case-role-mother-modified', 'info', `cases/JOURNAL.md · ${s.name}`, `the reference setup carries ${s.entriesAfterRole} recorded change${s.entriesAfterRole === 1 ? '' : 's'} after it was marked role: mother`, 'a sweep must start from the setup that was validated: clone it before changing it, or drop the role if it is no longer the reference')
    }
    for (const name of journal.unrecorded) {
      if (!isCaseDir(join(casesDir, name))) continue
      add('case-not-journaled', 'warn', `cases/${name}/`, 'the case has no section in cases/JOURNAL.md, so nothing says what it is or where it came from', `openfoam_case_record(case_path="cases/${name}", purpose="…", origin="…") — the creation tools write it themselves, a manual copy does not`)
    }
    for (const name of journal.stale) {
      add('case-journal-stale', 'warn', `cases/JOURNAL.md · ${name}`, 'the journal has a section for a case that is not in cases/ any more', 'delete that section, or restore the directory if it was removed by accident')
    }
    for (const name of journal.missingPurpose) {
      add('case-journal-no-purpose', 'warn', `cases/${name}/`, 'the section has no purpose line: the variant exists but nothing says what it answers', `openfoam_case_record(case_path="cases/${name}", purpose="<one sentence>")`)
    }
  }

  const ppDir = join(root, 'postprocessing')
  if (existsSync(ppDir)) {
    const figures = figureState(root)
    if (!figures.file) {
      add('no-figures-journal', 'info', 'postprocessing/figures.md', 'no figures journal: the pictures in this directory have no provenance', 'run openfoam_workspace_init, then openfoam_figure_record for what is already there')
    }
    for (const f of figures.unrecordedFiles) {
      add('postprocessing-file-undescribed', 'warn', f, 'this file has no entry in postprocessing/figures.md: nothing says what produced it, from which case, or what it shows', `openfoam_figure_record(name="…", files=["${f}"], case_path=…, times=…, field=…, shows="…") — an entry owns any kind of file: a PNG, a PDF, a plotting script, the CSV it read`)
    }
    for (const f of figures.missingFiles) {
      add('postprocessing-file-missing', 'warn', f, 'an entry lists a file that is not in postprocessing/ (deleted, or written elsewhere)', 'fix the path in the entry, or remove the entry')
    }
  }

  const summary = { error: 0, warn: 0, info: 0 }
  for (const f of findings) summary[f.severity] += 1
  return {
    ok: true,
    root,
    marker: markerPresent ? WORKSPACE_MARKER : null,
    mode,
    detectedMode,
    findings,
    summary,
    verdict: summary.error ? 'fail' : summary.warn ? 'warn' : 'ok',
    hint: findings.length ? 'each finding carries a fix; report the verdict, do not silently move files' : 'the workspace matches the recorded layout',
  }
}

function auditCases(casesDir, add, { skip = null } = {}) {
  for (const name of safeList(casesDir)) {
    const p = join(casesDir, name)
    if (!isDir(p)) continue
    if (skip && skip.has(name)) continue
    if (!isCaseDir(p)) {
      add('cases-entry-not-a-case', 'info', 'cases/' + name + '/', 'a directory in cases/ is not an OpenFOAM case (no system/controlDict)', 'remove it, or keep non-case material under scripts/ or refs/')
    }
  }
}
