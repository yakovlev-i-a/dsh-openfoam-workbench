import { accessSync, constants as fsConstants, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { bashrcFor, foamEnv, resolveCase, runFoam, textOut } from '../runtime.js'
import { registerBuiltExe } from '../of-case.js'

/** Where a build actually installs: FOAM_USER_LIBBIN as the sourced bashrc sets it. */
async function effectiveUserLibbin(bash, dir) {
  const r = await runFoam(['bash', '-c', 'printf %s \"$FOAM_USER_LIBBIN\"'], { bashrc: bash, dir, timeoutMs: 60000 })
  return r.ok ? String(r.stdout || '').trim() : ''
}

/** Where a build actually installs an EXE: FOAM_USER_APPBIN as the sourced bashrc sets it. */
async function effectiveUserAppbin(bash, dir) {
  const r = await runFoam(['bash', '-c', 'printf %s \"$FOAM_USER_APPBIN\"'], { bashrc: bash, dir, timeoutMs: 60000 })
  return r.ok ? String(r.stdout || '').trim() : ''
}

/**
 * wmake tracks source dependencies, not compiler/linker flags: a Make/options
 * change alone leaves the old objects in place and the "successful" build keeps
 * the previous library. A marker next to Make/ holds a hash of Make/options and
 * Make/files after each successful build, so a changed recipe forces wclean.
 */
const BUILD_MARKER = '.dsh-build.json'

function makeRecipeHash(dir) {
  const h = createHash('sha256')
  for (const name of ['Make/options', 'Make/files']) {
    try {
      h.update(readFileSync(join(dir, name)))
    } catch {
      h.update(name)
    }
  }
  return h.digest('hex').slice(0, 16)
}

function readBuildMarker(dir) {
  try {
    const j = JSON.parse(readFileSync(join(dir, BUILD_MARKER), 'utf8'))
    return j && typeof j.makeHash === 'string' ? j : null
  } catch {
    return null
  }
}

function writeBuildMarker(dir, makeHash, extra) {
  try {
    writeFileSync(join(dir, BUILD_MARKER), JSON.stringify({ makeHash, at: new Date().toISOString(), ...extra }, null, 1) + '\n')
  } catch {
    // a read-only module dir is not an error: the rebuild simply happens again
  }
}

/**
 * Can a build write there? The check walks up to the nearest existing ancestor,
 * because wmake creates the platform directory itself. A read-only target is the
 * usual outcome of a lib dir outside the workspace (the file sandbox) or of a
 * system-owned ~/OpenFOAM tree.
 */
function writableTarget(target) {
  let p = resolve(target)
  for (;;) {
    if (existsSync(p)) {
      try {
        accessSync(p, fsConstants.W_OK)
        return { ok: true, existing: p }
      } catch (e) {
        return { ok: false, existing: p, error: String((e && e.message) || e) }
      }
    }
    const parent = dirname(p)
    if (parent === p) return { ok: false, existing: null, error: 'no existing ancestor' }
    p = parent
  }
}
import { firstError, readMakeFiles, verifyLibraryFile } from '../buildlib.js'

/**
 * wmake wants its options BEFORE the target: `wmake libso -j4` treats '-j4' as
 * a directory to change into ("wmake error: could not change to directory
 * '-j4'"), and the split form `wmake libso -j 4` fails the same way, because
 * everything after the target is read as another target.
 */
export function wmakeArgv(isLib, jobs) {
  const n = Math.max(1, Math.min(Number(jobs) || 4, 32))
  return isLib ? ['wmake', `-j${n}`, 'libso'] : ['wmake', `-j${n}`]
}

export default function buildTools({ cfg }) {
  return [
  // --- tool: build a solver module ---
  {
    name: 'openfoam_solver_build',
    description: 'Build an OpenFOAM solver or library module from the workspace: sources the bashrc, optionally wclean, then `wmake -jN` (EXE) or `wmake -jN libso` (LIB — options before the target, the only order wmake accepts). Returns the first error and the log tail. dryRun:true is the fast first-error pass. A library is verified after the build (the file exists, is non-empty, exports dynamic symbols, has no unresolved dependency) because `-help` does not exist for a `.so`; smoke:true runs `<solver> -help` for a binary. A built EXE is then trusted by openfoam_run for the rest of the session; binDir installs it where FOAM_USER_APPBIN is read-only and makes the absolute path launchable even though the directory is not on PATH.',
    parameters: {
      type: 'object',
      properties: {
        modulePath: { type: 'string' },
        clean: { type: 'boolean', description: 'Run wclean first (a full rebuild). Not needed after a Make/options change: the tool remembers the last recipe and rebuilds from scratch by itself.' },
        dryRun: { type: 'boolean', description: 'Fast first-error pass: no wclean, one job, so the earliest compile error surfaces with its context.' },
        smoke: { type: 'boolean', description: 'After a successful build run `<solver> -help` and report its exit code. For a library this instead fails when the post-build file check failed (a `.so` has no `-help`; the file check runs anyway).' },
        solver: { type: 'string', description: 'With smoke: the solver binary to run instead of the module target (e.g. a solver built elsewhere).' },
        jobs: { type: 'number' },
        distribution: { type: 'string', description: 'org | com' },
        libbin: { type: 'string', description: 'Absolute directory to install a library into (overrides FOAM_USER_LIBBIN for wmake). Use it when the run must load the library from a place the sourced bashrc does not point at — for example a lib dir inside the workspace, which is the only place the file sandbox lets a build write.' },
        binDir: { type: 'string', description: 'Absolute directory to install an executable into (overrides FOAM_USER_APPBIN for wmake). Use it when FOAM_USER_APPBIN is read-only, e.g. a system-wide OpenFOAM. The built absolute path is trusted by openfoam_run for this session, so it can be launched by path even though the directory is not on PATH.' },
        env: { type: 'object', additionalProperties: { type: 'string' }, description: 'Extra build environment. LD_LIBRARY_PATH, FOAM_USER_LIBBIN and names matched by the built-in safe prefixes or the plugin setting envAllow are accepted; LD_PRELOAD/PATH and other loader/shell hooks are refused.' },
        libPaths: { type: 'array', items: { type: 'string' }, description: 'Shortcut for env.LD_LIBRARY_PATH: libraries the build links against.' },
      },
      required: ['modulePath'],
    },
    output: { schema: { type: 'object' }, render: (_a, v) => textOut(v) },
    timeoutMs: 600000,
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      const p = resolveCase(cfg, args.modulePath)
      if (!existsSync(join(p, 'Make/files'))) return { ok: false, error: 'not a module: ' + p }
      const bash = bashrcFor(cfg, args.distribution)
      if (!bash || !existsSync(bash)) return { ok: false, error: 'bashrc/foamRoot not configured' }
      const make = readMakeFiles(p)
      const dryRun = args.dryRun === true
      const jobs = dryRun ? 1 : Math.max(1, Math.min(Number(args.jobs) || 4, 32))
      const buildArgv = wmakeArgv(make.isLib, jobs)
      // A library installs where FOAM_USER_LIBBIN points, and that dir is often
      // outside the workspace (read-only under the file sandbox) or missing the
      // dir the run will search. Resolve the target first, then refuse with a fix
      // instead of surfacing wmake's "Permission denied" two minutes later.
      if (!make.isLib && args.libbin !== undefined) return { ok: false, error: 'libbin is for a library target; an executable uses binDir' }
      if (make.isLib && args.binDir !== undefined) return { ok: false, error: 'binDir is for an executable target; a library uses libbin' }
      let libbin = ''
      if (args.libbin !== undefined) {
        if (typeof args.libbin !== 'string' || !isAbsolute(args.libbin)) return { ok: false, error: 'libbin must be an absolute directory', libbin: args.libbin }
        libbin = args.libbin
      }
      let binDir = ''
      if (args.binDir !== undefined) {
        if (typeof args.binDir !== 'string' || !isAbsolute(args.binDir)) return { ok: false, error: 'binDir must be an absolute directory', binDir: args.binDir }
        binDir = args.binDir
      }
      const env = foamEnv({ env: args.env, libPaths: args.libPaths, build: true, envAllow: cfg.envAllow })
      if (!env.ok) return { ok: false, error: env.error, hint: env.hint }
      if (libbin && env.userLibbin && resolve(libbin) !== resolve(env.userLibbin)) {
        return { ok: false, error: 'libbin and env.FOAM_USER_LIBBIN name different install targets; pass one of them' }
      }
      if (!libbin && env.userLibbin) libbin = env.userLibbin
      const envAppbin = env.vars && env.vars.FOAM_USER_APPBIN ? String(env.vars.FOAM_USER_APPBIN) : ''
      if (binDir && envAppbin && resolve(binDir) !== resolve(envAppbin)) {
        return { ok: false, error: 'binDir and env.FOAM_USER_APPBIN name different install targets; pass one of them' }
      }
      if (!binDir && envAppbin) binDir = envAppbin
      // An EXE installs to FOAM_USER_APPBIN, which is frequently read-only (a
      // system-wide OpenFOAM). Resolve and check it before wmake, like libbin,
      // instead of surfacing "Permission denied" after a long compile.
      let binTarget = ''
      let binaryPath = ''
      let binInstalled = null
      if (!make.isLib) {
        const targetText = String(make.target || '')
        if (binDir && isAbsolute(targetText)) {
          return { ok: false, error: 'Make/files names an absolute EXE target; binDir cannot override it', hint: 'change Make/files to EXE = $(FOAM_USER_APPBIN)/<name>, then pass binDir' }
        }
        binTarget = binDir || (isAbsolute(targetText) ? dirname(targetText) : await effectiveUserAppbin(bash, p))
        if (!binTarget) return { ok: false, error: 'cannot determine FOAM_USER_APPBIN for this distribution; pass binDir explicitly' }
        const w = writableTarget(binTarget)
        if (!w.ok) {
          return {
            ok: false,
            error: `the executable install target is not writable: ${binTarget}`,
            binDir: binTarget,
            writableAncestor: w.existing,
            hint: 'Build into the workspace and run it by path: pass `binDir: <workspace>/<module>/bin`, then launch `<binDir>/<name>`. The tool trusts the built absolute path, so it does not need to be on PATH.',
          }
        }
        try { mkdirSync(binTarget, { recursive: true }) } catch (e) {
          return { ok: false, error: `cannot create the executable install directory: ${binTarget}`, binDir: binTarget, detail: String((e && e.message) || e) }
        }
        const rel = isAbsolute(targetText) ? '' : targetText.replace(/^\$\(FOAM_USER_APPBIN\)\/?/, '')
        binaryPath = isAbsolute(targetText) ? targetText : join(binTarget, rel || basename(targetText))
      }
      const installTarget = make.isLib ? (libbin || await effectiveUserLibbin(bash, p)) : ''
      if (make.isLib) {
        if (!installTarget) return { ok: false, error: 'cannot determine FOAM_USER_LIBBIN for this distribution; pass libbin explicitly' }
        const w = writableTarget(installTarget)
        if (!w.ok) {
          return {
            ok: false,
            error: `the library install target is not writable: ${installTarget}`,
            libbin: installTarget,
            writableAncestor: w.existing,
            hint: 'Build into the workspace and point the run at it: pass `libbin: <workspace>/<case>/lib` (or env.FOAM_USER_LIBBIN there), then give the run the same directory through `libPaths` or env.LD_LIBRARY_PATH.',
          }
        }
      }
      // The pre-flight checked `libbin`, so wmake must actually install there:
      // passing `libbin` only to the check wrote the library to the sourced
      // FOAM_USER_LIBBIN and then reported "the library was not written" — or,
      // worse on a real case, silently replaced the user's system-wide copy.
      const buildEnv = { ...(args.env || {}), ...(make.isLib && libbin ? { FOAM_USER_LIBBIN: libbin } : {}), ...(!make.isLib && binDir ? { FOAM_USER_APPBIN: binDir } : {}) }
      const t0 = Date.now()
      // A changed Make/options or Make/files invalidates every object, but wmake
      // does not know that — it only compares source timestamps.
      const recipeHash = makeRecipeHash(p)
      const marker = readBuildMarker(p)
      const recipeChanged = !!marker && marker.makeHash !== recipeHash
      const wantClean = !dryRun && (args.clean === true || recipeChanged)
      if (wantClean) {
        await runFoam(['wclean'], { bashrc: bash, dir: p, signal: exec && exec.signal, timeoutMs: 300000, env: buildEnv, libPaths: args.libPaths, build: true, envAllow: cfg.envAllow })
      }
      const r = await runFoam(buildArgv, { bashrc: bash, dir: p, signal: exec && exec.signal, timeoutMs: 600000, env: buildEnv, libPaths: args.libPaths, build: true, envAllow: cfg.envAllow })
      const log = (r.stdout || '') + (r.stderr ? '\n[stderr]\n' + r.stderr : '')
      // A library cannot print -help: the file, its symbols and its dependencies
      // are the evidence that it can be loaded at all.
      let library = null
      if (make.isLib && !dryRun && r.ok && installTarget) {
        const libPath = join(installTarget, basename(String(make.target || '')) + '.so')
        const run = (argv) => runFoam(argv, { bashrc: bash, dir: p, timeoutMs: 60000, env: buildEnv, libPaths: args.libPaths, build: true, envAllow: cfg.envAllow })
        library = await verifyLibraryFile(libPath, { run })
      }
      // smoke: a built binary that cannot print -help is not deployed yet
      let smoke = null
      const smokeTarget = args.solver ? String(args.solver) : (make.isLib ? '' : (binaryPath && existsSync(binaryPath) ? binaryPath : basename(String(make.target || ''))))
      if (args.smoke === true && r.ok) {
        if (library && !library.ok) smoke = { ok: false, error: 'the library was built but cannot be loaded: ' + library.problems.join('; '), library }
        else if (!smokeTarget) smoke = { ok: false, error: 'a library has no -help; pass `solver` to smoke-test a binary (the library file itself is checked automatically)' }
        else {
          const rs = await runFoam([smokeTarget, '-help'], { bashrc: bash, dir: p, timeoutMs: 90000, env: buildEnv, libPaths: args.libPaths, build: true, envAllow: cfg.envAllow })
          const slog = (rs.stdout || '') + (rs.stderr ? '\n[stderr]\n' + rs.stderr : '')
          smoke = { ok: rs.ok, solver: smokeTarget, exitCode: rs.code, logTail: slog.slice(-2000) }
        }
      }
      if (r.ok && !dryRun) {
        writeBuildMarker(p, recipeHash, { target: make.target })
        // A solver the tool just built is a real binary the user's wmake produced:
        // openfoam_run may then launch it without a manual extraCommands entry.
        // The name covers FOAM_USER_APPBIN-on-PATH; the path covers binDir.
        if (!make.isLib) {
          binInstalled = binaryPath ? existsSync(binaryPath) : false
          registerBuiltExe(basename(String(make.target || '')), binInstalled ? binaryPath : '')
        }
      }
      return {
        ok: r.ok, modulePath: p, target: make.target, isLib: make.isLib, exitCode: r.code, durationMs: Date.now() - t0,
        buildCommand: `${buildArgv.join(' ')}   (in ${p})`,
        ...(dryRun ? { dryRun: true } : {}),
        ...(recipeChanged ? { rebuilt: 'Make/options or Make/files changed since the last build: wclean ran first' } : {}),
        ...(args.clean === true && !dryRun ? { cleaned: true } : {}),
        ...(smoke ? { smoke } : {}),
        ...(library ? { library } : {}),
        ...(make.isLib ? { libbin: installTarget } : { binDir: binTarget, binary: binaryPath, ...(binInstalled !== null ? { installed: binInstalled } : {}) }),
        ...(env.libPaths ? { libPaths: env.libPaths } : {}),
        firstError: r.ok ? null : firstError(log), logTail: log.slice(-4000),
      }
    },
  },
  ]
}
