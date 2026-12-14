// Tool registration layer.
//
// Every tool goes through one choke point, so the whole plugin has exactly one
// place that decides what a model-visible result looks like and how calls are
// counted. DSH itself validates arguments before execute(), enforces timeoutMs
// (dsh-tool-call-timeout-policy), snapshots the result as lossless JSON and then
// renders it with output.render — this module makes sure we never trip those
// checks and keeps the per-tool declarations honest.
//
// Notes from dsh-tools that shaped this file:
//   * `presentCall` is host-local: the Web client derives cards from the call
//     arguments itself, so the plugin does not emit presentation metadata.
//   * only an exact `isConcurrencySafe(args) === true` is scheduled in parallel;
//     an absent classifier is exclusive (fail-closed), but declaring it makes the
//     intent explicit.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { textOut } from './runtime.js'

/** Every tool result is an object with a boolean `ok`; those are the only fields DSH relies on. */
const RESULT_SCHEMA = {
  type: 'object',
  properties: { ok: { type: 'boolean' } },
  required: ['ok'],
}

const NAME_RE = /^openfoam_[a-z0-9_]+$/

/**
 * Rebuild a value as plain JSON: drop `undefined` (JSON.stringify does the same,
 * but DSH's lossless snapshot rejects it), keep nulls, reject what JSON cannot
 * carry (functions, symbols, bigint, non-finite numbers).
 */
export function toLosslessJson(value, path = 'result') {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError(`${path}: non-finite number cannot be a tool result`)
    return value
  }
  // JSON.stringify turns a hole/undefined array item into null; keep that contract.
  if (Array.isArray(value)) return value.map((v, i) => (v === undefined ? null : toLosslessJson(v, `${path}[${i}]`)))
  if (typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue
      out[k] = toLosslessJson(v, `${path}.${k}`)
    }
    return out
  }
  throw new TypeError(`${path}: ${typeof value} cannot be a tool result`)
}

function validateDefinition(tool) {
  if (!tool || typeof tool !== 'object') throw new Error('[openfoam-workbench] tool definition must be an object')
  if (!NAME_RE.test(String(tool.name || ''))) throw new Error(`[openfoam-workbench] bad tool name: ${tool.name}`)
  if (typeof tool.description !== 'string' || !tool.description.trim()) throw new Error(`[openfoam-workbench] ${tool.name}: description is required`)
  if (!tool.parameters || typeof tool.parameters !== 'object') throw new Error(`[openfoam-workbench] ${tool.name}: parameters schema is required`)
  if (typeof tool.execute !== 'function') throw new Error(`[openfoam-workbench] ${tool.name}: execute() is required`)
}

/**
 * Cross-process call tally, kept in "<storage>/usage.json".
 *
 * One object per process: `sessions` counts processes, not mounts, and a second
 * mount in the same host adds its calls to the same counters instead of
 * reloading a stale file over them.
 */
// One cumulative store per usage.json path. A process can mount the plugin for
// two profiles (or a test can use a throwaway file after apply() initialised the
// user's), and a single global store would silently hand the second path the
// first path's counters — and ignore its own file.
const usageStores = new Map()
const pendingStores = new Set()
let exitHooked = false

function hookExit() {
  if (exitHooked) return
  exitHooked = true
  try {
    process.once('beforeExit', () => { for (const store of pendingStores) { try { flushStore(store) } catch {} } })
  } catch {}
}

function storeFor(path) {
  let store = usageStores.get(path)
  if (!store) {
    store = { loaded: false, path, timer: null, cumulative: { version: 1, sessions: 0, lastAt: null, perTool: {} } }
    usageStores.set(path, store)
  }
  return store
}

function flushStore(store) {
  if (!store || !store.path) return
  try {
    mkdirSync(dirname(store.path), { recursive: true })
    const tmp = store.path + '.tmp'
    writeFileSync(tmp, JSON.stringify(store.cumulative))
    renameSync(tmp, store.path)
  } catch {}
}

function flushUsage(path) {
  flushStore(usageStores.get(path))
}

function initUsage(path) {
  const store = storeFor(path)
  if (!store.loaded) {
    store.loaded = true
    try {
      const raw = JSON.parse(readFileSync(path, 'utf8'))
      if (raw && raw.perTool && typeof raw.perTool === 'object') {
        store.cumulative = {
          version: 1,
          sessions: Number(raw.sessions) || 0,
          lastAt: raw.lastAt || null,
          perTool: raw.perTool,
        }
      }
    } catch {}
    store.cumulative.sessions = (Number(store.cumulative.sessions) || 0) + 1
    pendingStores.add(store)
    hookExit()
    flushStore(store)
  }
  return store
}

function bumpUsage(path, name, ok) {
  if (!path) return
  const store = initUsage(path)
  const row = store.cumulative.perTool[name] || { calls: 0, failed: 0 }
  row.calls += 1
  if (ok === false) row.failed += 1
  store.cumulative.perTool[name] = row
  store.cumulative.lastAt = new Date().toISOString()
  pendingStores.add(store)
  hookExit()
  // Debounced: a burst of calls writes once. The exit hook covers a script that
  // ends before the timer fires.
  if (!store.timer) {
    store.timer = setTimeout(() => { store.timer = null; flushStore(store) }, 250)
    if (store.timer && typeof store.timer.unref === 'function') store.timer.unref()
  }
}

export function makeRegistry(ctx, { RENDERS = {}, usagePath = '', beforeExecute = null } = {}) {
  const usage = []
  const registered = new Map()

  // The in-memory list dies with the process. A session that restarts three
  // times a day therefore reported "10 calls" while the real number was in the
  // hundreds — the number that answers "did the work go around the plugin?".
  // `usagePath` keeps a cross-session tally in one shared object per process,
  // so two mounts in the same host (tests, a reload) count as one session.
  if (usagePath) initUsage(usagePath)
  const bump = (name, ok) => bumpUsage(usagePath, name, ok)

  function register(tool) {
    validateDefinition(tool)
    if (registered.has(tool.name)) throw new Error(`[openfoam-workbench] duplicate tool: ${tool.name}`)

    const output = { ...(tool.output || {}) }
    if (RENDERS[tool.name]) output.render = RENDERS[tool.name]
    if (typeof output.render !== 'function') output.render = (_args, value) => textOut(value)
    // A tool that needs a human decision says so explicitly: the question is
    // rendered before the payload, so the model cannot miss it.
    const baseRender = output.render
    output.render = (args, value) => {
      const blocks = baseRender(args, value)
      const q = value && value.needs_input
      if (!q) return blocks
      const label = (o) => (o && typeof o === 'object' ? `${o.id ?? '?'}: ${o.label ?? ''}` : `${o}`)
      const ask = typeof q.ask === 'string' ? q.ask : typeof q.question === 'string' ? q.question : ''
      if (!ask) return blocks
      const head = q.kind ? `[${q.kind}] ` : ''
      const options = Array.isArray(q.options) && q.options.length ? '\noptions: ' + q.options.map(label).join('; ') : ''
      return [{ type: 'text', text: 'QUESTION — ask the user with ask_user_question before proceeding, in the language the user writes in:\n' + head + ask + options }, ...blocks]
    }
    // Keep the tool's own fields (e.g. a stricter schema) but always require `ok`.
    output.schema = { ...RESULT_SCHEMA, ...(output.schema || {}) }
    tool.output = output

    // Declare the scheduling intent: only read-only tools say `true`.
    if (typeof tool.isConcurrencySafe !== 'function') tool.isConcurrencySafe = () => false

    const execute = tool.execute
    tool.execute = async (args, exec) => {
      // The session directory is learned here, before the tool resolves any path:
      // every tool call passes through this wrapper, and a tool that runs before
      // the first one has nothing to learn it from.
      if (beforeExecute) {
        try { await beforeExecute(exec) } catch {}
      }
      const rec = { name: tool.name, at: Date.now(), ok: null }
      usage.push(rec)
      if (usage.length > 1000) usage.shift()
      try {
        const value = toLosslessJson(await execute(args, exec))
        rec.ok = value.ok !== false
        bump(tool.name, rec.ok)
        return value
      } catch (e) {
        rec.ok = false
        rec.error = String((e && e.message) || e)
        bump(tool.name, false)
        throw e
      }
    }

    registered.set(tool.name, tool)
    ctx.tools.register(tool)
  }

  function report() {
    const counts = new Map()
    const failures = new Map()
    for (const r of usage) {
      counts.set(r.name, (counts.get(r.name) || 0) + 1)
      if (r.ok === false) failures.set(r.name, (failures.get(r.name) || 0) + 1)
    }
    const called = [...counts.keys()].sort().map((name) => ({ name, count: counts.get(name), failed: failures.get(name) || 0 }))
    const unused = [...registered.keys()].filter((n) => !counts.has(n)).sort()
    if (usagePath) flushUsage(usagePath)
    const cum = (usagePath && usageStores.get(usagePath) ? usageStores.get(usagePath).cumulative : usageStores.get('')?.cumulative) || { version: 1, sessions: 0, lastAt: null, perTool: {} }
    const all = Object.entries(cum.perTool || {}).map(([name, v]) => ({ name, calls: Number(v.calls) || 0, failed: Number(v.failed) || 0 }))
    const totalCalls = all.reduce((n, r) => n + r.calls, 0)
    // One table with both numbers. "90 calls, 19 tools" was read as "the plugin
    // never saw my renders", because the first column counted this process only
    // while six of those calls lived in the accumulated file: the reader had to
    // know which list to prefer, and could not.
    const merged = new Map()
    for (const row of all) merged.set(row.name, { name: row.name, session: 0, total: row.calls, failed: row.failed })
    for (const row of called) {
      const m = merged.get(row.name) || { name: row.name, session: 0, total: 0, failed: 0 }
      m.session = row.count
      m.total = usagePath ? m.total : row.count
      if (!usagePath) m.failed = row.failed
      merged.set(row.name, m)
    }
    const tools = [...merged.values()].sort((a, b) => b.total - a.total || b.session - a.session || a.name.localeCompare(b.name))
    return {
      calls: usage.length,
      called,
      unused,
      tools,
      note: 'tools: session = calls in this DSH process, total = accumulated since the plugin was installed (usage.json). A tool missing from `called` may still have been used earlier — read `tools`.',
      lastCall: usage.length ? new Date(usage[usage.length - 1].at).toISOString() : null,
      // this process | accumulated across processes
      cumulative: usagePath
        ? {
            file: usagePath,
            sessions: cum.sessions,
            calls: totalCalls,
            called: all.sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name)),
            lastCall: cum.lastAt,
          }
        : null,
    }
  }

  /** Recent call records, optionally limited to the last `ms` milliseconds. */
  function history({ ms = 0, name = '' } = {}) {
    const since = ms > 0 ? Date.now() - ms : 0
    return usage.filter((r) => (!since || r.at >= since) && (!name || r.name === name)).map((r) => ({ ...r }))
  }

  return {
    register,
    report,
    history,
    reset: () => { usage.length = 0 },
    registered,
    usage,
  }
}
