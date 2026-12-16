import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { basename, isAbsolute, join, relative, resolve } from 'node:path'
import { bashrcFor, dictEntry, escapeRe, getSessionCwd, pluginInfo, probeBashrc, readText, resolveCase, resolveCaseInfo, resolveScoped, resolveSource, rootFor, sourceRoots, sourceScopeRoots, stripComments, textOut, walk } from '../runtime.js'
import { resolveLanguage } from '../discover.js'
import { scaleGateApplies } from '../needs-input.js'
import { capsSummary, probeCaps, resetCapsCache, versionCaps } from '../versions.js'
import { classifySolver } from '../knowledge.js'
import { caseProbeFacts } from '../caselib.js'
import { recordCaseBlock } from '../journal.js'
import { inspectSolverModule, readMakeFiles } from '../buildlib.js'
import { parseBoundaryPatches } from '../of-engine.js'
import { caseBBox, caseRegions, ensureFoamFile, findFoamFile, foamFiles, regionFiles, regionGroups, regionSolvers, strayFoamFiles, zeroDirOf } from '../of-case.js'
import { compareSources, sha16 } from '../source-diff.js'
import { buildCallIndex, graphForIndex, suggestSymbols } from '../callgraph.js'

// Parsed call-graph indexes of immutable install trees, per process.
const ENV_INDEX_CACHE = new Map()

export default function envTools({ cfg, getCwd }) {
  // Where a relative destination resolves: the session workspace the user opened.
  // This is the same base resolveCase uses for reading, so a clone lands beside the
  // case it was read from.
  async function destinationBase(exec) {
    const live = typeof getCwd === 'function' && exec ? await getCwd(exec) : null
    const session = live || getSessionCwd()
    return {
      session: session ? resolve(String(session)) : null,
      base: resolve(session || process.cwd()),
    }
  }

// One distribution as a row: used by version_info(all: true), which absorbed
// the old openfoam_env_check.
async function distributionRow(cfg, key) {
  const bash = bashrcFor(cfg, key || '')
  const root = rootFor(cfg, key || '')
  const rep = {
    distribution: key || 'default',
    foamRoot: root || null,
    foamRootExists: !!root && existsSync(root),
    bashrc: bash || null,
    bashrcExists: !!bash && existsSync(bash),
    version: null,
    projectDir: null,
    flavor: null,
    ok: false,
  }
  if (rep.bashrcExists) {
    const r = await probeBashrc(bash, 'echo "$WM_PROJECT_VERSION"; echo "$WM_PROJECT_DIR"; echo "$WM_PROJECT"', { timeoutMs: 20000 })
    const lines = r.stdout.split('\n').map((x) => x.trim())
    rep.version = lines[0] || null
    rep.projectDir = lines[1] || null
    rep.flavor = lines[2] || null
    rep.ok = r.ok && !!rep.version
    rep.distributionKind = rep.version && /^v\d/i.test(rep.version) ? 'com (ESI)' : 'org'
    const caps = await probeCaps(bash, key || '')
    rep.caps = {
      summary: capsSummary(caps),
      support: caps.support,
      modular: caps.modular,
      postProcess: caps.postProcess,
      features: caps.featuresUtility,
      transportFile: caps.transportFile,
      turbulenceFile: caps.turbulenceFile,
    }
  }
  return rep
}

  return [
  // --- tool: version info ---
  {
    name: 'openfoam_version_info',
    description: 'Return the installed OpenFOAM flavor/version, key paths and capability summary. Use once per session before solver or source work; `all: true` probes every configured distribution (org and com) instead of one.',
    parameters: {
      type: 'object',
      properties: {
        refresh: { type: 'boolean', description: 'Re-read the installation (its version and which utilities exist) instead of the cached/table values.' },
        distribution: { type: 'string', description: 'org | com' },
        all: { type: 'boolean', description: 'Report every configured distribution (foamRoots) with its bashrc/version/caps instead of the selected one.' },
      },
    },
    output: { schema: { type: 'object' }, render: (_a, v) => textOut(v) },
    timeoutMs: 120000,
    isConcurrencySafe: () => true,
    execute: async (args, exec) => {
      if (args && args.refresh === true) resetCapsCache()
      if (args && args.all === true) {
        const keys = Object.keys(cfg.foamRoots || {})
        const rows = []
        for (const key of (keys.length ? keys : [''])) rows.push(await distributionRow(cfg, key))
        const plugin = { ...pluginInfo(), language: cfg.responseLanguage || resolveLanguage(cfg) }
        if (rows.length === 1) return { ...rows[0], plugin }
        return { ok: rows.every((r) => r.ok), plugin, distributions: rows }
      }
      const bash = bashrcFor(cfg, args && args.distribution)
      // The plugin's own identity is answerable even on a machine without OpenFOAM
      // (CI, a fresh container): say which build is loaded and what was not found.
      const plugin = { ...pluginInfo(), language: cfg.responseLanguage || resolveLanguage(cfg) }
      if (!bash || !existsSync(bash)) {
        return { ok: false, error: 'bashrc/foamRoot not configured', plugin, foamRoots: Object.keys(cfg.foamRoots || {}) }
      }
      const r = await probeBashrc(bash, 'echo "$WM_PROJECT_VERSION"; echo "$WM_PROJECT_DIR"; echo "$WM_PROJECT"; echo "$WM_ARCH"', { timeoutMs: 20000 })
      const l = r.stdout.split('\n').map((s) => s.trim())
      const version = l[0] || null
      const kind = version && /^v\d/i.test(version) ? 'com' : 'org'
      // refresh re-reads the installation instead of trusting the built-in table:
      // the table is instant and right about the family, the probe is what the
      // machine actually has (a build with an extra utility, or a stripped image).
      const wantProbe = args && args.refresh === true
      const caps = wantProbe ? await probeCaps(bash, kind) : versionCaps(kind, version)
      return {
        ok: r.ok,
        version,
        projectDir: l[1] || null,
        flavor: l[2] || null,
        arch: l[3] || null,
        distribution: version && /^v\d/i.test(version) ? 'com (ESI)' : 'org',
        caps: {
          summary: capsSummary(caps), support: caps.support, modular: caps.modular, blockMesh: caps.blockMeshScale, postProcess: caps.postProcess,
          features: caps.featuresUtility, fieldStats: caps.fieldStats, transportFile: caps.transportFile, turbulenceFile: caps.turbulenceFile, zeroDir: caps.zeroDir,
          source: wantProbe ? 'probe' : 'table',
        },
        plugin,
      }
    },
  },
  // --- tool: inspect case (read-only) ---
  {
    name: 'openfoam_inspect_case',
    description: 'Inspect an OpenFOAM case: solver, steady/transient, endTime, fields in 0/, patch types, turbulence model. Read-only.',
    parameters: {
      type: 'object',
      properties: {
        casePath: { type: 'string', description: 'Case directory (absolute, or relative to the session workspace).' },
        facts: { type: 'boolean', description: 'Add the solver classification: governing family, compressibility, phases, per-region governing, mesh extents (the step-2 "what does this case actually solve" facts).' },
      },
      required: ['casePath'],
    },
    output: { schema: { type: 'object' }, render: (_a, v) => textOut(v) },
    timeoutMs: 60000,
    isConcurrencySafe: () => true,
    execute: async (args) => {
      // case_path is the older spelling (it came with the four-step probe) and is
      // still accepted, so a skill written against it keeps working.
      const caseArg = args && (args.casePath || args.case_path)
      const dir = resolveCase(cfg, caseArg)
      if (!dir || !existsSync(dir)) return { ok: false, error: `case not found: ${dir}` }
      const info = {
        ok: true,
        path: dir,
        solver: null,
        steady: null,
        endTime: null,
        deltaT: null,
        fields: [],
        patches: [],
        turbulenceModel: null,
      }
      const cd = readText(join(dir, 'system/controlDict'))
      if (cd) {
        info.solver = dictEntry(cd, 'application') || dictEntry(cd, 'solver')
        info.endTime = dictEntry(cd, 'endTime')
        info.deltaT = dictEntry(cd, 'deltaT')
      }
      const fsText = readText(join(dir, 'system/fvSchemes'))
      if (fsText) {
        const m = stripComments(fsText).match(/ddtSchemes\s*\{([\s\S]*?)\}/)
        info.steady = m ? /steadyState/.test(m[1]) : /steadyState/.test(fsText)
      }
      try {
        info.fields = readdirSync(join(dir, '0')).filter((f) => !f.startsWith('.')).sort()
      } catch {}
      const regions = caseRegions(dir)
      const parsePatches = (rel) => {
        const bnd = readText(join(dir, rel))
        return bnd ? parseBoundaryPatches(bnd).slice(0, 60).map((p) => ({ name: p.name, type: p.type })) : []
      }
      if (regions.length) {
        const solvers = regionSolvers(dir)
        info.multiRegion = true
        info.regions = regions
        info.regionSolvers = solvers
        info.regionGroups = regionGroups(dir)
        info.regionDetails = regions.map((r) => {
          const f = regionFiles(dir, r)
          return {
            region: r,
            solver: solvers[r] || null,
            fields: f.fields,
            systemDicts: f.system,
            constantDicts: f.constant,
            patches: parsePatches(`constant/${r}/polyMesh/boundary`),
          }
        })
        info.fields = [...new Set(info.regionDetails.flatMap((d) => d.fields))].sort()
        info.patches = []
      } else {
        info.fields = (() => { try { const zd = zeroDirOf(dir); return zd ? readdirSync(zd).filter((f) => !f.startsWith('.')).sort() : [] } catch { return [] } })()
        info.patches = parsePatches('constant/polyMesh/boundary')
      }
      const foam = findFoamFile(dir)
      info.foamFile = foam ? basename(foam) : null
      // The accepted name is `<case-dir-name>.foam`; list what the directory
      // actually carries so a stray `case.foam` (a copy of an older case, or a
      // render helper written by an older build) is visible instead of silent.
      const foams = foamFiles(dir)
      if (foams.length) info.foamFiles = foams
      const strays = strayFoamFiles(dir)
      if (strays.length) {
        info.hint =
          'the case entry file is `' + basename(dir) + '.foam`; ' +
          strays.map((f) => '`' + f + '`').join(', ') +
          ' is not it — `openfoam_render` ignores it (delete or rename it)'
      }
      const bbox = caseBBox(dir)
      if (bbox.ok) {
        info.bbox = { min: bbox.min, max: bbox.max, extent: bbox.extent, maxExtent: Number(bbox.maxExtent.toFixed(6)) }
        const askAbove = Number(cfg.scaleAskAbove) || 0
        info.scale = { maxExtent: Number(bbox.maxExtent.toFixed(6)), askAbove, suspicious: scaleGateApplies(bbox.maxExtent, askAbove) }
      }
      const turbFiles = ['constant/momentumTransport', 'constant/turbulenceProperties', 'constant/transportProperties']
      for (const f of turbFiles) {
        const t = readText(join(dir, f))
        if (t) {
          info.turbulenceModel = dictEntry(t, 'model')
          if (info.turbulenceModel) break
        }
      }
      if (!info.turbulenceModel && regions.length) {
        for (const r of regions) {
          for (const f of turbFiles) {
            const t = readText(join(dir, f.replace('constant/', `constant/${r}/`)))
            if (!t) continue
            const model = dictEntry(t, 'model') || (/(^|\n)\s*laminar\s*;/.test(t) ? 'laminar' : null)
            if (model) { info.turbulenceModel = model; break }
          }
          if (info.turbulenceModel) break
        }
      }
      const out = { ...info, resolvedFrom: (resolveCaseInfo(cfg, args.casePath)).resolvedFrom }
      // facts: true is the old openfoam_case_probe_facts — the solver family a
      // case actually solves, which a steady/transient + fields listing misses.
      if (args.facts === true) {
        const probe = caseProbeFacts(cfg, { ...args, casePath: caseArg })
        if (!probe.ok) return probe
        for (const k of ['governing', 'compressible', 'phases', 'dimensions_xyz', 'region_governing', 'region_facts', 'extras']) {
          if (probe[k] !== undefined) out[k] = probe[k]
        }
        if (probe.turbulence && !out.turbulenceModel) out.turbulenceModel = probe.turbulence
        if (probe.fields_in_0 && probe.fields_in_0.length) out.fields_in_0 = probe.fields_in_0
        if (probe.fields_from) out.fields_from = probe.fields_from
        if (probe.patches) out.patches = probe.patches
        if (probe.regions && probe.regions.length && !(out.regions || []).length) out.regions = probe.regions
      }
      return out
    },
  },
  // --- tool: read native OpenFOAM source (read-only) ---
  {
    name: 'openfoam_read_source',
    description: 'Read a file or list a directory, read-only: the OpenFOAM installation (src/, applications/, etc/codeTemplates/) by default, or your own workspace with root="workspace" (a library or solver you are developing, which the install-scoped default cannot reach). Returns numbered lines with start_line/end_line paging. Use this INSTEAD of cat/ls on either tree.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Relative to the scope root (e.g. applications/modules/…, or mixtures/… with root="workspace"), or an absolute path inside a configured root.' },
        root: { type: 'string', description: 'Where to read: "install" (the OpenFOAM tree, default), "workspace" (the session workspace — a library, solver or case you are developing), or a path inside one of them.' },
        start_line: { type: 'number' },
        end_line: { type: 'number' },
        max_chars: { type: 'number' },
      },
      required: ['path'],
    },
    output: { schema: { type: 'object' }, render: (_a, v) => textOut(v) },
    timeoutMs: 60000,
    isConcurrencySafe: () => true,
    execute: async (args) => {
      const r = resolveScoped(cfg, args && args.path, args && args.root)
      if (!r.ok) return { ok: false, error: r.error, ...(r.roots ? { roots: r.roots } : {}) }
      let st
      try { st = statSync(r.path) } catch {
        // A near miss should teach the next call: list files with a similar
        // basename and point at the discovery tool instead of just "not found".
        const stem = basename(String(args.path || '')).replace(/\.[^.]+$/, '').toLowerCase()
        const suggestions = []
        if (stem.length >= 4) {
          const scoped = sourceScopeRoots(cfg, args && args.root)
          for (const root of (scoped.ok ? scoped.roots : sourceRoots(cfg))) {
            let n = 0
            walk(root, 6, (file) => {
              if (n >= 5) return
              const name = basename(file).toLowerCase()
              if (name.includes(stem.slice(0, Math.max(4, Math.floor(stem.length * 0.7)))) && suggestions.length < 5) {
                suggestions.push(file)
                n += 1
              }
            })
            if (suggestions.length >= 5) break
          }
        }
        // The path may simply live in the other scope (workspace vs install):
        // say so instead of leaving the caller to guess.
        let foundIn = null
        const raw = String((args && args.path) || '')
        if (raw && !isAbsolute(raw) && (r.scope === 'install' || r.scope === 'workspace')) {
          const other = r.scope === 'workspace' ? 'install' : 'workspace'
          const otherHit = resolveScoped(cfg, raw, other)
          if (otherHit.ok && otherHit.path && existsSync(otherHit.path)) foundIn = { scope: other, path: otherHit.path }
        }
        return {
          ok: false,
          error: 'not found: ' + r.path,
          ...(foundIn ? { foundIn } : {}),
          ...(suggestions.length ? { suggestions } : {}),
          hint: foundIn
            ? `the file exists under the ${foundIn.scope} scope: call openfoam_read_source with root="${foundIn.scope}"`
            : 'use openfoam_find_source with kind="source" and a shorter query (e.g. "' + (stem || 'limitedLinear') + '")',
        }
      }
      if (st.isDirectory()) {
        try { return { ok: true, path: r.path, scope: r.scope, entries: readdirSync(r.path).sort() } } catch (e) { return { ok: false, error: String(e.message || e) } }
      }
      const text = readText(r.path) || ''
      const lines = text.split('\n')
      const s = Math.max(1, Number(args.start_line) || 1)
      const e = Number(args.end_line) ? Math.min(lines.length, Number(args.end_line)) : Math.min(lines.length, s + 399)
      let body = lines.slice(s - 1, e).map((l, i) => `${String(s + i).padStart(6)}  ${l}`).join('\n')
      const cap = Math.min(Number(args.max_chars) || 60000, 200000)
      if (body.length > cap) body = body.slice(0, cap) + '\n... (truncated)'
      return { ok: true, path: r.path, scope: r.scope, start: s, end: e, total: lines.length, text: body }
    },
  },
  // --- tool: search source content ---
  {
    name: 'openfoam_source_search',
    description: 'Search source content by regex or plain text, returning file:line and a snippet — the OpenFOAM installation (src/, applications/) by default, or your own workspace with root="workspace" (a library or solver you are developing, which the install-scoped default cannot reach). Use this INSTEAD of `grep -r` over $FOAM_SRC, and over your own OpenFOAM sources. Quote the phrase as it appears in the code (e.g. "does not support LTS"), not as a question.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        regex: { type: 'boolean' },
        top_k: { type: 'number' },
        file_glob: { type: 'string', description: 'Only files ending with this (e.g. ".C").' },
        root: { type: 'string', description: 'Where to search: "install" (the OpenFOAM tree, default), "workspace" (the session workspace — a library or solver you are developing, plus allowedReadRoots), or a path inside one of them.' },
      },
      required: ['query'],
    },
    output: { schema: { type: 'object' }, render: (_a, v) => textOut(v) },
    timeoutMs: 300000,
    isConcurrencySafe: () => true,
    execute: async (args) => {
      const q = String(args.query || '')
      if (!q) return { ok: false, error: 'empty query' }
      let re
      try {
        re = args.regex ? new RegExp(q, 'i') : new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
      } catch (e) {
        return { ok: false, error: 'bad regex: ' + (e.message || e) }
      }
      const topK = Math.min(Number(args.top_k) || 20, 200)
      const hits = []
      const foamRootCfg = rootFor(cfg, '')
      const rel = (file) => (foamRootCfg && file.startsWith(foamRootCfg) ? file.slice(foamRootCfg.length + 1) : file)
      const scoped = sourceScopeRoots(cfg, args && args.root)
      if (!scoped.ok) return { ok: false, error: scoped.error, ...(scoped.roots ? { roots: scoped.roots } : {}) }
      for (const root of scoped.roots) {
        if (!existsSync(root)) continue
        walk(root, (file) => {
          if (args.file_glob && !file.endsWith(String(args.file_glob).replace(/^\*/, ''))) return
          if (!/\.(C|H|cc|cpp|hpp|md)$/i.test(file)) return
          let text
          try { text = readFileSync(file, 'utf8') } catch { return }
          if (!re.test(text)) return
          const lines = text.split('\n')
          for (let i = 0; i < lines.length && hits.length < topK; i++) {
            if (re.test(lines[i])) hits.push({ file: rel(file), line: i + 1, text: lines[i].trim().slice(0, 200) })
          }
          return hits.length < topK
        }, 20000)
        if (hits.length >= topK) break
      }
      return { ok: true, count: hits.length, hits }
    },
  },
  // --- tool: compare two source files by function ---
  {
    name: 'openfoam_source_diff',
    description: 'Compare two source files (.C/.H) function by function: identical (after comments, blank lines and lnInclude includes are ignored), differing (with the number of changed lines and the first difference), signature-only, or present in one file only. Works install-to-install, install-to-workspace and workspace-to-workspace (root="install"|"workspace"). Use this INSTEAD of a hand-written parser or a whole-file diff when porting code between OpenFOAM versions or checking a local re-implementation against the reference.',
    parameters: {
      type: 'object',
      properties: {
        a: { type: 'string', description: 'First file: relative to aRoot, or an absolute path inside a configured root.' },
        b: { type: 'string', description: 'Second file. Omit to auto-pair with the install file of the same basename (one match only; otherwise the candidates are listed).' },
        aRoot: { type: 'string', description: 'Where `a` lives: "install" (OpenFOAM tree, default), "workspace" (the session workspace), or a path inside one of them.' },
        bRoot: { type: 'string', description: 'Where `b` lives: same choices as aRoot, default "install".' },
        function: { type: 'string', description: 'Only show functions whose name matches this text (case-insensitive); counts still cover the whole file.' },
        max_functions: { type: 'number', description: 'Row cap for the function list (default 400).' },
        include_diff: { type: 'boolean', description: 'Include the first changed lines per differing function (default true).' },
      },
      required: ['a'],
    },
    output: { schema: { type: 'object' }, render: (_a, v) => textOut(v) },
    timeoutMs: 120000,
    isConcurrencySafe: () => true,
    execute: async (args) => {
      const resolveOne = (p, root, label) => {
        if (!p) return { ok: false, error: `${label} is required` }
        const sc = resolveScoped(cfg, p, root)
        if (!sc.ok) return sc
        let st
        try { st = statSync(sc.path) } catch {
          const roots = sourceScopeRoots(cfg, root)
          return {
            ok: false,
            error: `not found under "${root}": ${sc.path}`,
            ...(roots.ok ? { roots: roots.roots } : {}),
            hint: root === 'install'
              ? 'if this is your library or solver, pass aRoot="workspace" (or an absolute path inside the workspace)'
              : 'pass aRoot="install" to compare against the OpenFOAM tree',
          }
        }
        if (st.isDirectory()) return { ok: false, error: `is a directory: ${sc.path}`, hint: 'pass a source file (.C/.H), e.g. …/hexRef8.C' }
        return { ok: true, path: sc.path, scope: sc.scope }
      }
      const aRoot = args.aRoot || 'install'
      const bRoot = args.bRoot || 'install'
      const fa = resolveOne(args.a, aRoot, 'a')
      if (!fa.ok) return fa
      let fb
      if (args.b) {
        fb = resolveOne(args.b, bRoot, 'b')
        if (!fb.ok) return fb
      } else {
        // The most common comparison is "my file against the file it was taken
        // from". One unambiguous basename match in the install tree saves a
        // lookup; several matches must be disambiguated by the caller.
        const base = basename(fa.path)
        const sc = sourceScopeRoots(cfg, bRoot)
        if (!sc.ok) return sc
        const hits = []
        for (const root of sc.roots) {
          if (!existsSync(root)) continue
          walk(root, (file) => {
            if (basename(file) === base && hits.length < 10) hits.push(file)
            return hits.length < 10
          }, 200000)
          if (hits.length >= 10) break
        }
        if (hits.length === 1) fb = { ok: true, path: hits[0], scope: bRoot }
        else if (!hits.length) return { ok: false, error: `no file named ${base} under "${bRoot}"`, hint: 'pass b explicitly (the reference file may have a different name, e.g. hexRef3D.C vs hexRef8.C)' }
        else return { ok: false, error: `${hits.length} files named ${base} under "${bRoot}"; pass b explicitly`, candidates: hits }
      }
      let aText
      let bText
      try { aText = readFileSync(fa.path, 'utf8') } catch (e) { return { ok: false, error: `cannot read ${fa.path}: ${String(e.message || e)}` } }
      try { bText = readFileSync(fb.path, 'utf8') } catch (e) { return { ok: false, error: `cannot read ${fb.path}: ${String(e.message || e)}` } }
      const r = compareSources(aText, bText, { maxFunctions: args.max_functions })
      if (args.function) {
        const needle = String(args.function).toLowerCase()
        const re = new RegExp(escapeRe(needle), 'i')
        r.functions = r.functions.filter((row) => re.test(row.name))
        r.filter = args.function
      }
      if (args.include_diff === false) for (const row of r.functions) delete row.diff
      return {
        ok: true,
        summary: r.summary,
        identicalFiles: r.identicalFiles,
        a: { path: fa.path, scope: fa.scope, lines: aText.split('\n').length, functions: r.counts.functionsA, sha256: sha16(aText) },
        b: { path: fb.path, scope: fb.scope, lines: bText.split('\n').length, functions: r.counts.functionsB, sha256: sha16(bText) },
        counts: r.counts,
        fileLevel: r.fileLevel,
        ...(r.filter ? { filter: r.filter } : {}),
        functions: r.functions,
        truncated: r.truncated,
        onlyA: r.onlyA,
        onlyB: r.onlyB,
        ignored: r.ignored,
      }
    },
  },
  // --- tool: static call graph ---
  {
    name: 'openfoam_call_graph',
    description: 'Static call graph over OpenFOAM sources: who calls a function (direction="callers"), what it calls (direction="calls", depth 1-3), or both. Scans .C/.H under a path of the install tree (default src) or of your workspace, resolves calls by definition, marks cycles and reports unresolved names instead of guessing. Use it for "does X reach Y", "who calls resetPrimitives", "what runs under changeMesh" across the install and a local re-implementation with one tool.',
    parameters: {
      type: 'object',
      properties: {
        symbol: { type: 'string', description: 'Function name, bare (`order`) or qualified (`processorPolyPatch::order`).' },
        root: { type: 'string', description: '"install" (OpenFOAM tree, default), "workspace" (the session workspace), or a path inside one of them.' },
        path: { type: 'string', description: 'Directory or file to scan, relative to the scope root. Default: "src" for install, "." for workspace.' },
        direction: { type: 'string', description: 'both (default) | calls | callers.' },
        depth: { type: 'number', description: 'Call-tree levels below each definition (1 = direct callees, default 1, max 3).' },
        max_files: { type: 'number', description: 'Source-file cap for the scan (default 8000).' },
        include_headers: { type: 'boolean', description: 'Scan .H as well as .C (default true).' },
      },
      required: ['symbol'],
    },
    output: { schema: { type: 'object' }, render: (_a, v) => textOut(v) },
    timeoutMs: 240000,
    isConcurrencySafe: () => true,
    execute: async (args) => {
      const symbol = String(args.symbol || '').trim()
      if (!symbol) return { ok: false, error: 'symbol is required', hint: 'pass the method name, e.g. symbol="processorPolyPatch::order"' }
      const scope = args.root === 'workspace' ? 'workspace' : 'install'
      const sc = sourceScopeRoots(cfg, scope)
      if (!sc.ok) return sc
      const relPath = args.path === undefined || args.path === '' ? null : String(args.path)
      let targets
      if (relPath === null) targets = (scope === 'install' ? [sc.roots[0]] : sc.roots).filter((r) => existsSync(r))
      else if (relPath === '.' || relPath === './') targets = sc.roots.filter((r) => existsSync(r))
      else {
        let r = resolveScoped(cfg, relPath, scope)
        if (!r.ok && /^src[\\/]/.test(relPath)) r = resolveScoped(cfg, relPath.replace(/^src[\\/]/, ''), scope)
        if (!r.ok) return { ...r, roots: sc.roots, hint: 'path is relative to the scope root or an absolute path inside it; omit it to scan src/ (install) or every case root (workspace)' }
        targets = [r.path]
      }
      if (!targets.length) return { ok: false, error: `nothing to scan under "${scope}"`, roots: sc.roots }
      const maxFiles = Math.max(100, Math.min(50000, Number(args.max_files) || 8000))
      const includeHeaders = args.include_headers !== false
      const cacheKey = scope + '|' + targets.join('|') + '|' + maxFiles + '|' + includeHeaders
      // The install tree is immutable, so its parsed index is cached per process;
      // a workspace changes while you work, so it is rescanned every call.
      let index = scope === 'install' ? ENV_INDEX_CACHE.get(cacheKey) : null
      let truncated = false
      let scannedAt = 0
      const t0 = Date.now()
      if (!index) {
        const files = []
        let bytes = 0
        const take = (file) => {
          if (files.length >= maxFiles) { truncated = true; return false }
          if (!/\.(C|H|cc|cpp|hpp|hh)$/i.test(file)) return true
          if (!includeHeaders && /\.H$/i.test(file)) return true
          if (/[\\/](lnInclude|platforms|build|\.git)[\\/]/.test(file)) return true
          let text
          try { text = readFileSync(file, 'utf8') } catch { return true }
          if (text.length > 2e6) return true
          bytes += text.length
          if (bytes > 96e6) { truncated = true; return false }
          files.push({ path: file, text })
          return true
        }
        for (const target of targets) {
          let st
          try { st = statSync(target) } catch { continue }
          if (st.isFile()) { take(target); continue }
          walk(target, take, maxFiles * 4)
        }
        scannedAt = files.length
        index = buildCallIndex(files)
        if (scope === 'install') ENV_INDEX_CACHE.set(cacheKey, index)
      }
      const direction = ['calls', 'callers', 'both'].includes(String(args.direction)) ? String(args.direction) : 'both'
      const depth = Math.max(1, Math.min(3, Number(args.depth) || 1))
      const r = graphForIndex(index, symbol, { direction, depth })
      const scanned = { files: scannedAt || null, functions: index.functions.length, truncated, ms: Date.now() - t0 }
      if (!r.ok) {
        return {
          ok: false,
          error: `no definition of "${symbol}" among ${index.functions.length} scanned functions`,
          symbol,
          direction,
          suggestions: suggestSymbols(index, symbol.split('::').pop()),
          scanned,
          roots: sc.roots,
          hint: scope === 'install'
            ? 'the method may live under a path outside "src" (pass path) or be defined in a header the scan skipped; try direction="callers" with the bare name'
            : 'pass root="workspace" to search your own tree, or a narrower path',
        }
      }
      return {
        ok: true,
        symbol,
        direction,
        depth,
        definitions: r.definitions,
        ...(direction !== 'calls' ? { callers: r.callers } : {}),
        ...(direction !== 'callers' ? { calls: r.calls } : {}),
        unresolved: r.unresolved.slice(0, 30),
        unresolvedCount: r.unresolved.length,
        scanned,
        roots: sc.roots,
        path: relPath ?? (scope === 'install' ? 'src' : '.'),
      }
    },
  },
  // --- tool: find tutorials ---
  {
    name: 'openfoam_find_tutorial',
    description: 'Search the OpenFOAM tutorials/ tree for cases (dirs with system/controlDict). The query is split into tokens and each must match the case path or the text of its system/controlDict (application, solver, regionSolvers, fvModels), so a phrase such as `cht multiRegion regionSolvers` finds multiRegion/CHT/*. Returns candidate paths relative to tutorials/; pair it with openfoam_clone_tutorial.',
    parameters: {
      type: 'object',
      properties: { query: { type: 'string' }, top_k: { type: 'number' }, distribution: { type: 'string', description: 'org | com' } },
      required: ['query'],
    },
    output: { schema: { type: 'object' }, render: (_a, v) => textOut(v) },
    timeoutMs: 300000,
    isConcurrencySafe: () => true,
    execute: async (args) => {
      const foamRoot = rootFor(cfg, args.distribution)
      const root = foamRoot ? join(foamRoot, 'tutorials') : ''
      if (!root || !existsSync(root)) return { ok: false, error: 'foamRoot/tutorials not found' }
      const q = String(args.query || '').toLowerCase().trim()
      const topK = Math.min(Number(args.top_k) || 12, 100)
      // A question such as "cht multiRegion solid fluid regionSolvers" names no
      // directory verbatim; match tokens against the path and against the
      // dictionaries that define what a case is.
      const tokens = q.split(/[^a-z0-9_+.]+/).filter((t) => t.length > 1)
      const dirs = []
      walk(root, (file) => {
        if (!file.endsWith('/system/controlDict')) return
        dirs.push(file.slice(0, -'/system/controlDict'.length))
        return dirs.length < 4000
      }, 200000)
      const scored = []
      let dictReads = 0
      for (const dir of dirs) {
        const rel = dir.slice(root.length + 1)
        if (!tokens.length) { scored.push({ path: rel, score: 0, matched: [] }); continue }
        const haystackPath = rel.toLowerCase()
        const inPath = tokens.filter((t) => haystackPath.includes(t))
        if (inPath.length === tokens.length) {
          scored.push({ path: rel, score: tokens.length, matched: inPath })
          continue
        }
        // Read the dictionary only when the path alone does not answer: it holds
        // application, solver, regionSolvers, fvModels and libs, which is what a
        // physics question is really about.
        let matched = inPath
        if (dictReads < 2000) {
          dictReads += 1
          const text = String(readText(join(dir, 'system/controlDict')) || '').toLowerCase()
          matched = tokens.filter((t) => inPath.includes(t) || text.includes(t))
        }
        if (matched.length) scored.push({ path: rel, score: matched.length, matched })
      }
      // Prefer cases that carry every token; fall back to near-misses only when
      // the strict pass finds nothing, and say so instead of pretending.
      const strict = scored.filter((s) => s.score === tokens.length)
      const chosen = strict.length ? strict : scored
      chosen.sort((a, b) => b.score - a.score || a.path.length - b.path.length || a.path.localeCompare(b.path))
      return {
        ok: true,
        query: q,
        tokens,
        matchedAll: strict.length > 0 || tokens.length === 0,
        count: Math.min(chosen.length, topK),
        tutorials: chosen.slice(0, topK).map((s) => s.path),
        ...(tokens.length ? { scores: chosen.slice(0, topK).map((s) => ({ tutorial: s.path, matched: s.matched })) } : {}),
      }
    },
  },
  // --- tool: clone tutorial into workspace ---
  {
    name: 'openfoam_clone_tutorial',
    description: 'Copy a tutorial case into the workspace (the session directory, falling back to the process cwd when DSH reports none). tutorial_path may be relative to foamRoot/tutorials or absolute inside it.',
    parameters: {
      type: 'object',
      properties: { tutorial_path: { type: 'string' }, dest: { type: 'string' }, distribution: { type: 'string', description: 'org | com' }, note: { type: 'string', description: 'One line on what this case is for — written into cases/CASES.md when the copy lands under cases/.' } },
      required: ['tutorial_path', 'dest'],
    },
    output: { schema: { type: 'object' }, render: (_a, v) => textOut(v) },
    timeoutMs: 120000,
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      const foamRoot = rootFor(cfg, args.distribution)
      const root = foamRoot ? join(foamRoot, 'tutorials') : ''
      if (!root || !existsSync(root)) return { ok: false, error: 'foamRoot/tutorials not found' }
      const src = isAbsolute(args.tutorial_path) ? args.tutorial_path : join(root, args.tutorial_path)
      if (!existsSync(src)) return { ok: false, error: 'tutorial not found: ' + src }
      if (!existsSync(join(src, 'system/controlDict'))) return { ok: false, error: 'not a case (no system/controlDict): ' + src }
      const { base } = await destinationBase(exec)
      const dest = isAbsolute(args.dest) ? args.dest : join(base, args.dest)
      if (existsSync(dest)) return { ok: false, error: 'destination exists: ' + dest }
      try { cpSync(src, dest, { recursive: true }) } catch (e) { return { ok: false, error: String(e.message || e) } }
      const foam = ensureFoamFile(dest)
      try { recordCaseBlock(dest, { origin: `tutorial clone of ${args.tutorial_path} (openfoam_clone_tutorial)`, purpose: args.note || 'no purpose recorded' }) } catch {}
      return { ok: true, tutorial: src, dest, foamFile: foam.ok ? foam.name : null }
    },
  },
  // --- tool: clone any case (not only a tutorial) ---
  {
    name: 'openfoam_case_clone',
    description:
      'Copy an existing case into the workspace: a mother case of a series, a reference run, a colleague\'s case. Unlike ' +
      'openfoam_clone_tutorial the source may be anywhere readable. By default only 0/, constant/ and system/ are copied ' +
      '(a clean starting point); times: true adds every numeric time directory and postProcessing/; times: ["0.2","0.4"] ' +
      'copies only the named times. Run artefacts (.openfoam-runs, .openfoam-changes, processor*, VTK, logs) are never copied.',
    parameters: {
      type: 'object',
      properties: {
        src: { type: 'string', description: 'Source case directory.' },
        dst: { type: 'string', description: 'Destination directory; relative paths resolve against the session workspace (falling back to the process cwd).' },
        times: { anyOf: [{ type: 'boolean' }, { type: 'array', items: { type: 'string' } }], description: 'Also copy numeric time directories (except 0) and postProcessing/. true copies all of them; an array of time names copies just those. Default false.' },
        force: { type: 'boolean', description: 'Copy into an existing empty directory. Default false.' },
        note: { type: 'string', description: 'One line on what this variant is for — written into cases/CASES.md when the copy lands under cases/.' },
      },
      required: ['src', 'dst'],
    },
    output: { schema: { type: 'object' }, render: (_a, v) => textOut(v) },
    timeoutMs: 300000,
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      const src = resolveCase(cfg, args.src)
      if (!src) return { ok: false, error: 'source case not found', hint: caseLookupHint(cfg, args.src) }
      if (!existsSync(join(src, 'system/controlDict'))) return { ok: false, error: 'not a case (no system/controlDict): ' + src }
      // A copy may land anywhere the agent may write: the session workspace the user
      // opened (the DSH file sandbox allows the same tree).
      const { session, base } = await destinationBase(exec)
      const roots = [base]
      const dst = isAbsolute(args.dst) ? args.dst : join(base, args.dst)
      const inside = roots.some((r) => {
        const rel = relative(resolve(r), resolve(dst))
        return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
      })
      if (!inside) {
        return {
          ok: false,
          error: `destination ${dst} is outside the session workspace (${roots[0]})`,
          hint: 'write inside the session workspace — the directory this session works in',
        }
      }
      if (existsSync(dst)) {
        if (!args.force) return { ok: false, error: 'destination exists: ' + dst, hint: 'pass force: true to copy into it (existing files are overwritten)' }
      }
      if (relative(src, dst) && !relative(src, dst).startsWith('..') && !isAbsolute(relative(src, dst))) {
        return { ok: false, error: 'destination is inside the source: ' + dst }
      }
      const TIME_DIR = /^-?\d+(\.\d+)?([eE][+-]?\d+)?$/
      const SKIP = /^(processor\d+|\.openfoam-runs|\.openfoam-changes|VTK|vtk|dynamicCode)$/
      const chosenTimes = Array.isArray(args.times) ? args.times.map(String) : null
      const wantedTimes = (name) => name === '0' || args.times === true || (chosenTimes !== null && chosenTimes.includes(name))
      const wanted = (name) => {
        if (SKIP.test(name)) return false
        if (/^(log|log\.|no[hH]up)/i.test(name)) return false
        if (/\.(log|foam)$/i.test(name)) return false
        if (TIME_DIR.test(name)) return wantedTimes(name)
        if (name === 'postProcessing') return args.times === true || (chosenTimes !== null && chosenTimes.length > 0)
        return true
      }
      const copied = []
      try {
        mkdirSync(dst, { recursive: true })
        for (const entry of readdirSync(src)) {
          if (!wanted(entry)) continue
          cpSync(join(src, entry), join(dst, entry), { recursive: true })
          copied.push(entry)
        }
      } catch (e) {
        return { ok: false, error: 'copy failed: ' + String(e.message || e), dst, copied }
      }
      const foam = ensureFoamFile(dst)
      try { recordCaseBlock(dst, { origin: `case_clone from ${basename(src)} (openfoam_case_clone)`, purpose: args.note || 'no purpose recorded' }) } catch {}
      return {
        ok: true,
        src,
        dst,
        copied,
        skipped: readdirSync(src).filter((e) => !copied.includes(e)).slice(0, 20),
        times: args.times === true ? true : (chosenTimes !== null ? chosenTimes : false),
        foamFile: foam.ok ? foam.name : null,
        hint: 'openfoam_inspect_case on the clone, then openfoam_check before the first run',
      }
    },
  },
  // --- tool: inspect a solver module ---
  {
    name: 'openfoam_solver_inspect',
    description: 'Inspect an OpenFOAM solver module: Make/files target, main source, includes, fields from createFields.H, loop calls (UEqn/pEqn/controls/CorrectPhi), and risks.',
    parameters: {
      type: 'object',
      properties: { modulePath: { type: 'string' } },
      required: ['modulePath'],
    },
    output: { schema: { type: 'object' }, render: (_a, v) => textOut(v) },
    timeoutMs: 60000,
    isConcurrencySafe: () => true,
    execute: async (args) => {
      const p = resolveCase(cfg, args.modulePath)
      if (!existsSync(join(p, 'Make/files'))) return { ok: false, error: 'not a module (no Make/files): ' + p }
      return { ok: true, path: p, ...inspectSolverModule(p) }
    },
  },
  // --- tool: clone a native solver into the workspace ---
  {
    name: 'openfoam_clone_solver',
    description: 'Copy a native solver directory into the workspace, rename the main .C to <newName>.C and rewrite Make/files to EXE = $(FOAM_USER_APPBIN)/<newName>. Never edits the installation. Optionally switch a case controlDict.',
    parameters: {
      type: 'object',
      properties: {
        source: { type: 'string', description: 'Solver directory (absolute, usually from find_source kind=solver).' },
        dest: { type: 'string', description: 'Destination directory; relative paths resolve against the session workspace (falling back to the process cwd).' },
        new_name: { type: 'string' },
        case_path: { type: 'string' },
      },
      required: ['source', 'dest'],
    },
    output: { schema: { type: 'object' }, render: (_a, v) => textOut(v) },
    timeoutMs: 120000,
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      const src = String(args.source || '')
      const { base } = await destinationBase(exec)
      const dest = isAbsolute(args.dest) ? args.dest : join(base, args.dest)
      if (!src || !existsSync(src)) return { ok: false, error: 'source not found: ' + src }
      if (existsSync(dest)) return { ok: false, error: 'destination exists: ' + dest }
      const make = readMakeFiles(src)
      if (!make.mainSource) return { ok: false, error: 'source has no main .C in Make/files' }
      const newName = String(args.new_name || basename(dest)).trim()
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(newName)) return { ok: false, error: 'bad new_name: ' + newName }
      try { cpSync(src, dest, { recursive: true }) } catch (e) { return { ok: false, error: String(e.message || e) } }
      const oldMain = join(dest, make.mainSource)
      const newMain = join(dest, newName + '.C')
      try {
        if (existsSync(oldMain) && oldMain !== newMain) renameSync(oldMain, newMain)
      } catch (e) {
        return { ok: false, error: 'rename failed: ' + (e.message || e) }
      }
      const mf = join(dest, 'Make/files')
      let text = readText(mf) || ''
      text = text.replace(new RegExp(escapeRe(make.mainSource), 'g'), newName + '.C')
      text = text.replace(/^\s*(EXE|LIB)\s*=\s*\S+/m, `EXE = $(FOAM_USER_APPBIN)/${newName}`)
      try { writeFileSync(mf, text) } catch (e) { return { ok: false, error: 'write Make/files failed: ' + (e.message || e) } }
      if (args.case_path) {
        const caseDir = resolveCase(cfg, args.case_path)
        const cd = readText(join(caseDir, 'system/controlDict'))
        if (cd) {
          const out = cd.replace(/^(\s*(?:application|solver))\s+\S+;/m, `$1 ${newName};`)
          try { writeFileSync(join(caseDir, 'system/controlDict'), out) } catch {}
        }
      }
      return { ok: true, source: src, dest, newName }
    },
  },
  // --- tool: list installed solvers ---
  {
    name: 'openfoam_list_solvers',
    description: 'List the solvers installed in the OpenFOAM distribution (applications/solvers, applications/modules, applications/legacy) with their classified governing family, compressibility and phase count.',
    parameters: {
      type: 'object',
      properties: { filter: { type: 'string', description: 'Optional substring to filter names.' }, distribution: { type: 'string', description: 'org | com' } },
    },
    output: { schema: { type: 'object' }, render: (_a, v) => textOut(v) },
    timeoutMs: 120000,
    isConcurrencySafe: () => true,
    execute: async (args) => {
      const root = rootFor(cfg, args.distribution)
      if (!root || !existsSync(root)) return { ok: false, error: 'foamRoot not configured' }
      const solvers = []
      const seen = new Set()
      const add = (name, source) => {
        if (seen.has(name)) return
        seen.add(name)
        const cls = classifySolver(name)
        solvers.push({ name, source, governing: cls.governing, compressible: cls.compressible, phases: cls.phases })
      }
      // A solver is a directory with Make/files; intermediate directories are
      // just categories (basic/combustion/heatTransfer/...), so walk recursively.
      const walkSolvers = (dir, rel, depth) => {
        if (depth < 0) return
        let entries
        try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
        for (const e of entries) {
          if (!e.isDirectory() || e.name.startsWith('.')) continue
          const child = join(dir, e.name)
          const childRel = rel ? `${rel}/${e.name}` : e.name
          if (existsSync(join(child, 'Make/files'))) add(e.name, childRel)
          else walkSolvers(child, childRel, depth - 1)
        }
      }
      // applications/modules: every child directory is a modular solver (it may
      // carry Make/files or not, depending on the distribution layout).
      const modulesDir = join(root, 'applications/modules')
      if (existsSync(modulesDir)) {
        for (const e of readdirSync(modulesDir, { withFileTypes: true })) {
          if (e.isDirectory() && e.name !== 'functions' && !e.name.startsWith('.')) add(e.name, 'modules')
        }
      }
      // applications/solvers and applications/legacy: categories above the
      // solver level, so walk down to the directories that hold Make/files.
      for (const base of ['applications/solvers', 'applications/legacy']) {
        const dir = join(root, base)
        if (existsSync(dir)) walkSolvers(dir, base.replace('applications/', ''), 4)
      }
      let out = solvers
      if (args.filter) out = out.filter((s) => s.name.toLowerCase().includes(String(args.filter).toLowerCase()))
      const modular = existsSync(join(root, 'applications/modules'))
      return { ok: true, distribution: modular ? 'org (modular solvers)' : 'com (application solvers)', modular, count: out.length, solvers: out }
    },
  },
  // --- tool: find a native solver or source file by name ---
  {
    name: 'openfoam_find_source',
    description: 'Find a native OpenFOAM solver or source file by name — searches applications/solvers, applications/modules, applications/legacy (directories with Make/files) and/or src/ for paths containing the query. Use this INSTEAD of `find` over the install tree.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        kind: { type: 'string', enum: ['solver', 'source', 'any'], description: 'Default solver.' },
        top_k: { type: 'number' },
        distribution: { type: 'string', description: 'org | com' },
        root: { type: 'string', description: 'Where to look: "install" (default), "workspace" (the session workspace — a library or solver you are developing, plus allowedReadRoots), or a path inside one of them.' },
      },
      required: ['query'],
    },
    output: { schema: { type: 'object' }, render: (_a, v) => textOut(v) },
    timeoutMs: 120000,
    isConcurrencySafe: () => true,
    execute: async (args) => {
      const scope = String(args.root || 'install').trim() || 'install'
      const q = String(args.query || '').toLowerCase()
      if (!q) return { ok: false, error: 'empty query' }
      const kind = args.kind || 'solver'
      const topK = Math.min(Number(args.top_k) || 10, 50)
      const roots = []
      // `workspace` searches the session workspace and allowedReadRoots (a library
      // repository has its own `Make/files` and no `applications/` parent).
      let base = null
      if (scope === 'workspace') {
        const sc = sourceScopeRoots(cfg, 'workspace')
        if (!sc.ok) return { ok: false, error: sc.error }
        roots.push(...sc.roots)
      } else if (scope !== 'install') {
        const sc = sourceScopeRoots(cfg, scope)
        if (!sc.ok) return { ok: false, error: sc.error, ...(sc.roots ? { roots: sc.roots } : {}) }
        roots.push(...sc.roots)
      } else {
        base = rootFor(cfg, args.distribution)
        if (!base || !existsSync(base)) return { ok: false, error: 'foamRoot not configured' }
        if (kind === 'solver' || kind === 'any') roots.push(join(base, 'applications'))
        if (kind === 'source' || kind === 'any') roots.push(join(base, 'src'))
        // Source files live in applications/ too (`setRDeltaT.C`, fvModels, solvers).
        // Searching only `src/` answered "0 candidates" for a file that exists.
        if (kind === 'source') roots.push(join(base, 'applications'))
      }
      const out = []
      const seen = new Set()
      for (const r of roots) {
        if (!existsSync(r)) continue
        walk(r, (file) => {
          if (out.length >= topK * 3) return false
          const rel = file.slice((base || r).length + 1)
          if (!rel.toLowerCase().includes(q)) return
          let path
          if (kind === 'solver') {
            if (!file.endsWith('/Make/files')) return
            path = file.slice(0, -'/Make/files'.length)
          } else {
            path = file
          }
          if (seen.has(path)) return
          seen.add(path)
          out.push({ path, name: basename(path) })
        }, 30000)
      }
      return { ok: true, count: Math.min(out.length, topK), candidates: out.slice(0, topK) }
    },
  },
  ]
}
