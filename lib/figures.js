// `postprocessing/figures.md` is the provenance of the pictures that are KEPT.
// `openfoam_render` draws into a temp directory, so a row is written only when the
// caller saves the PNG into the workspace (`out_path`) — otherwise the row would
// point at a file that disappears. Leaf module: node builtins only.
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'

const SECTION = '## Renders'

export const FIGURES_HEADER = `# Figures

One entry per file in this directory: which case, which time, which field, what the
picture shows and what it does NOT show. A figure without a note is a claim without
a provenance — write the note when you write the picture.

| file | case | time | field | shows | caveat |
|---|---|---|---|---|---|

${SECTION}

The plugin appends one line per saved render below (newest last): file, case, time,
field, view and the note you passed. The table above is your summary.
`

function figuresFile(root) {
  const f = join(root, 'postprocessing', 'figures.md')
  return existsSync(f) ? f : null
}

/**
 * One line per saved render. `at` is the save time, so two renders of one case at
 * one time are two rows — they are two files.
 */
function formatLine(root, info) {
  const file = relative(root, String(info.outPath || '')) || '?'
  const caseRel = relative(root, String(info.casePath || '')) || '.'
  const t = info.time == null ? 't=?' : `t=${info.time}`
  const view = info.view ? `view ${info.view}` : 'view ?'
  const note = String(info.note || '').replace(/\s+/g, ' ').trim() || '— (no note)'
  return `- ${new Date(Number(info.at) || Date.now()).toISOString()} · ${file} · ${caseRel} · ${t} · field ${info.field || '?'} · ${view} · ${note}`
}

/** Append one line under `## Renders`; a workspace without figures.md records nothing. */
export function appendFigureLine(root, info) {
  if (!root) return null
  const file = figuresFile(root)
  if (!file) return null
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return null
  }
  const line = formatLine(root, info)
  let next = text
  if (!next.includes(SECTION)) next = next.replace(/\s*$/, '\n') + `\n${SECTION}\n`
  next = next.replace(/\s*$/, '\n') + line + '\n'
  const tmp = file + '.tmp'
  writeFileSync(tmp, next)
  renameSync(tmp, file)
  return { file, line, appended: true }
}
