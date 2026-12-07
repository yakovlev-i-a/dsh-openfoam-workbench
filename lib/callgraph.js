// Static call graph over OpenFOAM sources.
//
// A "who calls this / what does this call" answer, built from the function
// definitions `source-diff` already knows how to extract. It is deliberately
// lexical, not a compiler: it finds an identifier followed by `(` inside a
// parsed body and resolves it against the definitions found in the scanned
// tree. That is enough for the questions this answers — "does reorderCoupledFaces
// reach processorPolyPatch::order when syncParallel is false", "who calls
// resetPrimitives" — and it says `unresolved` rather than guessing when the
// callee lives outside the scanned path.
import { extractFunctions } from './source-diff.js'

// Words that are followed by `(` but are not calls.
const NOT_CALLS = new Set([
  'if', 'for', 'while', 'switch', 'catch', 'return', 'sizeof', 'alignof', 'decltype',
  'new', 'delete', 'throw', 'case', 'else', 'do', 'const_cast', 'static_cast',
  'dynamic_cast', 'reinterpret_cast', 'noexcept', 'typeid', 'assert', 'defined',
])

// `a.b(`, `a->b(`, `ns::b(`, `b(` — the name before the opening parenthesis.
const CALL_RE = /([A-Za-z_]\w*(?:::[A-Za-z_]\w*)*)\s*\(/g

/**
 * Calls in a parsed body (`extractFunctions` body: [{no, text}]).
 * One entry per (name, line); the first occurrence of a name in a line wins.
 */
export function extractCalls(bodyLines) {
  const lines = bodyLines || []
  const calls = []
  const seen = new Set()
  // Join the collapsed lines: OpenFOAM calls are often written with the name
  // and the opening parenthesis on different lines (`coupledPolyPatch::order`
  // then `(`), and a per-line scan silently loses exactly those qualified calls.
  const text = lines.map((l) => l.text).join('\n')
  const starts = []
  let at = 0
  for (const l of lines) { starts.push(at); at += l.text.length + 1 }
  const lineAt = (idx) => {
    let lo = 0
    let hi = starts.length - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (starts[mid] <= idx) lo = mid
      else hi = mid - 1
    }
    return lines[lo] ? lines[lo].no : 0
  }
  CALL_RE.lastIndex = 0
  let m
  while ((m = CALL_RE.exec(text))) {
    const full = m[1]
    const bare = full.split('::').pop()
    if (!bare || NOT_CALLS.has(full) || NOT_CALLS.has(bare)) continue
    if (full.startsWith('std::') || full.startsWith('boost::')) continue
    const lineNo = lineAt(m.index)
    const key = bare + '@' + lineNo
    if (seen.has(key)) continue
    seen.add(key)
    calls.push({ name: full, bare, line: lineNo })
  }
  return calls
}

/** Index parsed files: [{path, text}] -> [{file, qualified, name, arity, line, calls}] */
export function buildCallIndex(files) {
  const functions = []
  for (const f of files || []) {
    let defs = []
    try { defs = extractFunctions(f.text) } catch { defs = [] }
    for (const fn of defs) {
      functions.push({
        file: f.path,
        qualified: fn.qualified,
        name: fn.name,
        arity: fn.arity,
        line: fn.lineStart,
        calls: extractCalls(fn.body),
      })
    }
  }
  const byBare = new Map()
  for (const fn of functions) {
    const bare = fn.qualified.split('::').pop()
    if (!byBare.has(bare)) byBare.set(bare, [])
    byBare.get(bare).push(fn)
  }
  return { functions, byBare }
}

const bareOf = (qualified) => String(qualified || '').split('::').pop()

/** Definitions matching `symbol` (qualified name, or a bare method name). */
export function findDefinitions(index, symbol) {
  const want = String(symbol || '').trim()
  if (!want) return []
  const exact = index.functions.filter((f) => f.qualified === want)
  if (exact.length) return exact
  const matches = index.functions.filter((f) => bareOf(f.qualified) === want)
  if (matches.length) return matches
  // `Class::method` against a parser that only kept the method name at file scope.
  if (want.includes('::')) {
    const method = bareOf(want)
    return index.functions.filter((f) => bareOf(f.qualified) === method)
  }
  return []
}

/** Resolve one call to the definitions it may reach. */
function resolveCall(call, index, preferredQualified = '') {
  if (call.name.includes('::')) {
    const direct = index.functions.filter((f) => f.qualified === call.name)
    if (direct.length) return direct
  }
  const list = index.byBare.get(call.bare) || []
  if (list.length <= 1) return list
  // A call written as `this->f(` or `f(` inside a class most likely means the
  // same class; prefer a definition whose qualified name shares the caller's
  // class prefix, else report all sites (overloads and same-named methods).
  const cls = preferredQualified.includes('::') ? preferredQualified.split('::').slice(0, -1).join('::') : ''
  const same = list.filter((f) => f.qualified.startsWith(cls + '::'))
  return same.length ? same : list
}

/** Definitions that call `def` (any resolved site, by bare name). */
function callersOf(def, index) {
  const bare = bareOf(def.qualified)
  const out = []
  for (const fn of index.functions) {
    for (const call of fn.calls) {
      if (call.bare !== bare) continue
      out.push({ qualified: fn.qualified, name: fn.name, file: fn.file, line: fn.line, via: call.line })
      break
    }
  }
  return out
}

function nodeFor(def, index, depth, seen, unresolved) {
  const node = {
    qualified: def.qualified,
    file: def.file,
    line: def.line,
    arity: def.arity,
  }
  if (depth <= 0) return node
  const children = []
  const keys = new Set()
  // A lexical graph cannot tell a member access from a call, so an overload set
  // (`transform` has dozens) would swamp the answer. Keep the same-class match
  // first, report the size of the rest as `overloaded`, and cap the whole list.
  const MAX_SITES = 4
  const MAX_CHILDREN = 16
  // Qualified calls are the ones a reader trusts (`coupledPolyPatch::order`);
  // bare names are the noisy ones. Emit the qualified ones first so the child
  // cap never swallows them.
  const ordered = [
    ...def.calls.filter((c) => c.name.includes('::')),
    ...def.calls.filter((c) => !c.name.includes('::')),
  ]
  for (const call of ordered) {
    if (children.length >= MAX_CHILDREN) {
      node.truncatedCalls = def.calls.length
      continue
    }
    const defs = resolveCall(call, index, def.qualified)
    if (!defs.length) {
      if (call.bare.length > 2) unresolved.add(call.bare)
      continue
    }
    const sites = defs.length > MAX_SITES
      ? [...defs.filter((d) => d.qualified.startsWith(def.qualified.split('::').slice(0, -1).join('::') + '::')), ...defs].filter((d, i, a) => a.indexOf(d) === i).slice(0, MAX_SITES)
      : defs
    let first = true
    for (const target of sites) {
      const key = target.file + ':' + target.line + ':' + target.qualified + ':' + depth
      if (keys.has(key)) continue
      keys.add(key)
      let child
      const seenKey = target.file + ':' + target.line + ':' + target.qualified
      if (seen.has(seenKey)) {
        child = { qualified: target.qualified, file: target.file, line: target.line, via: call.line, cycle: true }
      } else {
        const subSeen = new Set(seen)
        subSeen.add(seenKey)
        child = { ...nodeFor(target, index, depth - 1, subSeen, unresolved), via: call.line }
      }
      if (first && defs.length > sites.length) {
        child.overloaded = defs.length
        child.omittedSites = defs.length - sites.length
      }
      first = false
      children.push(child)
      if (children.length >= MAX_CHILDREN) break
    }
  }
  if (children.length) node.calls = children
  return node
}

/**
 * Whole answer for one symbol.
 *
 * direction: 'calls' | 'callers' | 'both'. depth counts call-tree levels below
 * each definition (1 = direct callees). Unresolved names are reported, never
 * silently dropped: they usually mean the callee lives in a path this scan did
 * not include.
 */
export function graphForIndex(index, symbol, { direction = 'both', depth = 1 } = {}) {
  const defs = findDefinitions(index, symbol)
  if (!defs.length) return { ok: false, index, definitions: [], callers: [], calls: [], unresolved: [] }
  const unresolved = new Set()
  const calls = []
  if (direction === 'calls' || direction === 'both') {
    for (const def of defs) calls.push(nodeFor(def, index, Math.max(1, Number(depth) || 1), new Set([def.file + ':' + def.line + ':' + def.qualified]), unresolved))
  }
  const callers = []
  if (direction === 'callers' || direction === 'both') {
    const seen = new Set()
    for (const def of defs) {
      for (const c of callersOf(def, index)) {
        const key = c.file + ':' + c.qualified + ':' + c.via
        if (seen.has(key)) continue
        seen.add(key)
        callers.push({ ...c, calls: bareOf(def.qualified) })
      }
    }
  }
  return {
    ok: true,
    index,
    definitions: defs.map((d) => ({ qualified: d.qualified, file: d.file, line: d.line, arity: d.arity, fileBase: d.file.split('/').pop() })),
    callers,
    calls,
    unresolved: [...unresolved].sort(),
  }
}

/** Whole answer for one symbol over a prebuilt index (the tool caches it). */
export function graphFor(files, symbol, opts) {
  return graphForIndex(buildCallIndex(files), symbol, opts)
}

/** Suggestions when a symbol is not defined in the scanned set. */
export function suggestSymbols(index, token, limit = 10) {
  const want = String(token || '').toLowerCase()
  if (!want) return []
  const seen = new Set()
  const out = []
  for (const fn of index.functions) {
    const q = fn.qualified
    if (!q.toLowerCase().includes(want) || seen.has(q)) continue
    seen.add(q)
    out.push({ qualified: q, file: fn.file, line: fn.line })
    if (out.length >= limit) break
  }
  return out
}
