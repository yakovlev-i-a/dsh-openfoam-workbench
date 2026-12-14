// openfoam_compare_series: "has the curve moved?" is the question behind every
// Python-vs-native, coarse-vs-fine and before-vs-after check, and it was answered
// with a hand-written script each time. The numbers are the point; openfoam_plot
// draws the two curves once the verdict says they are worth looking at.
import { isAbsolute, join } from 'node:path'
import { compareSeriesValues, readSeriesFile } from '../series.js'
import { resolveCase } from '../runtime.js'

function readOne(spec, baseDir, side) {
  if (!spec || typeof spec !== 'object') return { ok: false, error: `${side} must be an object with path and y` }
  if (!spec.path) return { ok: false, error: `${side}.path is required` }
  const path = isAbsolute(spec.path) ? spec.path : join(baseDir, spec.path)
  const r = readSeriesFile(path, { x: spec.x, y: spec.y })
  if (!r.ok) return { ...r, side }
  return { ...r, side, label: String(spec.label || r.yName) }
}

const fmt = (v) => (Number.isFinite(v) ? Number(v).toPrecision(4) : String(v))

export default function compareTools({ cfg }) {
  return [
    {
      name: 'openfoam_compare_series',
      description: 'Compare two table histories on their shared x range by linear interpolation: number of points, overlap, RMS, bias (b - a), maximum absolute difference, relative RMS against a, and the shift of the absolute peak. Verdict match/drift against a threshold (default 2% relative RMS). Read-only; pair with openfoam_plot to show the curves.',
      parameters: {
        type: 'object',
        properties: {
          casePath: { type: 'string', description: 'Case directory (relative to the session workspace). Omit for workspace-level tables.' },
          a: {
            type: 'object',
            description: 'Reference history (the baseline).',
            properties: {
              path: { type: 'string' }, x: { anyOf: [{ type: 'string' }, { type: 'number' }] },
              y: { anyOf: [{ type: 'string' }, { type: 'number' }] }, label: { type: 'string' },
            },
            required: ['path', 'y'],
          },
          b: {
            type: 'object',
            description: 'History to compare against a.',
            properties: {
              path: { type: 'string' }, x: { anyOf: [{ type: 'string' }, { type: 'number' }] },
              y: { anyOf: [{ type: 'string' }, { type: 'number' }] }, label: { type: 'string' },
            },
            required: ['path', 'y'],
          },
          threshold: { type: 'number', description: 'Relative-RMS tolerance for "match"; default 0.02 (2%).' },
        },
        required: ['a', 'b'],
      },
      output: {
        schema: { type: 'object' },
        render: (_a, v) => {
          if (!v) return [{ type: 'text', text: 'openfoam_compare_series: no result' }]
          if (!v.ok) return [{ type: 'text', text: 'openfoam_compare_series failed: ' + String(v.error || 'unknown error') }]
          const overlap = Array.isArray(v.overlap) ? v.overlap : [null, null]
          const labelA = v.a && v.a.label ? v.a.label : 'a'
          const labelB = v.b && v.b.label ? v.b.label : 'b'
          return [{
            type: 'text',
            text: [
              `${labelA} vs ${labelB}`,
              `n=${v.n == null ? '?' : v.n}  overlap=${fmt(overlap[0])}..${fmt(overlap[1])}`,
              `RMS=${fmt(v.rms)}  bias(b-a)=${fmt(v.bias)}  max|d|=${fmt(v.maxAbs)}  relative RMS=${v.relativeRms == null ? 'infinite' : fmt(v.relativeRms * 100) + '%'}`,
              `peak shift=${fmt(v.peakShift)} (a at ${fmt(v.xPeakA)}, b at ${fmt(v.xPeakB)})`,
              `verdict: ${String(v.verdict || 'unknown').toUpperCase()} — ${v.reason || ''}`,
            ].join('\n'),
          }]
        },
      },
      timeoutMs: 30000,
      isConcurrencySafe: () => true,
      execute: async (args) => {
        const caseDir = args.casePath ? resolveCase(cfg, args.casePath) : ''
        const baseDir = caseDir || process.cwd()
        const a = readOne(args.a, baseDir, 'a')
        if (!a.ok) return a
        const b = readOne(args.b, baseDir, 'b')
        if (!b.ok) return b
        const threshold = Number(args.threshold) > 0 ? Number(args.threshold) : 0.02
        const c = compareSeriesValues(a, b, { threshold })
        if (!c.ok) return c
        return {
          ok: true,
          tool: 'openfoam_compare_series',
          a: { path: a.path, x: a.xName, y: a.yName, label: a.label, points: a.x.length },
          b: { path: b.path, x: b.xName, y: b.yName, label: b.label, points: b.x.length },
          n: c.n,
          overlap: c.overlap,
          rms: c.rms,
          bias: c.bias,
          maxAbs: c.maxAbs,
          aRms: c.aRms,
          relativeRms: Number.isFinite(c.relativeRms) ? c.relativeRms : null,
          ...(Number.isFinite(c.relativeRms) ? {} : { relativeRmsInfinite: true }),
          aRange: c.aRange,
          peakShift: c.peakShift,
          xPeakA: c.xPeakA,
          xPeakB: c.xPeakB,
          threshold: c.threshold,
          verdict: c.verdict,
          reason: c.reason,
        }
      },
    },
  ]
}
