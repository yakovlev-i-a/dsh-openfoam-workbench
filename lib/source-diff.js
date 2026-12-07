/**
 * Function-level source comparison for openfoam_source_diff.
 *
 * The comparison answers a question that a plain line diff cannot: when a
 * library is ported from one OpenFOAM version to another, or when a local
 * re-implementation is checked against the reference it was copied from, what
 * changed is per function — a body edit, a signature edit, a function that
 * exists on one side only. Comments, blank lines and `lnInclude` includes are
 * noise in that comparison: they carry no behaviour, and a comment-stripping
 * difference must never be reported as a code difference (a previous manual
 * comparison built a wrong conclusion on exactly such an artifact).
 *
 * Parsing is heuristic by design: a C++ translation unit has no grammar that
 * a small scanner can honour completely, so the scanner finds `{ ... }` blocks
 * whose header looks like a definition (`name(...)`), skips string and char
 * literals, and treats a matched function body as opaque. That is enough for
 * OpenFOAM sources, and anything it cannot parse is reported as whole-file
 * comparison instead of silently dropped.
 */
import { createHash } from 'node:crypto'

const NOISE_INCLUDE = /^\s*#\s*include\s*["<]lnInclude\//i
// A `{` whose header starts with one of these is a control block, not a
// definition. At file scope they are rare, inside a function body the scanner
// never descends, but a macro can put one at file scope.
const CONTROL = /^(if|for|while|switch|do|else|try|catch|case|default|return)\b/

/** Replace comments with whitespace, keeping line count (and offsets) stable. */
function stripCommentsKeepLayout(text) {
  const src = String(text)
  let out = ''
  let i = 0
  const n = src.length
  while (i < n) {
    const c = src[i]
    const d = src[i + 1]
    if (c === '/' && d === '/') {
      while (i < n && src[i] !== '\n') i += 1
    } else if (c === '/' && d === '*') {
      i += 2
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) {
        out += src[i] === '\n' ? '\n' : ' '
        i += 1
      }
      i += 2
    } else if (c === '"' || c === "'") {
      const quote = c
      out += c
      i += 1
      while (i < n) {
        out += src[i]
        if (src[i] === '\\') {
          out += src[i + 1] || ''
          i += 2
          continue
        }
        if (src[i] === quote) {
          i += 1
          break
        }
        i += 1
      }
    } else {
      out += c
      i += 1
    }
  }
  return out
}

/** One logical line: its number in the original file and its collapsed text. */
export function normalizeLines(text) {
  return stripCommentsKeepLayout(text)
    .split('\n')
    .map((raw, i) => ({ no: i + 1, text: raw.trim().replace(/\s+/g, ' ') }))
    .filter((l) => l.text && !NOISE_INCLUDE.test(l.text))
}

export function sha16(text) {
  return createHash('sha256').update(String(text)).digest('hex').slice(0, 16)
}

// --- brace/paren matching ---------------------------------------------------

function skipLiteral(src, i) {
  const quote = src[i]
  i += 1
  while (i < src.length) {
    if (src[i] === '\\') { i += 2; continue }
    if (src[i] === quote) return i
    i += 1
  }
  return i
}

function matching(src, open, openCh, closeCh) {
  let depth = 0
  for (let i = open; i < src.length; i += 1) {
    const c = src[i]
    if (c === '"' || c === "'") {
      i = skipLiteral(src, i)
      continue
    }
    if (c === openCh) depth += 1
    else if (c === closeCh) {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return -1
}

// --- function extraction ----------------------------------------------------

function lineLocator(src) {
  const starts = [0]
  for (let i = 0; i < src.length; i += 1) if (src[i] === '\n') starts.push(i + 1)
  return (idx) => {
    let lo = 0
    let hi = starts.length - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (starts[mid] <= idx) lo = mid
      else hi = mid - 1
    }
    return lo + 1
  }
}

function parseName(raw) {
  const t = raw.replace(/\s+/g, ' ').trim()
  const parts = t.split('::').filter(Boolean)
  if (parts[0] === 'Foam') parts.shift()
  const method = parts.length ? parts.pop() : t
  const scope = parts.join('::')
  return { qualified: parts.length ? `${scope}::${method}` : method, scope, method }
}

function parseHeader(header) {
  const h = header.replace(/\s+/g, ' ').trim()
  if (!h || h.startsWith('#')) return null
  if (CONTROL.test(h)) return null
  const open = h.indexOf('(')
  if (open < 0) return null
  const before = h.slice(0, open).trimEnd()
  const m = /(operator\s*[^\s(]+|operator|[A-Za-z_]\w*(?:::[A-Za-z_]\w*)*)$/.exec(before)
  if (!m) return null
  let close = matching(h, open, '(', ')')
  if (close < 0) return null
  let paramsOpen = open
  let nameToken = m[1]
  // `operator()(int)` has an empty first pair: name is `operator()`, the
  // parameter list is the second pair. Without this the name degrades to
  // `operator` and two different operators could pair up.
  const opCall = /^\(\s*\)\s*\(/.exec(h.slice(open))
  if (opCall && /(^|::)operator$/.test(nameToken)) {
    nameToken = nameToken.replace(/operator$/, 'operator()')
    paramsOpen = open + opCall[0].length - 1
    close = matching(h, paramsOpen, '(', ')')
    if (close < 0) return null
  }
  const params = h.slice(paramsOpen + 1, close)
  const after = h.slice(close + 1)
  // `(...)` followed by `;` is a declaration; a definition always has a body
  // brace next, which the caller has already established.
  if (after.includes(';')) return null
  const { qualified, scope, method } = parseName(nameToken)
  if (!method) return null
  // Arity: top-level commas; template commas can inflate it, but the same
  // inflation happens on both sides of a comparison, so matching survives.
  let arity = 0
  if (params.trim() && params.trim() !== 'void') {
    arity = 1
    let depth = 0
    for (const ch of params) {
      if (ch === '(' || ch === '[') depth += 1
      else if (ch === ')' || ch === ']') depth -= 1
      else if (ch === '<') depth += 1
      else if (ch === '>') depth = Math.max(0, depth - 1)
      else if (ch === ',' && depth === 0) arity += 1
    }
  }
  return {
    qualified,
    scope,
    method,
    arity,
    sigParams: (h.slice(paramsOpen, close + 1) + after).replace(/\s+/g, ' ').trim(),
    header: h,
  }
}

/**
 * Extract function definitions from a translation unit.
 *
 * A `{` at any level (file, namespace, class) whose preceding segment parses
 * as `name(params)` opens a definition; the scanner then jumps over the whole
 * body, so control statements inside it are never mistaken for definitions.
 */
export function extractFunctions(text) {
  const src = stripCommentsKeepLayout(text)
  const lineOf = lineLocator(src)
  const fns = []
  let i = 0
  let segStart = 0
  while (i < src.length) {
    const c = src[i]
    if (c === '"' || c === "'") {
      i = skipLiteral(src, i) + 1
      continue
    }
    if (c === ';') {
      segStart = i + 1
      i += 1
      continue
    }
    // A preprocessor line never belongs to a definition header; without this,
    // the `#include` block before the first function would become part of its
    // header and the definition would be rejected as "starts with #".
    if (c === '#' && (i === 0 || src[i - 1] === '\n')) {
      while (i < src.length && src[i] !== '\n') i += 1
      segStart = i + 1
      continue
    }
    if (c === '{') {
      const close = matching(src, i, '{', '}')
      if (close < 0) break
      const fn = parseHeader(src.slice(segStart, i))
      if (fn) {
        const bodyStart = i + 1
        const bodyNo = lineOf(bodyStart)
        const body = src
          .slice(bodyStart, close)
          .split('\n')
          .map((raw, k) => ({ no: bodyNo + k, text: raw.trim().replace(/\s+/g, ' ') }))
          .filter((l) => l.text && !NOISE_INCLUDE.test(l.text))
        fns.push({ ...fn, body, lineStart: lineOf(segStart), lineEnd: lineOf(close) })
        i = close + 1
        segStart = i
        continue
      }
      segStart = i + 1
      i += 1
      continue
    }
    i += 1
  }
  return fns
}

// --- Myers line diff -------------------------------------------------------

/**
 * Myers diff over two arrays; `eq` defaults to strict equality.
 * Returns null when the edit distance exceeds `maxD` (the caller then reports
 * an approximate count instead of a wrong one).
 */
export function myersOps(a, b, eq = (x, y) => x === y, maxD = 3000) {
  const N = a.length
  const M = b.length
  const max = N + M
  const off = max
  const v = new Int32Array(2 * max + 1)
  const trace = []
  let D = -1
  for (let d = 0; d <= Math.min(max, maxD); d += 1) {
    trace.push(v.slice())
    for (let k = -d; k <= d; k += 2) {
      let x
      if (k === -d || (k !== d && v[off + k - 1] < v[off + k + 1])) x = v[off + k + 1]
      else x = v[off + k - 1] + 1
      let y = x - k
      while (x < N && y < M && eq(a[x], b[y])) { x += 1; y += 1 }
      v[off + k] = x
      if (x >= N && y >= M) { D = d; break }
    }
    if (D >= 0) break
  }
  if (D < 0) return null
  const ops = []
  let x = N
  let y = M
  for (let d = D; d > 0; d -= 1) {
    const vv = trace[d]
    const k = x - y
    let prevK
    if (k === -d || (k !== d && vv[off + k - 1] < vv[off + k + 1])) prevK = k + 1
    else prevK = k - 1
    const prevX = vv[off + prevK]
    const prevY = prevX - prevK
    while (x > prevX && y > prevY) { ops.push({ t: 'eq', a: x - 1, b: y - 1 }); x -= 1; y -= 1 }
    if (x === prevX) { ops.push({ t: 'add', b: y - 1 }); y -= 1 }
    else { ops.push({ t: 'del', a: x - 1 }); x -= 1 }
  }
  while (x > 0 && y > 0) { ops.push({ t: 'eq', a: x - 1, b: y - 1 }); x -= 1; y -= 1 }
  while (x > 0) { ops.push({ t: 'del', a: --x }) }
  while (y > 0) { ops.push({ t: 'add', b: --y }) }
  return ops.reverse()
}

function eqText(x, y) {
  return x.text === y.text
}

function approxChanged(a, b) {
  const counts = new Map()
  for (const x of a) counts.set(x.text, (counts.get(x.text) || 0) + 1)
  let common = 0
  for (const y of b) {
    const n = counts.get(y.text) || 0
    if (n > 0) {
      counts.set(y.text, n - 1)
      common += 1
    }
  }
  return { del: a.length - common, add: b.length - common }
}

/** Counts and first difference for two normalized line arrays. */
function lineDiff(a, b, maxD = 3000) {
  const ops = myersOps(a, b, eqText, maxD)
  if (!ops) {
    const { del, add } = approxChanged(a, b)
    return { changedLines: del + add, approximate: true, firstDiff: firstRawDiff(a, b) }
  }
  let del = 0
  let add = 0
  let first = null
  for (let i = 0; i < ops.length && !first; i += 1) {
    if (ops[i].t === 'eq') continue
    // A replaced line is one edit block (delete + add); report both sides of
    // the block, not whichever half the diff happened to emit first.
    const block = []
    for (let j = i; j < ops.length && ops[j].t !== 'eq'; j += 1) block.push(ops[j])
    const delOps = block.filter((o) => o.t === 'del')
    const addOps = block.filter((o) => o.t === 'add')
    first = {
      ...(delOps.length ? { aLine: a[delOps[0].a].no, aText: a[delOps[0].a].text, deleted: delOps.length } : {}),
      ...(addOps.length ? { bLine: b[addOps[0].b].no, bText: b[addOps[0].b].text, added: addOps.length } : {}),
    }
  }
  for (const op of ops) {
    if (op.t === 'del') del += 1
    if (op.t === 'add') add += 1
  }
  return { changedLines: del + add, approximate: false, firstDiff: first }
}

function firstRawDiff(a, b) {
  const n = Math.min(a.length, b.length)
  for (let i = 0; i < n; i += 1) {
    if (a[i].text !== b[i].text) {
      return { aLine: a[i].no, aText: a[i].text, bLine: b[i].no, bText: b[i].text }
    }
  }
  if (a.length !== b.length) {
    const long = a.length > b.length ? a : b
    const side = a.length > b.length ? 'a' : 'b'
    return { [`${side}Line`]: long[n].no, [`${side}Text`]: long[n].text }
  }
  return null
}

// --- comparison ------------------------------------------------------------

function indexBy(fns) {
  const exact = new Map()
  const loose = new Map()
  for (const f of fns) {
    const ek = `${f.qualified}#${f.arity}`
    if (!exact.has(ek)) exact.set(ek, [])
    exact.get(ek).push(f)
    const lk = `${f.method}#${f.arity}`
    if (!loose.has(lk)) loose.set(lk, [])
    loose.get(lk).push(f)
  }
  return { exact, loose }
}

function take(map, key, used) {
  const list = map.get(key)
  if (!list) return null
  for (const f of list) {
    if (!used.has(f)) { used.add(f); return f }
  }
  return null
}

function rowFor(fa, fb) {
  const aText = fa.body.map((l) => l.text)
  const bText = fb.body.map((l) => l.text)
  const sameBody = aText.length === bText.length && aText.every((t, i) => t === bText[i])
  const sameSig = fa.sigParams === fb.sigParams
  const row = {
    name: fa.qualified,
    a: { name: fa.qualified, line: fa.lineStart, bodyLines: fa.body.length },
    b: { name: fb.qualified, line: fb.lineStart, bodyLines: fb.body.length },
    signature: sameSig ? 'same' : 'changed',
    ...(fa.qualified !== fb.qualified ? { renamed: `${fa.qualified} -> ${fb.qualified}` } : {}),
    verdict: sameBody ? (sameSig ? 'identical' : 'signature') : 'differing',
    changedLines: 0,
  }
  if (!sameBody) {
    const d = lineDiff(fa.body, fb.body)
    row.changedLines = d.changedLines
    row.approximate = d.approximate
    row.firstDiff = d.firstDiff
    const ops = myersOps(fa.body, fb.body, eqText)
    if (ops) {
      row.diff = ops
        .filter((op) => op.t !== 'eq')
        .slice(0, 12)
        .map((op) => ({
          op: op.t,
          ...(op.a != null ? { aLine: fa.body[op.a].no, aText: fa.body[op.a].text } : {}),
          ...(op.b != null ? { bLine: fb.body[op.b].no, bText: fb.body[op.b].text } : {}),
        }))
    }
  }
  return row
}

function rowOnly(f, side) {
  const info = { name: f.qualified, line: f.lineStart, bodyLines: f.body.length }
  return { name: f.qualified, verdict: side === 'a' ? 'only-a' : 'only-b', [side]: info, signature: 'n/a', changedLines: 0 }
}

/**
 * Compare two source texts. `opts.maxFunctions` caps the returned rows;
 * the counts always cover the whole file.
 */
export function compareSources(aText, bText, opts = {}) {
  const aFns = extractFunctions(aText)
  const bFns = extractFunctions(bText)
  const aNorm = normalizeLines(aText)
  const bNorm = normalizeLines(bText)
  const fileDiff = lineDiff(aNorm, bNorm, 600)
  const identicalFiles = aNorm.length === bNorm.length && aNorm.every((l, i) => l.text === bNorm[i].text)

  const aIdx = indexBy(aFns)
  const bIdx = indexBy(bFns)
  const usedA = new Set()
  const usedB = new Set()
  const rows = []

  for (const fa of aFns) {
    const exactKey = `${fa.qualified}#${fa.arity}`
    const fb = take(bIdx.exact, exactKey, usedB)
    if (fb) { usedA.add(fa); rows.push(rowFor(fa, fb)); continue }
    const looseKey = `${fa.method}#${fa.arity}`
    const lb = take(bIdx.loose, looseKey, usedB)
    if (lb) { usedA.add(fa); rows.push(rowFor(fa, lb)); continue }
    rows.push(rowOnly(fa, 'a'))
    usedA.add(fa)
  }
  for (const fb of bFns) {
    if (!usedB.has(fb)) rows.push(rowOnly(fb, 'b'))
  }

  const counts = {
    functionsA: aFns.length,
    functionsB: bFns.length,
    identical: rows.filter((r) => r.verdict === 'identical').length,
    signatureOnly: rows.filter((r) => r.verdict === 'signature').length,
    differing: rows.filter((r) => r.verdict === 'differing').length,
    onlyA: rows.filter((r) => r.verdict === 'only-a').length,
    onlyB: rows.filter((r) => r.verdict === 'only-b').length,
    changedLines: rows.reduce((n, r) => n + (r.changedLines || 0), 0),
  }

  const parts = []
  if (identicalFiles) parts.push('the two files are identical after comments, blank lines and lnInclude includes are ignored')
  else if (!rows.length) parts.push('no function definitions were parsed; the verdict is the whole-file comparison')
  else {
    if (counts.differing) parts.push(`${counts.differing} function(s) differ (${counts.changedLines} changed lines)`)
    if (counts.signatureOnly) parts.push(`${counts.signatureOnly} differ only in their signature`)
    if (counts.onlyA) parts.push(`${counts.onlyA} exist only in A`)
    if (counts.onlyB) parts.push(`${counts.onlyB} exist only in B`)
    if (!counts.differing && !counts.signatureOnly && !counts.onlyA && !counts.onlyB) parts.push('every matched function is identical')
  }
  if (!identicalFiles && rows.length) parts.push(`file level: ${fileDiff.changedLines} changed line(s)${fileDiff.approximate ? ' (approximate)' : ''}`)

  const max = Math.max(1, Math.min(Number(opts.maxFunctions) || 400, 5000))
  return {
    identicalFiles,
    summary: parts.join('; '),
    counts,
    fileLevel: {
      identical: identicalFiles,
      changedLines: fileDiff.changedLines,
      approximate: fileDiff.approximate,
      firstDiff: fileDiff.firstDiff,
    },
    functions: rows.slice(0, max),
    truncated: rows.length > max,
    onlyA: rows.filter((r) => r.verdict === 'only-a').map((r) => r.name),
    onlyB: rows.filter((r) => r.verdict === 'only-b').map((r) => r.name),
    ignored: ['comments', 'blank lines', 'lnInclude includes'],
  }
}
