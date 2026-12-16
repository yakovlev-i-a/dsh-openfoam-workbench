// Minimal, allowlisted SSH control for externally registered runs.
//
// The only remote operations are fixed probes:
//   - liveness of the registered PID / process group;
//   - tail of the registered log file.
// Host names come from `remoteHosts`; every path is shell-quoted, every SSH call
// runs with BatchMode (no password prompt) and a timeout.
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
