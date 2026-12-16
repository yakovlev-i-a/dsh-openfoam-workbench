import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, readlinkSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { appendRunEntry, TERMINAL_RUN_STATES } from './journal.js'
import { busyRanks } from './capacity.js'
import { findWorkspaceRoot } from './workspacepaths.js'
import { homedir } from 'node:os'

const PLUGIN_NAME = '@yakovlev-i-a/dsh-openfoam-workbench'

const PLUGIN_VERSION = (() => {
  try {
    return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version || 'unknown'
  } catch {
    return 'unknown'
  }
})()

export const pluginInfo = () => ({ name: PLUGIN_NAME, version: PLUGIN_VERSION })

// Quote-aware command tokenizer (single/double quotes, backslash escapes).
// Lives here so both the command validator and the run launcher share it without
// an import cycle: runtime.js is a leaf, nothing above imports from it.
export function splitCommandArgs(text) {
  const s = String(text == null ? '' : text)
  const words = []
  let cur = ''
  let inWord = false
  let quote = null
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i]
    if (quote) {
      if (ch === quote) {
        quote = null
        continue
      }
      if (ch === '\\' && quote === '"' && i + 1 < s.length) {
        cur += s[i + 1]
        i += 1
        continue
      }
      cur += ch
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      inWord = true
      continue
    }
    if (ch === '\\' && i + 1 < s.length) {
      cur += s[i + 1]
      i += 1
      inWord = true
      continue
    }
    if (/\s/.test(ch)) {
      if (inWord) {
        words.push(cur)
        cur = ''
        inWord = false
      }
      continue
    }
    cur += ch
    inWord = true
  }
  if (quote) {
    return { ok: false, words: [], error: `unterminated ${quote === '"' ? 'double' : 'single'} quote` }
  }
  if (inWord) words.push(cur)
  return { ok: true, words }
}

// The always-on core prompt lives in CORE.md, one file, read at runtime.

export const DEFAULTS = {
  foamRoot: '',
  openfoamBash: '',
  foamRoots: {},
  foamBashs: {},
  defaultDistribution: '',
  paraviewExe: '',
  paraviewPython: '',
  pythonPath: '',
  caseRoots: [],
  remoteHosts: [],
  extraCommands: [],
  capacityGate: 'ask',
  envAllow: [],
  corePath: '',
  logTailBytes: 4 * 1024 * 1024,
  scaleAskAbove: 0.1,
  runsDir: '',
  writeMode: 'impact',
  enforceToolRouting: 'warn',
  enforceWorkspaceLayout: 'warn',
  escalationAuthority: 'auto',
  jobStopOnCancel: false,
  closeStalledAfterMinutes: 30,
  adoptRuns: true,
  language: '',
}

export function readText(p) {
  try { return readFileSync(p, 'utf8') } catch { return null }
}

/**
 * Read at most `maxBytes` from the end of a log (aligned to a line start).
 * Production logs reach gigabytes; every verdict only needs the last steps plus
 * the tail markers, so scanning the whole file is wasted time and memory.
 */
export function scanInfo(scan) {
  return scan.truncated
    ? { truncated: true, scannedBytes: scan.scannedBytes, totalBytes: scan.bytes, note: 'only the log tail was read; earlier errors are not visible' }
    : { truncated: false, totalBytes: scan.bytes }
}

export function readLogTail(filePath, maxBytes = 4 * 1024 * 1024) {
  try {
    const st = statSync(filePath)
    if (st.size <= maxBytes) return { text: readFileSync(filePath, 'utf8'), truncated: false, bytes: st.size }
    const fd = openSync(filePath, 'r')
    try {
      const buf = Buffer.alloc(maxBytes)
      readSync(fd, buf, 0, maxBytes, st.size - maxBytes)
      let text = buf.toString('utf8')
      const nl = text.indexOf('\n')
      if (nl >= 0) text = text.slice(nl + 1)
      return { text, truncated: true, bytes: st.size, scannedBytes: maxBytes }
    } finally {
      closeSync(fd)
    }
  } catch {
    return { text: readText(filePath), truncated: false, bytes: 0 }
  }
}

// --- shell execution ---------------------------------------------------------
// Every OpenFOAM call goes through a *static* script: the bashrc, the working
// directory, the log path and the command arrive as positional parameters, so a
// path containing quotes, $(), backticks or a newline can never become shell
// code. Only whitelisted commands reach runFoam (see commandAllowed).
// A case can carry its own libraries (fvMeshTopoChanger, fvOptions, ...) that live
// outside FOAM_LIBBIN/FOAM_USER_LIBBIN — typically because it was built with
// `env -i`, where USER is empty and wmake installs into ~/OpenFOAM/-<version>/.
// `$3`/`$4` carry that context: a prefix for LD_LIBRARY_PATH and an override for
// FOAM_USER_LIBBIN, applied after the bashrc so the sourced setup cannot drop them.
export const FOAM_RUN_SCRIPT = [
  'b="$1"; d="$2"; x="$3"; u="$4"; n="$5"; shift 5',
  // Extra variables travel as NAME VALUE positional pairs, never as shell text:
  // `export "$kv"` assigns the word verbatim, so a value with spaces or `$(...)`
  // is data, not code.
  'vars=()',
  'i=0',
  'while [ "$i" -lt "$n" ]; do vars+=("$1=$2"); shift 2; i=$((i + 1)); done',
  'cmd=("$@")',
  // Clear the positional parameters before sourcing: OpenFOAM's bashrc forwards
  // "$@" to etc/config.sh/setup, and a non-empty list makes that path hang.
  'set --',
  'source "$b" >/dev/null 2>&1 || { printf "%s\\n" "openfoam-workbench: cannot source $b" >&2; exit 97; }',
  '[ -n "$u" ] && export FOAM_USER_LIBBIN="$u"',
  '[ -n "$x" ] && export LD_LIBRARY_PATH="$x${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"',
  // Applied after the bashrc, which would otherwise reset the OpenFOAM defaults
  // these switches exist to override (AMR_*, OMP_*, MPI_*).
  'for kv in "${vars[@]}"; do export "$kv"; done',
  'cd "$d" || { printf "%s\\n" "openfoam-workbench: cannot cd $d" >&2; exit 98; }',
  'exec "${cmd[@]}"',
].join('\n')

export const FOAM_LOG_SCRIPT = [
  'b="$1"; d="$2"; l="$3"; x="$4"; u="$5"; n="$6"; shift 6',
  'vars=()',
  'i=0',
  'while [ "$i" -lt "$n" ]; do vars+=("$1=$2"); shift 2; i=$((i + 1)); done',
  'cmd=("$@")',
  'set --',
  'source "$b" >/dev/null 2>&1 || { printf "%s\\n" "openfoam-workbench: cannot source $b" >&2; exit 97; }',
  '[ -n "$u" ] && export FOAM_USER_LIBBIN="$u"',
  '[ -n "$x" ] && export LD_LIBRARY_PATH="$x${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"',
  'for kv in "${vars[@]}"; do export "$kv"; done',
  'cd "$d" || { printf "%s\\n" "openfoam-workbench: cannot cd $d" >&2; exit 98; }',
  'exec "${cmd[@]}" >"$l" 2>&1',
].join('\n')

/** Prefixes a run may pass through without configuration. These name OpenFOAM,
 *  compiler and MPI settings: they change how the solver behaves, not what code
 *  the loader runs. `FOAM_USER_LIBBIN` is special-cased (build only). */
const DEFAULT_ENV_PREFIXES = ['FOAM_', 'OPENFOAM_', 'WM_', 'OMP_', 'MPI_', 'HYDRA_', 'PMI', 'PMIX_', 'SLURM_', 'UCX_', 'MV2_', 'OFW_']

/** Keys that stay refused even when a prefix pattern matches them: they are
 *  loader/shell hooks, and their value would run code of the caller's choosing. */
export const SHELL_HOOKS = /^(LD_|BASH_|PATH$|ENV$|IFS$|SHELLOPTS$|BASHOPTS$|PS4$|PROMPT_COMMAND$|CDPATH$|HOME$|USER$|LOGNAME$|GLOBIGNORE$)/

/** One absolute directory, or a colon list of them, for a PATH-like value. */
function absoluteList(value) {
  const parts = String(value).split(':').filter((p) => p !== '')
  if (!parts.length) return null
  return parts.every((p) => isAbsolute(p) && !/[\n\r\0]/.test(p)) ? parts : null
}

/**
 * Normalise `cfg.envAllow`: an exact NAME, a prefix `AMR_` (or `AMR_*`), or a
 * `/regex/flags` pattern. Bad entries are reported, not silently dropped, because
 * a typo in the config otherwise looks like "the switch is ignored".
 */
function envAllowMatchers(envAllow) {
  const list = Array.isArray(envAllow) ? envAllow : []
  const matchers = []
  const invalid = []
  for (const raw of list) {
    const s = String(raw == null ? '' : raw).trim()
    if (!s) continue
    if (s.startsWith('/') && s.lastIndexOf('/') > 0) {
      const end = s.lastIndexOf('/')
      try {
        matchers.push({ re: new RegExp(s.slice(1, end), s.slice(end + 1) || undefined), src: s })
      } catch (e) {
        invalid.push(`${s} (${(e && e.message) || e})`)
      }
      continue
    }
    if (s.endsWith('*')) matchers.push({ prefix: s.slice(0, -1), src: s })
    else if (s.endsWith('_')) matchers.push({ prefix: s, src: s })
    else matchers.push({ exact: s, src: s })
  }
  return { matchers, invalid }
}

export function envKeyAllowed(key, envAllow) {
  const defaults = DEFAULT_ENV_PREFIXES.find((p) => key.startsWith(p))
  if (defaults) return true
  const { matchers } = envAllowMatchers(envAllow)
  return matchers.some((m) => m.exact === key || (m.prefix != null && key.startsWith(m.prefix)) || (m.re && m.re.test(key)))
}

/**
 * Validate the environment a tool call may add and render it for the launcher.
 *
 * Both commands accept `LD_LIBRARY_PATH` (a case may ship its own libraries);
 * a build also accepts `FOAM_USER_LIBBIN` as the install target. Any other name
 * must match a built-in safe prefix (FOAM_*, OMP_*, MPI_*, …) or a pattern in
 * `cfg.envAllow` (`AMR_`, `NAME`, `/^MY_/i`). Loader and shell hooks — LD_PRELOAD,
 * PATH, BASH_ENV and friends — stay refused whatever the allowlist says, because
 * their value would let a call choose the code that runs.
 */
export function foamEnv({ env, libPaths, build = false, envAllow = DEFAULTS.envAllow } = {}) {
  const prefix = []
  const vars = {}
  let userLibbin = ''
  if (libPaths !== undefined) {
    if (!Array.isArray(libPaths)) return { ok: false, error: 'libPaths must be an array of absolute directories' }
    for (const entry of libPaths) {
      const parts = absoluteList(entry)
      if (!parts || parts.length !== 1) return { ok: false, error: `libPaths entry must be one absolute directory, got ${JSON.stringify(entry)}` }
      prefix.push(parts[0])
    }
  }
  const { invalid } = envAllowMatchers(envAllow)
  if (env !== undefined && env !== null) {
    if (typeof env !== 'object' || Array.isArray(env)) return { ok: false, error: 'env must be an object of string values' }
    for (const [key, value] of Object.entries(env)) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) return { ok: false, error: `env key ${JSON.stringify(key)} is not a valid environment variable name` }
      // LD_LIBRARY_PATH is the one LD_* key accepted, and it is a directory list,
      // not a loader hook: the loader resolves names, it does not execute the value.
      if (key === 'LD_LIBRARY_PATH') {
        if (typeof value !== 'string' || value === '') return { ok: false, error: `env.${key} must be a non-empty string` }
        const parts = absoluteList(value)
        if (!parts) return { ok: false, error: `env.${key} must list absolute directories, got ${JSON.stringify(value)}` }
        prefix.push(...parts)
        continue
      }
      if (SHELL_HOOKS.test(key)) {
        return {
          ok: false,
          error: `env.${key} is not accepted — loader and shell hooks would let the call execute arbitrary code`,
          hint: 'LD_PRELOAD, LD_AUDIT, PATH, BASH_ENV, ENV, IFS and friends are always refused; pass a library directory with libPaths instead',
        }
      }
      if (key === 'FOAM_USER_LIBBIN') {
        if (!build) return { ok: false, error: 'env.FOAM_USER_LIBBIN is only accepted by openfoam_solver_build', hint: 'library search paths for runs go in libPaths or env.LD_LIBRARY_PATH' }
        const parts = absoluteList(value)
        if (!parts || parts.length !== 1) return { ok: false, error: 'env.FOAM_USER_LIBBIN must be one absolute directory' }
        userLibbin = parts[0]
        continue
      }
      if (!envKeyAllowed(key, envAllow)) {
        const names = envAllowMatchers(envAllow).matchers.map((m) => m.src)
        return {
          ok: false,
          error: `env.${key} is not accepted`,
          // The old message listed what is allowed without saying what to do about
          // it, so a case that reads its own switch had to be edited to add a
          // prefix to its source. The setting exists: name it and give the value
          // that would have worked.
          hint: `the allowlist is a security boundary, not a policy against your variable: add ${key} (or a pattern such as ${key.slice(0, 3)}*) to the plugin setting "envAllow" (Settings → Plugins → OpenFOAM Workbench) and the same call works unchanged. Accepted now: LD_LIBRARY_PATH, the built-in prefixes ${DEFAULT_ENV_PREFIXES.join(', ')}${names.length ? `, and cfg.envAllow patterns ${names.join(', ')}` : ''}${invalid.length ? `; invalid envAllow entries: ${invalid.join('; ')}` : ''}. A library directory belongs in libPaths instead.`,
        }
      }
      if (typeof value !== 'string' || value === '') return { ok: false, error: `env.${key} must be a non-empty string` }
      if (/[\0\r\n]/.test(value)) return { ok: false, error: `env.${key} must be one line without NUL, CR or LF` }
      if (value.length > 4096) return { ok: false, error: `env.${key} is too long (max 4096 characters)` }
      vars[key] = value
    }
  }
  // Dedupe, keep the caller's order (their case libraries first).
  const extra = [...new Set(prefix)]
  return {
    ok: true,
    extraLibPath: extra.join(':'),
    userLibbin,
    vars,
    ...(extra.length ? { libPaths: extra } : {}),
  }
}

/** The positional NAME VALUE pairs the launcher scripts expect after `n`. */
function foamEnvArgs(e) {
  const entries = e && e.ok ? Object.entries(e.vars || {}) : []
  return [String(entries.length), ...entries.flat()]
}

/** Run one OpenFOAM command (argv array) with the environment sourced. */
export async function runFoam(argv, { bashrc = '', dir = process.cwd(), signal, timeoutMs = 600000, env, libPaths, build = false, envAllow = DEFAULTS.envAllow } = {}) {
  const e = foamEnv({ env, libPaths, build, envAllow })
  if (!e.ok) return { ok: false, code: -1, stdout: '', stderr: '', error: e.error, hint: e.hint, killed: false, signal: null }
  const args = Array.isArray(argv) ? argv : [String(argv)]
  return run('bash', ['-lc', FOAM_RUN_SCRIPT, 'bash', String(bashrc), String(dir), e.extraLibPath, e.userLibbin, ...foamEnvArgs(e), ...args.map(String)], { signal, timeoutMs })
}

/** Spawn one OpenFOAM command with its output redirected to `logPath`. */
function spawnFoamLog(argv, { bashrc = '', dir = process.cwd(), logPath = '', env, libPaths, envAllow = DEFAULTS.envAllow, envInfo } = {}) {
  const e = envInfo || foamEnv({ env, libPaths, envAllow })
  const args = Array.isArray(argv) ? argv : [String(argv)]
  return spawn('bash', ['-lc', FOAM_LOG_SCRIPT, 'bash', String(bashrc), String(dir), String(logPath), e.ok ? e.extraLibPath : '', e.ok ? e.userLibbin : '', ...foamEnvArgs(e), ...args.map(String)], {
    detached: true,
    stdio: 'ignore',
  })
}

/** Probe the sourced environment with a static script (no interpolation). */
export function probeBashrc(bashrc, script, { timeoutMs = 60000 } = {}) {
  const wrapped = 'b="$1"; s="$2"; set --; source "$b" >/dev/null 2>&1 || exit 97; eval "$s"'
  return run('bash', ['-lc', wrapped, 'bash', String(bashrc), String(script)], { timeoutMs })
}

export function run(cmd, args, { signal, timeoutMs = 30000 } = {}) {
  return new Promise((res) => {
    let settled = false
    const done = (v) => { if (!settled) { settled = true; res(v) } }
    let child
    try {
      child = execFile(cmd, args, { timeout: timeoutMs, signal, maxBuffer: 4 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }, (err, stdout, stderr) => {
        done({
          ok: !err,
          code: err && typeof err.code === 'number' ? err.code : 0,
          stdout: stdout || '',
          stderr: stderr || '',
          error: err ? String((err && err.message) || err) : null,
          killed: !!(err && err.killed),
          signal: err && err.signal ? String(err.signal) : null,
        })
      })
    } catch (e) {
      done({ ok: false, code: -1, stdout: '', stderr: '', error: String((e && e.message) || e) })
      return
    }
    child.on('error', (e) => done({ ok: false, code: -1, stdout: '', stderr: '', error: String((e && e.message) || e) }))
  })
}

export function stripComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
}

export function dictEntry(text, key) {
  const re = new RegExp('\\b' + key + '\\b\\s+([^;]+);')
  const m = stripComments(text).match(re)
  return m ? m[1].trim() : null
}

/** Path plus how it was resolved, so an answer can trace itself (K2). */
/**
 * The directory this session works in, learned from DSH on the first tool call.
 *
 * `caseRoots` is a profile setting: the place the user pointed the plugin at once,
 * possibly months ago and possibly another project. A relative path in a message
 * means "here", where the session is — the same directory the file sandbox allows
 * — and only a session that has no directory at all falls back to `caseRoots[0]`.
 */
let sessionCwd = null

/** Remember where the session is (idempotent; cheap to call on every tool call). */
export function setSessionCwd(dir) {
  if (typeof dir !== 'string' || !dir.startsWith('/')) return false
  if (sessionCwd === dir) return false
  sessionCwd = dir
  return true
}

export function getSessionCwd() {
  return sessionCwd
}

/** Forget the session directory (tests, and a host that switches workspace). */
export function resetSessionCwd() {
  sessionCwd = null
}

function pathBases(cfg) {
  const configured = Array.isArray(cfg.caseRoots) && cfg.caseRoots.length ? cfg.caseRoots : [process.cwd()]
  return sessionCwd ? [sessionCwd, ...configured] : configured
}

export function resolveCaseInfo(cfg, p) {
  if (isAbsolute(String(p || ''))) return { path: p, resolvedFrom: { kind: 'absolute', input: p } }
  const bases = pathBases(cfg)
  const root = bases[0]
  return {
    path: resolve(root, String(p || '')),
    resolvedFrom: {
      kind: sessionCwd ? 'sessionCwd' : Array.isArray(cfg.caseRoots) && cfg.caseRoots.length ? 'caseRoot' : 'cwd',
      root,
      input: p,
      ...(sessionCwd && bases.length > 1 ? { fallbackRoots: bases.slice(1) } : {}),
    },
  }
}

export function resolveCase(cfg, p) {
  if (!p) return ''
  if (isAbsolute(p)) return p
  return resolve(pathBases(cfg)[0], p)
}

export function inferCaseDir(cfg, logPath, explicit) {
  if (explicit) {
    const d = resolveCase(cfg, explicit)
    if (d && existsSync(join(d, 'system', 'controlDict'))) return d
  }
  let d = dirname(logPath)
  for (let i = 0; i < 4 && d && d !== dirname(d); i += 1) {
    if (existsSync(join(d, 'system', 'controlDict'))) return d
    d = dirname(d)
  }
  return null
}

export function topLevelKeys(text) {
  const keys = []
  let depth = 0
  for (const line of String(text).split('\n')) {
    const t = line.trim()
    // A key line is `name value;`, `name` (block header on its own line) or `name {`.
    const m = depth === 0 ? /^(\w+)(?=\s|$|\{)/.exec(t) : null
    if (m && !/^(FoamFile|include|includeEtc|libs)$/.test(m[1])) keys.push(m[1])
    depth += (line.match(/{/g) || []).length - (line.match(/}/g) || []).length
  }
  return [...new Set(keys)]
}

export function dirSize(dir) {
  let total = 0
  const stack = [dir]
  while (stack.length) {
    const d = stack.pop()
    let entries = []
    try { entries = readdirSync(d, { withFileTypes: true }) } catch { continue }
    for (const e of entries) {
      const full = join(d, e.name)
      if (e.isDirectory()) stack.push(full)
      else { try { total += statSync(full).size } catch {} }
    }
  }
  return total
}

export function rootFor(cfg, dist) {
  const d = dist || cfg.defaultDistribution
  if (d && cfg.foamRoots && cfg.foamRoots[d]) return String(cfg.foamRoots[d])
  if (cfg.foamRoot) return String(cfg.foamRoot)
  if (cfg.foamRoots) { const k = Object.keys(cfg.foamRoots)[0]; if (k) return String(cfg.foamRoots[k]) }
  return ''
}

export function bashrcFor(cfg, dist) {
  const d = dist || cfg.defaultDistribution
  if (d && cfg.foamBashs && cfg.foamBashs[d]) return String(cfg.foamBashs[d])
  const root = rootFor(cfg, dist)
  if (!d && cfg.openfoamBash) return String(cfg.openfoamBash)
  return root ? join(root, 'etc/bashrc') : ''
}

export function bashrcOf(cfg) {
  return bashrcFor(cfg, '')
}

/**
 * The log argument accepts both spellings: `log_path` (run tools) and `path`
 * (residual_series). A wrong name must not degrade into an empty path.
 */
export function pickLogPath(args = {}) {
  for (const key of ['log_path', 'path']) {
    const value = args ? args[key] : undefined
    if (typeof value === 'string' && value.trim()) return { path: value.trim(), key }
  }
  const keys = Object.keys(args || {})
  return {
    error: `log_path (alias: path) is required — accepted names: log_path, path; got: ${keys.length ? keys.join(', ') : '(no arguments)'}`,
  }
}

/** Hint appended to "case not found": which roots were searched. */
export function caseLookupHint(cfg) {
  const bases = pathBases(cfg)
  const root = bases[0]
  const extra = bases.slice(1)
  return ` (relative paths resolve against ${root}${extra.length ? `; also searched: ${extra.join(', ')}` : ''}${sessionCwd ? ' — the session workspace' : ' — configured caseRoots (no session directory known)'})`
}

export function validateConfig(cfg) {
  const warnings = []
  if (cfg.foamRoot && !existsSync(cfg.foamRoot)) warnings.push('foamRoot does not exist: ' + cfg.foamRoot)
  for (const [k, v] of Object.entries(cfg.foamRoots || {})) {
    if (v && !existsSync(v)) warnings.push('foamRoots.' + k + ' does not exist: ' + v)
  }
  const bash = bashrcOf(cfg)
  if (bash && !existsSync(bash)) warnings.push('openfoamBash does not exist: ' + bash)
  if (cfg.pythonPath && !existsSync(cfg.pythonPath)) warnings.push('pythonPath does not exist: ' + cfg.pythonPath)
  if (cfg.paraviewPython && !existsSync(cfg.paraviewPython)) warnings.push('paraviewPython does not exist: ' + cfg.paraviewPython)
  if (cfg.caseRoots && !Array.isArray(cfg.caseRoots)) warnings.push('caseRoots must be an array of paths')
  if (cfg.remoteHosts && !Array.isArray(cfg.remoteHosts)) warnings.push('remoteHosts must be an array of SSH hosts')
  if (Array.isArray(cfg.remoteHosts)) {
    for (const h of cfg.remoteHosts) {
      const text = String(h == null ? '' : h).trim()
      if (!text || text.startsWith('-') || /[\s\0\r\n]/.test(text)) warnings.push(`remoteHosts entry "${String(h)}" is not a valid SSH host`)
    }
  }
  if (cfg.enforceWorkspaceLayout && !['off', 'warn', 'deny'].includes(String(cfg.enforceWorkspaceLayout))) {
    warnings.push("enforceWorkspaceLayout must be off, warn or deny (got '" + cfg.enforceWorkspaceLayout + "')")
  }
  return warnings
}

export function sourceRoots(cfg) {
  const roots = []
  if (Array.isArray(cfg.allowedReadRoots)) roots.push(...cfg.allowedReadRoots)
  const foamRoot = rootFor(cfg, '')
  if (foamRoot) {
    roots.push(join(foamRoot, 'src'), join(foamRoot, 'applications'), join(foamRoot, 'etc', 'codeTemplates'))
  }
  return roots
}

export function resolveSource(cfg, p) {
  const roots = sourceRoots(cfg).map((r) => resolve(r))
  if (!roots.length) return { ok: false, error: 'no source roots configured (set foamRoot)' }
  if (isAbsolute(p)) {
    const abs = resolve(p)
    const ok = roots.some((r) => abs === r || abs.startsWith(r + sep))
    return ok ? { ok: true, path: abs } : { ok: false, error: `outside allowed source roots: ${abs}` }
  }
  // `src/` is the first root, but a path like `applications/modules/…` is relative
  // to the install, not to `src/`. Try the install root first, then every root, so
  // a file that exists is found instead of being reported as `/src/applications/…`.
  const foamRoot = rootFor(cfg, '')
  const tried = [...(foamRoot ? [resolve(foamRoot, p)] : []), ...roots.map((r) => resolve(r, p))]
  const hit = tried.find((abs) => existsSync(abs))
  return { ok: true, path: hit || tried[0] }
}

/**
 * The roots a read-only source tool may look in.
 *
 * `install` is the OpenFOAM tree (the default and the original scope), and
 * `workspace` is the configured `caseRoots` — the place where a user's own
 * library, solver or case source lives, which the installation-scoped tools
 * could not reach at all (a library repository is not inside `$FOAM_SRC`, so
 * every read answered "outside allowed source roots").
 *
 * A third form, a path, is accepted only when it lies inside one of those
 * roots: a read tool that accepts any absolute path is a file-exfiltration
 * surface, not a convenience.
 */
export function sourceScopeRoots(cfg, scope) {
  const want = String(scope || 'install').trim() || 'install'
  const workspace = (Array.isArray(cfg.caseRoots) ? cfg.caseRoots : []).map((r) => resolve(String(r)))
  const install = sourceRoots(cfg).map((r) => resolve(r))
  const extra = (Array.isArray(cfg.allowedReadRoots) ? cfg.allowedReadRoots : []).map((r) => resolve(String(r)))
  if (want === 'install') {
    if (!install.length) return { ok: false, error: 'no source roots configured (set foamRoot)' }
    return { ok: true, scope: 'install', roots: install }
  }
  if (want === 'workspace') {
    if (!workspace.length) return { ok: false, error: 'no workspace roots configured (set caseRoots)' }
    return { ok: true, scope: 'workspace', roots: workspace }
  }
  const abs = resolve(want)
  const allowed = [...install, ...workspace, ...extra]
  const inside = allowed.some((r) => abs === r || abs.startsWith(r + sep))
  if (!inside) {
    return {
      ok: false,
      error: `root must be "install", "workspace" or a path inside a configured root: ${abs}`,
      roots: allowed,
    }
  }
  if (!existsSync(abs)) return { ok: false, error: `root does not exist: ${abs}` }
  return { ok: true, scope: 'path', roots: [abs] }
}

/**
 * Resolve a path for a read-only source tool inside a scope (see
 * `sourceScopeRoots`). A relative path is tried against every root of the scope
 * and the first existing candidate wins, so `mixtures/…` works without the user
 * knowing which root it sits under.
 */
export function resolveScoped(cfg, p, scope) {
  const sc = sourceScopeRoots(cfg, scope)
  if (!sc.ok) return sc
  const raw = String(p || '')
  if (!raw) return { ok: false, error: 'path is required' }
  // The installation keeps its own resolver: it tries the install root before the
  // `src/` root, which is why `applications/modules/…` resolves at all.
  if (sc.scope === 'install') return { ...resolveSource(cfg, raw), scope: 'install' }
  if (isAbsolute(raw)) {
    const abs = resolve(raw)
    const inside = sc.roots.some((r) => abs === r || abs.startsWith(r + sep))
    if (!inside) return { ok: false, error: `outside the ${sc.scope} roots: ${abs}`, roots: sc.roots }
    return { ok: true, path: abs, scope: sc.scope }
  }
  const tried = sc.roots.map((r) => resolve(r, raw))
  const hit = tried.find((abs) => existsSync(abs))
  return { ok: true, path: hit || tried[0], scope: sc.scope }
}

export function walk(root, onFile, maxFiles = 50000) {
  let n = 0
  const stack = [root]
  while (stack.length && n < maxFiles) {
    const d = stack.pop()
    let entries
    try { entries = readdirSync(d, { withFileTypes: true }) } catch { continue }
    for (const e of entries) {
      if (e.name === '.' || e.name === '..') continue
      const p = join(d, e.name)
      if (e.isDirectory()) stack.push(p)
      else if (e.isFile()) {
        n++
        if (onFile(p) === false) return
      }
    }
  }
}

// A solver log line is `Time = 0.071s`, and a parallel or multi-region log
// indents it (`      Time = 0.071s`) and may prefix the rank (`[0] Time = ...`).
// The unanchored /^Time = / form silently counted zero steps in every such log.
const TIME_LINE = /^\s*(?:\[\d+\]\s*)?Time\s*=/
const TIME_LINE_ANYWHERE = /^\s*(?:\[\d+\]\s*)?Time\s*=/gm
/** The time value of an already trimmed matching line. */
export const TIME_VALUE = /^\s*(?:\[\d+\]\s*)?Time\s*=\s*([0-9.eE+-]+)s?\s*$/

/**
 * Count time steps over the whole log without loading it: a solver log can be
 * hundreds of megabytes, while the verifiers read only the tail. Costs ~0.2 s
 * per 100 MB on a warm page cache; the budget bounds a cold network mount.
 */
export function countTimeSteps(filePath, { maxBytes = 8 * 1024 * 1024 * 1024, budgetMs = 4000 } = {}) {
  let fd
  try { fd = openSync(filePath, 'r') } catch { return { count: 0, bytes: 0, truncated: false, budgetExceeded: false } }
  const started = Date.now()
  const chunk = Buffer.alloc(4 * 1024 * 1024)
  let count = 0
  let bytes = 0
  let carry = ''
  let budgetExceeded = false
  try {
    for (;;) {
      if (bytes >= maxBytes || Date.now() - started > budgetMs) { budgetExceeded = true; break }
      let read = 0
      try { read = readSync(fd, chunk, 0, chunk.length, bytes) } catch { break }
      if (!read) break
      const text = carry + chunk.toString('utf8', 0, read)
      // A line may be split across chunks: keep the last partial line for the next round.
      const cut = text.lastIndexOf('\n')
      const body = cut >= 0 ? text.slice(0, cut + 1) : ''
      carry = cut >= 0 ? text.slice(cut + 1) : text
      count += (body.match(TIME_LINE_ANYWHERE) || []).length
      bytes += read
      if (cut < 0) continue
    }
    if (carry) count += (TIME_LINE.test(carry) ? 1 : 0)
  } finally {
    try { closeSync(fd) } catch {}
  }
  return { count, bytes, truncated: false, budgetExceeded }
}

export const HERE = fileURLToPath(new URL('.', import.meta.url))

const STALL_MS = 10 * 60 * 1000

// --- durable solver runs -------------------------------------------------
// Each case keeps its own registry next to itself (`<case>/.openfoam-runs`), so
// a run never lands in an unrelated project. `runsDir` pins one directory when a
// user wants a single place; discovery scans the case roots for case-local
// registries (bounded depth) and remembers every directory it has written to.

const RUN_DIR_BY_ID = new Map()

/** Registry directory for a run of `caseDir` (falls back to the first case root). */
export function runsDirOf(cfg, caseDir) {
  if (cfg.runsDir) return cfg.runsDir
  if (caseDir) return join(caseDir, '.openfoam-runs')
  const root = sessionCwd || (Array.isArray(cfg.caseRoots) && cfg.caseRoots.length ? cfg.caseRoots[0] : process.cwd())
  return join(root, '.openfoam-runs')
}

function collectRunsDirs(dir, depth, out, budget) {
  if (depth < 0 || budget.left <= 0) return
  let entries
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
  for (const e of entries) {
    if (!e.isDirectory()) continue
    if (e.name === '.openfoam-runs') { out.add(join(dir, e.name)); continue }
    if (e.name.startsWith('.') || e.name === 'node_modules') continue
    budget.left -= 1
    if (depth > 0) collectRunsDirs(join(dir, e.name), depth - 1, out, budget)
  }
}

/** Every registry directory this configuration can own. */
export function runsDirsOf(cfg) {
  const out = new Set(RUN_DIR_BY_ID.values())
  if (cfg.runsDir) { out.add(cfg.runsDir); return [...out] }
  const roots = [...new Set([
    ...(sessionCwd ? [sessionCwd] : []),
    ...(Array.isArray(cfg.caseRoots) ? cfg.caseRoots : []),
    process.cwd(),
  ])]
  const budget = { left: 4000 }
  for (const root of roots) {
    out.add(join(root, '.openfoam-runs'))
    collectRunsDirs(root, 3, out, budget)
  }
  return [...out]
}

/**
 * Locate the directory that holds run `id`.
 *
 * The registry scan only reaches `caseRoots` and the working directory, three
 * levels deep, so a run whose case lives elsewhere was reported as "no such run"
 * even though `<case>/.openfoam-runs/<id>.json` was right there. `opts.casePath`
 * (or `opts.runsDir`) is looked up first and wins.
 */
function findRunDir(cfg, id, opts = {}) {
  const cached = RUN_DIR_BY_ID.get(id)
  if (cached) return cached
  const hint = opts.runsDir || (opts.casePath ? runsDirOf(cfg, opts.casePath) : null)
  if (hint) {
    try {
      if (existsSync(join(hint, id + '.json'))) { RUN_DIR_BY_ID.set(id, hint); return hint }
    } catch {}
  }
  for (const dir of runsDirsOf(cfg)) {
    try {
      if (existsSync(join(dir, id + '.json'))) { RUN_DIR_BY_ID.set(id, dir); return dir }
    } catch {}
  }
  return null
}

/** Forget cached run locations (tests and long-lived hosts after a registry move). */
export function resetRunDirCache() { RUN_DIR_BY_ID.clear() }

function ensureRunsDir(cfg, caseDir) {
  const d = runsDirOf(cfg, caseDir)
  mkdirSync(d, { recursive: true })
  return d
}

function runLogPathIn(dir, id) { return join(dir, id + '.log') }

export function runLogPath(cfg, id, opts = {}) {
  const dir = findRunDir(cfg, id, opts)
  // A run started with `logName` logs to that name, not to <id>.log. Reading the
  // recorded path first is what makes a restarted host see the run's own log
  // instead of an empty file: status, lastTime and the verdict all come from it.
  const recorded = dir ? readRun(cfg, id, opts)?.log : null
  if (typeof recorded === 'string' && recorded.length > 0 && (!dir || recorded.startsWith(dir))) return recorded
  return dir ? runLogPathIn(dir, id) : runLogPathIn(runsDirOf(cfg), id)
}

export function readRun(cfg, id, opts = {}) {
  const dir = findRunDir(cfg, id, opts)
  if (!dir) return null
  try { return JSON.parse(readFileSync(join(dir, id + '.json'), 'utf8')) } catch { return null }
}

export function writeRun(cfg, run) {
  const dir = run.runsDir || RUN_DIR_BY_ID.get(run.id) || runsDirOf(cfg, run.casePath)
  mkdirSync(dir, { recursive: true })
  run.runsDir = dir
  const p = join(dir, run.id + '.json')
  const tmp = p + '.tmp'
  writeFileSync(tmp, JSON.stringify(run, null, 2))
  renameSync(tmp, p)
  RUN_DIR_BY_ID.set(run.id, dir)
}

/**
 * A run registered on another machine (or started by hand outside the plugin).
 * Its PID/log are not addresses in this process's world: local pidAlive(),
 * process-group signals and local log reads must never be applied to it.
 */
export function isRemoteRunRecord(r) {
  return !!(r && (r.origin === 'external' || r.transport === 'ssh' || r.site || r.host || r.remoteLog))
}

/**
 * Ranks this plugin currently holds on THIS host: every local run record still
 * marked running, stopping or stalled. Read from the registry, not from the
 * process table — a session cannot enumerate the host's processes, but it can
 * read its own records. External/remote runs do not consume this host's ranks.
 */
export function runningRanks(cfg) {
  const runs = []
  for (const id of listRunIds(cfg)) {
    try {
      const r = readRun(cfg, id)
      if (r && !isRemoteRunRecord(r)) runs.push(r)
    } catch { /* a broken record is not a rank */ }
  }
  return busyRanks(runs)
}

/**
 * Forget the registry directories this process has written or found. A test needs
 * it (each temp workspace would otherwise inherit the previous one's dirs), and a
 * session that moved a case tree uses it to drop a stale path.
 */
export function resetRunDirs() {
  RUN_DIR_BY_ID.clear()
}

export function listRunIds(cfg) {
  const ids = new Set()
  for (const dir of runsDirsOf(cfg)) {
    try {
      for (const f of readdirSync(dir)) if (f.endsWith('.json')) ids.add(f.slice(0, -5))
    } catch {}
  }
  return [...ids]
}

/**
 * Is any member of the process group alive?
 *
 * `spawnFoamLog` starts the run with `detached: true`, so the leader is a session
 * and process-group leader and its pid IS the pgid: `mpirun`, its daemons and every
 * rank sit in that group. Signalling the leader alone leaves the ranks running when
 * the leader dies without forwarding the signal (measured: SIGKILL to `mpirun` left
 * two `foamRun` processes alive, and `pidAlive` then said the run was over while
 * they kept writing to the log).
 */
function groupAlive(pgid) {
  const g = Number(pgid)
  if (!Number.isInteger(g) || g <= 1) return false
  try {
    process.kill(-g, 0)
    return true
  } catch (e) {
    // EPERM means "exists, but not ours" — still alive.
    return e && e.code === 'EPERM'
  }
}

/**
 * Which processes of this machine still hold `path` open (Linux /proc)?
 *
 * The ranks of an `mpirun` launch inherit the log redirect, so the log file is a
 * better handle on a run than its pid: the leader can be reaped while four ranks
 * keep solving and keep writing. A zombie holds no descriptor and is therefore not
 * reported — a run that only left zombies behind is finished.
 */
function processesHolding(path) {
  if (!path || !existsSync('/proc')) return []
  const out = []
  let dirs = []
  try { dirs = readdirSync('/proc') } catch { return [] }
  for (const d of dirs) {
    if (!/^\d+$/.test(d)) continue
    let fds = []
    try { fds = readdirSync(`/proc/${d}/fd`) } catch { continue }
    for (const fd of fds) {
      let target = ''
      try { target = readlinkSync(`/proc/${d}/fd/${fd}`) } catch { continue }
      if (target === path) {
        out.push(Number(d))
        break
      }
    }
  }
  return out
}

/** Signal the whole group; fall back to the leader when there is no group. */
function killGroup(pgid, signal) {
  const g = Number(pgid)
  if (Number.isInteger(g) && g > 1) {
    try {
      process.kill(-g, signal)
      return true
    } catch {}
  }
  try {
    process.kill(g, signal)
    return true
  } catch {
    return false
  }
}

/**
 * Is this pid still a working process?
 *
 * `kill(pid, 0)` is not enough: it succeeds for a ZOMBIE, and the ranks of an
 * OOM-killed run stay zombies until their parent reaps them. A dead run was
 * therefore reported as "stalled (pid alive, t = 0.15)" long after `ps` was empty
 * and nobody could say why nothing advanced. /proc knows the difference.
 */
function pidAlive(pid) {
  if (!pid) return false
  if (existsSync('/proc/self/stat')) {
    let stat = ''
    try { stat = readFileSync(`/proc/${pid}/stat`, 'utf8') } catch (e) {
      // No such process. An unreadable one (EPERM) is alive but not ours.
      return e && e.code === 'EACCES'
    }
    const close = stat.lastIndexOf(')')
    if (close > 0) {
      const state = stat.slice(close + 2, close + 3)
      if (state === 'Z' || state === 'X' || state === 'x') return false
    }
    return true
  }
  try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' }
}

/**
 * Resident memory of every process in the group, in kB.
 *
 * A run that dies of memory exhaustion leaves no trace in its own log: the ranks
 * are killed by the kernel and the log simply stops. Peak RSS per rank is the
 * number that tells a user whether the next attempt needs fewer cells, and it
 * only exists while the processes do — so it is sampled during the run.
 */
function groupPeakRss(pid) {
  const leader = Number(pid)
  if (!Number.isInteger(leader) || leader <= 0 || !existsSync('/proc')) return null
  let dirs = []
  try { dirs = readdirSync('/proc') } catch { return null }
  let total = 0
  let n = 0
  let worst = 0
  for (const d of dirs) {
    if (!/^\d+$/.test(d)) continue
    let stat = ''
    try { stat = readFileSync(`/proc/${d}/stat`, 'utf8') } catch { continue }
    const close = stat.lastIndexOf(')')
    if (close < 0) continue
    const rest = stat.slice(close + 2).split(' ')
    // pgrp is field 5 after the comm field, i.e. index 2 in `rest`
    const pgrp = Number(rest[2])
    if (pgrp !== leader && Number(d) !== leader) continue
    const state = stat.slice(close + 2, close + 3)
    if (state === 'Z') continue
    let status = ''
    try { status = readFileSync(`/proc/${d}/status`, 'utf8') } catch { continue }
    const rss = /VmHWM:\s*(\d+)\s*kB/.exec(status)
    if (!rss) continue
    const kb = Number(rss[1])
    total += kb
    worst = Math.max(worst, kb)
    n += 1
  }
  if (!n) return null
  return { ranks: n, totalKB: total, maxKB: worst }
}

/**
 * Did the kernel kill something for memory at about this time?
 *
 * `dmesg` is readable without privileges on most systems and empty otherwise: an
 * unreadable ring buffer is "no evidence", never "no OOM", so the caller only
 * reports it when it finds a line.
 */
export function oomEvidence({ sinceMs = 0, limit = 12 } = {}) {
  try {
    const text = execFileSync('dmesg', ['--ctime'], { encoding: 'utf8', timeout: 4000, stdio: ['ignore', 'pipe', 'ignore'] })
    const hits = text.split(/\r?\n/).filter((l) => /Out of memory: Killed process|oom-kill:|Out of memory: Kill process/.test(l))
    return hits.slice(-limit)
  } catch {
    return []
  }
}

function logTailFile(cfg, id, n = 4000, opts = {}) {
  const r = readLogTail(runLogPath(cfg, id, opts), Math.max(n, 65536))
  return r.text ? r.text.slice(-n) : ''
}

function logMtime(cfg, id, opts = {}) {
  try { return statSync(runLogPath(cfg, id, opts)).mtimeMs } catch { return 0 }
}

// A multi-region log ends with `End`, an empty line and `Finalising parallel run`,
// so requiring the *last* line to be `End` reported every finished CHT run as
// interrupted. Any of the closing lines counts.
export function logFinished(cfg, id, opts = {}) {
  const t = logTailFile(cfg, id, 16000, opts)
  const lines = t.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
  return lines.slice(-6).some((l) => l === 'End')
}

/** What the log itself says, independently of the registry record. */
export function logState(cfg, id, opts = {}) {
  const t = logTailFile(cfg, id, 16000, opts)
  if (!t) return null
  const lines = t.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
  const last = lines.slice(-6)
  if (last.some((l) => l === 'End')) return 'finished'
  if (last.some((l) => /^--> FOAM FATAL|Floating point exception|exited on signal|Segmentation fault/i.test(l))) return 'failed'
  return 'running'
}

// Reconcile the on-disk registry after a restart: a run whose pid is gone, or whose
// log reached `End` while we were not watching, is settled here.

export function reconcileAll(cfg) {
  for (const id of listRunIds(cfg)) {
    const r = readRun(cfg, id)
    if (!r || r.status !== 'running' || isRemoteRunRecord(r)) continue
    if (r.wallLimitS && Date.now() >= Number(r.wallDeadline || 0) && !r.wallLimitFired) {
      r.wallLimitFired = true
      try { writeRun(cfg, r) } catch {}
      try { stopRun(cfg, id, { reason: 'wall-limit' }) } catch {}
      continue
    }
    if (logFinished(cfg, id)) {
      r.status = 'success'
      r.endedAt = logMtime(cfg, id) || Date.now()
    } else if (!pidAlive(r.pid)) {
      r.status = 'interrupted'
      r.endedAt = logMtime(cfg, id) || Date.now()
    }
    try { writeRun(cfg, r) } catch {}
  }
}

export const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * A caller-chosen log name stays a plain file name inside the run directory:
 * no directories, no traversal, an extension that is honest about being a log.
 */
export function safeLogName(name) {
  const base = String(name || '').trim()
  if (!base) return null
  if (base.includes('/') || base.includes('\\') || base.startsWith('.')) return null
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(base)) return null
  return base.endsWith('.log') ? base : base + '.log'
}

export function startSolverRun(cfg, dir, argvOrCommand, bash, { env, libPaths, logName, owner, wallLimitS } = {}) {
  const runsDir = ensureRunsDir(cfg, dir)
  const id = 'run' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
  const log = logName ? join(runsDir, logName) : runLogPathIn(runsDir, id)
  const argv = Array.isArray(argvOrCommand)
    ? argvOrCommand.map(String)
    : splitCommandArgs(String(argvOrCommand)).words
  // Empty the log BEFORE the launch, not when the solver starts writing.
  // The wrapper sources a bashrc first, which takes a second; until then the old
  // file is still on disk, and a reused `logName` made the first snapshot read the
  // PREVIOUS run's `End` and declare the new run finished at t of the old one
  // (measured: status success, lastTime 0.5, 0 bytes written by the new run).
  try { writeFileSync(log, '') } catch {}
  const e = foamEnv({ env, libPaths, envAllow: cfg.envAllow })
  const child = spawnFoamLog(argv, { bashrc: bash, dir, logPath: log, envInfo: e })
  const startedAt = Date.now()
  const limit = Number(wallLimitS) > 0 ? Number(wallLimitS) : null
  const run = {
    id, casePath: dir, runsDir, command: argv.join(' '), argv, pid: child.pid, startedAt, status: 'running', log,
    // `detached: true` makes the leader its own process-group leader, so this is
    // the handle that reaches mpirun's ranks when the leader itself is gone.
    pgid: child.pid,
    // The owner is what lets a restarted host adopt the run and still notify
    // somebody: a job object does not survive the process, the record does.
    ...(owner ? { owner: String(owner) } : {}),
    ...(e.ok && e.extraLibPath ? { extraLibPath: e.extraLibPath } : {}),
    // Names only: a value may be a path, but the record is a log-adjacent file and
    // the keys are what a reader needs to know which switches were in force.
    ...(e.ok && Object.keys(e.vars || {}).length ? { envKeys: Object.keys(e.vars) } : {}),
    ...(limit ? { wallLimitS: limit, wallDeadline: startedAt + limit * 1000 } : {}),
  }
  writeRun(cfg, run)
  child.unref()
  // The limit covers the case where nobody polls: a long solver run otherwise
  // keeps the machine busy until someone notices.
  if (limit) {
    const timer = setTimeout(() => {
      try {
        const cur = readRun(cfg, id)
        if (cur && cur.status === 'running') stopRun(cfg, id, { reason: 'wall-limit', casePath: dir })
      } catch {}
    }, limit * 1000)
    if (typeof timer.unref === 'function') timer.unref()
  }
  return run
}

function remoteRunSnapshot(r) {
  const declared = String(r.status || 'running')
  const verified = r.verified === true
  // A registered remote run is not observed by this host. Until an SSH probe
  // confirms it, `running` is only the declared state: report `unverified` so
  // the reader cannot mistake it for a locally checked live process.
  const status = declared === 'running' && !verified ? 'unverified' : declared
  const startedAt = Number(r.startedAt) || null
  const endedAt = Number(r.endedAt) || null
  return {
    runId: r.id,
    casePath: r.casePath,
    command: r.command || null,
    status,
    declaredStatus: declared,
    verified,
    statusSource: r.statusSource || 'declared',
    remote: true,
    origin: r.origin || 'external',
    transport: r.transport || 'ssh',
    site: r.site || null,
    host: r.host || null,
    remoteCasePath: r.remoteCasePath || r.casePath || null,
    ...(r.remoteLog ? { remoteLog: r.remoteLog } : {}),
    pid: r.pid != null ? r.pid : null,
    pgid: r.pgid != null ? r.pgid : null,
    running: status === 'running',
    startedAt,
    durationMs: startedAt ? ((endedAt || Date.now()) - startedAt) : null,
    ...(r.lastTime != null ? { lastTime: r.lastTime } : {}),
    ...(r.lastSeen ? { lastSeen: r.lastSeen } : {}),
    ...(r.lastProbeAt ? { lastProbeAt: r.lastProbeAt } : {}),
    ...(r.logState ? { logState: r.logState } : {}),
    ...(r.remoteAlive != null ? { remoteAlive: r.remoteAlive } : {}),
    ...(r.stoppedBy ? { stoppedBy: r.stoppedBy } : {}),
    ...(status === 'unverified'
      ? { note: 'registered externally; no SSH probe or local PID/log check was performed — status is declared, not verified' }
      : {}),
    jobId: r.jobId || null,
  }
}

export function runSnapshot(cfg, id, opts = {}) {
  let r = readRun(cfg, id, opts)
  if (!r) return null
  if (isRemoteRunRecord(r)) return remoteRunSnapshot(r)
  // The wall limit is enforced by the timer set at launch; this is the safety net
  // for a host that restarted between the deadline and the next poll. The
  // `wallLimitFired` flag is written before stopRun, so stopRun's own snapshot
  // does not re-enter this branch.
  if (r.status === 'running' && r.wallLimitS && Date.now() >= Number(r.wallDeadline || 0) && !r.wallLimitFired) {
    r.wallLimitFired = true
    try { writeRun(cfg, r) } catch {}
    stopRun(cfg, id, { ...opts, reason: 'wall-limit' })
    const fresh = readRun(cfg, id, opts)
    if (fresh) r = fresh
  }
  let status = r.status
  const alive = pidAlive(r.pid)
  // Peak RSS only exists while the ranks do. Sample it here, where a snapshot is
  // taken anyway, and keep the maximum: after an OOM kill this is the only number
  // that says "the next attempt needs fewer cells".
  if (alive) {
    try {
      const rss = groupPeakRss(r.pgid || r.pid)
      if (rss && Number(rss.maxKB) > Number(r.peakRssKB || 0)) {
        r.peakRssKB = Number(rss.maxKB)
        r.peakRssTotalKB = Number(rss.totalKB)
        r.peakRssRanks = Number(rss.ranks)
        r.peakRssAt = new Date().toISOString()
      }
    } catch {}
  }
  const tail = logTailFile(cfg, id, 4000, opts)
  if (status === 'running') {
    if (logFinished(cfg, id, opts)) { status = 'success'; r.endedAt = logMtime(cfg, id, opts) || Date.now() }
    else if (!alive) { status = 'interrupted'; r.endedAt = logMtime(cfg, id, opts) || Date.now() }
    else {
      const mtime = logMtime(cfg, id, opts)
      if (mtime && Date.now() - mtime > STALL_MS) status = 'stalled'
    }
  } else if (status === 'stopping') {
    // "the leader is gone" is not "the run is stopped": leftover ranks keep the
    // group alive, and calling it stopped hides them.
    if (!alive && !groupAlive(r.pgid || r.pid)) { status = 'stopped'; r.endedAt = Date.now() }
  }
  if (status !== r.status) { r.status = status; try { writeRun(cfg, r) } catch {} }
  // The displayed tail is short; the time scan needs a wider window, because a
  // finished CHT log ends with a closing block far away from its last `Time =` line.
  const scan = tail.length < 20000 ? logTailFile(cfg, id, 200000, opts) : tail
  const times = scan.split(/\r?\n/).map((l) => TIME_VALUE.exec(l)).filter(Boolean).map((m) => m[1])
  const endedAt = status === 'running' || status === 'stalled' ? Date.now() : (r.endedAt || Date.now())
  const fromLog = times.length ? Number(times[times.length - 1]) : null
  // The registry is a cache: a run whose process is gone but whose log says `End`
  // finished, whatever a previous host wrote into the record.
  const logSays = logState(cfg, id, opts)
  if (logSays === 'finished' && status !== 'success') {
    status = 'success'
    r.status = 'success'
    try { writeRun(cfg, r) } catch {}
  }
  // A run whose leader died but whose process group still has members is NOT over:
  // the ranks keep solving and keep writing to the log. Report it, so nobody reads
  // `interrupted` as "nothing of it is running".
  const leftoverPids = !alive && logSays !== 'finished'
    ? [...new Set([...(groupAlive(r.pgid || r.pid) ? [r.pgid || r.pid] : []), ...processesHolding(r.log).filter((pid) => pid !== process.pid)])]
    : []
  const leftover = leftoverPids.length > 0
  // The human log: one append-only run line in the owning case's journal section.
  // `journaled` on the record makes it idempotent across a restart; the journal
  // itself dedups by `run <id>`, so an old record without the flag appends once.
  if (!r.journaled && TERMINAL_RUN_STATES.has(status)) {
    try {
      appendRunEntry(r.casePath, { runId: r.id, status, lastTime: fromLog, durationMs: endedAt - r.startedAt, command: r.command })
      r.journaled = true
      writeRun(cfg, r)
    } catch { /* a journal must never break a snapshot */ }
  }
  return {
    runId: id,
    casePath: r.casePath,
    command: r.command,
    status,
    running: status === 'running' || status === 'stalled',
    ...(r.peakRssKB ? { peakRssMB: Math.round(Number(r.peakRssKB) / 1024), peakRssRanks: r.peakRssRanks || null, peakRssTotalMB: r.peakRssTotalKB ? Math.round(Number(r.peakRssTotalKB) / 1024) : null, peakRssAt: r.peakRssAt || null } : {}),
    pid: r.pid,
    pgid: r.pgid || null,
    ...(leftover
      ? {
          leftoverProcesses: true,
          leftoverPids,
          leftoverNote:
            'the run process is gone but its process group still has members (mpirun ranks outlive a leader that did not forward the signal): call openfoam_solver_stop — it signals the group — before starting another run on this machine',
        }
      : {}),
    startedAt: r.startedAt,
    durationMs: endedAt - r.startedAt,
    lastTime: fromLog,
    lastTimeFromLog: fromLog,
    logState: logSays,
    jobId: r.jobId || null,
    ...(r.stoppedBy ? { stoppedBy: r.stoppedBy } : {}),
    ...(r.wallLimitS ? { wallLimitS: r.wallLimitS, wallDeadline: r.wallDeadline } : {}),
    logTail: tail,
  }
}

export function stopRun(cfg, id, opts = {}) {
  const r = readRun(cfg, id, opts)
  if (!r) return { ok: false, error: 'no such run: ' + id }
  if (isRemoteRunRecord(r)) {
    return {
      ok: false,
      runId: id,
      error: `run ${id} is registered on ${r.site || r.host || 'a remote site'}; local stop cannot signal a process on another machine`,
      hint: 'stop it on the remote host; use openfoam_remote_probe for status/log, openfoam_solver_stop only handles local runs',
      site: r.site || null,
      host: r.host || null,
      status: 'unverified',
    }
  }
  // The leader can be gone while its ranks are not: `mpirun` killed without
  // forwarding the signal leaves every `foamRun` alive and still writing. So the
  // question is not "is the pid alive" but "is anything of this run alive".
  const pgid = Number(r.pgid || r.pid)
  const leaderAlive = pidAlive(r.pid)
  const membersAlive = groupAlive(pgid)
  // Ranks can sit outside the leader's process group (an MPI launcher may put its
  // daemons in their own session), but they still hold the log redirect.
  const holders = processesHolding(r.log).filter((pid) => pid !== process.pid)
  if (!leaderAlive && !membersAlive && !holders.length) {
    const snap = runSnapshot(cfg, id, opts)
    return { ok: true, runId: id, alreadyEnded: true, status: snap && snap.status }
  }
  killGroup(pgid, 'SIGTERM')
  for (const pid of holders) { try { process.kill(pid, 'SIGTERM') } catch {} }
  const escalated = setTimeout(() => {
    if (groupAlive(pgid)) killGroup(pgid, 'SIGKILL')
    for (const pid of processesHolding(r.log)) { try { process.kill(pid, 'SIGKILL') } catch {} }
  }, 3000)
  if (typeof escalated.unref === 'function') escalated.unref()
  r.status = 'stopping'
  if (opts.reason) r.stoppedBy = String(opts.reason)
  try { writeRun(cfg, r) } catch {}
  return {
    ok: true,
    runId: id,
    stopped: true,
    signal: 'SIGTERM',
    scope: membersAlive ? 'process group' : holders.length ? 'the processes still holding the log' : 'the run process',
    pgid,
    leaderAlive,
    signalled: [...new Set([...(membersAlive ? [pgid] : []), ...holders])],
    note: leaderAlive
      ? undefined
      : 'the run process was already gone, but its process group still held members (mpirun ranks survive a signal the leader never forwarded): they were signalled too',
  }
}

// --- geometry helpers ---

/**
 * Where this plugin may keep state across restarts.
 *
 * The installed package directory is the wrong place: `files` in package.json
 * does not ship `.experience/`, and an update replaces `node_modules/<pkg>`, so
 * anything written there is lost. DSH keeps per-bundle state under
 * `<DSH_HOME>/storages/<bundle>/`, which survives an update.
 */
export function pluginStorageDir(cfg) {
  if (cfg.storageDir) return String(cfg.storageDir)
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(home, 'storages', 'openfoam-workbench')
}

/** The legacy in-package location, read once so existing cards are not lost. */
function legacyExperienceDir() {
  return join(HERE, '..', '.experience')
}

export function experienceDirOf(cfg) {
  return cfg.experienceDir || join(pluginStorageDir(cfg), 'experience')
}

export function ensureExpDir(cfg) {
  const d = experienceDirOf(cfg)
  mkdirSync(d, { recursive: true })
  // One-time migration: v0.9.55 and earlier wrote cards into the package
  // directory, which an update replaces. Copy them across the first time the
  // new location is used, and never overwrite a card that already exists.
  try {
    if (!cfg.experienceDir) {
      const legacy = legacyExperienceDir()
      if (legacy !== d && existsSync(legacy)) {
        for (const name of readdirSync(legacy)) {
          if (!/\.json$/.test(name)) continue
          const to = join(d, name)
          if (!existsSync(to)) writeFileSync(to, readFileSync(join(legacy, name)))
        }
      }
    }
  } catch {}
  return d
}

/** Text-only tool output. */
export function textOut(v) {
  if (typeof v === 'string') return [{ type: 'text', text: v }]
  const pretty = JSON.stringify(v, null, 2)
  if (pretty.length <= 8000) return [{ type: 'text', text: pretty }]
  // Large payloads (case lists, tutorials, run lists) are token bombs: keep the
  // JSON valid-looking by compacting first, then cut with an explicit note.
  const compact = JSON.stringify(v)
  if (compact.length <= 8000) return [{ type: 'text', text: compact }]
  return [{ type: 'text', text: compact.slice(0, 8000) + `\n... (truncated: ${compact.length} chars; narrow the query)` }]
}
