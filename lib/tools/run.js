import { cpSync, existsSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { basename } from 'node:path'
import { join } from 'node:path'
import { bashrcFor, caseLookupHint, countTimeSteps, dictEntry, foamEnv, inferCaseDir, isRemoteRunRecord, listRunIds, pickLogPath, readLogTail, readRun, readText, resolveCase, runFoam, runLogPath, runSnapshot, runningRanks, writeRun, safeLogName, scanInfo, startSolverRun, stopRun, textOut, oomEvidence } from '../runtime.js'
import { builtExeNames, caseRegions, commandAllowed, ensureFoamFile, mtimeOf, progressFrom, regionSolvers, restoreZeroDir, steadyFrom } from '../of-case.js'
import { parseCheckMesh } from '../of-engine.js'
import { ltsReport } from '../ltsreport.js'
import { startRunJob } from '../jobs-bridge.js'
import { CHEAP_APPS, capacityNote, capacityVerdict, hostCapacity, ranksRequested } from '../capacity.js'
import { parallelCapacityPrompt } from '../needs-input.js'
import { diagnoseError } from '../knowledge.js'
import { cacheRemoteLog, launchRemote, probeRemote, remoteControlGate, remoteHostAllowed, remoteHosts, stopRemote, syncRemote } from '../remote.js'
import { appendRunEntry } from '../journal.js'

// Numeric, non-zero-time directories of one directory (processor0/ or the case
// root): sorted by value, so "0.5" comes after "0.05".
function numericDirs(dir) {
  let names = []
  try { names = readdirSync(dir) } catch { return [] }
  return names
    .filter((n) => /^\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(n) && Number.isFinite(Number(n)))
    .sort((a, b) => Number(a) - Number(b))
}

// "latest" or a numeric time -> the matching reconstructPar/decomposePar flag.
function timeSelectorArg(raw) {
  const s = String(raw ?? '').trim()
  if (s === '' || s.toLowerCase() === 'latest') return { ok: true, latest: true, value: null }
  if (!/^\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(s)) {
    return { ok: false, error: `time must be "latest" or a non-negative number (got "${s}")` }
  }
  return { ok: true, latest: false, value: s }
}

// Cell count straight out of the polyMesh header note ("nPoints: … nCells: …").
function meshCells(polyMeshDir) {
  const owner = join(polyMeshDir, 'owner')
  if (!existsSync(owner)) return null
  const m = /nCells:\s*(\d+)/.exec(readText(owner).slice(0, 4096))
  return m ? Number(m[1]) : null
}

function processorDirCount(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && /^processor\d+$/.test(e.name)).length
  } catch { return 0 }
}

// Multi-region decomposition is processorN/<time>/<region> in OpenFOAM.org and
// processorN/<region>/<time> in some .com cases. Read whichever this case has:
// the time-first layout wins, and the region-first one is the fallback.
function decomposedTimes(dir, regions) {
  const timeFirst = numericDirs(join(dir, 'processor0'))
  if (timeFirst.length) return timeFirst
  for (const region of regions) {
    const regionFirst = numericDirs(join(dir, 'processor0', region))
    if (regionFirst.length) return regionFirst
  }
  return []
}

function restoreBuiltin(dir, chk, cmd) {
  if (chk.app !== 'restore0Dir') return null
  const processor = (chk.args || []).includes('-processor')
  const r = restoreZeroDir(dir, { processor })
  return { ok: r.ok, command: cmd, builtin: 'restore0Dir', ...(r.ok ? { restored: r.restored, processor } : { error: r.error }) }
}

/**
 * Kernel evidence for a run that died without saying anything.
 *
 * Only for a verdict that is already bad, and only when OpenFOAM printed no error
 * of its own: a FATAL line names its cause, a killed rank has none. An unreadable
 * ring buffer (`dmesg` needs root on some systems) yields nothing, never a claim.
 */
function oomNote(prog) {
  if (!prog || (prog.state !== 'failed' && prog.state !== 'stalled')) return null
  if (prog.firstErrorLine || (prog.errors && prog.errors.length)) return null
  let lines = []
  try { lines = oomEvidence({ limit: 5 }) } catch { lines = [] }
  if (!lines.length) return null
  return {
    lines: lines.slice(-3),
    note: 'the kernel killed a process for memory exhaustion and the log simply stops; nothing in OpenFOAM reports this. Fewer cells per rank (more processes, a coarser mesh), a lower write frequency, or a bigger machine are the levers.',
  }
}

/**
 * Capacity gate: a solver launch that asks for more ranks than the host has free
 * does not fail, it just makes everything slower. `ask` returns a question for the
 * agent to put to the user, `warn` starts the run and attaches the numbers, `off`
 * disables the gate. Cheap mesh utilities are never gated.
 */
function capacityCheck(cfg, chk, command) {
  const mode = String(cfg.capacityGate || 'ask')
  if (mode === 'off' || CHEAP_APPS.has(String(chk.app || ''))) return { mode, verdict: null, blocked: null, note: null }
  const host = hostCapacity(cfg.capacity || {})
  const verdict = capacityVerdict({ requested: ranksRequested(command), cpus: host.cpus, load1: host.load1, busy: runningRanks(cfg) })
  if (verdict.conflict && mode === 'ask') {
    return {
      mode,
      verdict,
      note: null,
      blocked: {
        ok: false,
        needs_input: parallelCapacityPrompt({ verdict, app: chk.app, command }),
        capacity: verdict,
        hint: 'reduce the ranks (mpirun -np <free>) or free the machine, then launch again; capacityGate: "warn" starts the run anyway and reports the numbers',
      },
    }
  }
  return { mode, verdict, blocked: null, note: verdict.conflict || verdict.pressured ? capacityNote(verdict) : null }
}

async function applyRemoteProbe(cfg, args) {
      const r = readRun(cfg, args.run_id, { casePath: args.casePath })
      if (!r) return { ok: false, error: 'no such run: ' + args.run_id }
      if (!isRemoteRunRecord(r)) {
        return {
          ok: false,
          error: `run ${args.run_id} is a local run; openfoam_solver_status checks it locally`,
          hint: 'openfoam_remote_probe is only for runs registered with openfoam_run_attach',
        }
      }
      const probe = await probeRemote(cfg, r)
      if (!probe.ok) return { ...probe, runId: r.id }
      const liveness = probe.liveness
      const logText = probe.log.available ? String(probe.log.text || '') : ''
      let endTime = null
      let steady = null
      try {
        steady = steadyFrom(r.casePath, caseRegions(r.casePath))
        const cd = readText(join(r.casePath, 'system', 'controlDict'))
        if (cd) endTime = Number(dictEntry(cd, 'endTime')) || null
      } catch {}
      const prog = probe.log.available
        ? progressFrom(logText, { endTime, steady, mtimeMs: Date.now(), nowMs: Date.now() })
        : null
      let status
      if (prog && prog.state === 'finished') status = 'success'
      else if (prog && prog.state === 'failed') status = 'failed'
      else if (liveness.alive) status = 'running'
      else status = 'interrupted'
      const lastTime = prog && prog.time != null ? prog.time : null
      const logState = prog
        ? (prog.state === 'finished' ? 'finished' : prog.state === 'failed' ? 'failed' : 'running')
        : null
      const wantLines = args.log_lines === undefined ? 40 : Math.min(Math.max(Math.round(Number(args.log_lines) || 0), 1), 400)
      const lines = logText.split(/\r?\n/)
      const logTail = probe.log.available ? lines.slice(-wantLines).join('\n') : undefined
      const now = new Date().toISOString()
      r.verified = true
      r.statusSource = 'ssh-probe'
      r.lastProbeAt = now
      r.verifiedAt = now
      r.remoteAlive = liveness.alive
      if (liveness.pidAlive != null) r.remotePidAlive = liveness.pidAlive
      if (liveness.groupAlive != null) r.remoteGroupAlive = liveness.groupAlive
      if (lastTime != null) r.lastTime = lastTime
      if (logState) r.logState = logState
      if (status === 'running') {
        r.status = 'running'
      } else {
        r.status = status
        if (!r.endedAt) r.endedAt = Date.now()
        if (!r.journaled) {
          try {
            appendRunEntry(r.casePath, {
              runId: r.id,
              status,
              lastTime,
              durationMs: r.endedAt - (Number(r.startedAt) || r.endedAt),
              command: r.command,
              site: r.site,
            })
            r.journaled = true
          } catch { /* the probe result must survive a read-only journal */ }
        }
      }
      const cachedLog = probe.log.available ? cacheRemoteLog(r, logText) : null
      if (cachedLog) r.remoteLogCache = cachedLog
      writeRun(cfg, r)
      return {
        ok: true,
        runId: r.id,
        casePath: r.casePath,
        site: r.site || null,
        host: probe.host,
        status,
        verified: true,
        statusSource: 'ssh-probe',
        alive: liveness.alive,
        pidAlive: liveness.pidAlive,
        groupAlive: liveness.groupAlive,
        lastProbeAt: now,
        remoteLog: r.remoteLog || null,
        ...(cachedLog ? { logFile: cachedLog } : {}),
        logAvailable: probe.log.available,
        ...(probe.log.available
          ? {
              logState,
              lastTime,
              endTime,
              logTail,
              logTailLines: wantLines,
              logTailTruncated: logTail.length < logText.length,
              ...(prog ? {
                progress: {
                  state: prog.state,
                  pass: prog.pass,
                  decision: prog.decision,
                  time: prog.time,
                  steps: prog.steps,
                  eta: prog.eta,
                  ...(prog.reason ? { reason: prog.reason } : {}),
                  ...(prog.firstErrorLine ? { firstErrorLine: prog.firstErrorLine } : {}),
                },
              } : {}),
            }
          : { logError: probe.log.error, note: 'remote liveness was checked, but the log could not be fetched' }),
      }
}

export default function runTools({ cfg, getJobs, getApproval }) {
  return [
  // --- tool: run a whitelisted OpenFOAM command ---
  {
    name: 'openfoam_run',
    description: 'Run a whitelisted OpenFOAM command inside a case directory with the OpenFOAM environment sourced: blockMesh, checkMesh, snappyHexMesh, setFields, topoSet, decomposePar, foamRun, foamMultiRun, or a solver, optionally wrapped as `mpirun -np N <app>`. Use this INSTEAD of bash for any OpenFOAM executable; a solver you built this session with openfoam_solver_build is allowed without an extraCommands entry — installed on PATH or in its binDir, in which case launch it by absolute path. Synchronous with a timeout and refuses `mpirun` — use openfoam_run_solver_async for parallel/production runs. Returns the log tail. Pass `libPaths` (or `env.LD_LIBRARY_PATH`) when the case loads its own libraries from `system/controlDict` — `openfoam_check` names the directory.',
    parameters: {
      type: 'object',
      properties: {
        casePath: { type: 'string' },
        command: { type: 'string' },
        time: { type: 'string', description: 'decomposePar only: "latest" (-latestTime) or a numeric time (-time <t>). Refused for any other command — use openfoam_reconstruct for reconstructPar.' },
        timeout_ms: { type: 'number' },
        distribution: { type: 'string', description: 'org | com' },
        env: { type: 'object', additionalProperties: { type: 'string' }, description: 'Extra environment for the command. `LD_LIBRARY_PATH` (a case can ship its own libraries outside FOAM_LIBBIN) plus any name matched by the built-in safe prefixes (FOAM_*, OMP_*, MPI_*, …) or the plugin setting envAllow. LD_PRELOAD, PATH, BASH_ENV and other loader/shell hooks are refused.' },
        libPaths: { type: 'array', items: { type: 'string' }, description: 'Shortcut for env.LD_LIBRARY_PATH: directories prepended to the library search path, e.g. the lib dir the case was built into.' },
      },
      required: ['casePath', 'command'],
    },
    output: { schema: { type: 'object' }, render: (_a, v) => textOut(v) },
    timeoutMs: 700000,
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      const dir = resolveCase(cfg, args.casePath)
      if (!dir || !existsSync(dir)) return { ok: false, error: 'case not found: ' + dir + caseLookupHint(cfg) }
      const cmd = String(args.command || '').trim()
      const chk = commandAllowed(cmd, cfg.extraCommands, cfg.envAllow, builtExeNames())
      if (!chk.ok) return { ok: false, error: chk.reason, hint: chk.hint, command: cmd, allowed: chk.allowed }
      const time = timeSelectorArg(args.time)
      const wantTime = args.time !== undefined && args.time !== null && String(args.time).trim() !== ''
      if (wantTime && !time.ok) return { ok: false, error: time.error, command: cmd }
      if (wantTime && chk.app !== 'decomposePar') {
        return { ok: false, error: `time is only applied to decomposePar (command is ${chk.app || 'unknown'})`, hint: 'for reconstructPar use openfoam_reconstruct, which takes time: "latest" or "0.05"', command: cmd }
      }
      const env = foamEnv({ env: args.env, libPaths: args.libPaths, envAllow: cfg.envAllow })
      if (!env.ok) return { ok: false, error: env.error, hint: env.hint, command: cmd }
      const builtin = restoreBuiltin(dir, chk, cmd)
      if (builtin) return builtin
      const gate = capacityCheck(cfg, chk, cmd)
      if (gate.blocked) return gate.blocked
      const bash = bashrcFor(cfg, args.distribution)
      if (!bash || !existsSync(bash)) return { ok: false, error: 'bashrc/foamRoot not configured' }
      // A synchronous tool must never start a production run: it would be killed
      // by the timeout halfway through a time step, or block the whole turn.
      if (chk.launcher) {
        return {
          ok: false,
          error: 'refusing to start an MPI (production) run from the synchronous tool',
          hint: 'use openfoam_run_solver_async for `mpirun ...` runs — it returns a runId and you can track it with openfoam_solver_status / openfoam_solve_verify',
          command: cmd,
        }
      }
      const foam = ensureFoamFile(dir)
      const argv = [...chk.argv]
      if (wantTime) {
        if (time.latest) argv.push('-latestTime')
        else argv.push('-time', time.value)
      }
      const t0 = Date.now()
      const r = await runFoam(argv, {
        bashrc: bash,
        dir,
        signal: exec && exec.signal,
        timeoutMs: Math.min(Number(args.timeout_ms) || 600000, 3600000),
        env: args.env,
        libPaths: args.libPaths,
        envAllow: cfg.envAllow,
      })
      const log = (r.stdout || '') + (r.stderr ? '\n[stderr]\n' + r.stderr : '')
      return {
        ok: r.ok, command: cmd, exitCode: r.code, killed: r.killed, durationMs: Date.now() - t0, logTail: log.slice(-4000),
        ...(env.libPaths ? { libPaths: env.libPaths } : {}),
        ...(wantTime ? { time: time.latest ? 'latest' : time.value } : {}),
        ...(chk.app === 'decomposePar' ? { processorDirs: processorDirCount(dir), processorTimes: numericDirs(join(dir, 'processor0')).slice(-8) } : {}),
        ...(r.hint ? { hint: r.hint } : {}),
        ...(gate.note ? { capacityNote: gate.note } : {}),
      }
    },
  },
  // --- tool: reconstruct a decomposed case ---
  {
    name: 'openfoam_reconstruct',
    description: 'Reconstruct a decomposed run and write the serial case: `reconstructPar -time <t>` (or -latestTime). In OpenFOAM.org 14 reconstructPar reconstructs the MESH and the fields together (it writes <t>/polyMesh); there is no reconstructParMesh binary in org, so this tool uses reconstructPar for both. A multi-region case is reconstructed with -allRegions (or region by region when `regionSolvers` is absent) and reports every region separately — without -allRegions reconstructPar silently selects only region0. Reports the reconstructed times, the cell count and the checkMesh verdict per region; `toConstant: true` copies the reconstructed mesh into constant/polyMesh (or constant/<region>/polyMesh, the previous one kept as polyMesh.bak) so the case can be re-decomposed from the refined mesh — the restart recipe after AMR. Use this instead of copying processorN/<t>/* to processorN/0/*, which drops polyMesh and fails with "Cannot find file points".',
    parameters: {
      type: 'object',
      properties: {
        casePath: { type: 'string' },
        time: { type: 'string', description: '"latest" (default) or a numeric time such as "0.05"; maps to -latestTime / -time.' },
        fields: { type: 'boolean', description: 'Reconstruct the fields as well (default true). false passes -noFields and writes only the mesh.' },
        toConstant: { type: 'boolean', description: 'Copy the reconstructed mesh into constant/polyMesh (or constant/<region>/polyMesh for a multi-region case; the previous one is kept as polyMesh.bak) — the restart recipe after AMR.' },
        distribution: { type: 'string', description: 'org | com' },
        env: { type: 'object', additionalProperties: { type: 'string' }, description: 'Extra environment (the case may load its own libraries). Same gate as openfoam_run.' },
        libPaths: { type: 'array', items: { type: 'string' }, description: 'Shortcut for env.LD_LIBRARY_PATH — the case library the dynamicMeshDict loads.' },
      },
      required: ['casePath'],
    },
    output: { schema: { type: 'object' }, render: (_a, v) => textOut(v) },
    timeoutMs: 600000,
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      const dir = resolveCase(cfg, args.casePath)
      if (!dir || !existsSync(dir)) return { ok: false, error: 'case not found: ' + dir + caseLookupHint(cfg) }
      const nProcs = processorDirCount(dir)
      if (!nProcs) {
        return { ok: false, error: 'not a decomposed case: no processor* directories in ' + dir, hint: 'run `decomposePar` first (openfoam_run command "decomposePar"); this tool reconstructs a parallel case' }
      }
      const regions = caseRegions(dir)
      const multiRegion = regions.length > 0
      const procTimes = decomposedTimes(dir, regions)
      const sel = timeSelectorArg(args.time)
      if (!sel.ok) return { ok: false, error: sel.error, available: procTimes.slice(-10), ...(multiRegion ? { regionNames: regions } : {}) }
      const t = sel.latest ? procTimes[procTimes.length - 1] : sel.value
      if (!t) {
        return {
          ok: false,
          error: multiRegion ? 'no time directories under processor0/ (or processor0/<region>/)' : 'no time directories under processor0/',
          hint: 'the decomposed run has not written a time step yet',
          ...(multiRegion ? { regionNames: regions } : {}),
        }
      }
      if (!sel.latest && !procTimes.includes(t)) {
        return { ok: false, error: `time ${t} is not present in processor0/`, hint: 'available times: ' + (procTimes.slice(-10).join(', ') || 'none'), available: procTimes.slice(-10), ...(multiRegion ? { regionNames: regions } : {}) }
      }
      const env = foamEnv({ env: args.env, libPaths: args.libPaths, envAllow: cfg.envAllow })
      if (!env.ok) return { ok: false, error: env.error, hint: env.hint }
      const bash = bashrcFor(cfg, args.distribution)
      if (!bash || !existsSync(bash)) return { ok: false, error: 'bashrc/foamRoot not configured' }
      const timeArgs = sel.latest ? ['-latestTime'] : ['-time', t]
      const noFields = args.fields === false ? ['-noFields'] : []
      const commands = []
      let lastLog = ''
      const runReconstruct = async (extra) => {
        const argv = ['reconstructPar', ...timeArgs, ...extra, ...noFields]
        const rr = await runFoam(argv, {
          bashrc: bash, dir, env: args.env, libPaths: args.libPaths, envAllow: cfg.envAllow,
          signal: exec && exec.signal, timeoutMs: 300000,
        })
        lastLog = (rr.stdout || '') + (rr.stderr ? '\n[stderr]\n' + rr.stderr : '')
        commands.push({ command: argv.join(' '), ok: rr.ok, exitCode: rr.code, ...(rr.ok ? {} : { logTail: lastLog.slice(-3000) }) })
        return { r: rr, log: lastLog, command: argv.join(' ') }
      }
      // A multi-region case decomposes into processorN/<time>/<region>. Without
      // -allRegions, setRegionNames.H selects only region0, so every other region
      // is left behind. -allRegions takes the list from `regionSolvers` (a block in
      // controlDict or the included system/regionSolvers); when neither exists (a
      // .com case, or an org case whose list is implied by constant/<region>/),
      // reconstruct one region per call instead.
      let failure = null
      if (!multiRegion) {
        const one = await runReconstruct([])
        if (!one.r.ok) failure = one
      } else if (Object.keys(regionSolvers(dir)).length || existsSync(join(dir, 'system', 'regionSolvers'))) {
        const one = await runReconstruct(['-allRegions'])
        if (!one.r.ok) failure = one
      } else {
        for (const region of regions) {
          const one = await runReconstruct(['-region', region])
          if (!one.r.ok) { failure = { ...one, region }; break }
        }
      }
      if (failure) {
        // A failed reconstructPar log is the same kind of text a solver log is:
        // diagnose it so the reply carries a cause, not just a tail.
        const diag = diagnoseError(cfg, failure.log)
        const hit = diag && diag.ok && diag.matched ? diag.hits[0] : null
        const hint = failure.r.hint || (hit ? `${hit.category}: ${(hit.causes || [])[0] || 'see logTail'}; next: ${(hit.next_steps || [])[0] || 'openfoam_diagnose_error on logTail'}` : 'openfoam_diagnose_error on logTail')
        return {
          ok: false,
          error: `reconstructPar failed for time ${t}${failure.region ? ` (region ${failure.region})` : ''}`,
          command: failure.command,
          exitCode: failure.r.code,
          killed: failure.r.killed,
          logTail: failure.log.slice(-4000),
          ...(multiRegion ? { regionNames: regions, commands } : {}),
          ...(hit ? { diagnosis: { category: hit.category, causes: (hit.causes || []).slice(0, 3), next_steps: (hit.next_steps || []).slice(0, 3) } } : {}),
          hint,
        }
      }
      const timeDir = join(dir, t)
      const targets = multiRegion ? regions : [null]
      const perRegion = []
      for (const region of targets) {
        const regionDir = region ? join(timeDir, region) : timeDir
        const timeMeshDir = join(regionDir, 'polyMesh')
        const constMeshDir = region ? join(dir, 'constant', region, 'polyMesh') : join(dir, 'constant', 'polyMesh')
        // A static mesh is not copied into <t>/: reconstructPar writes the mesh only
        // when it changed (AMR), so the mesh to check is constant/<region>/polyMesh.
        const meshSource = existsSync(timeMeshDir) ? 'time' : existsSync(constMeshDir) ? 'constant' : null
        const meshDir = meshSource === 'time' ? timeMeshDir : meshSource === 'constant' ? constMeshDir : timeMeshDir
        const hasRegionDir = existsSync(regionDir)
        const fieldsHere = hasRegionDir
          ? readdirSync(regionDir).filter((n) => n !== 'polyMesh' && n !== 'uniform')
          : []
        const levelsHere = ['cellLevel', 'pointLevel'].filter((f) => fieldsHere.includes(f))
        let meshOk = null
        let chkMesh = null
        let cells = meshCells(meshDir)
        if (meshSource) {
          const chkArgv = [
            'checkMesh',
            ...(multiRegion ? ['-region', region] : []),
            ...(meshSource === 'time' ? ['-time', t] : []),
          ]
          const chk = await runFoam(chkArgv, { bashrc: bash, dir, timeoutMs: 300000 })
          const chkText = (chk.stdout || '') + (chk.stderr ? '\n' + chk.stderr : '')
          // "checkMesh reported problems" is not a diagnosis: an AMR mesh is split at
          // every refinement interface, and checkMesh then fails its volume/skewness
          // checks on those faces while the mesh is exactly what the run produced.
          // Report which checks failed so a reader can tell the two apart.
          chkMesh = parseCheckMesh(chkText)
          meshOk = chkMesh.meshOk === true
          if (cells === null) {
            const m = /cells:\s*(\d+)/.exec(chkText)
            if (m) cells = Number(m[1])
          }
        }
        perRegion.push({
          name: region,
          regionDir,
          timeMeshDir,
          constMeshDir,
          meshDir,
          meshSource,
          meshExists: meshSource !== null,
          cells,
          meshOk,
          chkMesh,
          fieldsWritten: fieldsHere.length,
          levels: levelsHere,
        })
      }
      const levels = [...new Set(perRegion.flatMap((p) => p.levels))]
      const failedChecks = perRegion.reduce((n, p) => n + (p.chkMesh && p.chkMesh.failedChecks ? p.chkMesh.failedChecks : 0), 0)
      const problems = perRegion.flatMap((p) => (p.chkMesh && p.chkMesh.problems ? p.chkMesh.problems : []))
      const anyMesh = perRegion.some((p) => p.meshExists)
      const meshOk = anyMesh ? perRegion.every((p) => p.meshOk === true) : null
      const cellsTotal = perRegion.some((p) => p.cells != null)
        ? perRegion.reduce((n, p) => n + (p.cells || 0), 0)
        : null
      const fieldsWritten = multiRegion
        ? Math.max(0, ...perRegion.map((p) => p.fieldsWritten))
        : (perRegion[0] ? perRegion[0].fieldsWritten : 0)
      const meshSummary = (p) => ({
        path: p.meshDir,
        ...(p.meshExists ? {
          source: p.meshSource,
          cells: p.cells,
          checkMesh: p.meshOk ? 'Mesh OK.' : `checkMesh reported problems${p.chkMesh && p.chkMesh.failedChecks ? ` (${p.chkMesh.failedChecks} failed check${p.chkMesh.failedChecks === 1 ? '' : 's'})` : ''}`,
          ok: p.meshOk === true,
          ...(p.chkMesh && !p.meshOk ? { failedChecks: p.chkMesh.failedChecks || null, problems: p.chkMesh.problems || [] } : {}),
          ...(p.chkMesh && !p.meshOk && p.levels.length ? { note: 'AMR meshes are split at every refinement interface, so checkMesh fails its volume/skewness checks there while the mesh is what the solver produced; read problems before calling the reconstruction bad' } : {}),
        } : { exists: false }),
      })
      const mesh = multiRegion
        ? {
            path: timeDir,
            multiRegion: true,
            regions,
            ...(anyMesh ? {
              cells: cellsTotal,
              checkMesh: meshOk ? 'Mesh OK.' : `checkMesh reported problems${failedChecks ? ` (${failedChecks} failed check${failedChecks === 1 ? '' : 's'})` : ''}`,
              ok: meshOk === true,
              ...(!meshOk ? { failedChecks: failedChecks || null, problems } : {}),
              ...(!meshOk && levels.length ? { note: 'AMR meshes are split at every refinement interface, so checkMesh fails its volume/skewness checks there while the mesh is what the solver produced; read problems before calling the reconstruction bad' } : {}),
            } : { exists: false }),
          }
        : (perRegion[0] && perRegion[0].meshExists ? meshSummary(perRegion[0]) : { path: perRegion[0] ? perRegion[0].meshDir : join(timeDir, 'polyMesh'), exists: false })
      let toConstant = null
      if (args.toConstant === true) {
        if (!anyMesh) return { ok: false, error: multiRegion ? `no mesh found for ${t} (neither ${t}/<region>/polyMesh nor constant/<region>/polyMesh) — nothing to copy` : `no mesh found for ${t} (neither ${t}/polyMesh nor constant/polyMesh) — nothing to copy`, time: t, command: commands.map((c) => c.command).join(' && ') }
        if (!multiRegion) {
          const p = perRegion[0]
          const constMesh = join(dir, 'constant', 'polyMesh')
          if (p.meshSource !== 'time') {
            toConstant = { from: p.meshDir, to: constMesh, copied: false, reason: 'the mesh did not change (no <t>/polyMesh); constant/polyMesh already holds it' }
          } else {
            let backedUp = null
            if (existsSync(constMesh)) {
              const bak = join(dir, 'constant', 'polyMesh.bak')
              rmSync(bak, { recursive: true, force: true })
              renameSync(constMesh, bak)
              backedUp = bak
            }
            cpSync(p.meshDir, constMesh, { recursive: true })
            toConstant = { from: p.meshDir, to: constMesh, copied: true, ...(backedUp ? { backedUp } : {}) }
          }
        } else {
          const copied = []
          for (const p of perRegion) {
            if (p.meshSource === 'constant') { copied.push({ region: p.name, copied: false, reason: 'the mesh did not change (no <t>/<region>/polyMesh); constant/<region>/polyMesh already holds it' }); continue }
            if (p.meshSource !== 'time') { copied.push({ region: p.name, copied: false, reason: 'no mesh' }); continue }
            const constMesh = join(dir, 'constant', p.name, 'polyMesh')
            let backedUp = null
            if (existsSync(constMesh)) {
              const bak = constMesh + '.bak'
              rmSync(bak, { recursive: true, force: true })
              renameSync(constMesh, bak)
              backedUp = bak
            }
            cpSync(p.meshDir, constMesh, { recursive: true })
            copied.push({ region: p.name, from: p.meshDir, to: constMesh, copied: true, ...(backedUp ? { backedUp } : {}) })
          }
          toConstant = { regions: copied }
        }
      }
      const regionReport = multiRegion ? perRegion.map((p) => ({
        name: p.name,
        mesh: meshSummary(p),
        fieldsWritten: p.fieldsWritten,
      })) : null
      const copiedAny = toConstant && (toConstant.copied === true || (Array.isArray(toConstant.regions) && toConstant.regions.some((r) => r.copied === true)))
      return {
        ok: true, time: t, fields: args.fields !== false,
        command: commands.map((c) => c.command).join(' && '),
        ...(commands.length > 1 ? { commands: commands.map((c) => c.command) } : {}),
        processors: nProcs,
        ...(multiRegion ? { multiRegion: true, regions: regionReport } : {}),
        mesh,
        reconstructedTimes: numericDirs(dir).filter((x) => x !== '0'),
        fieldsWritten,
        ...(levels.length ? { levels, note: multiRegion ? `cellLevel/pointLevel are written in ${t}/<region>/ — they must accompany the fields for an AMR restart` : `cellLevel/pointLevel are written in ${t}/ — they must accompany the fields for an AMR restart` } : {}),
        ...(toConstant ? { toConstant, ...(copiedAny ? { warning: multiRegion ? `constant/<region>/polyMesh now holds the ${t} mesh — the 0/<region>/ fields still belong to the previous mesh, so decompose from ${t} (openfoam_run: decomposePar -allRegions -time ${t} -force)` : `constant/polyMesh now holds the ${t} mesh — the 0/ fields still belong to the previous mesh, so decompose from ${t} (openfoam_run: decomposePar -time ${t} -force)` } : {}) } : {}),
        logTail: lastLog.slice(-2000),
      }
    },
  },
  // --- tool: local time stepping report ---
  {
    name: 'openfoam_lts_report',
    description: 'Answer "how much physical time did the gas actually see?" for a run that used local time stepping: reads `Using LTS`, the per-step `Flow time scale min/max` and the log clock, then reports the effective flame time and the clock-to-flame ratio. The log can read `Time = 1000` while the flame advanced 0.1 s, with no warning anywhere. No solver run, no writes.',
    parameters: {
      type: 'object',
      properties: {
        log_path: { type: 'string', description: 'Solver log, when the run is not in the registry.' },
        run_id: { type: 'string', description: 'Run id from openfoam_run_solver_async.' },
        casePath: { type: 'string', description: 'Case directory — used to read deltaT/endTime and to find `.openfoam-runs/` when the case is outside the session workspace.' },
      },
    },
    output: { schema: { type: 'object' }, render: (_a, v) => textOut(v) },
    timeoutMs: 120000,
    isConcurrencySafe: () => true,
    execute: async (args) => {
      const hint = args.casePath ? { casePath: resolveCase(cfg, args.casePath) } : {}
      let logPath = null
      if (args.run_id !== undefined && args.run_id !== null && String(args.run_id).trim() !== '') logPath = runLogPath(cfg, String(args.run_id), hint)
      else if (args.log_path !== undefined) logPath = resolveCase(cfg, args.log_path)
      if (!logPath) return { ok: false, error: 'give log_path or run_id' }
      if (!existsSync(logPath)) return { ok: false, error: 'log not found: ' + logPath }
      let bytes = 0
      try { bytes = statSync(logPath).size } catch {}
      if (bytes > 512 * 1024 * 1024) {
        return { ok: false, error: `the log is ${(bytes / 1048576).toFixed(0)} MB — too large to total here`, hint: 'the sum needs every Flow time scale line; keep the log of one stage under 512 MB (or restart per stage so each has its own log)' }
      }
      const text = readText(logPath)
      if (!text) return { ok: false, error: 'cannot read the log: ' + logPath }
      const caseDir = args.casePath ? hint.casePath : inferCaseDir(cfg, logPath, undefined)
      // A reacting case log is tens of MB; the sum needs every step, so read it
      // whole (with the guard above) rather than only its tail.
      const report = ltsReport({ text, caseDir })
      return { ...report, log: logPath, casePath: caseDir || null }
    },
  },
  // --- tool: parse residuals from a log ---
  {
    name: 'openfoam_residual_series',
    description: 'Per-time-step initial residuals from a saved solver log (the series for plots and convergence trends). For the run verdict use openfoam_solve_verify (it reports the state and ETA of a live run too). Accepts path (alias: log_path).',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string' },
        log_path: { type: 'string', description: 'Alias of path.' },
        max_points: { type: 'number' },
      },
    },
    output: { schema: { type: 'object' }, render: (_a, v) => textOut(v) },
    timeoutMs: 60000,
    isConcurrencySafe: () => true,
    execute: async (args) => {
      const picked = pickLogPath(args)
      if (picked.error) return { ok: false, error: picked.error }
      const p = resolveCase(cfg, picked.path)
      const scan = readLogTail(p, Number(cfg.logTailBytes) || undefined)
      const text = scan.text
      if (!text) return { ok: false, error: `log not found or unreadable: ${p} (accepted names: path, log_path)` }
      const byTime = new Map()
      const order = []
      let t = null
      for (const line of text.split('\n')) {
        const tm = line.match(/Time\s*=\s*([0-9.eE+-]+)/)
        if (tm) { t = Number(tm[1]); continue }
        const rm = line.match(/Solving for (\w+), Initial residual = ([0-9.eE+-]+)/)
        if (rm && t !== null) {
          if (!byTime.has(t)) { byTime.set(t, {}); order.push(t) }
          byTime.get(t)[rm[1]] = Number(rm[2])
        }
      }
      const max = Math.min(Number(args.max_points) || 60, 500)
      const take = order.slice(-max)
      return { ok: true, path: p, timeSteps: take.length, logScan: scanInfo(scan), series: take.map((x) => ({ time: x, residuals: byTime.get(x) })) }
    },
  },
  // --- tool: start a background solver run ---
  {
    name: 'openfoam_run_solver_async',
    description: 'Start a whitelisted OpenFOAM command in the background with the OpenFOAM environment sourced — including multi-region runs as `mpirun -np N foamMultiRun`, which openfoam_run cannot hold synchronously. Use this INSTEAD of bash for production runs. Returns a runId for openfoam_solver_status / openfoam_solver_stop; wait for it with openfoam_run_watch and judge it with openfoam_solve_verify. The run is also registered as a harness background job, so its log is readable with job_output and its completion wakes an idle agent by itself — no bash watchdog needed. `libPaths`/`env` carry the libraries and switches of the case (envAllow extends which names are accepted), `wallLimit_s` stops a run that overruns its budget, and `logName` names the log while keeping the run in the registry. A solver built this session by openfoam_solver_build is allowed without an extraCommands entry — installed on PATH or in its binDir (launch it by absolute path).',
    parameters: {
      type: 'object',
      properties: {
        casePath: { type: 'string' },
        command: { type: 'string' },
        distribution: { type: 'string', description: 'org | com' },
        env: { type: 'object', additionalProperties: { type: 'string' }, description: 'Extra environment for the run. `LD_LIBRARY_PATH` (a case can ship its own libraries) plus any name matched by the built-in safe prefixes (FOAM_*, OMP_*, MPI_*, …) or the plugin setting envAllow. LD_PRELOAD, PATH, BASH_ENV and other loader/shell hooks are refused.' },
        libPaths: { type: 'array', items: { type: 'string' }, description: 'Shortcut for env.LD_LIBRARY_PATH: directories prepended to the library search path.' },
        wallLimit_s: { type: 'number', description: 'Stop the run (SIGTERM to the process group, then SIGKILL) after this many seconds. Use it for a timed refinement study: the run ends as stopped with stoppedBy "wall-limit" instead of outliving the session.' },
        logName: { type: 'string', description: 'Name the run log yourself (alphanumeric, dot, dash, underscore; .log is appended). The run stays in the registry, so openfoam_run_list / openfoam_solver_status still find it.' },
      },
      required: ['casePath', 'command'],
    },
    output: { schema: { type: 'object' }, render: (_a, v) => textOut(v) },
    timeoutMs: 60000,
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      const dir = resolveCase(cfg, args.casePath)
      if (!dir || !existsSync(dir)) return { ok: false, error: 'case not found: ' + dir + caseLookupHint(cfg) }
      const cmd = String(args.command || '').trim()
      const chk = commandAllowed(cmd, cfg.extraCommands, cfg.envAllow, builtExeNames())
      if (!chk.ok) return { ok: false, error: chk.reason, hint: chk.hint, command: cmd, allowed: chk.allowed }
      const env = foamEnv({ env: args.env, libPaths: args.libPaths, envAllow: cfg.envAllow })
      if (!env.ok) return { ok: false, error: env.error, hint: env.hint, command: cmd }
      let logName = null
      if (args.logName !== undefined) {
        logName = safeLogName(args.logName)
        if (!logName) return { ok: false, error: 'logName must be a plain file name: letters, digits, dot, dash or underscore', logName: args.logName }
      }
      const builtin = restoreBuiltin(dir, chk, cmd)
      if (builtin) return builtin
      const gate = capacityCheck(cfg, chk, cmd)
      if (gate.blocked) return gate.blocked
      const bash = bashrcFor(cfg, args.distribution)
      if (!bash || !existsSync(bash)) return { ok: false, error: 'bashrc/foamRoot not configured' }
      const foam = ensureFoamFile(dir)
      const wallLimitS = args.wallLimit_s != null ? Number(args.wallLimit_s) : null
      if (wallLimitS != null && !(Number.isFinite(wallLimitS) && wallLimitS > 0)) return { ok: false, error: 'wallLimit_s must be a positive number of seconds', wallLimit_s: args.wallLimit_s }
      const run = startSolverRun(cfg, dir, chk.argv, bash, { env: args.env, libPaths: args.libPaths, logName, wallLimitS, owner: exec && exec.agent ? exec.agent.id : undefined })
      // Register the run with the harness so its log becomes a job's output ring
      // and its settlement wakes an idle agent. Optional by design: without the
      // jobs service (or without an agent) the registry-only flow is unchanged.
      const job = startRunJob({
        jobs: typeof getJobs === 'function' ? getJobs() : undefined,
        owner: exec && exec.agent ? exec.agent.id : null,
        toolCall: exec && exec.callId ? { callId: exec.callId, rootCallId: exec.rootCallId || exec.callId } : undefined,
        label: `${chk.argv[0] || cmd} in ${basename(dir)}`,
        logPath: run.log,
        runId: run.id,
        casePath: dir,
        stopOnCancel: cfg.jobStopOnCancel === true,
        // 0 disables closing a stalled run's job: the agent then keeps a job that
        // never settles until the process itself ends.
        stallCloseMs: (Number(cfg.closeStalledAfterMinutes) > 0 ? Number(cfg.closeStalledAfterMinutes) : 0) * 60000,
        snapshot: () => runSnapshot(cfg, run.id, { casePath: dir }),
        stop: () => stopRun(cfg, run.id, { casePath: dir }),
        // The wake-up must carry a plan, not just a verdict: one log read at
        // settle time gives the fatal line and the top matches of the error
        // pattern table.
        diagnose: () => {
          let text = ''
          try { text = readLogTail(run.log, 200000) } catch {}
          let line = null
          try {
            const p = progressFrom(text, {})
            line = p && p.firstErrorLine ? String(p.firstErrorLine.text || '') : null
          } catch {}
          let category = null
          let steps = []
          try {
            const d = diagnoseError(cfg, text)
            category = d && d.category ? String(d.category) : null
            steps = d && Array.isArray(d.steps) ? d.steps.slice(0, 2) : []
          } catch {}
          return { line, category, steps }
        },
      })
      if (job.ok) {
        run.jobId = job.jobId
        try { writeRun(cfg, run) } catch {}
      }
      return {
        ok: true, runId: run.id, casePath: dir, command: cmd, foamFile: foam.ok ? foam.name : null, log: run.log,
        ...(job.ok ? { jobId: job.jobId, jobNote: 'registered as a harness job: job_output reads its log, and its completion notice starts a new turn' } : { jobId: null, jobNote: `not registered as a harness job (${job.reason}): track it with openfoam_solver_status or wait with openfoam_run_watch` }),
        ...(env.libPaths ? { libPaths: env.libPaths } : {}),
        ...(Object.keys(env.vars || {}).length ? { envKeys: Object.keys(env.vars) } : {}),
        ...(wallLimitS ? { wallLimitS } : {}),
        ...(gate.note ? { capacityNote: gate.note } : {}),
      }
    },
  },
  // --- tool: background run status ---
  {
    name: 'openfoam_solver_status',
    description: 'Check a background run started by openfoam_run_solver_async or registered with openfoam_run_attach: running state, exit code, last Time, duration and log tail. External runs report status unverified (declaredStatus running) until openfoam_remote_probe confirms them over SSH.',
    parameters: {
      type: 'object',
      properties: {
        run_id: { type: 'string' },
        casePath: { type: 'string', description: 'The case that holds `.openfoam-runs/`. Give it when the case is outside the session workspace — the registry scan only reaches that tree, three levels deep, and would answer "no such run".' },
        lines: { type: 'number', description: 'How many lines of the log to return (default 40, max 400). Each poll costs context, so ask for what you will read.' },
      },
      required: ['run_id'],
    },
    output: { schema: { type: 'object' }, render: (_a, v) => textOut(v) },
    timeoutMs: 60000,
    isConcurrencySafe: () => true,
    execute: async (args) => {
      const s = runSnapshot(cfg, args.run_id, { casePath: args.casePath })
      if (!s) return { ok: false, error: 'no such run: ' + args.run_id }
      // The registry record can be stale (another host wrote it, the process was
      // killed, the log was named explicitly), so the log decides: a run whose log
      // ends with `End` is a success whatever the record says, and endTimeReached
      // answers "did it finish its time, not just stop".
      let endTime = null
      try {
        const cd = readText(join(s.casePath, 'system', 'controlDict'))
        if (cd) endTime = Number(dictEntry(cd, 'endTime')) || null
      } catch {}
      const reached = endTime != null && s.lastTime != null && Number(s.lastTime) >= endTime - 1e-12
      const logVerdict = s.logState === 'failed'
        ? 'the log ends with a failure — openfoam_solve_verify names the first error line'
        : s.logState === 'finished'
          ? 'the log ends with End'
          : s.logState === 'running'
            ? 'the log has no End or fatal error yet'
            : null
      // A `lines` argument used to be ignored (it was not even declared), so a
      // "give me 3 lines" poll returned ~3 KB of log every time.
      const wantLines = args.lines === undefined ? 40 : Math.min(Math.max(Math.round(Number(args.lines) || 0), 1), 400)
      const tailLines = String(s.logTail || '').split('\n')
      const logTail = tailLines.slice(-wantLines).join('\n')
      return {
        ok: true,
        ...s,
        ...(s.logTail !== undefined ? { logTail, logTailLines: wantLines, logTailTruncated: logTail.length < String(s.logTail).length } : {}),
        endTime,
        endTimeReached: reached,
        ...(logVerdict ? { logVerdict } : {}),
        ...(s.status === 'interrupted' && s.logState === 'finished'
          ? { note: 'the registry said interrupted, but the log ends with End — reported as success' }
          : {}),
      }
    },
  },
  // --- tool: wait for a background run ---
  {
    name: 'openfoam_run_watch',
    description: 'Wait for a run to end inside this turn and return its verdict. Polls the log until it shows End or a fatal error, or until timeout_s runs out (then it reports the progress). Accepts run_id (a run in the registry) or log_path. A run started by openfoam_run_solver_async is already a harness job, so you do not need this tool to survive a long run: end the turn and the job settlement wakes you with the verdict. Use it when you want the answer before doing anything else; openfoam_solver_status is the non-blocking look at where the run stands.',
    parameters: {
      type: 'object',
      properties: {
        run_id: { type: 'string', description: 'Run id from openfoam_run_solver_async.' },
        log_path: { type: 'string', description: 'Log file, when the run is not in the registry.' },
        casePath: { type: 'string', description: 'The case that holds `.openfoam-runs/`, when it is outside the session workspace.' },
        timeout_s: { type: 'number', description: 'How long to wait before returning the current progress (default 120, max 1800).' },
        poll_s: { type: 'number', description: 'Seconds between log reads (default 5, min 1).' },
      },
    },
    output: { schema: { type: 'object' }, render: (_a, v) => textOut(v) },
    timeoutMs: 1900000,
    isConcurrencySafe: () => true,
    execute: async (args) => {
      const snap = args.run_id !== undefined ? runSnapshot(cfg, args.run_id, { casePath: args.casePath }) : null
      if (args.run_id !== undefined && !snap) return { ok: false, error: 'no such run: ' + args.run_id }
      if (snap && snap.remote) {
        // A remote run has no local log; poll the host over SSH until it ends or
        // the wait runs out. The record is refreshed by the same probe as
        // openfoam_remote_probe, so a status reached here is verified.
        const timeoutS = Math.min(Math.max(Number(args.timeout_s) || 120, 5), 1800)
        const pollS = Math.min(Math.max(Number(args.poll_s) || 5, 1), 60)
        const deadline = Date.now() + timeoutS * 1000
        let last = null
        let waited = 0
        for (;;) {
          last = await applyRemoteProbe(cfg, { run_id: args.run_id, casePath: args.casePath, log_lines: 25 })
          if (!last.ok) return last
          if (last.status !== 'running') break
          if (Date.now() + pollS * 1000 > deadline) break
          await new Promise((r) => setTimeout(r, pollS * 1000))
          waited += pollS
        }
        const p = last.progress || null
        return {
          ok: true,
          runId: last.runId,
          remote: true,
          site: last.site,
          host: last.host,
          status: last.status,
          decision: p && p.decision ? p.decision : (last.status === 'success' ? 'PROCEED' : last.status === 'running' ? 'RUNNING' : 'CHECK'),
          time: last.lastTime != null ? last.lastTime : null,
          steps: p && p.steps != null ? p.steps : null,
          alive: last.alive,
          ...(last.logState ? { logState: last.logState } : {}),
          ...(last.logTail !== undefined ? { logTail: last.logTail } : {}),
          ...(last.logFile ? { logFile: last.logFile } : {}),
          ...(p ? { progress: p } : {}),
          waited_s: waited,
          hint: last.status === 'running'
            ? 'still running on the host — call openfoam_run_watch again (or openfoam_remote_probe for a look), and openfoam_remote_sync direction=down when it ends'
            : 'remote run ended; openfoam_remote_sync direction=down fetches the log and postProcessing, openfoam_solve_verify on logFile gives the verdict',
        }
      }
      const logPath = args.log_path !== undefined ? resolveCase(cfg, args.log_path) : snap ? runLogPath(cfg, args.run_id, { casePath: args.casePath }) : null
      if (!logPath) {
        return {
          ok: false,
          error: args.run_id !== undefined
            ? `run ${args.run_id} records no log file — pass log_path, or start the run again so its log is recorded`
            : 'give run_id (from openfoam_run_solver_async or openfoam_run_list) or log_path',
          hint: 'openfoam_run_list shows the runs this case knows about; each entry carries a runId and a log path.',
        }
      }
      if (!existsSync(logPath)) return { ok: false, error: 'log not found: ' + logPath }
      const timeoutS = Math.min(Math.max(Number(args.timeout_s) || 120, 5), 1800)
      const pollS = Math.min(Math.max(Number(args.poll_s) || 5, 1), 60)
      const caseDir = snap ? snap.casePath : inferCaseDir(cfg, logPath, undefined)
      let steady = null
      let endTime = null
      if (caseDir) {
        try {
          steady = steadyFrom(caseDir, caseRegions(caseDir))
          const cd = readText(join(caseDir, 'system', 'controlDict'))
          if (cd) endTime = Number(dictEntry(cd, 'endTime')) || null
        } catch {}
      }
      const deadline = Date.now() + timeoutS * 1000
      let prog = null
      let waited = 0
      for (;;) {
        const scan = readLogTail(logPath, 200000)
        prog = progressFrom(scan.text, { endTime, mtimeMs: mtimeOf(logPath), nowMs: Date.now(), steady })
        if (prog.state !== 'running' && prog.state !== 'stalled') break
        if (Date.now() + pollS * 1000 > deadline) break
        await new Promise((r) => setTimeout(r, pollS * 1000))
        waited = timeoutS - Math.max(0, Math.round((deadline - Date.now()) / 1000))
      }
      // `progressFrom` sees only the tail window, so its step count is a window
      // count: a 2000-step run whose last 200 KB held 217 steps came back as
      // "steps: 217". Count the whole file for the absolute number and keep the
      // window count for the "did it move since the last poll" question.
      let totalSteps = null
      try { totalSteps = countTimeSteps(logPath).count } catch { totalSteps = null }
      const verdict = {
        ok: true,
        waitedSeconds: waited,
        state: prog.state,
        decision: prog.decision,
        pass: prog.pass,
        time: prog.time,
        endTime,
        steps: totalSteps != null ? totalSteps : prog.steps,
        stepsInWindow: prog.steps,
        secondsPerStep: prog.secondsPerStep,
        eta: prog.eta,
        ...(prog.state === 'failed' ? { reason: prog.reason, firstErrorLine: prog.firstErrorLine } : {}),
        log: logPath,
      }
      if (prog.state === 'running' || prog.state === 'stalled') {
        return {
          ...verdict,
          note: `still running after ${waited}s: t = ${prog.time}${endTime ? ' / ' + endTime : ''}, ${totalSteps != null ? totalSteps : prog.steps} steps, ${prog.eta ? 'ETA ' + prog.eta : 'ETA unknown'}`,
          hint: 'the run is registered as a harness job and its settlement notice starts a new turn on its own: end the turn instead of waiting. Call openfoam_run_watch again only if you want another window of output in this same turn. If it was not registered (jobId: null), track it with openfoam_solver_status.',
        }
      }
      return verdict
    },
  },
  // --- tool: stop a background run ---
  {
    name: 'openfoam_solver_stop',
    description: "Stop a local background run started by openfoam_run_solver_async: SIGTERM, then SIGKILL after 3 s, to the run's process group AND to every process still holding its log, because mpirun can die while the ranks it started keep solving. Use this rather than job_kill, which only removes the watcher. External/remote records are refused — stop them on their host.",
    parameters: {
      type: 'object',
      properties: {
        run_id: { type: 'string' },
        casePath: { type: 'string', description: 'The case that holds `.openfoam-runs/`, when it is outside the session workspace.' },
      },
      required: ['run_id'],
    },
    output: { schema: { type: 'object' }, render: (_a, v) => textOut(v) },
    timeoutMs: 60000,
    isConcurrencySafe: () => true,
    execute: async (args) => stopRun(cfg, args.run_id, { casePath: args.casePath }),
  },
  // --- tool: solve verify ---
  {
    name: 'openfoam_solve_verify',
    description: 'Judge a solver run from its log: RUNNING (t, steps, s/step, ETA), finished/End, divergence, residual floor, with reasons. A failed run carries no ETA: it reports `reason` (sigfpe/fatal/nan/segv/diverged) and `firstErrorLine` {line, text}, and its decision is FAILED. Use this both during a run (state, t, steps, s/step, ETA) and for the final verdict; the per-step series is openfoam_residual_series, and a blocking wait is openfoam_run_watch. Understands multi-region and parallel logs and ignores the startup sigFpe banner. Accepts log_path (alias: path).',
    parameters: {
      type: 'object',
      properties: {
        log_path: { type: 'string' },
        path: { type: 'string', description: 'Alias of log_path.' },
        casePath: { type: 'string', description: 'Case directory; when omitted it is inferred from the log path (used for endTime/ETA).' },
        residual_floor_tol: { type: 'number' },
      },
    },
    output: { schema: { type: 'object' }, render: (_a, v) => textOut(v) },
    timeoutMs: 60000,
    isConcurrencySafe: () => true,
    execute: async (args) => {
      const picked = pickLogPath(args)
      if (picked.error) return { ok: false, error: picked.error }
      const p = resolveCase(cfg, picked.path)
      const scan = readLogTail(p, Number(cfg.logTailBytes) || undefined)
      const text = scan.text
      if (!text) return { ok: false, error: 'log not found: ' + p }
      const tol = Number(args.residual_floor_tol) || 1e-3
      const caseDir = inferCaseDir(cfg, p, args.casePath)
      let endTime = null
      if (caseDir) {
        const cd = readText(join(caseDir, 'system', 'controlDict'))
        if (cd) endTime = Number(dictEntry(cd, 'endTime')) || null
      }
      const total = scan.truncated ? countTimeSteps(p) : null
      // steady vs transient decides whether the residual floor is a criterion at
      // all; without it a healthy transient reacting run is reported as REVISE.
      const steady = caseDir ? steadyFrom(caseDir, caseRegions(caseDir)) : null
      const prog = progressFrom(text, {
        endTime, mtimeMs: mtimeOf(p), nowMs: Date.now(), tolerance: tol, steady,
        stepsTotal: total && !total.budgetExceeded ? total.count : null,
        logWindow: scan.truncated ? { truncated: true, bytes: scan.bytes, scannedBytes: scan.scannedBytes ?? null } : null,
      })
      const reasons = []
      if (prog.state === 'running') {
        reasons.push(`run is in progress: t = ${prog.time}${endTime ? ' / ' + endTime : ''}, ${prog.steps} time steps, ${prog.secondsPerStep ? prog.secondsPerStep.toFixed(2) + ' s/step' : 's/step unknown'}${prog.eta ? ', ETA ' + prog.eta : ''}`)
      }
      if (prog.state === 'stalled') reasons.push(`log has not grown for ${prog.staleSeconds}s while the run has no End`)
      if (prog.state === 'finished' && !prog.pass) {
        const species = prog.residualFloorSpecies && prog.worstSpeciesField
          ? ` (worst species ${prog.worstSpeciesField} at ${prog.residualFloorSpecies}, excluded from the verdict)`
          : ''
        reasons.push(prog.residualFloor != null ? `residual floor ${prog.residualFloor}${prog.worstField ? ` in ${prog.worstField}` : ''} >= ${tol}${species}` : 'no residual floor parsed')
      }
      if (prog.floorNote) reasons.push(prog.floorNote)
      if (prog.diverged) reasons.push('divergence signals found in the log')
      if (prog.errors.length) reasons.push('errors in the log: ' + prog.errors.slice(0, 2).join(' | '))
      if (prog.state === 'failed') {
        const where = prog.firstErrorLine ? ` (log line ${prog.firstErrorLine.line}: ${prog.firstErrorLine.text})` : ''
        reasons.push(`run failed: ${prog.reason || 'error'}${where}`)
      }
      // A run killed by the kernel leaves no trace of its own: the log stops
      // between two residual lines, there is no FATAL and no End, and the only
      // witness is the kernel's ring buffer. Look for it instead of reporting
      // "the log has not grown".
      const oom = oomNote(prog)
      if (oom) reasons.push('kernel OOM evidence: ' + oom.lines[oom.lines.length - 1])
      return {
        ok: true,
        state: prog.state,
        pass: prog.pass,
        decision: prog.decision,
        ...(prog.state === 'failed' ? { reason: prog.reason, firstErrorLine: prog.firstErrorLine } : {}),
        ...(oom ? { oom } : {}),
        time: prog.time,
        endTime,
        steps: prog.steps,
        secondsPerStep: prog.secondsPerStep,
        eta: prog.eta,
        steady,
        stepsInWindow: prog.stepsInWindow,
        ...(prog.stepsTotal != null ? { stepsTotal: prog.stepsTotal } : {}),
        ...(prog.logWindow ? { logWindow: prog.logWindow } : {}),
        metrics: {
          finished: prog.finished,
          diverged: prog.diverged,
          residualFloor: prog.residualFloor,
          lastTime: prog.time,
          timeSteps: prog.steps,
          secondsPerStep: prog.secondsPerStep,
          eta: prog.eta,
          elapsed: prog.elapsed,
          endTime,
          errors: prog.errors,
          warnings: prog.warnings,
        },
        reasons,
        casePath: caseDir,
        logScan: scanInfo(scan),
        visual: 'render the final state and judge with read_image',
      }
    },
  },
  // --- tool: register an externally started (cluster/ssh) run ---
  {
    name: 'openfoam_run_attach',
    description: 'Register a run that was started outside the plugin (ssh, setsid, cluster batch) in the case-local run registry, so openfoam_run_list and openfoam_solver_status can see it. Writes .openfoam-runs/<id>.json with site/host, pid/pgid, remote log and command; the status starts as unverified (declared) — no SSH probe or local PID/log check is performed until openfoam_remote_probe (host must be in remoteHosts). Reports probeAllowed: false with a warning when the host is not in remoteHosts, so the user can add it before probing. Use openfoam_run_record for the terminal line in cases/CASES.md.',
    parameters: {
      type: 'object',
      properties: {
        casePath: { type: 'string', description: 'Case directory (absolute or relative to the session workspace).' },
        site: { type: 'string', description: 'Machine or cluster label where the run lives, e.g. "amd2".' },
        host: { type: 'string', description: 'SSH host when it differs from site; stored for a later remote probe.' },
        pid: { type: 'number', description: 'Leader PID on the remote host.' },
        pgid: { type: 'number', description: 'Process-group ID on the remote host.' },
        log: { type: 'string', description: 'Log path on the remote host.' },
        command: { type: 'string', description: 'Command that was launched, for the list and journal.' },
        remoteCasePath: { type: 'string', description: 'Case directory on the remote host; defaults to casePath.' },
      },
      required: ['casePath', 'site'],
    },
    output: { schema: { type: 'object' }, render: (_a, v) => textOut(v) },
    timeoutMs: 30000,
    isConcurrencySafe: () => false,
    execute: async (args) => {
      const dir = resolveCase(cfg, args.casePath)
      if (!dir || !existsSync(dir)) return { ok: false, error: 'case not found: ' + dir }
      try {
        if (!statSync(dir).isDirectory()) return { ok: false, error: 'not a directory: ' + dir }
      } catch (e) {
        return { ok: false, error: 'cannot stat case: ' + String((e && e.message) || e) }
      }
      const site = String(args.site || '').trim()
      if (!site) return { ok: false, error: 'site is required (the machine or cluster label)' }
      const host = String(args.host || site).trim()
      if (/[\0\r\n]/.test(site) || /[\0\r\n]/.test(host)) return { ok: false, error: 'site and host must be single-line strings' }
      const positiveInt = (v, name) => {
        if (v == null) return { ok: true, value: null }
        const n = Number(v)
        return Number.isInteger(n) && n > 0
          ? { ok: true, value: n }
          : { ok: false, error: `${name} must be a positive integer` }
      }
      const pid = positiveInt(args.pid, 'pid')
      if (!pid.ok) return { ok: false, error: pid.error }
      const pgid = positiveInt(args.pgid, 'pgid')
      if (!pgid.ok) return { ok: false, error: pgid.error }
      if (pid.value == null && pgid.value == null) return { ok: false, error: 'pid or pgid is required to attach a remote run' }
      const oneLine = (v, name) => {
        if (v == null) return { ok: true, value: null }
        const text = String(v).trim()
        if (!text) return { ok: false, error: `${name} must not be empty when given` }
        if (/[\0\r\n]/.test(text)) return { ok: false, error: `${name} must be a single line` }
        return { ok: true, value: text }
      }
      const log = oneLine(args.log, 'log')
      if (!log.ok) return { ok: false, error: log.error }
      const command = oneLine(args.command, 'command')
      if (!command.ok) return { ok: false, error: command.error }
      const remoteCase = oneLine(args.remoteCasePath, 'remoteCasePath')
      if (!remoteCase.ok) return { ok: false, error: remoteCase.error }
      const id = 'run' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
      const run = {
        id,
        casePath: dir,
        command: command.value,
        startedAt: Date.now(),
        status: 'running',
        verified: false,
        statusSource: 'declared',
        origin: 'external',
        transport: 'ssh',
        site,
        host,
        remoteCasePath: remoteCase.value || dir,
        ...(pid.value != null ? { pid: pid.value } : {}),
        ...(pgid.value != null ? { pgid: pgid.value } : {}),
        ...(log.value ? { remoteLog: log.value } : {}),
      }
      writeRun(cfg, run)
      const probeAllowed = remoteHostAllowed(cfg, host)
      const allowedHosts = remoteHosts(cfg)
      return {
        ok: true,
        runId: id,
        casePath: dir,
        site,
        host,
        pid: pid.value,
        pgid: pgid.value,
        remoteLog: log.value,
        remoteCasePath: run.remoteCasePath,
        status: 'unverified',
        declaredStatus: 'running',
        verified: false,
        probeAllowed,
        ...(probeAllowed ? {} : {
          warning: allowedHosts.length
            ? `host "${host}" is not in remoteHosts, so openfoam_remote_probe will refuse it; allowed now: ${allowedHosts.join(', ')} — add "${host}" in Settings -> Plugins -> OpenFOAM Workbench -> configure`
            : `host "${host}" is not in remoteHosts (the list is empty), so openfoam_remote_probe will refuse it; add "${host}" in Settings -> Plugins -> OpenFOAM Workbench -> configure`,
        }),
        registry: join(run.runsDir, id + '.json'),
        note: probeAllowed
          ? 'registered as an external run; status is declared until an SSH probe confirms it (no local PID or log check)'
          : 'registered as an external run; status stays declared (unverified) because the host is not in remoteHosts, so an SSH probe will refuse it until the user adds the host',
      }
    },
  },
  // --- tool: probe an externally registered run over SSH ---
  {
    name: 'openfoam_remote_probe',
    description: 'Probe a run registered by openfoam_run_attach over SSH: checks its remote PID/process group and fetches the tail of its remote log, then updates the registry with a verified status (running/success/failed/interrupted), last Time and log state. The SSH host must be listed in the plugin config remoteHosts; only fixed read-only probes run (no arbitrary remote commands). Use openfoam_solver_status for the local view and openfoam_solve_verify on the fetched log for a verdict.',
    parameters: {
      type: 'object',
      properties: {
        run_id: { type: 'string', description: 'Run id returned by openfoam_run_attach or openfoam_run_list.' },
        casePath: { type: 'string', description: 'The case that holds `.openfoam-runs/`, when it is outside the session workspace.' },
        log_lines: { type: 'number', description: 'How many trailing log lines to return (default 40, max 400).' },
      },
      required: ['run_id'],
    },
    output: { schema: { type: 'object' }, render: (_a, v) => textOut(v) },
    timeoutMs: 60000,
    isConcurrencySafe: () => false,
    execute: async (args) => applyRemoteProbe(cfg, args),
  },
  // --- tool: sync a case with a remote host over rsync ---
  {
    name: 'openfoam_remote_sync',
    description: 'Sync a case with a remote host over rsync (ssh BatchMode, no password prompt): direction "up" copies the case skeleton (0/, constant/, system/, excluding run artefacts) into <host>:<remoteDir>; direction "down" copies chosen paths from the host back into the case (default ["postProcessing"], also a log file or a time directory). Requires the host in remoteHosts and remoteControl = ask or allow (ask prompts through DSH approval).',
    parameters: {
      type: 'object',
      properties: {
        casePath: { type: 'string', description: 'Local case directory (relative to the session workspace or absolute).' },
        host: { type: 'string', description: 'SSH host from remoteHosts (alias or user@host).' },
        remoteDir: { type: 'string', description: 'Absolute case directory on the host, e.g. /work/user/case.' },
        direction: { type: 'string', enum: ['up', 'down'], description: 'up (default): case -> host; down: host -> case.' },
        paths: { type: 'array', items: { type: 'string' }, description: 'direction down: relative paths to fetch (e.g. ["postProcessing", "log.foamMultiRun.abc", "0.5"]); default ["postProcessing"].' },
        delete: { type: 'boolean', description: 'direction up: --delete on the remote copy (files removed locally are removed remotely).' },
        dryRun: { type: 'boolean', description: 'rsync -n: show what would be transferred.' },
      },
      required: ['casePath', 'host', 'remoteDir'],
    },
    output: { schema: { type: 'object' }, render: (_a, v) => textOut(v) },
    timeoutMs: 900000,
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      const dir = resolveCase(cfg, args.casePath)
      if (!dir || !existsSync(dir)) return { ok: false, error: 'case not found: ' + dir + caseLookupHint(cfg) }
      const host = String(args.host || '').trim()
      const gate = await remoteControlGate(cfg, getApproval, exec, { host, tool: 'openfoam_remote_sync', operation: `rsync ${args.direction === 'down' ? 'from' : 'to'} ${host}` })
      if (!gate.ok) return gate
      return syncRemote(cfg, {
        host,
        srcDir: dir,
        remoteDir: String(args.remoteDir || '').trim(),
        direction: args.direction === 'down' ? 'down' : 'up',
        paths: Array.isArray(args.paths) ? args.paths : [],
        delete: args.delete === true,
        dryRun: args.dryRun === true,
      })
    },
  },
  // --- tool: launch a solver detached on a remote host ---
  {
    name: 'openfoam_remote_run',
    description: 'Launch a solver detached on a remote host over SSH (setsid, BatchMode): sources the remote OpenFOAM bashrc, optionally runs decomposePar first, starts the command with output in a remote log, and registers the run in the case registry with host, pid/pgid and remoteLog. The command passes the same whitelist and shell-metacharacter check as a local run (mpirun -np N foamMultiRun -parallel, foamRun, ...). Requires the host in remoteHosts and remoteControl = ask or allow. Follow with openfoam_remote_probe or openfoam_run_watch (both poll over SSH), then openfoam_remote_sync direction=down to fetch results.',
    parameters: {
      type: 'object',
      properties: {
        casePath: { type: 'string', description: 'Local case directory (the remote copy at remoteDir is what runs).' },
        host: { type: 'string', description: 'SSH host from remoteHosts.' },
        remoteDir: { type: 'string', description: 'Absolute case directory on the host (already synced with openfoam_remote_sync).' },
        command: { type: 'string', description: 'Command to run, e.g. "mpirun -np 16 foamMultiRun -parallel" or "foamRun".' },
        bashrc: { type: 'string', description: 'OpenFOAM bashrc on the host, e.g. /opt/openfoam14/etc/bashrc.' },
        libPaths: { type: 'array', items: { type: 'string' }, description: 'Absolute directories prepended to LD_LIBRARY_PATH on the host (custom case libraries, e.g. libspecularRadiation.so).' },
        decompose: { type: 'boolean', description: 'Run decomposePar first in the same detached script (multi-region: decomposePar -allRegions).' },
        logName: { type: 'string', description: 'Log file name inside remoteDir; default log.<app>.<timestamp>.' },
      },
      required: ['casePath', 'host', 'remoteDir', 'command', 'bashrc'],
    },
    output: { schema: { type: 'object' }, render: (_a, v) => textOut(v) },
    timeoutMs: 120000,
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      const dir = resolveCase(cfg, args.casePath)
      if (!dir || !existsSync(dir)) return { ok: false, error: 'case not found: ' + dir + caseLookupHint(cfg) }
      const allow = commandAllowed(args.command, cfg.extraCommands, cfg.envAllow, builtExeNames())
      if (!allow.ok) return { ok: false, error: 'command refused: ' + allow.reason, hint: allow.hint || 'run one whitelisted OpenFOAM command with plain arguments' }
      const host = String(args.host || '').trim()
      const gate = await remoteControlGate(cfg, getApproval, exec, { host, tool: 'openfoam_remote_run', operation: `launch "${args.command}" on ${host}` })
      if (!gate.ok) return gate
      const launched = await launchRemote(cfg, {
        host,
        remoteDir: String(args.remoteDir || '').trim(),
        command: String(args.command).trim(),
        bashrc: String(args.bashrc || '').trim(),
        libPaths: Array.isArray(args.libPaths) ? args.libPaths : [],
        decompose: args.decompose === true,
        multiRegion: caseRegions(dir).length > 0 || existsSync(join(dir, 'system', 'regionSolvers')),
        logName: args.logName || null,
      })
      if (!launched.ok) return launched
      const id = 'run' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6)
      const run = {
        id,
        casePath: dir,
        command: launched.command,
        startedAt: Date.now(),
        status: 'running',
        verified: false,
        statusSource: 'declared',
        origin: 'remote-launch',
        transport: 'ssh',
        site: host,
        host,
        remoteCasePath: String(args.remoteDir || '').trim(),
        pid: launched.pid,
        pgid: launched.pgid,
        remoteLog: launched.remoteLog,
      }
      writeRun(cfg, run)
      return {
        ok: true,
        runId: id,
        casePath: dir,
        host,
        remoteDir: run.remoteCasePath,
        pid: launched.pid,
        pgid: launched.pgid,
        remoteLog: launched.remoteLog,
        status: 'unverified',
        verified: false,
        remote: true,
        registry: join(run.runsDir, id + '.json'),
        note: 'the solver runs on the host; refresh with openfoam_remote_probe or openfoam_run_watch (both poll over SSH), fetch results with openfoam_remote_sync direction=down',
      }
    },
  },
  // --- tool: stop a remote run ---
  {
    name: 'openfoam_remote_stop',
    description: 'Stop a remote run registered on a host: SIGTERM to its process group, then SIGKILL after a grace wait, over SSH. Requires the host in remoteHosts and remoteControl = ask or allow. The registry marks the run stopped and its journal line is written.',
    parameters: {
      type: 'object',
      properties: {
        run_id: { type: 'string', description: 'Run id from openfoam_remote_run or openfoam_run_attach.' },
        casePath: { type: 'string', description: 'The case that holds `.openfoam-runs/`.' },
      },
      required: ['run_id'],
    },
    output: { schema: { type: 'object' }, render: (_a, v) => textOut(v) },
    timeoutMs: 90000,
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      const r = readRun(cfg, args.run_id, { casePath: args.casePath })
      if (!r) return { ok: false, error: 'no such run: ' + args.run_id }
      if (!isRemoteRunRecord(r)) return { ok: false, error: `run ${args.run_id} is a local run; openfoam_solver_stop stops it` }
      const host = String(r.host || r.site || '').trim()
      const gate = await remoteControlGate(cfg, getApproval, exec, { host, tool: 'openfoam_remote_stop', operation: `stop run ${args.run_id}` })
      if (!gate.ok) return gate
      const res = await stopRemote(cfg, r)
      if (!res.ok) return { ...res, runId: r.id }
      r.status = 'stopped'
      r.statusSource = 'ssh-stop'
      r.verifiedAt = new Date().toISOString()
      r.remoteAlive = false
      if (!r.endedAt) r.endedAt = Date.now()
      writeRun(cfg, r)
      try {
        if (!r.journaled) {
          appendRunEntry(r.casePath, { runId: r.id, status: 'stopped', lastTime: r.lastTime || null, durationMs: r.endedAt - (Number(r.startedAt) || r.endedAt), command: r.command, site: r.site })
          r.journaled = true
          writeRun(cfg, r)
        }
      } catch { /* the stop result must survive a read-only journal */ }
      return { ok: true, runId: r.id, host: res.host, pid: res.pid, pgid: res.pgid, status: 'stopped', stopped: res.stopped }
    },
  },
  // --- tool: list durable background runs ---
  {
    name: 'openfoam_run_list',
    description: 'List background and externally registered runs from the durable registry (id, case, command, status, last Time, duration; external runs also carry site/host/pid/remoteLog and start as unverified). Survives restarts; statuses: running | unverified | stalled | success | interrupted | stopped | stopping.',
    parameters: {
      type: 'object',
      properties: {
        status: { type: 'string', description: 'Optional filter: running | unverified | stalled | success | interrupted | stopped | stopping.' },
        casePath: { type: 'string', description: 'Only runs whose case is this directory (relative paths resolve against the session workspace).' },
        site: { type: 'string', description: 'Only runs registered with this site or host.' },
        limit: { type: 'number', description: 'Maximum number of newest runs to return; default all.' },
        probe: { type: 'boolean', description: 'For remote runs, poll each host over SSH (liveness + log tail) and attach its verified status; slower, needs the hosts in remoteHosts.' },
      },
    },
    output: { schema: { type: 'object' }, render: (_a, v) => textOut(v) },
    timeoutMs: 60000,
    isConcurrencySafe: () => true,
    execute: async (args) => {
      const wantedCase = args.casePath ? resolveCase(cfg, args.casePath) : null
      const matched = []
      for (const id of listRunIds(cfg)) {
        const s = runSnapshot(cfg, id)
        if (!s) continue
        if (args.status && s.status !== args.status) continue
        if (wantedCase && resolveCase(cfg, String(s.casePath || '')) !== resolveCase(cfg, wantedCase)) continue
        if (args.site && String(s.site || s.host || '') !== String(args.site)) continue
        matched.push(s)
      }
      matched.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0))
      const total = matched.length
      const limit = Number(args.limit)
      const runs = Number.isFinite(limit) && limit > 0 ? matched.slice(0, Math.floor(limit)) : matched
      const live = matched.filter((r) => !r.remote && ['running', 'stopping', 'stalled'].includes(String(r.status || '')))
      const unverified = matched.filter((r) => r.status === 'unverified')
      if (args.probe === true) {
        for (const r of runs) {
          if (!r.remote) continue
          try {
            const pr = await applyRemoteProbe(cfg, { run_id: r.runId, casePath: args.casePath, log_lines: 3 })
            r.remoteProbe = pr.ok
              ? { status: pr.status, alive: pr.alive, lastTime: pr.lastTime ?? null, logState: pr.logState ?? null, lastProbeAt: pr.lastProbeAt }
              : { ok: false, error: pr.error }
          } catch (e) {
            r.remoteProbe = { ok: false, error: String((e && e.message) || e) }
          }
        }
      }
      return {
        ok: true,
        count: runs.length,
        ...(total !== runs.length ? { total } : {}),
        runningRanks: live.reduce((n, r) => n + ranksRequested(r.command), 0),
        ...(live.length ? { capacity: { ...hostCapacity(cfg.capacity || {}), busy: runningRanks(cfg) } } : {}),
        ...(unverified.length
          ? {
              unverifiedRuns: unverified.map((r) => r.runId),
              unverifiedNote: 'registered external runs have no local PID/log check; their status is declared, not verified',
            }
          : {}),
        runs,
      }
    },
  },
  ]
}
