// `postprocessing/figures.md` is the provenance of what is KEPT in postprocessing/ —
// pictures, but also the CSV a plot script read and the log it wrote: an entry owns
// files of any type, and every file there must belong to one.
//
// `openfoam_render` draws into a temp directory, so a record is written only when
// the caller saves the output into the workspace (`out_path`). But a picture is not
// always one file produced by one tool: a matplotlib script writes a PNG and a PDF,
// a refinement study writes a numbered sequence. The entry is therefore an OBJECT
// with a name, a list of files, and the case/time/field it came from — and the audit
// compares that list with what the directory actually holds, because two PNGs and an
// empty table is exactly what "nothing is recorded" looks like.
// Leaf module: node builtins only.
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { basename, join, relative } from 'node:path'

export const FIGURES_HEADER = `# Figures

Every picture, plot, data file or sequence kept in this directory is one **entry**, named after
the object it shows and listing the files that belong to it. The entry says which
case, which time (or times), which field, which script produced it, what it shows —
and what it does NOT show, because a figure without a caveat is a claim without a
provenance.

## Reading this file

- an entry is \\\`### <name>\\\`; one entry may own several files (a script, its PDF and
  its PNG; or frames 0001…0010 of one sequence);
- \\\`- files:\\\` lists them relative to the workspace, in backticks;
- \\\`- case:\\\`, \\\`- times:\\\`, \\\`- field:\\\`, \\\`- script:\\\`, \\\`- shows:\\\`, \\\`- caveat:\\\`;
- a file in this directory that no entry mentions is drift:
  \\\`openfoam_workspace_audit\\\` reports it, and \\\`openfoam_figure_record\\\` is how it
  stops being drift.

## Entries
`

const escapeRe = (v) => String(v).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** The figures file of a workspace, whether or not it exists yet. */
function figuresFile(root) {
  return join(root, 'postprocessing', 'figures.md')
}

function readEntries(file) {
  let text = ''
  try { text = readFileSync(file, 'utf8') } catch { return null }
  const entries = []
  for (const part of text.split(/^###\s+/m).slice(1)) {
    const nl = part.indexOf('\n')
    const name = (nl < 0 ? part : part.slice(0, nl)).trim().replace(/^`|`$/g, '')
    const body = nl < 0 ? '' : part.slice(nl + 1)
    const field = (key) => {
      const m = new RegExp('^-\\s+' + key + ':\\s*(.*)$', 'im').exec(body)
      return m ? m[1].trim() : null
    }
    const filesRaw = field('files') || ''
    const files = [...filesRaw.matchAll(/`([^`]+)`/g)].map((m) => m[1].trim()).filter(Boolean)
    entries.push({
      name,
      files,
      case: field('case'),
      times: field('times') || field('time'),
      field: field('field'),
      script: field('script') ? field('script').replace(/`/g, '').trim() : null,
      shows: field('shows'),
      caveat: field('caveat'),
      recorded: field('recorded'),
    })
  }
  return entries
}

/**
 * Write (or replace) one entry.
 *
 * `files` is what makes the entry checkable: the audit compares it with the
 * directory, so an entry without files is a label, not provenance.
 */
export function recordFigure(root, info = {}) {
  if (!root) return null
  const dir = join(root, 'postprocessing')
  const file = figuresFile(root)
  mkdirSync(dir, { recursive: true })
  let text
  try { text = readFileSync(file, 'utf8') } catch { text = FIGURES_HEADER }
  if (!text.endsWith('\n')) text += '\n'

  const files = (Array.isArray(info.files) ? info.files : info.files ? [info.files] : [])
    .map((f) => String(f).replace(/\s+/g, ' ').trim())
    .filter(Boolean)
  const name = String(info.name || (files[0] ? basename(files[0]) : 'figure')).trim()
  const lines = [`### ${name}`, '']
  const say = (key, value) => { if (value) lines.push(`- ${key}: ${value}`) }
  say('files', files.length ? files.map((f) => '`' + f + '`').join(', ') : null)
  say('case', info.casePath || info.case)
  say('times', info.times || (info.time != null ? String(info.time) : null))
  say('field', info.field)
  say('script', info.script ? '`' + info.script + '`' : null)
  say('shows', info.shows || info.note)
  say('caveat', info.caveat)
  say('recorded', new Date(Number(info.at) || Date.now()).toISOString())
  const block = lines.join('\n') + '\n'

  const marker = new RegExp('^###\\s+' + escapeRe(name) + '\\s*$', 'm')
  let next
  if (marker.test(text)) {
    const start = marker.exec(text).index
    const after = text.slice(start + marker.exec(text)[0].length)
    const nextEntry = after.search(/^###\s/m)
    const end = nextEntry < 0 ? text.length : start + marker.exec(text)[0].length + nextEntry
    next = text.slice(0, start) + block + '\n' + text.slice(end)
  } else {
    next = text.replace(/\s*$/, '\n') + '\n' + block
  }
  const tmp = file + '.tmp'
  writeFileSync(tmp, next)
  renameSync(tmp, file)
  return { file, name, files, created: !marker.test(text) }
}

/** Files under postprocessing/, relative to the workspace (figures.md excluded). */
function presentFiles(root) {
  const out = []
  const walk = (dir, depth) => {
    if (depth > 4) return
    let entries = []
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      const p = join(dir, e.name)
      if (e.isDirectory()) walk(p, depth + 1)
      else if (e.isFile() && e.name !== 'figures.md' && !e.name.endsWith('.tmp')) out.push(p)
    }
  }
  walk(join(root, 'postprocessing'), 0)
  return out.map((p) => relative(root, p))
}

/**
 * What is recorded versus what is on disk.
 *
 * The old file had a summary table nobody filled and an append-only log that only
 * `openfoam_render` wrote to, so a directory of plotted results could sit beside an
 * empty journal and nothing said a word.
 */
export function figureState(root) {
  const file = figuresFile(root)
  const records = readEntries(file) || []
  const present = presentFiles(root)
  const mentioned = new Set()
  for (const r of records) for (const f of r.files) mentioned.add(f.replace(/^\.\//, ''))
  const unrecordedFiles = present.filter((f) => !mentioned.has(f))
  const missingFiles = [...mentioned].filter((f) => !present.includes(f))
  return {
    file: existsSync(file) ? file : null,
    records,
    present,
    unrecordedFiles,
    missingFiles,
  }
}
