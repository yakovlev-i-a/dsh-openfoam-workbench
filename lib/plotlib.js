// Table readers for openfoam_plot.
//
// OpenFOAM writes two shapes of the same data: function-object `.dat` files with
// a `# Time Cd Cl` header and whitespace-separated rows, and CSV that someone
// exported later. The parser is deliberately independent of both so a plot tool
// does not need pandas, and a column is addressed by name or by 0-based index.
// Leaf module: no imports, so it can be tested alone.

const NUMBER_RE = /^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/
const INDEX_RE = /^\d+$/

function stripQuotes(s) {
  return String(s).trim().replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1')
}

function splitLine(line) {
  const t = String(line).trim()
  if (!t) return []
  if (t.includes(',')) return t.split(',').map(stripQuotes).filter((s) => s !== '')
  return t.split(/\s+/).filter(Boolean)
}

function isNumericRow(tokens) {
  return tokens.length > 0 && tokens.every((t) => NUMBER_RE.test(t))
}

/**
 * Parse one whitespace/comma table.
 *
 * Returns { columns, rows } where rows are arrays of finite numbers. The header
 * is the last `#` comment line when there is one, otherwise a non-numeric first
 * line; a header whose width disagrees with the data is reported instead of
 * silently shifting every column.
 */
export function parseTable(text) {
  const lines = String(text).replace(/\r\n?/g, '\n').split('\n')
  const comments = []
  const dataLines = []
  let firstData = -1
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i]
    const t = raw.trim()
    if (!t) continue
    if (t.startsWith('#')) {
      // A comment after the first data row is a footer, not a header: a
      // "# end" line used to replace the real "# Time p" header.
      if (firstData < 0) comments.push(t.replace(/^#+\s*/, '').trim())
      continue
    }
    if (firstData < 0) firstData = i
    dataLines.push({ line: i + 1, text: t })
  }
  if (!dataLines.length) return { ok: false, error: 'the table has no data rows' }

  const firstTokens = splitLine(dataLines[0].text.split('#')[0])
  let header = null
  if (comments.length) {
    const candidate = splitLine(comments[comments.length - 1])
    if (candidate.length === firstTokens.length) header = candidate
    else if (candidate.length !== 1) {
      return {
        ok: false,
        error: `the header has ${candidate.length} column(s) but the data has ${firstTokens.length}: ${comments[comments.length - 1]}`,
      }
    }
  }
  if (!header && !isNumericRow(firstTokens)) {
    header = firstTokens
    dataLines.shift()
  }
  if (!header) header = firstTokens.map((_, i) => 'col' + i)
  const columns = header.map((h, i) => {
    const name = stripQuotes(h)
    return name || 'col' + i
  })

  const rows = []
  for (const { line, text: raw } of dataLines) {
    const body = raw.split('#')[0].trim()
    if (!body) continue
    const tokens = splitLine(body)
    if (tokens.length !== columns.length) {
      return { ok: false, error: `line ${line}: ${tokens.length} value(s), expected ${columns.length}` }
    }
    const row = []
    for (let c = 0; c < tokens.length; c += 1) {
      const v = Number(tokens[c])
      if (!Number.isFinite(v)) {
        return { ok: false, error: `line ${line}, column ${c + 1} (${columns[c]}): "${tokens[c]}" is not a number` }
      }
      row.push(v)
    }
    rows.push(row)
  }
  if (!rows.length) return { ok: false, error: 'the table has a header but no numeric rows' }
  return { ok: true, columns, rows }
}

/**
 * Resolve a column spec: an integer index, a column name (exact, then
 * case-insensitive), or a digit string used as an index when no such name exists.
 */
export function resolveColumn(columns, spec, role = 'column') {
  if (spec === undefined || spec === null || spec === '') {
    return { ok: false, error: `${role} is required`, columns }
  }
  if (typeof spec === 'number') {
    if (!Number.isInteger(spec) || spec < 0 || spec >= columns.length) {
      return { ok: false, error: `${role} index ${spec} is outside 0..${columns.length - 1}`, columns }
    }
    return { ok: true, index: spec, name: columns[spec] }
  }
  const raw = String(spec).trim()
  let index = columns.indexOf(raw)
  if (index < 0) index = columns.findIndex((c) => c.toLowerCase() === raw.toLowerCase())
  if (index < 0 && INDEX_RE.test(raw)) {
    const n = Number(raw)
    if (n < columns.length) return { ok: true, index: n, name: columns[n] }
  }
  if (index < 0) {
    return { ok: false, error: `${role} "${raw}" is not a column`, columns }
  }
  return { ok: true, index, name: columns[index] }
}
