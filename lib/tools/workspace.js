// The workspace skeleton: one fixed layout, materialised once and then read by
// every later session, so an agent stops inventing a directory tree per task.
// See docs/workspace-layout.md for the frame these two tools enforce.
import { textOut } from '../runtime.js'
import { WORKSPACE_MODES, appendResearchNote, resolveWorkspaceRoot, workspaceAudit, workspaceInit } from '../workspacelib.js'
import { appendRunEntry, recordCaseBlock } from '../journal.js'
import { recordFigure, figureState } from '../figures.js'
import { existsSync } from 'node:fs'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { findWorkspaceRoot } from '../workspacepaths.js'
import { resolveCase } from '../runtime.js'

export default function workspaceTools({ cfg, getCwd }) {
  return [
  // --- tool: materialise or adopt the fixed workspace skeleton ---
  {
    name: 'openfoam_workspace_init',
    description:
      'Materialise the fixed workspace skeleton in the workspace root (JOURNAL.md, refs/, cases/, ' +
      'scripts/, postprocessing/ with figures.md, dist/ for packages) and record the task mode there. ' +
      'Idempotent and non-destructive: existing files are kept, refs/ is never written, and a second call ' +
      'reports what already exists. Call it first on a fresh or ambiguous workspace, before the first case ' +
      'or solver repository is created.',
    parameters: {
      type: 'object',
      properties: {
        mode: {
          type: 'string',
          enum: WORKSPACE_MODES,
          description:
            'What the first message asks for: calculation (a runnable case), solver or library (a wmake ' +
            'repository under src/), case-local-model (customModels/ inside a case). The layout is the same; ' +
            'the mode records the wing and adds src/ for the two code modes.',
        },
        root: {
          type: 'string',
          description: 'Workspace root. Relative resolves against the session working directory; the default is the session working directory itself (falling back to the process cwd only when DSH reports no directory), and it must stay inside it.',
        },
      },
      required: [],
    },
    output: { schema: { type: 'object' }, render: (_a, v) => textOut(v) },
    timeoutMs: 30000,
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      const mode = args.mode == null || args.mode === '' ? null : String(args.mode)
      if (mode !== null && !WORKSPACE_MODES.includes(mode)) {
        return {
          ok: false,
          error: `unknown mode "${mode}"`,
          available: WORKSPACE_MODES,
          hint: 'classify the first message: calculation | solver | library | case-local-model; omit mode when the workspace already records one',
        }
      }
      const sessionDir = getCwd ? await getCwd(exec) : null
      const resolved = resolveWorkspaceRoot(cfg, args.root, { defaultRoot: sessionDir })
      if (!resolved.ok) return resolved
      const out = workspaceInit({ root: resolved.root, mode })
      // Say WHERE the root came from. A session that reported no directory of its
      // own silently falls back to the process cwd — the difference is one line
      // here and hours of work built in the wrong project otherwise.
      return {
        ...out,
        resolvedFrom: args.root ? 'argument' : sessionDir ? 'sessionCwd' : 'cwd',
        ...(args.root || sessionDir ? {} : { resolvedNote: 'this session reported no working directory, so the skeleton went to the process cwd — pass root= explicitly if that is the wrong tree' }),
      }
    },
  },

  // --- tool: record a run the plugin did not start (cluster, a colleague) ---
  // --- tool: append a research note to the workspace journal ---
  {
    name: 'openfoam_note',
    description:
      'Append a human-language research note to the workspace journal `JOURNAL.md` (section "## Research log"): ' +
      'a decision, a failed hypothesis, a verified port or a new test — what was asked, tried, learned, next. ' +
      'The journal records the reasoning; `cases/CASES.md` records the mechanical history (identity, edits, runs). ' +
      'After an action that settles a question, check whether the journal lacks this entry. If DSH reported no ' +
      'working directory, pass `root` (the workspace directory) or `case_path` (a case inside it).',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'The entry in human language: what was asked or tried, what the result was, what follows.' },
        topic: { type: 'string', description: 'Short heading for the entry (e.g. "loosely coupled CHT driver").' },
        case_path: { type: 'string', description: 'Case the note belongs to; stored as `case: cases/<name>` in the entry heading.' },
        series: { type: 'string', description: 'Study these variants belong to, matching the `series:` line in cases/CASES.md.' },
        root: { type: 'string', description: 'Workspace directory, when DSH reports no working directory (the dir holding JOURNAL.md / cases/).' },
      },
      required: ['text'],
    },
    output: { schema: { type: 'object' }, render: (_a, v) => textOut(v) },
    timeoutMs: 30000,
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      const cwd = getCwd && exec ? await getCwd(exec) : null
      let root = null
      let dir = null
      if (args.root) {
        const explicit = resolve(String(args.root))
        root = findWorkspaceRoot(explicit) || (existsSync(explicit) ? explicit : null)
        if (!root) {
          return { ok: false, error: 'workspace not found at: ' + explicit, hint: 'pass the workspace root (the dir with JOURNAL.md / cases/), or run openfoam_workspace_init(root=...) there first' }
        }
      } else if (args.case_path) {
        dir = resolveCase(cfg, args.case_path)
        if (!dir || !existsSync(dir)) {
          return { ok: false, error: 'case not found: ' + dir, hint: 'pass a case under cases/, or omit case_path' }
        }
        root = findWorkspaceRoot(dir)
        if (!root) {
          return { ok: false, error: 'case is not inside a workspace: ' + dir, hint: 'run openfoam_workspace_init in the workspace root first' }
        }
      }
      if (!root) {
        const resolved = resolveWorkspaceRoot(cfg, null, { defaultRoot: cwd })
        if (!resolved.ok) return resolved
        if (resolved.sessionKnown === false) {
          return {
            ok: false,
            error: 'DSH reported no working directory, so the workspace cannot be located (fell back to the host cwd ' + resolved.root + ')',
            hint: 'pass root=<workspace dir> or case_path=<a case inside it>, or run openfoam_workspace_init(root=...) first',
          }
        }
        root = resolved.root
      }
      const relCase = dir && root ? relative(root, resolve(dir)).split(sep).join('/') : null
      const rec = appendResearchNote(root, { text: args.text, topic: args.topic, casePath: relCase, series: args.series })
      return rec.ok ? { ...rec, root } : rec
    },
  },
  {
    name: 'openfoam_run_record',
    description: 'Record one finished run in the owning case\'s journal section, next to the runs the plugin recorded itself. This is for a run the plugin did not start — a cluster run, a run on another machine, a colleague\'s run — which otherwise appears in no history at all. One line per run, deduplicated by a hash of command + site + status, so repeating the same call does not stack copies. Pass site for a cluster run (e.g. "slurm 14 nodes") so the record stays traceable; leave command as a note if the exact invocation is gone.',
    parameters: {
      type: 'object',
      properties: {
        case_path: { type: 'string', description: 'The case the run belongs to (a variant under <workspace>/cases/).' },
        status: { type: 'string', enum: ['success', 'failed', 'interrupted', 'stopped'], description: 'How it ended. These are the same four terminal states the plugin records for its own runs.' },
        command: { type: 'string', description: 'What was launched (or a note if the exact invocation is lost): "mpirun -np 16 foamMultiRun -parallel" or "валидационный прогон по очереди №3".' },
        site: { type: 'string', description: 'Where it ran, for a run off this machine: "slurm 14 nodes", "colleague laptop". Omit for a local run.' },
        time: { type: 'string', description: 'Last physical time the run reached, e.g. "0.5"; the line reads t=? when omitted.' },
        wall_s: { type: 'number', description: 'Wall clock in seconds; the line shows it as e.g. "7200 s".' },
      },
      required: ['case_path', 'status'],
    },
    output: { schema: { type: 'object' }, render: (_a, v) => textOut(v) },
    timeoutMs: 30000,
    isConcurrencySafe: () => false,
    execute: async (args) => {
      const dir = resolveCase(cfg, args.case_path || args.casePath)
      if (!dir || !existsSync(dir)) return { ok: false, error: 'case not found: ' + dir }
      const rec = appendRunEntry(dir, {
        status: String(args.status),
        command: args.command == null ? null : String(args.command),
        site: args.site == null ? null : String(args.site),
        lastTime: args.time == null ? null : String(args.time),
        durationMs: args.wall_s == null ? null : Math.round(Number(args.wall_s) * 1000),
      })
      if (!rec) return { ok: false, error: 'this case is not a variant under <workspace>/cases/: there is no journal to write', hint: 'openfoam_workspace_init creates the workspace skeleton; a case outside cases/ is reported by openfoam_workspace_audit' }
      if (rec.ok === false) return { ok: false, error: `cannot write ${rec.file}: ${rec.error}`, journal: rec.file, code: rec.code || null }
      return {
        ok: true,
        case: dir,
        journal: rec.file,
        section: rec.section,
        appended: rec.appended === 1,
        ...(rec.duplicate ? { duplicate: true, note: 'the journal already has this run line; nothing was appended' } : {}),
      }
    },
  },

  // --- tool: give an existing case its identity in cases/CASES.md ---
  {
    name: 'openfoam_case_record',
    description:
      'Write (or correct) the identity block of one case in cases/CASES.md: origin (how the tree came to exist and what from), purpose (the one sentence the variant answers) and an optional note. Use it for a case that was NOT created by this plugin — a manual copy, a tutorial clone done in the shell, a tree that arrived from a colleague — because those have no section at all and openfoam_workspace_audit reports them as drift. The creation tools write their own block; this is the way to fix or complete one afterwards.',
    parameters: {
      type: 'object',
      properties: {
        case_path: { type: 'string', description: 'The case directory (a variant under <workspace>/cases/).' },
        purpose: { type: 'string', description: 'One sentence: the question this variant answers. "no purpose recorded" is accepted and keeps the audit asking.' },
        origin: { type: 'string', description: 'Lineage: "manual copy of cases/tut_wedge", "tutorial clone of tutorials/fluid/wedge", "scaffold (incompressible, PIMPLE)".' },
        series: { type: 'string', description: 'The study these variants belong to (a paper, a sweep), e.g. "zhang2014". cases/ stays flat: the series groups variants in this journal instead of a second directory level.' },
        role: { type: 'string', enum: ['mother', 'variant', 'scratch'], description: '"mother" is the validated setup a sweep starts from, "variant" one run of that sweep, "scratch" anything else. The role replaces a seed directory: the reference is a real case with a history, and changes recorded below the role line are what the audit shows (a reference that keeps changing).' },
        note: { type: 'string', description: 'One extra line, e.g. what is still missing before this variant means anything.' },
        replace: { type: 'boolean', description: 'Replace an identity line that is already set (default: only fill empty or placeholder values).' },
      },
      required: ['case_path'],
    },
    output: { schema: { type: 'object' }, render: (_a, v) => textOut(v) },
    timeoutMs: 30000,
    isConcurrencySafe: () => false,
    execute: async (args) => {
      const dir = resolveCase(cfg, args.case_path || args.casePath)
      if (!dir || !existsSync(dir)) return { ok: false, error: 'case not found: ' + dir }
      const rec = recordCaseBlock(dir, {
        purpose: args.purpose == null ? null : String(args.purpose),
        origin: args.origin == null ? null : String(args.origin),
        series: args.series == null ? null : String(args.series),
        role: args.role == null ? null : String(args.role),
        note: args.note == null ? null : String(args.note),
        replace: args.replace === true,
      })
      if (!rec) return { ok: false, error: 'this case is not a variant under <workspace>/cases/: there is no journal to write', hint: 'openfoam_workspace_init creates the workspace skeleton; a case outside cases/ is reported by openfoam_workspace_audit' }
      if (rec.ok === false) return { ok: false, error: `cannot write ${rec.file}: ${rec.error}`, journal: rec.file, code: rec.code || null }
      const state = (() => { try { return figureState(findWorkspaceRoot(dir) || '') } catch { return null } })()
      return {
        ok: true,
        case: dir,
        journal: rec.file,
        section: rec.section,
        changed: rec.changed === true,
        ...(rec.changed === false ? { note: 'the section already says this; pass replace:true to overwrite an identity line' } : {}),
        ...(state ? {} : {}),
      }
    },
  },
  // --- tool: record a kept picture (or a sequence, or a script and its outputs) ---
  {
    name: 'openfoam_figure_record',
    description:
      'Record one object in postprocessing/figures.md: a single picture, a script together with its PDF/PNG/CSV output, or a sequence of frames. An entry owns any kind of file — a PNG, a PDF, a plotting script, the CSV it read, a log — so the directory can hold data as well as pictures, and every file still has provenance. The entry carries the files it owns, the case, the time(s), the field, the script and two sentences: what it shows and what it does NOT show. A file in postprocessing/ that no entry mentions is drift (openfoam_workspace_audit reports it as postprocessing-file-undescribed); a render saved with out_path records itself. Name the object, not the file: several files can belong to one entry.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Entry name, e.g. "seam-band-t30" or "celllevel-sequence-00499". Defaults to the first file name.' },
        files: { type: 'array', items: { type: 'string' }, description: 'Files of this entry, relative to the workspace root (e.g. postprocessing/mesh_quarter.png). Required: an entry without files is a label, not provenance.' },
        case_path: { type: 'string', description: 'Case the object comes from (relative to the workspace or absolute). Omit for a comparison across cases or when the origin is not known.' },
        time: { type: 'number', description: 'One written time.' },
        times: { type: 'string', description: 'A range or list, e.g. "0.05, 0.10, 0.15" or "0.05–0.50".' },
        field: { type: 'string', description: 'Field shown, e.g. cellLevel, T, p.' },
        script: { type: 'string', description: 'The script that produced it, relative to the workspace.' },
        shows: { type: 'string', description: 'One sentence: what the reader is meant to see.' },
        caveat: { type: 'string', description: 'One sentence: what it does not show, or where it can mislead.' },
      },
      required: ['files'],
    },
    output: { schema: { type: 'object' }, render: (_a, v) => textOut(v) },
    timeoutMs: 30000,
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      const dir = args.case_path || args.casePath ? resolveCase(cfg, args.case_path || args.casePath) : null
      const root = findWorkspaceRoot(dir || '') || (getCwd && exec ? await getCwd(exec) : null)
      if (!root) return { ok: false, error: 'no workspace found for this case', hint: 'openfoam_workspace_init writes the skeleton; figures are recorded under <workspace>/postprocessing/figures.md' }
      const raw = Array.isArray(args.files) ? args.files : args.files ? [args.files] : []
      const files = raw.map((f) => {
        const s = String(f)
        return isAbsolute(s) ? relative(root, s) : s
      })
      if (!files.length) return { ok: false, error: 'files is required: an entry without files is a label, not provenance', hint: 'pass the PNG/PDF the entry owns, relative to the workspace' }
      const missing = files.filter((f) => !existsSync(join(root, f)))
      const rec = recordFigure(root, {
        name: args.name,
        files,
        casePath: dir ? relative(root, dir) : null,
        time: args.time,
        times: args.times,
        field: args.field,
        script: args.script,
        shows: args.shows,
        caveat: args.caveat,
      })
      if (rec.ok === false) return { ok: false, error: `cannot write ${rec.file}: ${rec.error}`, code: rec.code || null }
      return {
        ok: true,
        file: rec.file,
        entry: rec.name,
        files: rec.files,
        created: rec.created,
        ...(missing.length ? { missingFiles: missing, warning: 'these files do not exist yet — the audit will report the entry as pointing at nothing' } : {}),
      }
    },
  },
  // --- tool: audit the workspace against the recorded layout ---
  {
    name: 'openfoam_workspace_audit',
    description:
      'Check the workspace against the fixed layout and report every drift: an OpenFOAM case outside cases/, ' +
      'a case at the workspace root, an unknown top-level folder, a missing JOURNAL.md marker, a code mode ' +
      'without src/. Each finding carries a fix; the verdict is ok | warn | fail. Reads only — it never moves ' +
      'a file. Run it before reporting a task, and after a session that added a directory.',
    parameters: {
      type: 'object',
      properties: {
        root: {
          type: 'string',
          description: 'Workspace root. Relative resolves against the session working directory; the default is the session working directory itself (falling back to the process cwd only when DSH reports no directory), and it must stay inside it.',
        },
      },
      required: [],
    },
    output: { schema: { type: 'object' }, render: (_a, v) => textOut(v) },
    timeoutMs: 30000,
    isConcurrencySafe: () => true,
    execute: async (args, exec) => {
      const resolved = resolveWorkspaceRoot(cfg, args.root, { defaultRoot: getCwd ? await getCwd(exec) : null })
      if (!resolved.ok) return resolved
      return workspaceAudit({ root: resolved.root })
    },
  },
  ]
}
