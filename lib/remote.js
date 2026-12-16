// Minimal, allowlisted SSH control for externally registered runs.
//
// The only remote operations are fixed probes:
//   - liveness of the registered PID / process group;
//   - tail of the registered log file.
// Host names come from `remoteHosts`; every path is shell-quoted, every SSH call
// runs with BatchMode (no password prompt) and a timeout.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { run } from './runtime.js'

const SSH_OPTIONS = [
  '-o', 'BatchMode=yes',
  '-o', 'ConnectTimeout=10',
  '-o', 'ServerAliveInterval=15',
  '-o', 'ServerAliveCountMax=1',
]

function validRemoteHost(host) {
  const h = String(host == null ? '' : host).trim()
  if (!h || h.length > 256) return false
  if (h.startsWith('-')) return false
  if (/[\s\0\r\n]/.test(h)) return false
  // user@host, host, host.example, IPv4 and bracketed IPv6
  return /^[A-Za-z0-9._@:\[\]-]+$/.test(h)
}

export function remoteHosts(cfg) {
  const list = Array.isArray(cfg && cfg.remoteHosts) ? cfg.remoteHosts : []
  return list.map((x) => String(x).trim()).filter(Boolean)
}

export function remoteHostAllowed(cfg, host) {
  const h = String(host == null ? '' : host).trim()
  return validRemoteHost(h) && remoteHosts(cfg).includes(h)
}

function shellQuote(s) {
  return "'" + String(s).replace(/'/g, "'\\''") + "'"
}

function positiveInt(v) {
  const n = Number(v)
  return Number.isInteger(n) && n > 0 ? n : null
}

function livenessCommand(runRecord) {
  const pid = positiveInt(runRecord && runRecord.pid)
  const pgid = positiveInt(runRecord && runRecord.pgid)
  const parts = []
  if (pid != null) {
    parts.push(`if kill -0 ${pid} 2>/dev/null; then echo OFW_PID_ALIVE=1; else echo OFW_PID_ALIVE=0; fi`)
  }
  if (pgid != null) {
    // `ps -eo pgid=` is POSIX enough for the remote host's own process table;
    // awk avoids grep regex and matches the numeric group exactly.
    parts.push(`if ps -eo pgid= 2>/dev/null | awk -v g=${pgid} '$1==g{f=1;exit} END{exit !f}'; then echo OFW_GROUP_ALIVE=1; else echo OFW_GROUP_ALIVE=0; fi`)
  }
  return parts.join('; ')
}

function logCommand(runRecord, bytes = 262144) {
  const log = String(runRecord && runRecord.remoteLog ? runRecord.remoteLog : '')
  if (!log || /[\0\r\n]/.test(log)) return null
  const n = Math.min(Math.max(Math.floor(Number(bytes) || 262144), 1024), 1024 * 1024)
  return `tail -c ${n} -- ${shellQuote(log)}`
}

function marker(stdout, name) {
  const m = new RegExp('OFW_' + name + '=([01])').exec(String(stdout || ''))
  return m ? m[1] === '1' : null
}

async function ssh(host, command, timeoutMs) {
  const res = await run('ssh', [...SSH_OPTIONS, host, command], { timeoutMs: timeoutMs || 20000 })
  if (res.ok) return res
  const why = res.error || res.stderr || ('ssh exited with code ' + res.code)
  return { ...res, ok: false, error: String(why).replace(/\s+/g, ' ').trim() }
}

export async function probeRemote(cfg, record, { timeoutMs = 20000, logBytes = 262144 } = {}) {
  const host = String((record && (record.host || record.site)) || '').trim()
  if (!validRemoteHost(host)) {
    return {
      ok: false,
      error: `remote host "${host}" is not a valid SSH destination`,
      hint: 'give the run a host (user@host or an SSH alias) when attaching it, and use that exact name in remoteHosts',
    }
  }
  if (!remoteHostAllowed(cfg, host)) {
    const allowed = remoteHosts(cfg)
    return {
      ok: false,
      error: `remote host "${host}" is not in remoteHosts`,
      hint: allowed.length
        ? `add "${host}" to the plugin config remoteHosts (Settings -> Plugins -> OpenFOAM Workbench -> configure); allowed now: ${allowed.join(', ')}`
        : `remoteHosts is empty: add "${host}" under Settings -> Plugins -> OpenFOAM Workbench -> configure (plugin config remoteHosts) to allow SSH probes; the run stays registered as unverified (declared status) meanwhile`,
      allowed,
      remoteHostsEmpty: allowed.length === 0,
    }
  }
  const liveCmd = livenessCommand(record)
  if (!liveCmd) return { ok: false, error: 'the run record has no pid or pgid to probe' }
  const live = await ssh(host, liveCmd, timeoutMs)
  if (!live.ok) {
    return {
      ok: false,
      stage: 'liveness',
      host,
      error: 'SSH probe failed: ' + (live.error || 'unknown error'),
      ...(live.stderr ? { stderr: String(live.stderr).trim().slice(0, 1000) } : {}),
      hint: 'check that `ssh <host> true` works without a password prompt (BatchMode) and that the host is in remoteHosts',
    }
  }
  const pidAlive = marker(live.stdout, 'PID_ALIVE')
  const groupAlive = marker(live.stdout, 'GROUP_ALIVE')
  const liveness = {
    pidAlive,
    groupAlive,
    alive: pidAlive === true || groupAlive === true,
  }
  let log = { available: false }
  if (!record.remoteLog) {
    log = { available: false, error: 'no remoteLog registered on the run record' }
  } else {
    const logCmd = logCommand(record, logBytes)
    if (!logCmd) {
      log = { available: false, error: 'remoteLog is not a single-line path' }
    } else {
      const got = await ssh(host, logCmd, timeoutMs)
      log = got.ok
        ? { available: true, text: got.stdout || '' }
        : { available: false, error: got.error || 'could not fetch the remote log' }
    }
  }
  return { ok: true, host, liveness, log }
}

// --- remote control: gate, sync, launch, stop ---------------------------------
//
// Everything above is a fixed read-only probe. The three operations below do
// change a remote machine, so they pass a second gate: host in `remoteHosts`,
// and `remoteControl` (off | ask | allow). With `ask` the operation goes through
// the DSH approval seam; with no approval service it fails closed.

/** The config switch for remote mutations: off | ask | allow (default ask). */
function remoteControlMode(cfg) {
  const m = String((cfg && cfg.remoteControl) || 'ask').toLowerCase()
  return ['off', 'ask', 'allow'].includes(m) ? m : 'ask'
}

/**
 * Gate one mutating remote operation: allowlisted host, then remoteControl.
 * @returns {Promise<{ok:boolean, error?:string, hint?:string, how?:string}>}
 */
export async function remoteControlGate(cfg, getApproval, exec, { host, tool, operation }) {
  const h = String(host == null ? '' : host).trim()
  if (!validRemoteHost(h)) return { ok: false, error: `remote host "${h}" is not a valid SSH destination`, hint: 'give an SSH alias or user@host (no spaces or shell characters)' }
  if (!remoteHostAllowed(cfg, h)) {
    const allowed = remoteHosts(cfg)
    return {
      ok: false,
      error: `remote host "${h}" is not in remoteHosts`,
      allowed,
      hint: allowed.length
        ? `allowed hosts: ${allowed.join(', ')} — add "${h}" in Settings -> Plugins -> OpenFOAM Workbench -> configure`
        : `remoteHosts is empty: add "${h}" in Settings -> Plugins -> OpenFOAM Workbench -> configure`,
    }
  }
  const mode = remoteControlMode(cfg)
  if (mode === 'off') {
    return { ok: false, error: 'remote control is disabled (remoteControl: off)', hint: "set remoteControl to 'ask' or 'allow' in Settings -> Plugins -> OpenFOAM Workbench -> configure" }
  }
  if (mode === 'allow') return { ok: true, how: 'allow' }
  const approval = typeof getApproval === 'function' ? getApproval() : null
  if (!exec || !exec.agent) {
    return { ok: false, error: 'remote control requires approval, but this execution context carries no agent identity (fail-closed)', hint: "set remoteControl to 'allow' for unattended use, or run from a normal agent turn" }
  }
  if (!approval || typeof approval.request !== 'function') {
    return { ok: false, error: 'remote control requires approval, but the DSH approval service is not mounted (fail-closed)', hint: "set remoteControl to 'allow' in Settings to run without the approval prompt, or mount the approval plugin" }
  }
  try {
    const outcome = await approval.request({ agent: exec.agent, toolName: tool, callId: exec.callId, reason: `${operation || 'remote operation'} on ${h}` })
    const value = typeof outcome === 'string' ? outcome : outcome?.type ?? outcome?.outcome
    if (value === 'allowed-once') return { ok: true, how: 'approval' }
    return { ok: false, error: `approval ${value || 'unavailable'}: no remote command was sent` }
  } catch (e) {
    return { ok: false, error: 'approval failed: ' + String((e && e.message) || e) }
  }
}

const SSH_E = 'ssh -o BatchMode=yes -o ConnectTimeout=10 -o ServerAliveInterval=15 -o ServerAliveCountMax=1'

function remotePathSafe(p) {
  const s = String(p == null ? '' : p)
  return s.startsWith('/') && !/[\0\r\n]/.test(s) && !s.trim().startsWith('-')
}

function relPathSafe(p) {
  const s = String(p == null ? '' : p).trim()
  if (!s || /[\0\r\n]/.test(s)) return false
  if (s.startsWith('/') || s.startsWith('-')) return false
  return !s.split('/').includes('..')
}

/**
 * rsync a case up to the host or chosen paths down. SSH runs in BatchMode with
 * the same fixed options as the probes; every remote path is shell-quoted.
 */
export async function syncRemote(cfg, { host, srcDir, remoteDir, direction = 'up', paths = [], delete: del = false, dryRun = false, timeoutMs = 600000 }) {
  if (!remotePathSafe(remoteDir)) return { ok: false, error: `remoteDir must be an absolute single-line path (got "${remoteDir}")` }
  const commands = []
  const runRsync = async (argv) => {
    const r = await run('rsync', argv, { timeoutMs })
    commands.push({
      command: ['rsync', ...argv].join(' '),
      ok: r.ok,
      exitCode: r.code,
      ...(r.ok ? {} : { stderr: String(r.stderr || r.error || '').slice(-2000) }),
    })
    return r
  }
  if (direction === 'up') {
    const excludes = ['.openfoam-runs', '.openfoam-changes', 'processor*', 'VTK', 'postProcessing', '*.log']
    const argv = ['-az', '--protect-args', ...(dryRun ? ['-n'] : []), ...(del ? ['--delete'] : []), '-e', SSH_E]
    for (const ex of excludes) argv.push('--exclude=' + ex)
    argv.push(String(srcDir) + '/', `${host}:${remoteDir}/`)
    const r = await runRsync(argv)
    if (!r.ok) return { ok: false, stage: 'rsync-up', host, remoteDir, error: 'rsync failed: ' + String(r.stderr || r.error || '').trim().slice(0, 1000), commands }
    return { ok: true, direction: 'up', host, remoteDir, dryRun, delete: del, excludes, commands }
  }
  if (direction !== 'down') return { ok: false, error: `unknown direction "${direction}" (up or down)` }
  const list = (Array.isArray(paths) && paths.length ? paths : ['postProcessing']).map(String)
  const bad = list.filter((p) => !relPathSafe(p))
  if (bad.length) return { ok: false, error: `paths must be relative to the case and must not contain "..": ${bad.join(', ')}` }
  for (const rel of list) {
    const localParent = join(srcDir, rel.split('/').slice(0, -1).join('/') || '.')
    try { mkdirSync(localParent, { recursive: true }) } catch { /* rsync reports a real failure below */ }
    const argv = ['-az', '--protect-args', ...(dryRun ? ['-n'] : []), '-e', SSH_E, `${host}:${remoteDir}/${rel}`, join(srcDir, rel)]
    const r = await runRsync(argv)
    if (!r.ok) return { ok: false, stage: 'rsync-down', host, remoteDir, paths: list, error: 'rsync failed for ' + rel + ': ' + String(r.stderr || r.error || '').trim().slice(0, 1000), commands }
  }
  return { ok: true, direction: 'down', host, remoteDir, paths: list, dryRun, commands }
}

/**
 * Launch a solver detached on the host: `setsid bash -lc` inside the remote
 * case, output in the log, and the new session leader's pid = process group id.
 * The command is validated by the caller against the same whitelist as a local
 * run; this function only quotes and wraps.
 */
export async function launchRemote(cfg, { host, remoteDir, command, bashrc, libPaths = [], decompose = false, multiRegion = false, logName = null, timeoutMs = 30000 }) {
  if (!remotePathSafe(remoteDir)) return { ok: false, error: `remoteDir must be an absolute single-line path (got "${remoteDir}")` }
  if (!remotePathSafe(bashrc)) return { ok: false, error: 'bashrc must be an absolute path on the host, e.g. /opt/openfoam14/etc/bashrc' }
  const libs = (Array.isArray(libPaths) ? libPaths : []).map(String)
  const badLib = libs.filter((l) => !remotePathSafe(l) || /['"`$;&|<>()\\\s]/.test(l))
  if (badLib.length) return { ok: false, error: `libPaths entries must be plain absolute directories: ${badLib.join(', ')}` }
  const app = String(command).trim().split(/\s+/)[0] || 'run'
  const safeLog = String(logName || `log.${app}.${Date.now().toString(36)}`).replace(/[^A-Za-z0-9._-]/g, '_')
  const remoteLog = remoteDir.replace(/\/+$/, '') + '/' + safeLog
  const parts = [`cd ${shellQuote(remoteDir)}`, `. ${shellQuote(bashrc)}`]
  if (libs.length) parts.push(`export LD_LIBRARY_PATH=${shellQuote(libs.join(':'))}:"\${LD_LIBRARY_PATH:-}"`)
  if (decompose) parts.push(`decomposePar${multiRegion ? ' -allRegions' : ''}`)
  parts.push(`${command} > ${shellQuote(remoteLog)} 2>&1`)
  const script = parts.join(' && ')
  const remoteCmd = `setsid bash -lc ${shellQuote(script)} < /dev/null > /dev/null 2>&1 & echo OFW_PID=$!`
  const res = await ssh(host, remoteCmd, timeoutMs)
  if (!res.ok) return { ok: false, stage: 'ssh-launch', host, error: 'SSH launch failed: ' + (res.error || 'unknown error'), ...(res.stderr ? { stderr: String(res.stderr).trim().slice(0, 1000) } : {}) }
  const m = /OFW_PID=(\d+)/.exec(String(res.stdout || ''))
  if (!m) return { ok: false, stage: 'ssh-launch', host, error: 'the launch command did not report a PID', stdout: String(res.stdout || '').trim().slice(0, 500), stderr: String(res.stderr || '').trim().slice(0, 500) }
  const pid = Number(m[1])
  return { ok: true, host, pid, pgid: pid, remoteLog, script, command }
}

/** Stop a remote run: SIGTERM to the process group, SIGKILL after a grace wait. */
export async function stopRemote(cfg, record, { graceMs = 3000, timeoutMs = 25000 } = {}) {
  const pid = positiveInt(record && record.pid)
  const pgid = positiveInt(record && record.pgid)
  if (pid == null && pgid == null) return { ok: false, error: 'the run record has no pid or pgid to stop' }
  const target = pgid != null ? `-${pgid}` : String(pid)
  const waitS = Math.max(1, Math.round(graceMs / 1000))
  const cmd = `kill -TERM -- ${target} 2>/dev/null; i=0; while [ $i -lt ${waitS} ]; do sleep 1; i=$((i+1)); if ! kill -0 ${pgid != null ? `-${pgid}` : pid} 2>/dev/null && ! ps -eo pgid= 2>/dev/null | awk -v g=${pgid != null ? pgid : pid} '$1==g{f=1;exit} END{exit !f}'; then echo OFW_STOPPED=1; exit 0; fi; done; kill -KILL -- ${target} 2>/dev/null; echo OFW_STOPPED=1`
  const res = await ssh(String(record.host || record.site || ''), cmd, timeoutMs)
  if (!res.ok) return { ok: false, stage: 'ssh-stop', host: record.host || record.site, error: 'SSH stop failed: ' + (res.error || 'unknown error'), ...(res.stderr ? { stderr: String(res.stderr).trim().slice(0, 1000) } : {}) }
  return { ok: true, host: record.host || record.site, pid, pgid, stopped: marker(res.stdout, 'STOPPED') === true }
}

/** Keep the last fetched remote log beside the run record so local tools can read it. */
export function cacheRemoteLog(record, text) {
  if (!record || !record.runsDir || !record.id) return null
  try {
    mkdirSync(record.runsDir, { recursive: true })
    const file = join(record.runsDir, String(record.id) + '.remote.log')
    writeFileSync(file, String(text == null ? '' : text))
    return file
  } catch { return null }
}
