// DSH Settings schema for this plugin.
//
// DSH projects a plugin's Config into the Settings page only when the module
// exports a *native* schemastery schema (Symbol.for('schemastery') === true).
// The library ships inside the DSH installation and is a dependency of the Host
// itself, so it is resolved from there at runtime instead of being vendored —
// the plugin keeps zero npm dependencies and degrades gracefully (no Settings
// form, config still honoured) when the library cannot be found.
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'

const require = createRequire(import.meta.url)

/** Locate @deepseek-ai/schemastery: local install first, then the Host install. */
function resolveSchemastery() {
  try {
    return require.resolve('@deepseek-ai/schemastery')
  } catch {}
  const execDir = dirname(process.execPath)
  const bases = [
    dirname(String(process.argv[1] || '')),
    process.cwd(),
    join(execDir, '..', 'lib', 'node_modules', '@deepseek-ai', 'dsh', 'node_modules'),
    join(execDir, '..', 'lib', 'node_modules'),
  ]
  for (const base of bases) {
    if (!base) continue
    let dir = resolve(base)
    for (let depth = 0; depth < 8; depth += 1) {
      const pkgDir = join(dir, 'node_modules', '@deepseek-ai', 'schemastery')
      if (existsSync(join(pkgDir, 'package.json'))) return pkgDir
      const parent = dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  }
  return null
}

function loadSchemastery() {
  const found = resolveSchemastery()
  if (!found) return null
  try {
    const mod = require(found)
    return mod && typeof mod.object === 'function' ? mod : mod?.default ?? null
  } catch {
    return null
  }
}

/**
 * The plugin Config shown in Settings. Every key mirrors runtime DEFAULTS so an
 * existing profile patch validates unchanged; descriptions are the field labels.
 */
export function buildConfigSchema() {
  const z = loadSchemastery()
  if (!z) return undefined
  // DSH renders a form only for fields marked volatile: an ordinary field is
  // shown nowhere in Settings (it stays profile-patch only), while a volatile
  // one is editable live — the Loader commits the new value into the running
  // reference and the plugin reads it through cfg.<key> at call time (see
  // `unwrapVolatile` in lib/index.js). `adoptRuns` and `corePath` stay ordinary
  // because they are read once at mount, not per call.
  const live = (schema) => schema.volatile()
  const dict = (description) => live(z.dict(z.string()).default({}).description(description))
  const list = (description) => live(z.array(z.string()).default([]).description(description))
  const num = (description, fallback, min, max) => {
    let field = z.number().min(min).default(fallback)
    if (max !== undefined) field = field.max(max)
    return live(field.description(description))
  }
  const flag = (description) => live(z.boolean().default(false).description(description))
  return z.object({
    foamRoot: live(z.string().default('').description('Legacy single OpenFOAM root (prefer foamRoots).')),
    openfoamBash: live(z.string().default('').description('Legacy single bashrc path (prefer foamRoots).')),
    foamRoots: dict('OpenFOAM installations: { org: /opt/openfoam14, com: /usr/lib/openfoam/openfoam2606 }. Empty = discover automatically.'),
    foamBashs: dict('bashrc override per distribution key; normally derived from foamRoots.'),
    defaultDistribution: live(z.string().default('').description('Which distribution a tool uses when called without distribution=. Empty = org when present.')),
    paraviewExe: live(z.string().default('').description('ParaView executable for -help checks. Empty = discover.')),
    paraviewPython: live(z.string().default('').description('pvpython for off-screen renders. Empty = discover in /opt and PATH.')),
    pythonPath: live(z.string().default('').description('Python 3 interpreter for the PDF-text fallback. Empty = discover.')),
    allowedReadRoots: list('Extra directories the read-only source tools may look in besides the session workspace (absolute paths). A relative casePath always resolves against the session workspace.'),
    remoteHosts: list('SSH hosts allowed for the remote tools: exact host or user@host (or site name) from openfoam_run_attach. Empty = no remote SSH calls.'),
    remoteControl: live(z.string().default('ask').description('Remote mutations over SSH (sync, launch, stop): off | ask (default: DSH approval per operation, fail-closed without the approval service) | allow. The host must also be in remoteHosts.')),
    extraCommands: list('Extra whitelisted OpenFOAM commands for openfoam_run.'),
    capacityGate: live(z.string().default('ask').description('Before a solver run that asks for more ranks than the host has free (host CPUs minus the ranks this plugin already runs), ask instead of starting: ask | warn (start and attach capacityNote) | off.')),
    envAllow: list('Extra environment names a run may pass: exact NAME, a prefix AMR_ (or AMR_*), or /regex/flags. Built-in prefixes FOAM_, OPENFOAM_, WM_, OMP_, MPI_, HYDRA_, PMI, PMIX_, SLURM_, UCX_, MV2_, OFW_ are always accepted; LD_PRELOAD, PATH, BASH_ENV and other loader/shell hooks stay refused.'),
    corePath: z.string().default('').description('Alternative CORE.md. Empty = the bundled one. Read once at mount.'),
    logTailBytes: num('How much of a solver log the verifiers read (bytes). 0 = whole file.', 4 * 1024 * 1024, 0),
    escalationAuthority: live(z.string().default('auto').description('Who issues an escalation token when a direct write is unavoidable: auto = the plugin issues it from the verified evidence (recorded in openfoam_usage_report), ask = the DSH approval answerer decides')),
    enforceToolRouting: live(z.string().default('warn').description('Watch tools/pre-execute for direct edits of case dictionaries: off = ignore, warn = allow and record the bypass, deny = refuse and point at the plugin tool, strict = refuse unless a live openfoam_escalate token covers the target')),
    enforceWorkspaceLayout: live(z.string().default('warn').description('Watch tools/pre-execute for a case or repository created outside the workspace skeleton: off = ignore, warn = allow and attach a workspaceWarning to the result, deny = refuse and point at cases/ (or at openfoam_workspace_init when the skeleton is missing)')),
    writeMode: live(z.string().default('impact').description('How dictionary writes are applied: impact (output keys apply, physics keys preview), apply (always write) or preview (never write without apply:true).')),
    runsDir: live(z.string().default('').description('Where run records and logs go. Empty = <case>/.openfoam-runs (next to the case).')),
    jobStopOnCancel: live(z.boolean().default(false).description("What cancelling a run's harness job does: false = stop watching and leave the solver running (a closed session must not kill a production run), true = stop the solver too")),
    closeStalledAfterMinutes: num('How long an async run may write nothing to its log before its harness job is closed as failed. A stalled run is not finished: the process still lives, the registry keeps its pid, and without this the job would stay open forever and wake nobody. 0 keeps it open until the process ends.', 30, 0, 600),
    adoptRuns: z.boolean().default(true).description('Re-register the runs that outlived a host restart, so their end still wakes an idle agent. false = a restarted host ignores runs started by the previous process. Read once at mount.'),
    scaleAskAbove: num('Geometry-scale gate in metres: ask the human when the bounding box is larger. 0 = off.', 0.1, 0),
    language: live(z.string().default('').description('Reply language: empty = OS locale, or a code/name such as ru, en, Russian.')),
  })
}

export const Config = buildConfigSchema()
