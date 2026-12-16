// dsh-openfoam-workbench — OpenFOAM domain layer for DeepSeek Harness.
//
// The entry point only composes: the core prompt (CORE.md), the bundled skills
// and the tool groups. Everything else lives in focused modules:
//
//   lib/runtime.js      process/paths/runs helpers + config defaults (deps)
//   lib/knowledge.js    solver classification + error patterns + diagnosis
//   lib/presentation.js pvpython renders, inline images, tool-call cards, tables
//   lib/registry.js     the registration choke point: render, schema, telemetry, safety
//   lib/core.js         the always-on prompt section, sourced from CORE.md
//   lib/skills.js       reads skills/*/SKILL.md and registers them
//   lib/of-engine.js    dictionary parser + doctor checks (MIT, from dsh-openfoam-doctor)
//   lib/of-case.js      multi-region model, dict paths, command whitelist, progress
//   lib/tools/*.js      one factory per tool group: ({ cfg, attachImage }) => tools
import { join } from 'node:path'
import { DEFAULTS, pluginStorageDir, reconcileAll, setSessionCwd, validateConfig } from './runtime.js'
import { mountCore } from './core.js'
import { mountSkills } from './skills.js'
import { makePresentation } from './presentation.js'
import { makeRegistry } from './registry.js'
import { cwdGetter } from './workingdir.js'
import { discoverFoamRoots, discoverParaview, discoverPython, resolveLanguage } from './discover.js'
import { evaluateToolCall } from './routing-guard.js'
import { evaluateWorkspaceCall } from './workspacelib.js'
import { consumeEscalation } from './escalations.js'
import { adoptLiveRuns } from './jobs-bridge.js'
import envTools from './tools/env.js'
import caseTools from './tools/case.js'
import runTools from './tools/run.js'
import buildTools from './tools/build.js'
import meshTools from './tools/mesh.js'
import renderTools from './tools/render.js'
import plotTools from './tools/plot.js'
import compareTools from './tools/compare.js'
import interfaceTools from './tools/interface.js'
import paperTools from './tools/papers.js'
import restartTools from './tools/restart.js'
import fieldEditTools from './tools/fieldedit.js'
import experienceTools from './tools/experience.js'
import workspaceTools from './tools/workspace.js'
import metaTools from './tools/meta.js'

export { Config } from './settings-schema.js'

export const name = 'openfoam-workbench'
export const inject = ['tools', 'systemPrompt', 'skills']

// DSH hands a plugin the *volatile* fields of its Config as references whose
// .get() returns the current value; a Settings edit commits into that same
// reference without remounting. Reading cfg.<key> must therefore go through the
// reference on every call: wrap each one in a getter (and a setter, for the
// discovery code below that writes a discovered value back).
const VOLATILE_WRITE = Symbol.for('cosmokit.volatile.write')
function isVolatileRef(v) {
  return typeof v === 'object' && v !== null && VOLATILE_WRITE in v && typeof v.get === 'function'
}
function unwrapVolatile(cfg) {
  for (const key of Object.keys(cfg)) {
    const raw = cfg[key]
    if (!isVolatileRef(raw)) continue
    let ref = raw
    let value = raw.get()
    Object.defineProperty(cfg, key, {
      enumerable: true,
      configurable: true,
      get: () => (ref ? ref.get() : value),
      set: (next) => { ref = null; value = next },
    })
  }
  return cfg
}

export function apply(ctx, config = {}) {
  const cfg = unwrapVolatile({ ...DEFAULTS, ...(config || {}) })

  // Zero-configuration installs: find the machine's OpenFOAM and ParaView when
  // the profile does not name them. Explicit configuration always wins, so a
  // profile that sets foamRoots/paraview* is untouched.
  // An explicit legacy `foamRoot` also counts as configuration: discovery must
  // not replace it with whatever else is installed on the machine.
  if (!cfg.foamRoot && !Object.keys(cfg.foamRoots || {}).length) {
    const found = discoverFoamRoots()
    if (Object.keys(found.foamRoots).length) {
      cfg.foamRoots = found.foamRoots
      if (!cfg.defaultDistribution) cfg.defaultDistribution = found.defaultDistribution
      console.log('[openfoam-workbench] discovered OpenFOAM: ' + Object.entries(found.foamRoots).map(([k, v]) => k + '=' + v).join(', '))
    }
  }
  if (!cfg.paraviewPython || !cfg.paraviewExe) {
    const pv = discoverParaview()
    if (!cfg.paraviewPython && pv.paraviewPython) cfg.paraviewPython = pv.paraviewPython
    if (!cfg.paraviewExe && pv.paraviewExe) cfg.paraviewExe = pv.paraviewExe
  }
  if (!cfg.pythonPath) cfg.pythonPath = discoverPython()
  // Derived from `language`, which is a Settings field: recompute per read so a
  // live change of `language` takes effect without a restart.
  Object.defineProperty(cfg, 'responseLanguage', {
    enumerable: true,
    configurable: true,
    get: () => resolveLanguage(cfg),
  })

  const configWarnings = validateConfig(cfg)
  if (configWarnings.length) console.warn('[openfoam-workbench] config warnings:\n ' + configWarnings.join('\n '))
  // Optional services are resolved *at call time*: they may mount after this
  // plugin (bootstrap order), and the restricted context throws on ctx.<prop>.
  const getApproval = () => (typeof ctx.get === 'function' ? ctx.get('approval') : undefined)
  // Same reasoning for the harness job registry: a profile without
  // @deepseek-ai/dsh-jobs simply keeps the plugin's own run registry.
  const getJobs = () => (typeof ctx.get === 'function' ? ctx.get('jobs') : undefined)

  // A run started before a host restart has no watcher: the job object and its
  // poll loop died with the previous process while the solver kept going. Adopt
  // it *before* reconciling the registry — reconcile would quietly mark it
  // finished and the agent would never hear about it. The first tick then
  // settles it, which is the notice nobody sent.
  //
  // The session directory is not known at mount: the first tool call reports it.
  // Settle once now (a pinned runsDir or the process cwd) and again when the
  // session directory is first learned — otherwise runs inside the workspace
  // would stay invisible until someone happened to name their case.
  const settleRuns = () => {
    if (cfg.adoptRuns !== false) {
      try { adoptLiveRuns(cfg, getJobs()) } catch { /* an unreadable registry must not break mount */ }
    }
    try { reconcileAll(cfg) } catch (e) { /* registry may be unwritable */ }
  }
  settleRuns()
  let sessionSettled = false

  mountCore(ctx, cfg)
  mountSkills(ctx)

  // Route case edits through the plugin: watch every tool call and, depending on
  // `enforceToolRouting`, warn about or refuse direct dictionary writes. The same
  // seam carries the workspace guard: a case or repository created outside the
  // skeleton gets a `workspaceWarning` on its result (`warn`) or a redirect (`deny`),
  // so the layout is an invariant rather than a line of prompt the model may skip.
  // The session's working directory, learned on every tool call: relative paths in
  // a message mean "here", the directory the session works in.
  const getCwd = cwdGetter(ctx)
  const routingMode = String(cfg.enforceToolRouting || 'warn')
  const workspaceMode = String(cfg.enforceWorkspaceLayout || 'warn')
  try {
    // A restricted context may not expose `on` at all: then the guard is simply
    // not installed, and the write policy still covers this plugin's own tools.
    if ((routingMode !== 'off' || workspaceMode !== 'off') && typeof ctx.on === 'function') {
      ctx.on('tools/pre-execute', async (exec, next) => {
        const args = (exec && exec.args) || {}
        let workspaceWarning = null
        let routingWarning = null
        if (workspaceMode !== 'off') {
          const ws = evaluateWorkspaceCall({ toolName: exec && exec.toolName, args, cfg, mode: workspaceMode, cwd: await getCwd(exec) })
          if (ws.decision === 'deny') {
            return { kind: 'deny', reason: ws.reason, info: { redirect: ws.redirect || 'openfoam_workspace_init' } }
          }
          if (ws.decision === 'warn') workspaceWarning = ws.reason
        }
        if (routingMode !== 'off') {
          const verdict = evaluateToolCall({
            toolName: exec && exec.toolName,
            args,
            mode: routingMode,
            consume: (target) => consumeEscalation({ target, agent: exec && exec.agent ? exec.agent.id : null }),
          })
          if (verdict.decision === 'deny') {
            return { kind: 'deny', reason: verdict.reason, info: { redirect: verdict.redirect || 'openfoam_dict_set' } }
          }
          // A warning nobody reads is not a warning: in `warn` mode the note rides
          // on the result, so the model sees "use openfoam_clean" in the same turn
          // instead of finding an empty directory later.
          if (verdict.decision === 'warn' && verdict.reason) routingWarning = verdict.reason
        }
        // The seam stays synchronous: a warn attaches to a promise only when the
        // downstream result is one, so a synchronous caller sees the same object.
        const result = next()
        if (!workspaceWarning && !routingWarning) return result
        const attach = (r) => {
          if (r && typeof r === 'object' && !Array.isArray(r)) {
            if (workspaceWarning) r.workspaceWarning = workspaceWarning
            if (routingWarning) r.routingWarning = routingWarning
          }
          return r
        }
        return result && typeof result.then === 'function' ? result.then(attach) : attach(result)
      })
    }
  } catch {
    /* no hook seam in this context */
  }

  const presentation = makePresentation(ctx)
  const registry = makeRegistry(ctx, {
    RENDERS: presentation.RENDERS,
    // Cross-session call tally: "<DSH_HOME>/storages/openfoam-workbench/usage.json".
    // A read-only home means no persistence, never a failed mount.
    usagePath: join(pluginStorageDir(cfg), 'usage.json'),
    beforeExecute: async (exec) => {
      const dir = await getCwd(exec)
      if (dir && setSessionCwd(dir) && !sessionSettled) {
        sessionSettled = true
        settleRuns()
      }
    },
  })
  const deps = { cfg, attachImage: presentation.attachImage, registry, getApproval, getJobs, getCwd }
  const factories = [
    envTools, caseTools, runTools, buildTools, meshTools,
    renderTools, plotTools, compareTools, interfaceTools, paperTools, restartTools, fieldEditTools, experienceTools, workspaceTools, metaTools,
  ]
  for (const factory of factories) {
    for (const tool of factory(deps)) registry.register(tool)
  }

}
