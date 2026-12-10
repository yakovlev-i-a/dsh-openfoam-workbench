// The workspace skeleton: one fixed layout, materialised once and then read by
// every later session, so an agent stops inventing a directory tree per task.
// See docs/workspace-layout.md for the frame these two tools enforce.
import { textOut } from '../runtime.js'
import { WORKSPACE_MODES, resolveWorkspaceRoot, workspaceAudit, workspaceInit } from '../workspacelib.js'

export default function workspaceTools({ cfg, getCwd }) {
  return [
  // --- tool: materialise or adopt the fixed workspace skeleton ---
  {
    name: 'openfoam_workspace_init',
    description:
      'Materialise the fixed workspace skeleton in the workspace root (WORKSPACE.md, refs/, cases/, ' +
      'mother-case/, scripts/, postprocessing/ with figures.md, runbook.md) and record the task mode there. ' +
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
        task: { type: 'string', description: 'One line for the task history in WORKSPACE.md, e.g. "channel Re=400 radiation on".' },
        root: {
          type: 'string',
          description: 'Workspace root. Relative resolves against the session working directory; the default is the session working directory itself (falling back to caseRoots[0] only when DSH reports no directory), and it must stay inside one of those roots.',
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
      const out = workspaceInit({ root: resolved.root, mode, task: args.task ? String(args.task) : null })
      // Say WHERE the root came from. A session that has no directory of its own
      // silently uses a profile root — the difference is one line here and hours of
      // work built in the wrong project otherwise.
      return {
        ...out,
        resolvedFrom: args.root ? 'argument' : sessionDir ? 'sessionCwd' : 'caseRoot',
        ...(args.root || sessionDir ? {} : { resolvedNote: 'this session reported no working directory, so the skeleton went to the configured caseRoot — pass root= explicitly if that is the wrong tree' }),
      }
    },
  },
  // --- tool: audit the workspace against the recorded layout ---
  {
    name: 'openfoam_workspace_audit',
    description:
      'Check the workspace against the fixed layout and report every drift: an OpenFOAM case outside cases/, ' +
      'a case at the workspace root, an unknown top-level folder, a missing WORKSPACE.md marker, a code mode ' +
      'without src/. Each finding carries a fix; the verdict is ok | warn | fail. Reads only — it never moves ' +
      'a file. Run it before reporting a task, and after a session that added a directory.',
    parameters: {
      type: 'object',
      properties: {
        root: {
          type: 'string',
          description: 'Workspace root. Relative resolves against the session working directory; the default is the session working directory itself (falling back to caseRoots[0] only when DSH reports no directory), and it must stay inside one of those roots.',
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
