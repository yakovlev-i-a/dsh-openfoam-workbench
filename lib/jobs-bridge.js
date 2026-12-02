// A solver run registered with the harness job registry (`ctx.jobs`).
//
// Why: `openfoam_run_solver_async` used to leave the host blind — the run lived
// only in the plugin's own `.openfoam-runs/` record, so nothing notified the
// agent when it finished and the only workaround was wrapping the wait in a bash
// background job. Registered as a harness job, the run gets a job id, its log
// becomes the job's output ring (`job_output`), and the settlement notice wakes
// an idle agent by itself.
//
// Deliberately narrow, because the two registries answer different questions:
//   - `ctx.jobs` owns execution: process lifetime, output, cancellation, notice;
//   - `.openfoam-runs/` stays the source of truth for physics: `t`, residuals,
//     ETA, verdict. `openfoam_solver_status` / `openfoam_run_watch` keep working.
//
// Cancellation detaches by default: closing the session or restarting the host
// tears the job down, and that must not kill a twenty-minute production run that
// the user expects to find finished. `stopOnCancel` opts into the other reading.
import { closeSync, openSync, readSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import { dictEntry, listRunIds, readRun, readText, runLogPath, runSnapshot, stopRun, writeRun } from './runtime.js'

const JOB_KIND = 'openfoam'
const TAIL_CHUNK_BYTES = 64 * 1024
const JOB_POLL_MS = 5000
// A run whose log stopped growing is `stalled` (10 min of silence in
// runtime.js), but a stalled run is neither finished nor dead: the pid lives, the
// job stays open, and nothing ever tells the agent. After this much extra silence
// the job is closed as `failed` with a detail that says what to do next.
const STALL_CLOSE_MS = 30 * 60 * 1000

/**
 * Read `maxBytes` bytes of a file at an absolute byte offset. A chunk that ends
 * mid-line is cut back to the last newline, so the ring never splits a log line
 * (and `nextOffset` stays a resume point the next read can trust).
 */
function readRange(path, from, maxBytes) {
  let fd
  try {
    fd = openSync(path, 'r')
    const buf = Buffer.allocUnsafe(maxBytes)
    const n = readSync(fd, buf, 0, maxBytes, from)
    let end = n
    if (n === maxBytes) {
      const nl = buf.lastIndexOf(0x0a, n - 1)
      if (nl > 0) end = nl + 1
    }
    return { text: buf.subarray(0, end).toString('utf8'), bytes: end }
  } catch {
    return null
  } finally {
    if (fd !== undefined) { try { closeSync(fd) } catch {} }
  }
}

/**
 * A pull source over a growing log file, in the shape the job registry asks for
 * (`read(fromByte) -> {text, nextOffset, lossy}`). A log that shrank means the
 * file was replaced, so the read restarts at zero and says the bytes before it
 * are gone rather than pretending the offset still means something.
 */
export function logTailSource(path, { maxChunk = TAIL_CHUNK_BYTES } = {}) {
  return {
    channel: 'stdout',
    read(fromByte) {
      const n = Number(fromByte)
      let from = Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
      let size = 0
      try { size = statSync(path).size } catch { return { text: '', nextOffset: from, lossy: false } }
      let lossy = false
      if (from > size) { from = 0; lossy = true }
      if (size === from) return { text: '', nextOffset: from, lossy }
      const got = readRange(path, from, Math.min(size - from, maxChunk))
      if (!got) return { text: '', nextOffset: from, lossy }
      return { text: got.text, nextOffset: from + got.bytes, lossy }
    },
  }
}

/** The registry outcome for a finished run, worded so the notice is actionable. */
/**
 * A failure notice without a reason makes the agent start from nothing. When a
 * diagnose() is supplied (one cheap log read), the fatal line and the top hints
 * ride along with the settlement, so the wake-up carries its own plan.
 */
function attachDiagnosis(outcome, diagnose) {
  if (!outcome || outcome.status !== 'failed' || typeof diagnose !== 'function') return outcome
  let d = null
  try { d = diagnose() } catch { d = null }
  if (!d || (!d.line && !d.category && !(d.steps && d.steps.length))) return outcome
  const bits = []
  if (d.line) bits.push(d.line.trim().slice(0, 200))
  else if (d.category) bits.push(String(d.category))
  return {
    ...outcome,
    detail: outcome.detail + ' — ' + bits.join(' / '),
    result: { ...(outcome.result || {}), diagnosis: d },
  }
}

export function runOutcome(snap) {
  if (!snap) return { status: 'failed', detail: 'the run disappeared from the registry' }
  if (snap.status === 'success') {
    return { status: 'completed', detail: `the log ends with End at t=${snap.lastTime == null ? '?' : snap.lastTime}` }
  }
  if (snap.status === 'stopped') return { status: 'killed', detail: 'stopped by openfoam_solver_stop' }
  if (snap.status === 'interrupted') {
    return {
      status: 'failed',
      detail: snap.logState === 'failed' ? 'the solver died — see the log tail for the fatal line' : 'the process ended without End',
    }
  }
  return { status: 'failed', detail: `the run ended in state ${snap.status}` }
}

/**
 * The case's `endTime` from `system/controlDict`, or null.
 *
 * Without it the card shows `t=0.00025` and no destination: that is 1 % of a
 * 0.02 s case and 0.03 % of a 1 s one. Read once when the job is registered, so
 * a poll costs no extra I/O. A non-numeric entry (a `$variable` expression) is
 * reported as unknown rather than echoed as if it were seconds.
 */
export function endTimeOf(casePath) {
  if (!casePath) return null
  try {
    const text = readText(join(String(casePath), 'system', 'controlDict'))
    if (text == null) return null
    const raw = dictEntry(text, 'endTime')
    if (raw == null) return null
    const n = Number(raw)
    return Number.isFinite(n) ? String(raw).trim() : null
  } catch {
    return null
  }
}

/**
 * One progress line for the host's job list: state, the physical time reached and
 * the case's target time — `running · t=0.0002 / 0.02`.
 */
export function progressLine(snap, endTime) {
  if (!snap) return 'no registry record yet'
  const t = snap.lastTime == null ? '?' : String(snap.lastTime)
  const target = endTime ? ` / ${endTime}` : ''
  return `${snap.status} · t=${t}${target}`
}

/**
 * Register a started run as a harness job.
 *
 * @returns {{ok: true, jobId: string} | {ok: false, reason: string}}
 *   `ok: false` is the graceful path — no `jobs` service (minimal profile) or no
 *   agent identity (headless call) — and the caller keeps the registry-only flow.
 */
export function startRunJob({
  jobs,
  owner,
  toolCall,
  label,
  logPath,
  runId,
  casePath,
  snapshot,
  stop,
  diagnose,
  pollMs = JOB_POLL_MS,
  stopOnCancel = false,
  stallCloseMs = STALL_CLOSE_MS,
} = {}) {
  if (!jobs || typeof jobs.start !== 'function') return { ok: false, reason: 'the DSH jobs service is not mounted' }
  if (!owner) return { ok: false, reason: 'this execution context carries no agent identity' }
  if (!logPath || typeof snapshot !== 'function') return { ok: false, reason: 'the run has no log to stream' }
  // The destination of the run, so the card can read `t=<now> / <endTime>`.
  const endTime = endTimeOf(casePath)
  let jobId
  try {
    jobId = jobs.start({
      kind: JOB_KIND,
      label: String(label || `openfoam ${runId || ''}`).slice(0, 200),
      owner,
      ...(toolCall ? { toolCall } : {}),
      output: [logTailSource(logPath)],
      run(job) {
        let settled = false
        let timer = null
        let resolveDone
        const done = new Promise((resolve) => { resolveDone = resolve })
        const settle = (outcome) => {
          if (settled) return
          settled = true
          if (timer) clearInterval(timer)
          resolveDone(outcome)
        }
        let stalledSince = null
        const tick = () => {
          let snap = null
          try { snap = snapshot() } catch {}
          // A settled job clears its progress line, so only a live run writes one.
          if (snap && snap.running && typeof job.updateProgress === 'function') {
            try { job.updateProgress(progressLine(snap, endTime)) } catch {}
          }
          if (!snap || !snap.running) {
            settle(attachDiagnosis(runOutcome(snap), diagnose))
            return
          }
          // Silence is not an ending: the solver may be inside one very long step
          // or hung. Close the job only after the grace window, and say which one
          // it might be — the registry record and the pid are still there.
          if (stallCloseMs > 0 && (snap.status === 'stalled' || snap.stalled)) {
            if (stalledSince == null) stalledSince = Date.now()
            else if (Date.now() - stalledSince >= stallCloseMs) {
              const minutes = Math.round(stallCloseMs / 60000)
              settle({
                status: 'failed',
                detail:
                  `no output for ${minutes} min: the run is stalled (pid alive, t=${snap.lastTime == null ? '?' : snap.lastTime}). ` +
                  `It may be inside one very long step or hung — check with openfoam_solver_status, ` +
                  `stop it with openfoam_solver_stop, or wait again with openfoam_run_watch.`,
              })
            }
          } else {
            stalledSince = null
          }
        }
        // The interval is intentionally referenced: a watcher that lets the host
        // go idle would never settle, and a job that never settles never wakes
        // anybody. It is cleared the moment the run ends. The first tick runs at
        // once, so a fast run settles in this same tick instead of one poll later.
        timer = setInterval(tick, pollMs)
        setImmediate(tick)
        return {
          cancel(reason) {
            if (stopOnCancel) {
              try { stop(reason) } catch {}
              settle({ status: 'killed', detail: 'stopped on job cancel' })
              return
            }
            settle({
              status: 'killed',
              detail: `the job stopped watching; the solver keeps running as ${runId || 'its run id'} — stop it with openfoam_solver_stop`,
            })
          },
          done,
        }
      },
    })
  } catch (e) {
    return { ok: false, reason: 'the job registry refused the run: ' + String((e && e.message) || e) }
  }
  if (!jobId) return { ok: false, reason: 'the job registry returned no job id' }
  return { ok: true, jobId: String(jobId) }
}

const ADOPT_LIMIT = 8

/**
 * Re-register the runs that outlived a host restart.
 *
 * A job object lives in the host process: restarting DSH (every plugin upgrade)
 * tears down the job and its poll loop while the solver keeps running, and the
 * durable record on disk is left saying `running`. Adoption closes that hole —
 * the record carries the owner, so the next process can watch the same run and
 * its `End` still wakes the agent. A run that finished while the host was down
 * settles on the first tick, which is exactly the notice nobody sent before.
 *
 * Returns `{adopted, skipped}`. Nothing here throws: a broken registry leaves the
 * plugin loaded and the tools working.
 */
export function adoptLiveRuns(cfg, jobs, { limit = ADOPT_LIMIT, onSkip } = {}) {
  const adopted = []
  const skipped = []
  if (!jobs || typeof jobs.start !== 'function') return { adopted, skipped }
  let ids = []
  try { ids = listRunIds(cfg) } catch { return { adopted, skipped } }
  for (const id of ids) {
    if (adopted.length >= limit) break
    const r = readRun(cfg, id)
    if (!r || r.status !== 'running') continue
    // The pid is deliberately not required: a run that ended while the host was
    // down still owes the agent a notice, and the first tick produces exactly it.
    if (!r.owner) {
      // Records written before v0.9.52 carry only a jobId: nobody to notify.
      skipped.push({ id, reason: 'the run record carries no owner (started before v0.9.52)' })
      continue
    }
    let logPath = r.log
    try { logPath = runLogPath(cfg, id) } catch {}
    const res = startRunJob({
      jobs,
      owner: r.owner,
      label: `${(r.argv && r.argv[0]) || 'run'} in ${basename(r.casePath || '')}`,
      logPath,
      runId: id,
      casePath: r.casePath,
      snapshot: () => runSnapshot(cfg, id),
      stop: () => stopRun(cfg, id),
      stopOnCancel: cfg.jobStopOnCancel === true,
    })
    if (!res.ok) { skipped.push({ id, reason: res.reason }); continue }
    try { writeRun(cfg, { ...r, jobId: res.jobId }) } catch {}
    adopted.push({ id, jobId: res.jobId, owner: r.owner })
  }
  if (typeof onSkip === 'function') for (const s of skipped) { try { onSkip(s) } catch {} }
  return { adopted, skipped }
}
