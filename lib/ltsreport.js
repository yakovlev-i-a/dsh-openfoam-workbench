// Local time stepping turns the log clock into a half-truth: the run reports
// `Time = 20` while the gas in the flame zone may have advanced by seconds. Two
// "successful" 1000 s runs can be 10 s and 0.1 s of physical flame time, and
// nothing in the residual history says so. This module reads the three lines an
// LTS log already prints and answers "how much time did the gas actually see?".
import { join } from 'node:path'
import { dictEntry, readText, TIME_VALUE } from './runtime.js'

const NUM = String.raw`[-+]?\d*\.?\d+(?:[eE][-+]?\d+)?`

export const FLOW_TIME_SCALE = new RegExp(
  String.raw`Flow time scale min/max\s*=\s*(${NUM})\s*,\s*(${NUM})`,
  'g',
)
export const SMOOTHED_TIME_SCALE = new RegExp(
  String.raw`Smoothed flow time scale min/max\s*=\s*(${NUM})\s*,\s*(${NUM})`,
  'g',
)

function pairs(text, re) {
  const out = []
  re.lastIndex = 0
  let m
  while ((m = re.exec(text))) out.push({ min: Number(m[1]), max: Number(m[2]) })
  return out
}

/**
 * Read an LTS solver log.
 *
 * `effectiveTime` is the sum of the (smoothed) local steps, i.e. the physical
 * time the fastest cell saw — the number to compare with the clock. The smoothed
 * value is what OpenFOAM applies, so it wins when both are printed.
 */
export function parseLtsLog(text) {
  const log = String(text || '')
  const flow = pairs(log, FLOW_TIME_SCALE)
  const smoothed = pairs(log, SMOOTHED_TIME_SCALE)
  const applied = smoothed.length ? smoothed : flow
  const steps = applied.length
  const sum = applied.reduce((a, p) => a + (Number.isFinite(p.max) ? p.max : 0), 0)
  const last = applied.length ? applied[applied.length - 1] : null
  const maxStep = applied.reduce((a, p) => (Number.isFinite(p.max) && p.max > a ? p.max : a), 0)
  const minStep = applied.reduce((a, p) => (Number.isFinite(p.min) && (a === null || p.min < a) ? p.min : a), null)
  return {
    lts: /\bUsing LTS\b/.test(log),
    steps,
    effectiveTime: steps ? sum : null,
    lastMin: last ? last.min : null,
    lastMax: last ? last.max : null,
    maxStep: steps ? maxStep : null,
    minStep,
    smoothedCount: smoothed.length,
    flowCount: flow.length,
  }
}

/**
 * The verdict: clock versus flame time.
 *
 * A ratio below 0.5 means more than half of the reported physical time never
 * reached the gas. The threshold is deliberately blunt — the point is to make
 * the number visible, not to grade the run.
 */
export function ltsVerdict({ clockTime, effectiveTime }) {
  if (!(clockTime > 0) || effectiveTime == null) return { level: 'unknown', ratio: null, text: null }
  const ratio = effectiveTime / clockTime
  if (ratio >= 0.9) {
    return {
      level: 'ok',
      ratio,
      text: `the gas advanced ${(ratio * 100).toFixed(0)}% of the clock time — the two clocks agree`,
    }
  }
  if (ratio >= 0.5) {
    return {
      level: 'warn',
      ratio,
      text: `the gas advanced ${(ratio * 100).toFixed(0)}% of the clock time (${effectiveTime.toPrecision(4)} of ${clockTime} s) — the run is real, but slower than it looks`,
    }
  }
  return {
    level: 'fail',
    ratio,
    text: `the gas advanced only ${(ratio * 100).toPrecision(2)}% of the clock time (${effectiveTime.toPrecision(4)} of ${clockTime} s) — the flame barely moved while the log counted ${clockTime} s`,
  }
}

/**
 * A whole report for one log: what the clock says, what the local steps say, and
 * where the cap that caused the gap lives.
 */
export function ltsLogClock(text) {
  const lines = String(text || '').split(/\r?\n/)
  let last = null
  for (const line of lines) {
    const m = TIME_VALUE.exec(line.trim())
    if (m) last = Number(m[1])
  }
  return Number.isFinite(last) ? last : null
}

export function ltsReport({ text, caseDir = null, clockTime: given = null }) {
  const parsed = parseLtsLog(text)
  const clockTime = given != null ? Number(given) : ltsLogClock(text)
  const verdict = ltsVerdict({ clockTime, effectiveTime: parsed.effectiveTime })
  let deltaTControl = null
  let controlEndTime = null
  if (caseDir) {
    const cd = readText(join(caseDir, 'system', 'controlDict'))
    if (cd) {
      const d = dictEntry(cd, 'deltaT')
      const e = dictEntry(cd, 'endTime')
      if (d != null && Number.isFinite(Number(d))) deltaTControl = Number(d)
      if (e != null && Number.isFinite(Number(e))) controlEndTime = Number(e)
    }
  }
  // Compare the local step with the clock increment the run *actually* used
  // (clockTime / steps), not with the current controlDict value: the dictionary
  // is often edited between runs, and a stale deltaT would fake the ratio.
  const clockStep = parsed.steps > 0 && clockTime != null ? clockTime / parsed.steps : null
  const perClockStep = clockStep != null ? parsed.lastMax : null
  const ratioPerStep = clockStep != null && clockStep > 0 && parsed.lastMax != null ? parsed.lastMax / clockStep : null
  const out = {
    ok: true,
    lts: parsed.lts,
    steps: parsed.steps,
    clockTime,
    endTime: controlEndTime,
    effectiveTime: parsed.effectiveTime,
    localStep: { min: parsed.minStep, max: parsed.maxStep, lastMin: parsed.lastMin, lastMax: parsed.lastMax },
    deltaTControl,
    clockStep,
    localStepPerClockStep: perClockStep,
    ratioPerClockStep: ratioPerStep,
    verdict: verdict.level,
    reason: verdict.text,
    source: parsed.smoothedCount ? 'Smoothed flow time scale' : parsed.flowCount ? 'Flow time scale' : null,
  }
  if (!parsed.lts && !parsed.steps) {
    return {
      ok: false,
      error: 'this log is not an LTS run: no "Using LTS" line and no "Flow time scale" lines',
      hint: 'LTS prints `Using LTS` and then `Flow time scale min/max = …` per step; a plain Euler/backward run has neither. Check fvSchemes: ddtSchemes { default localEuler; }.',
    }
  }
  if (verdict.level === 'fail' || verdict.level === 'warn') {
    out.hint =
      'raise PIMPLE/maxDeltaT in the fluid fvSolution (openfoam_dict_set entry="PIMPLE/maxDeltaT") — but only together with alphaTemp and alphaY, or the flame step will overshoot and the kinetics aborts with signal 8'
  }
  if (ratioPerStep != null && ratioPerStep < 0.1) {
    out.hint = `the local step (${parsed.lastMax}) is far below the clock increment (${clockStep}) — maxCo is not the limit here, PIMPLE/maxDeltaT is; raising it is the only lever`
  }
  return out
}
