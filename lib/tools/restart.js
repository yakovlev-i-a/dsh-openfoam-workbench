// openfoam_case_restart: snapshot a case at a written time into a new case.
// Restarting a long CHT/combustion run by hand is reconstruct → copy
// <t>/fluid|solid → edit controlDict startTime → edit BCs, and the provenance
// (what the new case started from) survives only in somebody's memory.
import { existsSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { bashrcFor, foamEnv, getSessionCwd, resolveCase, runFoam, textOut } from '../runtime.js'
import { caseRegions, regionSolvers } from '../of-case.js'
import { restartCase, writtenTimes } from '../restart.js'

/** reconstructPar -time <t>, for a decomposed source whose serial time is missing. */
async function reconstructAt(cfg, dir, time, args, exec) {
  const env = foamEnv({ env: args.env, libPaths: args.libPaths, envAllow: cfg.envAllow })
  if (!env.ok) return { ok: false, error: env.error, hint: env.hint }
  const bash = bashrcFor(cfg, args.distribution)
  if (!bash || !existsSync(bash)) return { ok: false, error: 'bashrc/foamRoot not configured' }
  const regions = caseRegions(dir)
  const multi = regions.length > 0
  const base = ['reconstructPar', '-time', String(time)]
  const useAll = multi && (Object.keys(regionSolvers(dir)).length > 0 || existsSync(join(dir, 'system', 'regionSolvers')))
  const commands = useAll ? [base.concat('-allRegions')] : multi ? regions.map((r) => base.concat('-region', r)) : [base]
  const done = []
  for (const argv of commands) {
    const rr = await runFoam(argv, {
      bashrc: bash, dir, env: args.env, libPaths: args.libPaths, envAllow: cfg.envAllow,
      signal: exec && exec.signal, timeoutMs: 300000,
    })
    const log = (rr.stdout || '') + (rr.stderr ? '\n[stderr]\n' + rr.stderr : '')
    done.push({ command: argv.join(' '), ok: rr.ok, exitCode: rr.code, ...(rr.ok ? {} : { logTail: log.slice(-3000) }) })
    if (!rr.ok) return { ok: false, error: `reconstructPar failed for time ${time}`, commands: done, logTail: log.slice(-3000) }
  }
  return { ok: true, commands: done }
}

export default function restartTools({ cfg, getCwd }) {
  async function destinationBase(exec) {
    const live = typeof getCwd === 'function' && exec ? await getCwd(exec) : null
    const session = live || getSessionCwd()
    return {
      session: session ? resolve(String(session)) : null,
      base: resolve(session || process.cwd()),
    }
  }

  return [
    {
      name: 'openfoam_case_restart',
      description:
        'Start a new case from a written time of another case — the clean way to continue a long CHT or combustion run. ' +
        'Copies system/ and constant/, puts the fields written at `time` into 0/ (per region for a multi-region case), ' +
        'sets controlDict startTime to that time, optionally rewrites patch boundary conditions, and records the ' +
        'provenance in cases/CASES.md. A time directory that still holds a mesh (AMR) becomes the case mesh. With ' +
        'reconstruct: true a decomposed source is reconstructed at that time first. Use openfoam_reconstruct for the ' +
        'whole decomposed run, openfoam_case_clone for a plain copy.',
      parameters: {
        type: 'object',
        properties: {
          src: { type: 'string', description: 'Source case directory (relative to the session workspace or absolute).' },
          dst: { type: 'string', description: 'New case directory, inside the session workspace (relative to it or absolute).' },
          time: { type: 'string', description: 'Written time to restart from ("0.2"), or "latest" (default).' },
          regions: { type: 'array', items: { type: 'string' }, description: 'Multi-region case: only these regions are taken from that time; the others keep their initial 0/<region>.' },
          reconstruct: { type: 'boolean', description: 'If the serial time is missing but processor*/<time> exists, run reconstructPar -time <time> first.' },
          bc: {
            type: 'array',
            description: 'Boundary changes applied to the new 0/ fields: {region?, field, patch, type, value?}. Only the type word (and value) is replaced; the rest of the patch block stays.',
            items: {
              type: 'object',
              properties: {
                region: { type: 'string' },
                field: { type: 'string', description: 'Field name, e.g. T.' },
                patch: { type: 'string', description: 'Patch name in boundaryField.' },
                type: { type: 'string', description: 'New boundary condition type, e.g. fixedValue or coupledTemperature.' },
                value: { type: 'string', description: 'Optional value entry, e.g. "uniform 350".' },
              },
              required: ['field', 'patch', 'type'],
            },
          },
          force: { type: 'boolean', description: 'Reuse an existing destination directory (files are overwritten).' },
          note: { type: 'string', description: 'Purpose of the new case for cases/CASES.md.' },
          series: { type: 'string', description: 'Study these cases belong to, for cases/CASES.md.' },
          distribution: { type: 'string', description: 'For reconstruct: org | com.' },
          env: { type: 'object', additionalProperties: { type: 'string' }, description: 'For reconstruct: extra environment.' },
          libPaths: { type: 'array', items: { type: 'string' }, description: 'For reconstruct: extra library directories.' },
        },
        required: ['src', 'dst'],
      },
      output: { schema: { type: 'object' }, render: (_a, v) => textOut(v) },
      timeoutMs: 600000,
      isConcurrencySafe: () => false,
      execute: async (args, exec) => {
        const src = resolveCase(cfg, args.src)
        if (!src || !existsSync(src)) return { ok: false, error: 'source case not found: ' + src }
        const { base } = await destinationBase(exec)
        const dst = isAbsolute(String(args.dst)) ? resolve(String(args.dst)) : resolve(base, String(args.dst))
        const relDst = relative(base, dst)
        if (!relDst || relDst.startsWith('..') || isAbsolute(relDst)) {
          return { ok: false, error: `destination is outside the session workspace: ${dst}`, hint: `the session workspace is ${base}` }
        }
        const relSrc = relative(src, dst)
        if (relSrc && (!relSrc.startsWith('..') && !isAbsolute(relSrc))) {
          return { ok: false, error: 'destination is inside the source: ' + dst }
        }
        const allRegions = caseRegions(src)
        const multi = allRegions.length > 0
        const times = writtenTimes(src, allRegions)
        const wantedTime = args.time === undefined || args.time === null || args.time === '' || args.time === 'latest'
          ? times[times.length - 1]
          : String(args.time)
        let reconstructResult = null
        if (wantedTime && !times.includes(wantedTime) && args.reconstruct === true) {
          const decomposed = existsSync(join(src, 'processor0', wantedTime)) || existsSync(join(src, 'processor0', wantedTime, allRegions[0] || ''))
          if (!decomposed) {
            return { ok: false, error: `time ${wantedTime} is not present in the serial case or under processor0/`, available: times.slice(-12) }
          }
          const rec = await reconstructAt(cfg, src, wantedTime, args, exec)
          if (!rec.ok) return { ok: false, ...rec }
          reconstructResult = rec.commands
        }
        if (args.reconstruct === true && !times.length && !wantedTime) {
          return { ok: false, error: 'no written times found; pass time explicitly to reconstruct that time' }
        }
        const result = restartCase({
          src,
          dst,
          time: wantedTime || 'latest',
          regions: Array.isArray(args.regions) ? args.regions : null,
          bc: Array.isArray(args.bc) ? args.bc : [],
          force: args.force === true,
          note: args.note || null,
          series: args.series || null,
        })
        return reconstructResult ? { ...result, reconstruct: reconstructResult } : result
      },
    },
  ]
}
