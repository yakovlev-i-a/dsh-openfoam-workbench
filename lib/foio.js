// Read what the function objects already wrote.
//
// `postProcessing/<region?>/<function>/<startTime>/<file>.dat` is the only place
// a solved quantity usually exists in usable form: the solver wrote it, no
// utility has to reconstruct the case physics (which fails on a reacting or
// multi-region case with its own libraries). A restart splits the history over
// several `<startTime>` directories, so merging by time is the actual work.
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, join, relative } from 'node:path'

const MAX_DAT_BYTES = 64 * 1024 * 1024
const MAX_DEPTH = 6

function isDir(p) {
  try { return statSync(p).isDirectory() } catch { return false }
}

function walk(root, depth, out) {
  if (depth > MAX_DEPTH) return
  let entries
  try { entries = readdirSync(root, { withFileTypes: true }) } catch { return }
  for (const e of entries) {
    const p = join(root, e.name)
    if (e.isDirectory()) walk(p, depth + 1, out)
    else if (/\.(dat|csv)$/i.test(e.name)) out.push(p)
  }
}

/** Region names of a case, used to tell `postProcessing/<region>/<fo>` from `<fo>`. */
function regionNames(caseDir) {
  const names = new Set()
  for (const base of ['constant', '0']) {
    try {
      for (const e of readdirSync(join(caseDir, base), { withFileTypes: true })) {
        if (e.isDirectory() && isDir(join(caseDir, base, e.name, 'polyMesh'))) names.add(e.name)
      }
    } catch {}
  }
  try {
    for (const e of readdirSync(join(caseDir, '0'), { withFileTypes: true })) {
      if (e.isDirectory()) names.add(e.name)
    }
  } catch {}
  return names
}

/** `{region, function, startTime}` for one file under postProcessing/. */
export function describePath(root, file, regions) {
  const parts = relative(root, file).split(/[\\/]/)
  const name = parts.pop()
  if (!parts.length) return null
  const numeric = (s) => /^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(s)
  let startIndex = -1
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    if (numeric(parts[i]) || /^\d+(\.\d+)?s$/.test(parts[i])) { startIndex = i; break }
  }
  const varparts = startIndex >= 0 ? parts.slice(0, startIndex) : parts.slice()
  const startTime = startIndex >= 0 ? Number(String(parts[startIndex]).replace(/s$/, '')) : null
  const region = varparts.length > 1 && regions.has(varparts[0]) ? varparts[0] : ''
  const fn = region ? varparts.slice(1).join('/') : varparts.join('/')
  const nested = startIndex >= 0 ? parts.slice(startIndex + 1) : []
  return {
    region,
    function: fn || name,
    startTime,
    subPath: nested.length ? nested.join('/') : '',
    file,
    name,
  }
}

/** Parse one `.dat`: the last `#` line names the columns, rows are whitespace-separated. */
export function parseDat(text) {
  const lines = String(text).split(/\r?\n/)
  let columns = null
  const rows = []
  for (const line of lines) {
    const t = line.trim()
    if (!t) continue
    if (t.startsWith('#')) {
      const body = t.replace(/^#+\s*/, '')
      if (/^time\b/i.test(body) && !columns) {
        columns = body.split(/\s+/).filter(Boolean)
        columns[0] = 'Time'
      }
      continue
    }
    const cells = t.split(/\s+/)
    const time = Number(cells[0])
    if (!Number.isFinite(time)) continue
    rows.push({ time, cells: cells.slice(1) })
  }
  if (!columns) columns = ['Time']
  // A `.dat` whose header names N columns but whose rows carry N-1 values is
  // still readable: the extra trailing column is usually a warning marker.
  const width = Math.max(columns.length, ...rows.map((r) => r.cells.length + 1))
  while (columns.length < width) columns.push('column' + columns.length)
  return { columns, rows: rows.map((r) => ({ time: r.time, values: r.cells.map((c) => Number(c)) })) }
}

/**
 * Merge every file of one object (or all objects) into one time series.
 * Restarts write the same times again; the later `<startTime>` wins.
 */
export function seriesOf(entries, { from = null, to = null, field = null, maxPoints = 0 } = {}) {
  const rows = []
  for (const e of entries) {
    for (const r of e.parsed.rows) {
      if (from != null && r.time < from) continue
      if (to != null && r.time > to) continue
      rows.push({ ...r, startTime: e.startTime ?? -Infinity, file: e.name })
    }
  }
  rows.sort((a, b) => (a.time - b.time) || (a.startTime - b.startTime))
  const merged = []
  for (const r of rows) {
    const last = merged[merged.length - 1]
    if (last && last.time === r.time) merged[merged.length - 1] = r
    else merged.push(r)
  }
  const columns = entries.length ? entries[0].parsed.columns : ['Time']
  const index = field ? columns.indexOf(field) : -1
  if (field && index < 0) return { error: `no column "${field}" in ${entries[0] ? entries[0].name : 'the object'}`, columns, available: columns.slice(1) }
  let points = merged
  if (maxPoints > 0 && points.length > maxPoints) {
    const stride = Math.ceil(points.length / maxPoints)
    points = points.filter((_, i) => i % stride === 0 || i === merged.length - 1)
  }
  return {
    columns,
    series: points.map((r) => (field
      ? { time: r.time, value: r.values[index - 1] ?? null }
      : { time: r.time, values: columns.slice(1).map((c, i) => r.values[i] ?? null) })),
    points: points.length,
    times: merged.length,
    first: merged.length ? merged[0].time : null,
    last: merged.length ? merged[merged.length - 1].time : null,
  }
}

/** Every object under `postProcessing/`, merged, keyed by `region/function`. */
export function listObjects(caseDir, { from = null, to = null, maxPoints = 0 } = {}) {
  const root = join(caseDir, 'postProcessing')
  const files = []
  walk(root, 0, files)
  const regions = regionNames(caseDir)
  const groups = new Map()
  for (const file of files) {
    const d = describePath(root, file, regions)
    if (!d) continue
    let size = 0
    try { size = statSync(file).size } catch { continue }
    if (size > MAX_DAT_BYTES) continue
    let parsed
    try { parsed = parseDat(readFileSync(file, 'utf8')) } catch { continue }
    if (!parsed.rows.length) continue
    const key = `${d.region || 'default'}/${d.function}${d.subPath ? '/' + d.subPath : ''}`
    const list = groups.get(key) || []
    list.push({ ...d, parsed })
    groups.set(key, list)
  }
  const objects = []
  for (const [key, entries] of [...groups.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const s = seriesOf(entries, { from, to, maxPoints })
    if (s.error) continue
    const [region, ...rest] = key.split('/')
    objects.push({
      region: region === 'default' ? '' : region,
      function: rest.join('/'),
      file: basename(entries[0].file),
      columns: s.columns,
      points: s.points,
      times: s.times,
      first: s.first,
      last: s.last,
      files: entries.length,
      source: `${entries.length} file(s)`,
    })
  }
  return objects
}

/** Full series for one object name (and region, when the case has several). */
export function readObject(caseDir, { function: fn, region = '', from = null, to = null, field = null, maxPoints = 2000 } = {}) {
  const root = join(caseDir, 'postProcessing')
  const files = []
  walk(root, 0, files)
  const regions = regionNames(caseDir)
  const entries = []
  for (const file of files) {
    const d = describePath(root, file, regions)
    if (!d) continue
    if (fn && d.function !== fn) continue
    if (region && d.region !== region) continue
    if (!fn && region && d.region !== region) continue
    let size = 0
    try { size = statSync(file).size } catch { continue }
    if (size > MAX_DAT_BYTES) continue
    try { entries.push({ ...d, parsed: parseDat(readFileSync(file, 'utf8')) }) } catch {}
  }
  if (!entries.length) {
    const objects = listObjects(caseDir)
    // A path whose first segment is not a region ("fluid/inletFlux") leaves the
    // function looking like it does not exist. Say which catalogue entry matches
    // instead of only "not found".
    const wanted = String(fn || '')
    const matches = objects
      .filter((o) => o.function === wanted || String(o.function).endsWith('/' + wanted) || String(o.function) === (region ? region + '/' + wanted : null))
      .map((o) => ({ region: o.region, function: o.function }))
    const hint = matches.length
      ? `postProcessing/ has it as ${matches.map((m) => `function "${m.function}"${m.region ? ` in region "${m.region}"` : ' with no region'}`).join(', or ')}`
      : objects.length
        ? 'available lists what postProcessing/ holds: the first path segment is a region only when the case keeps regions there, otherwise it is part of the function name'
        : 'postProcessing/ is empty: a function object has to run first'
    return {
      ok: false,
      error: fn ? `no function object "${fn}"${region ? ' in region ' + region : ''} under postProcessing/` : 'postProcessing/ holds no readable object',
      hint,
      available: objects.map((o) => ({ region: o.region, function: o.function, columns: o.columns, points: o.points })),
    }
  }
  const merged = seriesOf(entries, { from, to, field, maxPoints })
  if (merged.error) return { ok: false, ...merged }
  return {
    ok: true,
    region: entries[0].region,
    function: entries[0].function,
    file: entries[0].name,
    columns: merged.columns,
    series: merged.series,
    points: merged.points,
    times: merged.times,
    first: merged.first,
    last: merged.last,
    files: entries.map((e) => ({ file: relative(caseDir, e.file), startTime: e.startTime })),
    field: field || null,
  }
}
