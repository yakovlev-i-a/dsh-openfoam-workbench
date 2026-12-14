// Whether this machine can take another N ranks.
//
// A run that asks for more ranks than the host has free does not fail: it starts,
// and then everything — the new run and the one that was already there — goes
// several times slower. Measured on a six-core box: leftover ranks took the step
// from 0.064 s to 2.5 s, with no error anywhere. Nothing in mpirun or OpenFOAM
// complains, so the gate lives here.
//
// Leaf module: node builtins only (runtime.js imports it to sum our own ranks).
import { availableParallelism, cpus as cpuList, loadavg } from 'node:os'

/**
 * Applications that finish in seconds. A rank cap on them is noise, not safety:
 * blockMesh on four ranks for a minute is not why a solver became slow.
 */
export const CHEAP_APPS = new Set([
  'blockMesh', 'checkMesh', 'snappyHexMesh', 'decomposePar', 'reconstructPar',
  'reconstructParMesh', 'setFields', 'topoSet', 'createPatch', 'renumberMesh',
  'changeDictionary', 'foamToVTK', 'surfaceFeatures', 'surfaceFeatureExtract',
  'createZones', 'setsToZones', 'foamListRegions', 'restore0Dir', 'foamPostProcess', 'postProcess',
])

/**
 * The host's capacity.
 *
 * `availableParallelism` honours a cgroup CPU quota, so a container that reports
 * its host's 64 cores does not let a run ask for 64; `loadavg` is host-wide and is
 * the only signal for work this plugin does not own (a session cannot enumerate
 * the host's processes from inside the sandbox — `ps` shows three pids).
 */
export function hostCapacity(over = {}) {
  let n = Number(over.cpus)
  if (!Number.isFinite(n) || n < 1) {
    try { n = availableParallelism() } catch { n = (cpuList() || []).length }
  }
  const l = over.load1 === undefined ? loadavg()[0] : Number(over.load1)
  return {
    cpus: Math.max(1, Math.round(Number.isFinite(n) && n > 0 ? n : 1)),
    load1: Math.max(0, Number.isFinite(l) ? l : 0),
  }
}

/**
 * Ranks a command line asks for: `mpirun -np 8 foamRun` → 8, `mpirun -np=4 …` → 4,
 * a serial command → 1. Only a real launcher is parsed, so an argument that merely
 * contains `-np` cannot inflate the number.
 */
export function ranksRequested(cmd) {
  const text = String(cmd || '').trim()
  if (!/^(mpirun|mpiexec)\b/.test(text)) return 1
  const m = /(?:^|\s)-{1,2}(?:np|n)(?:=|\s+)(\d+)/.exec(text)
  const n = m ? Number(m[1]) : 1
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 1
}

/** Ranks held by runs this plugin currently owns (a stalled run still holds them). */
export function busyRanks(runs = []) {
  let n = 0
  for (const r of Array.isArray(runs) ? runs : []) {
    if (!r) continue
    if (!['running', 'stopping', 'stalled'].includes(String(r.status || ''))) continue
    n += ranksRequested(r.command)
  }
  return n
}

/**
 * The verdict for one launch request. `conflict` is the hard case (more ranks than
 * free cores); `pressured` is a machine that is busy for reasons we cannot name —
 * worth a note, not a question.
 */
export function capacityVerdict({ requested, cpus, load1, busy = 0, pressure = 0.8 } = {}) {
  const rank = Math.max(1, Math.round(Number(requested) || 1))
  const cpu = Math.max(1, Math.round(Number(cpus) || 1))
  const used = Math.max(0, Math.round(Number(busy) || 0))
  const free = Math.max(0, cpu - used)
  const load = Math.max(0, Number(load1) || 0)
  return {
    requested: rank,
    cpus: cpu,
    busy: used,
    free,
    load1: Math.round(load * 100) / 100,
    conflict: rank > free,
    pressured: load > cpu * pressure,
  }
}

/** One line a caller can attach to a reply that ran anyway. */
export function capacityNote(v) {
  if (!v) return null
  const held = v.busy ? `, ${v.busy} already held by runs of this plugin` : ', none held by runs of this plugin'
  const why = v.conflict
    ? `${v.requested} ranks requested but only ${v.free} of ${v.cpus} CPU(s) free${held}`
    : `${v.cpus} CPU(s) at 1-min load ${v.load1}${held}`
  return `${why} — the host is oversubscribed, so expect a slower step per iteration (and if this run is meant for a cluster, this local number does not apply: check the cluster queue instead)`
}
