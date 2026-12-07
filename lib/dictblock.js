// Whole-block edits for OpenFOAM dictionaries.
//
// `openfoam_dict_set` addressed a single entry. The two dictionaries a
// dynamic-mesh case cannot live without — `functions { … }` in controlDict and
// `topoChanger { … }` in constant/dynamicMeshDict — are blocks, so every session
// that needed one fell back to write/python. This module finds, replaces,
// creates and removes a named block, comment- and string-aware, and refuses to
// emit unbalanced text.
//
// A block is `name { … }`. Lists `name ( … )` are not blocks here.

const OPEN = '{'
const CLOSE = '}'

/** Skip whitespace and comments; returns the next significant index. */
function skipTrivia(text, i) {
  while (i < text.length) {
    const c = text[i]
    if (c === ' ' || c === '\t' || c === '\n' || c === '\r') { i += 1; continue }
    if (c === '/' && text[i + 1] === '/') {
      const nl = text.indexOf('\n', i)
      i = nl < 0 ? text.length : nl + 1
      continue
    }
    if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2)
      i = end < 0 ? text.length : end + 2
      continue
    }
    break
  }
  return i
}

/** Index of the matching close brace (comment/string aware); -1 when absent. */
function matchBrace(text, open) {
  let depth = 0
  let i = open
  while (i < text.length) {
    const c = text[i]
    if (c === '"' || c === "'") {
      i += 1
      while (i < text.length && text[i] !== c) {
        if (text[i] === '\\') i += 1
        i += 1
      }
      i += 1
      continue
    }
    if (c === '/' && text[i + 1] === '/') {
      const nl = text.indexOf('\n', i)
      i = nl < 0 ? text.length : nl + 1
      continue
    }
    if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2)
      i = end < 0 ? text.length : end + 2
      continue
    }
    if (c === OPEN) depth += 1
    else if (c === CLOSE) {
      depth -= 1
      if (depth === 0) return i
    }
    i += 1
  }
  return -1
}

const NAME_RE = /^[A-Za-z_][\w.+\-]*/

/** All blocks with their parent chain, in document order. */
export function scanBlocks(text) {
  const blocks = []
  const walk = (from, to, parent) => {
    let i = from
    while (i < to) {
      i = skipTrivia(text, i)
      if (i >= to) break
      if (text[i] === '#') { // preprocessor line: skip it whole
        const nl = text.indexOf('\n', i)
        i = nl < 0 ? text.length : nl + 1
        continue
      }
      if (text[i] === '"' || text[i] === "'") {
        const q = text[i]
        i += 1
        while (i < text.length && text[i] !== q) { if (text[i] === '\\') i += 1; i += 1 }
        i += 1
        continue
      }
      const m = NAME_RE.exec(text.slice(i, Math.min(to, i + 128)))
      if (!m) { i += 1; continue }
      const name = m[0]
      const nameStart = i
      let j = skipTrivia(text, i + name.length)
      if (text[j] === OPEN) {
        const close = matchBrace(text, j)
        if (close < 0) return
        const node = { name, nameStart, open: j, close, parent }
        blocks.push(node)
        walk(j + 1, close, node)
        i = close + 1
        continue
      }
      i = j
    }
  }
  walk(0, text.length, null)
  return blocks
}

/** Path of a block as a/b/c. */
export function blockPath(node) {
  const names = []
  for (let n = node; n; n = n.parent) names.unshift(n.name)
  return names.join('/')
}

export function listBlocks(text) {
  const blocks = scanBlocks(text)
  return blocks.map((b) => ({
    path: blockPath(b),
    line: text.slice(0, b.nameStart).split('\n').length,
    depth: b.parent ? 1 : 0,
  }))
}

export function findBlock(text, path) {
  const want = String(path || '').split('/').filter(Boolean)
  if (!want.length) return { ok: false, error: 'empty block path' }
  const blocks = scanBlocks(text)
  const byName = (parent, name) => blocks.find((b) => b.parent === parent && b.name === name)
  let parent = null
  let node = null
  for (const name of want) {
    node = byName(parent, name)
    if (!node) {
      return {
        ok: false,
        error: `no block "${want.slice(0, want.indexOf(name) + 1).join('/')}" in the dictionary`,
        blocks: blocks.map((b) => blockPath(b)),
      }
    }
    parent = node
  }
  return { ok: true, node }
}

const indentOf = (line) => (line.match(/^[ \t]*/) || [''])[0].length
const leading = (n) => ' '.repeat(Math.max(0, n) * 4)

/** Strip the common indentation, keeping relative structure. */
function zeroIndent(body) {
  const raw = String(body == null ? '' : body).replace(/\r\n/g, '\n').replace(/^\n+/, '').replace(/\s+$/, '')
  if (!raw) return ''
  const lines = raw.split('\n')
  let min = Infinity
  for (const l of lines) if (l.trim()) min = Math.min(min, indentOf(l))
  if (!Number.isFinite(min)) min = 0
  return lines.map((l) => (l.trim() ? ' '.repeat(indentOf(l) - min) + l.trim() : '')).join('\n')
}

/** Prefix every non-empty line by `depth` four-space units. */
function indentLines(body, depth) {
  const pad = leading(depth)
  return String(body)
    .split('\n')
    .map((l) => (l.trim() ? pad + l : ''))
    .join('\n')
}

/** Body text of a block at `depth` (top-level block = 1). */
function formatBody(body, depth) {
  const z = zeroIndent(body)
  return z ? indentLines(z, depth) : ''
}

/** Refuse text that would break the dictionary structure. */
export function checkBody(text) {
  const src = String(text || '')
  let depth = 0
  let parens = 0
  let i = 0
  while (i < src.length) {
    const c = src[i]
    if (c === '"' || c === "'") {
      const q = c
      i += 1
      while (i < src.length && src[i] !== q) { if (src[i] === '\\') i += 1; i += 1 }
      if (i >= src.length) return { ok: false, error: 'unterminated string' }
      i += 1
      continue
    }
    if (c === '/' && src[i + 1] === '/') { const nl = src.indexOf('\n', i); i = nl < 0 ? src.length : nl + 1; continue }
    if (c === '/' && src[i + 1] === '*') { const e = src.indexOf('*/', i + 2); if (e < 0) return { ok: false, error: 'unterminated /* comment' }; i = e + 2; continue }
    if (c === '#') { const nl = src.indexOf('\n', i); i = nl < 0 ? src.length : nl + 1; continue }
    if (c === OPEN) depth += 1
    if (c === CLOSE) { depth -= 1; if (depth < 0) return { ok: false, error: 'unbalanced } in the block text' } }
    if (c === '(') parens += 1
    if (c === ')') { parens -= 1; if (parens < 0) return { ok: false, error: 'unbalanced ) in the block text' } }
    i += 1
  }
  if (depth !== 0) return { ok: false, error: `unbalanced {} in the block text (depth ${depth})` }
  if (parens !== 0) return { ok: false, error: `unbalanced () in the block text (depth ${parens})` }
  return { ok: true }
}

function nodeDepth(node) {
  let d = 0
  for (let n = node; n; n = n.parent) d += 1
  return d
}

/** Nested block text, relative to column 0 (name at 0, body at 4, …). */
function wrapChain(names, body) {
  let rel = zeroIndent(body)
  for (let k = names.length - 1; k >= 0; k -= 1) {
    rel = `${names[k]}\n{\n${rel ? indentLines(rel, 1) : ''}\n}`
  }
  return rel
}

/**
 * Create or replace `path` with `body`.
 *
 * Replacement keeps the header and closes the block where it was; creation
 * appends inside the deepest existing ancestor, or at the end of a top-level
 * dictionary, and creates missing ancestors on the way.
 */
export function setBlock(text, path, body) {
  const want = String(path || '').split('/').filter(Boolean)
  if (!want.length) return { ok: false, error: 'empty block path' }
  const check = checkBody(body)
  if (!check.ok) return check
  const found = findBlock(text, path)
  if (found.ok) {
    const { node } = found
    const depth = nodeDepth(node)
    const inner = formatBody(body, depth)
    const next = text.slice(0, node.open + 1) + '\n' + inner + '\n' + leading(depth - 1) + text.slice(node.close)
    if (next === text) return { ok: true, changed: false, action: 'unchanged', text }
    return { ok: true, changed: true, action: 'replaced', text: next, line: text.slice(0, node.nameStart).split('\n').length, depth }
  }
  const blocks = scanBlocks(text)
  let parent = null
  let idx = 0
  while (idx < want.length) {
    const hit = blocks.find((b) => b.parent === parent && b.name === want[idx])
    if (!hit) break
    parent = hit
    idx += 1
  }
  const depth = parent ? nodeDepth(parent) : 0
  const missing = want.slice(idx)
  const block = indentLines(wrapChain(missing, body), depth)
  let next
  if (parent) {
    const at = parent.close
    const prefix = text.slice(0, at).replace(/\s*$/, '')
    const tail = text.slice(at)
    next = `${prefix}\n${block}\n${tail}`
  } else {
    const prefix = text.replace(/\s*$/, '')
    next = prefix ? `${prefix}\n\n${block}\n` : `${block}\n`
  }
  return {
    ok: true,
    changed: next !== text,
    action: 'created',
    text: next,
    line: text.split('\n').length,
    depth: depth + 1,
    created: missing.join('/'),
  }
}

/** Remove `path` and the line break that carried it. */
export function removeBlock(text, path) {
  const found = findBlock(text, path)
  if (!found.ok) return found
  const { node } = found
  let start = node.nameStart
  // Take the indentation in front of the name with it.
  while (start > 0 && (text[start - 1] === ' ' || text[start - 1] === '\t')) start -= 1
  let end = node.close + 1
  while (end < text.length && (text[end] === ' ' || text[end] === '\t')) end += 1
  if (text[end] === '\n') end += 1
  const next = text.slice(0, start) + text.slice(end)
  return { ok: true, changed: next !== text, action: 'removed', text: next, line: text.slice(0, node.nameStart).split('\n').length }
}
