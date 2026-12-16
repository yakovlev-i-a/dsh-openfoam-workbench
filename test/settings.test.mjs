// Settings schema: DSH renders the plugin form only for a native schemastery
// schema, so this test checks the real host library and that every runtime
// default has a field.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { DEFAULTS, setSessionCwd} from '../lib/runtime.js'
import { geometryScalePrompt } from '../lib/needs-input.js'

// The session workspace comes from DSH's workingDirectory service; in tests the
// runtime setter stands in for it.
const cwdOf = (dir, extra = {}) => { setSessionCwd(dir); return extra }

function dshBin() {
  try {
    const which = execSync('command -v dsh', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
    return which ? realpathSync(which) : ''
  } catch {
    return ''
  }
}

test('the geometry-scale payload is language-neutral', () => {
  const p = geometryScalePrompt({ extent: 5, askAbove: 0.1 })
  assert.equal(p.kind, 'geometry-scale')
  assert.deepEqual(p.data, { extent_m: 5, askAbove_m: 0.1 })
  assert.deepEqual(p.options.map((o) => o.id), ['metres-ok', 'millimetres', 'other'])
  assert.match(p.ask, /5\.000 m across/)
  // no user-facing prose in a specific language: the agent phrases the question
  assert.equal(p.question, undefined)
  assert.ok(p.options.every((o) => typeof o.label === 'string' && o.label.length > 0))
})

test('Config is a native schemastery schema with a field for every default', async () => {
  const bin = dshBin()
  if (!bin) return // no host installation to borrow the library from
  process.argv[1] = bin
  const mod = await import('../lib/settings-schema.js?host=' + Date.now())
  const schema = mod.Config
  assert.ok(schema, 'Config must be exported when the host library is reachable')
  assert.equal(schema[Symbol.for('schemastery')], true, 'DSH requires the native marker')
  const fields = Object.keys(schema.dict || {})
  for (const key of Object.keys(DEFAULTS)) {
    assert.ok(fields.includes(key), `Config is missing the "${key}" field`)
  }
})

test('without the host library the plugin still loads (graceful degradation)', async () => {
  const { buildConfigSchema } = await import('../lib/settings-schema.js')
  const savedArgv = process.argv[1]
  const savedCwd = process.cwd()
  try {
    process.argv[1] = '/nonexistent/bin.js'
    process.chdir(process.env.TMPDIR || '/tmp')
    const schema = buildConfigSchema()
    // either the library was found locally (schema) or it was not (undefined);
    // both are valid, but it must never throw
    // schemastery object() returns a callable schema (typeof 'function')
    assert.ok(schema === undefined || typeof schema === 'function' || typeof schema === 'object')
  } finally {
    process.argv[1] = savedArgv
    process.chdir(savedCwd)
  }
})


// DSH renders a Settings form only for the volatile fields of a plugin Config,
// and the plugin must read through the reference so a form save applies live.
const VOLATILE_WRITE = Symbol.for('cosmokit.volatile.write')
function volatileRef(initial) {
  let current = initial
  return { get: () => current, [VOLATILE_WRITE]: (next) => { current = next } }
}

test('Config marks the live fields volatile so DSH shows them in Settings', async () => {
  const bin = dshBin()
  if (!bin) return
  process.argv[1] = bin
  const mod = await import('../lib/settings-schema.js?volatile=' + Date.now())
  const fields = mod.Config.dict
  for (const key of ['remoteHosts', 'allowedReadRoots', 'language', 'writeMode', 'enforceToolRouting', 'capacityGate']) {
    assert.equal(fields[key].meta.volatile, true, `${key} must be volatile to appear in the Settings form`)
  }
  // Mount-only keys stay ordinary: a live edit of them could not take effect.
  assert.notEqual(fields.adoptRuns.meta.volatile, true)
  assert.notEqual(fields.corePath.meta.volatile, true)
})

test('a volatile config reference is read live, without a remount', async () => {
  const { apply } = await import('../lib/index.js')
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const language = volatileRef('ru')
  const remoteHosts = volatileRef([])
  const root = mkdtempSync(join(tmpdir(), 'ofw-live-cfg-'))
  const caseDir = join(root, 'cases', 'live')
  mkdirSync(join(caseDir, 'system'), { recursive: true })
  writeFileSync(join(caseDir, 'system', 'controlDict'), 'application foamRun;\nendTime 10;\n')
  let section = null
  const tools = {}
  try {
    apply({
      systemPrompt: { section: (s) => { section = s } },
      skills: { register() {} },
      tools: { register: (t) => { tools[t.name] = t } },
      on: () => {},
    }, { ...cwdOf(root), enforceWorkspaceLayout: 'off', language, remoteHosts })
    const text = () => section.text()
    assert.match(text(), /Russian/, 'initial volatile value is honoured')
    language[VOLATILE_WRITE]('en')
    assert.match(text(), /English/, 'a committed change is seen on the next read')

    // remoteHosts is read on every attach: the refusal follows a live change.
    const attach = tools.openfoam_run_attach
    const exec = { agent: { id: 'a' }, signal: undefined }
    const first = await attach.execute({ casePath: caseDir, site: 't6', pid: 9999999, log: '/tmp/live.log' }, exec)
    assert.equal(first.ok, true, first.error)
    assert.equal(first.probeAllowed, false, 'empty list refuses the probe')
    assert.match(first.warning || '', /remoteHosts/)
    remoteHosts[VOLATILE_WRITE](['t6'])
    const second = await attach.execute({ casePath: caseDir, site: 't6', pid: 9999999, log: '/tmp/live.log' }, exec)
    assert.equal(second.probeAllowed, true, 'the added host is seen without a restart')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
