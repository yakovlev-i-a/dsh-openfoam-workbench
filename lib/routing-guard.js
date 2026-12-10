// Tool-routing guard.
//
// The write policy only covers this plugin's tools. An agent that also has
// generic shell/file tools can change a case around them, so the plugin watches
// `tools/pre-execute` and reports (or refuses, depending on the configuration)
// direct edits of case dictionaries.
//
// Text matching on shell commands is evadable on purpose (printf, python -c,
// variable indirection): the guard is a strong deterrent plus a signal, not a
// proof. The real boundary stays the DSH sandbox and the approval answerer.
import { basename } from 'node:path'

/** Case-relative dictionaries the plugin owns. */
const CASE_DIRS = /(^|\/)(system|constant|0|0\.orig|0_orig)\//
const DICT_FILE = /\.(dict|Dict|properties|Properties|Transport|Schemes|Solution|Dict)$|^(controlDict|fvSchemes|fvSolution|blockMeshDict|snappyHexMeshDict|decomposeParDict|createZonesDict|topoSetDict|regionProperties|regionSolvers|transportProperties|turbulenceProperties|momentumTransport|thermophysicalProperties|thermophysicalTransport|physicalProperties|g|pRef|initialConditions|postProcessDict)$/
const WRITE_HINTS = /(>>?|\bsed\s+-i|\bperl\s+-[a-z]*i\b|\btee\b|\bcp\b|\bmv\b|\btruncate\b|\binstall\b|\bdd\b|open\([^)]*['"]w|foamDictionary\b[^\n]*-set|writeFileSync|>\/)/

// A deletion is not a write to a file: `rm -rf [0-9]*` removes the fields directory
// too, because `0` matches `[0-9]*`, and no per-file rule would ever see it. The
// case has a cleaner — it keeps 0/, constant/ and system/ and takes a dry run —
// so a shell deletion of a case tree is a redirect, and a glob that can hit the
// protected directories is called out by name before it runs.
const DELETE_CMD = /(^|[\s;&|(])(?:rm|rmdir|unlink|shred)\b|\bfind\b[^\n]*\s-delete\b/
const PROTECTED_DIRS = ['0', '0.orig', '0_orig', 'constant', 'system']

/** Shell-style glob (`*`, `?`, `[0-9]`) against one literal name. */
function globMatchesName(pattern, name) {
  let re = ''
  for (let i = 0; i < pattern.length; i += 1) {
    const c = pattern[i]
    if (c === '*') re += '.*'
    else if (c === '?') re += '.'
    else if (c === '[') {
      const close = pattern.indexOf(']', i + 1)
      if (close < 0) re += '\\['
      else {
        re += '[' + pattern.slice(i + 1, close).replace(/^!/, '^') + ']'
        i = close
      }
    } else re += c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }
  try { return new RegExp('^' + re + '$').test(name) } catch { return false }
}

/**
 * Which protected directory a deletion pattern would take with it.
 *
 * `[0-9]*` looks like "the time directories" and matches `0`; `*` matches
 * everything. Each hit says whether a glob brought it in, so the refusal can say
 * "matches the pattern" for one and "is the fields directory" for the other.
 */
function deletedProtectedDirs(cmd) {
  const hits = new Map()
  for (const token of deletionTokens(cmd)) {
    if (!/[*?[]/.test(token)) {
      if (PROTECTED_DIRS.includes(token)) hits.set(token, false)
      continue
    }
    const base = token.split('/').pop()
    for (const name of PROTECTED_DIRS) if (globMatchesName(base, name)) hits.set(name, true)
  }
  return [...hits].map(([name, viaGlob]) => ({ name, viaGlob }))
}

/** The path-like words of a deletion command, flags and quotes stripped. */
function deletionTokens(cmd) {
  return String(cmd || '')
    .split(/[\s;&|()]+/)
    .filter(Boolean)
    .map((t) => t.replace(/^["']|["']$/g, '').replace(/^\.\//, '').replace(/\/+$/, ''))
    .filter((t) => t && !t.startsWith('-') && t !== '.' && t !== '..')
}

/**
 * A deletion that stays inside a case: a time directory, a processor set, a
 * post-processing folder. `/tmp/scratch` and a `*.tmp` sweep are none of these,
 * and refusing them would be noise that teaches the user to bypass the guard.
 */
function deleteTargetsCase(cmd) {
  return deletionTokens(cmd).some((t) => {
    const base = t.split('/').pop()
    return /^\d+(?:\.\d+)?\*?$/.test(base) || /^processor\d*\*?$/.test(base) || base === 'postProcessing'
  }) || /(^|[\s/])(?:system|constant|0|0\.orig)\/[\w.-]/.test(cmd)
}

const TOOL_FOR = [
  [/(^|\/)(system|constant)\//, 'openfoam_read_dict / openfoam_dict_set'],
  [/(^|\/)0(\/|$)/, 'openfoam_dict_set'],
]

function looksLikeCaseDictionary(path) {
  const p = String(path || '').replace(/\\/g, '/')
  if (!p) return false
  if (CASE_DIRS.test(p)) return true
  return DICT_FILE.test(basename(p))
}

function redirectFor(path) {
  for (const [re, tool] of TOOL_FOR) if (re.test(String(path || '').replace(/\\/g, '/'))) return tool
  return 'openfoam_dict_set'
}

/**
 * Decide whether one tool call bypasses the plugin's write path.
 * Returns { hit, toolName, target, reason, redirect } or { hit: false }.
 */
export function classifyToolCall(toolName, args = {}) {
  const name = String(toolName || '')
  // file tools: a direct write to a case dictionary
  if (name === 'write' || name === 'edit' || name === 'apply_patch' || name === 'multi_edit') {
    const path = args.file_path || args.filePath || args.path || ''
    if (looksLikeCaseDictionary(path)) {
      return {
        hit: true,
        toolName: name,
        target: String(path),
        reason: `${name} writes ${path} directly`,
        redirect: redirectFor(path),
      }
    }
    return { hit: false }
  }
  // shell: a command that writes into a case dictionary
  if (name === 'bash' || name === 'bash_sandbox' || name === 'shell') {
    const cmd = String(args.command || args.cmd || '')
    if (!cmd) return { hit: false }
    const hasWrite = WRITE_HINTS.test(cmd)
    const touchesCase = /(^|[\s'"=])(\.{0,2}\/)?([\w.\-/]*\/)?(system|constant|0|0\.orig)\//.test(cmd) || DICT_FILE.test(cmd)
    if (hasWrite && touchesCase) {
      const m = /([\w.\-/]*\/)?(system|constant|0|0\.orig)\/[\w.\-]+/.exec(cmd)
      const target = m ? m[0] : cmd.slice(0, 80)
      return {
        hit: true,
        toolName: name,
        target,
        reason: `bash writes ${target}`,
        redirect: redirectFor(target),
      }
    }
    // A deletion of a case tree: the cleaner exists, keeps the fields and takes a
    // dry run, and a glob is exactly how the fields directory gets removed by
    // accident.
    if (DELETE_CMD.test(cmd)) {
      const doomed = deletedProtectedDirs(cmd)
      if (doomed.length) {
        const named = doomed.map((d) => (d.viaGlob ? `${d.name}/ (matched by the pattern)` : `${d.name}/`)).join(', ')
        const zero = doomed.some((d) => d.name === '0' && d.viaGlob)
        return {
          hit: true,
          kind: 'delete',
          severity: 'critical',
          toolName: name,
          target: doomed.map((d) => d.name).join(', '),
          reason: `this deletion also removes ${named} — ${zero ? '`0` matches `[0-9]*`, and `[0-9]*` is not "the time directories": it is the fields directory too' : 'a case directory that is never a run artefact'}`,
          redirect: 'openfoam_clean (dry run first: it never touches 0/, constant/ or system/)',
        }
      }
      if (deleteTargetsCase(cmd)) {
        return {
          hit: true,
          kind: 'delete',
          toolName: name,
          target: cmd.slice(0, 80),
          reason: 'bash deletes part of a case directory by hand',
          redirect: 'openfoam_clean (dry run first; keepLatest/keepTimes/keepRegex keep what matters)',
        }
      }
    }
    // A run started here bypasses the registry, the job and the notice.
    const app = foamAppOf(cmd)
    if (app) {
      return {
        hit: true,
        kind: 'run',
        toolName: name,
        target: app,
        reason: `bash launches ${app} outside the run registry`,
        redirect: redirectForApp(app),
      }
    }
    if (SRC_GREP.test(cmd)) {
      return {
        hit: true,
        kind: 'read',
        toolName: name,
        target: '$FOAM_SRC',
        reason: 'bash searches the OpenFOAM installation by hand',
        redirect: 'openfoam_source_search (openfoam_find_source for a file, openfoam_read_source to read it)',
      }
    }
  }
  return { hit: false }
}

// A solver or utility started through the shell is the costliest bypass: it never
// enters the run registry, so no log tail, no ETA, no completion notice and no
// adoption after a restart. It is not a write, so `escalate` cannot legitimise it.
const FOAM_APP = /^(?:foam[A-Z][A-Za-z0-9]*|[a-z][A-Za-z0-9]*Foam|checkMesh|blockMesh|snappyHexMesh|decomposePar|reconstructPar|reconstructParMesh|redistributePar|setFields|topoSet|setsToZones|createZones|splitMeshRegions|createPatch|changeDictionary|surfaceFeatures|surfaceFeatureExtract|surfaceCheck|extrudeMesh|refineMesh|renumberMesh|mergeMeshes|wallShearStress|applyBoundaryLayer)$/
const APP_REDIRECT = [
  [/^checkMesh$/, 'openfoam_mesh_verify'],
  [/^foamDictionary$/, 'openfoam_dict_set'],
  [/^(?:setFields)$/, 'openfoam_set_fields'],
  [/^(?:foamRun|foamMultiRun|[a-z][A-Za-z0-9]*Foam)$/, 'openfoam_run_solver_async'],
]
const WRAPPERS = new Set(['nohup', 'time', 'sudo', 'command', 'exec', 'env', 'nice', 'stdbuf', 'setsid'])
const SRC_GREP = /\b(?:grep|rg|ag|ack)\b[^\n]*\$(?:FOAM_SRC|FOAM_APP|FOAM_TUTORIALS|FOAM_ETC)\b|\b(?:grep|rg)\b[^\n]*\/openfoam[0-9]*\/(?:src|applications|tutorials)\b/i

/** The OpenFOAM application a shell command starts, or null. */
function foamAppOf(cmd) {
  for (const segment of String(cmd).split(/\n|;|&&|\|\||\|/)) {
    const tokens = segment.trim().split(/\s+/).filter(Boolean)
    let i = 0
    while (i < tokens.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i]) || WRAPPERS.has(tokens[i]))) i += 1
    if (i >= tokens.length) continue
    if (/^(?:mpirun|mpiexec)\d*$/.test(tokens[i])) {
      i += 1
      while (i < tokens.length) {
        const t = tokens[i]
        if (/^--?(?:np|n|x|host|hostfile|machinefile|wdir|wd|path|prefix|npernode|bind-to)$/.test(t)) { i += 2; continue }
        if (/^-/.test(t)) { i += 1; continue }
        break
      }
    }
    if (i >= tokens.length) continue
    const app = basename(tokens[i].replace(/["']/g, ''))
    if (FOAM_APP.test(app)) return app
  }
  return null
}

function redirectForApp(app) {
  for (const [re, tool] of APP_REDIRECT) if (re.test(app)) return tool
  return 'openfoam_run'
}

const events = []

/** Recorded bypass attempts (warn and deny alike). */
export function routingReport() {
  return {
    count: events.length,
    events: events.slice(-20),
  }
}

export function resetRoutingReport() {
  events.length = 0
}

/**
 * Evaluate one call against the configured mode.
 *   off  → allow silently
 *   warn → allow, record the event (visible in openfoam_usage_report)
 *   deny → refuse with a message that names the plugin tool
 */
export function evaluateToolCall({ toolName, args, mode = 'warn', consume = null, now = () => new Date().toISOString() }) {
  if (mode === 'off') return { decision: 'allow', hit: false }
  const hit = classifyToolCall(toolName, args)
  if (!hit.hit) return { decision: 'allow', hit: false }

  // A deletion that would take 0/, constant/ or system/ is refused in every mode
  // short of `off`. The modes choose how loudly to prefer a plugin tool; they are
  // not a licence to remove the fields directory — and "warn" had no way to reach
  // the model anyway, because the warning went nowhere on a bash result.
  if (hit.severity === 'critical') {
    events.push({ at: now(), tool: hit.toolName, target: hit.target, decision: 'deny' })
    return {
      decision: 'deny',
      hit: true,
      destructive: true,
      reason: `${hit.reason}. Nothing was removed: use ${hit.redirect}`,
      redirect: hit.redirect,
    }
  }

  // strict: a covered write needs a live escalation token for this target
  if (mode === 'strict') {
    // Only a write can be legitimised by an escalation token; a run or a search
    // has a plugin tool, so no exception is offered.
    if (hit.kind && hit.kind !== 'write') {
      events.push({ at: now(), tool: hit.toolName, target: hit.target, decision: 'deny' })
      return {
        decision: 'deny',
        hit: true,
        reason: `${hit.reason}; use ${hit.redirect} instead`,
        redirect: hit.redirect,
      }
    }
    const token = typeof consume === 'function' ? consume(hit.target) : null
    if (token && token.ok) {
      events.push({ at: now(), tool: hit.toolName, target: hit.target, decision: 'escalated', escalation: token.id })
      return { decision: 'allow', hit: true, escalation: token.id }
    }
    events.push({ at: now(), tool: hit.toolName, target: hit.target, decision: 'deny' })
    return {
      decision: 'deny',
      hit: true,
      reason: `${hit.reason}; use ${hit.redirect} instead. If no tool can express it, call openfoam_escalate({ target: "${hit.target}", operation: "…", toolsTried: ["<tool that failed>"], why: "…" }) first — it is audited and grants one write`,
      redirect: hit.redirect,
    }
  }

  events.push({ at: now(), tool: hit.toolName, target: hit.target, decision: mode })
  if (mode === 'deny') {
    return {
      decision: 'deny',
      hit: true,
      reason: `${hit.reason}; use ${hit.redirect} instead so the change is classified, journaled and reversible (openfoam_dict_undo)`,
    }
  }
  return { decision: 'warn', hit: true, reason: hit.reason, redirect: hit.redirect }
}
