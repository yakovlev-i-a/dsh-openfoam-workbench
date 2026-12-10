// The runbook is the human half of the run record: `<case>/.openfoam-runs/` holds
// the machine state (id, pid, log, verdict), while `runbook.md` in the workspace
// root is the history that survives the case directory. The append is done here,
// in a leaf module, because `runtime.js` must not import the upper layers.
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'

/** States a run never leaves: the ones worth a line in the history. */
export const TERMINAL_RUN_STATES = new Set(['success', 'interrupted', 'stopped', 'failed'])

const SECTION = '## Runs'

export const RUNBOOK_HEADER = `# Runbook

Every run and its outcome: what was launched, where, with which parameters, and how
it ended. The machine-readable registry is \`<case>/.openfoam-runs/\`; this file is
the human plan and history that survives the case directory.

| case | variant (one override) | solver | mesh/np | start | wall | end | result | notes |
|---|---|---|---|---|---|---|---|---|

${SECTION}

The plugin appends one line per finished run below (newest last); the lines above
are the plan you write by hand.
`

/**
 * One deterministic line per run: `startedAt` rather than "now", so the same run
 * formats identically on every snapshot and the append can be idempotent.
 */
function formatLine(root, snap) {
  const rel = relative(root, String(snap.casePath || '')) || '.'
  const started = new Date(Number(snap.startedAt) || Date.now()).toISOString()
  const t = snap.lastTime == null ? 't=?' : `t=${snap.lastTime}`
  const wall = Number.isFinite(Number(snap.durationMs)) ? `${Math.max(0, Math.round(Number(snap.durationMs) / 1000))} s` : '?'
  const command = String(snap.command || '?').replace(/\s+/g, ' ').slice(0, 120)
  return `- ${started} · ${rel} · ${snap.status} · ${t} · ${wall} · run ${snap.runId} · ${command}`
}

/** Append one line, creating the `## Runs` section when an older runbook lacks it. */
export function appendRunbookLine(root, snap) {
  if (!root) return null
  const file = join(root, 'runbook.md')
  let text
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return null
  }
  const line = formatLine(root, snap)
  if (text.includes(line)) return { file, line, appended: false }
  let next = text
  if (!next.includes(SECTION)) next = next.replace(/\s*$/, '\n') + `\n${SECTION}\n`
  next = next.replace(/\s*$/, '\n') + line + '\n'
  const tmp = file + '.tmp'
  writeFileSync(tmp, next)
  renameSync(tmp, file)
  return { file, line, appended: true }
}
