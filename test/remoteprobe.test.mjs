// SSH probe tests use a fake `ssh` on PATH, so no network or host is needed;
// the fake answers the fixed liveness and tail commands of lib/remote.js.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../lib/index.js'
import { resetRunDirs, resetSessionCwd, setSessionCwd } from '../lib/runtime.js'

// The session workspace comes from DSH's workingDirectory service; in tests the
// runtime setter stands in for it.
const cwdOf = (dir, extra = {}) => { setSessionCwd(dir); return extra }

function mount(session, legacy, extra = {}) {
  const tools = {}
  apply({
    systemPrompt: { section() {} },
    skills: { register() {} },
    tools: { register(t) { tools[t.name] = t } },
    on: () => {},
    get: (name) => (name === 'workingDirectory' ? { ensure: async () => session } : undefined),
  }, { ...cwdOf(legacy), enforceWorkspaceLayout: 'off', ...extra })
  return { tools, exec: { agent: { id: 'a' }, signal: undefined } }
}

function caseFixture(root) {
  const dir = join(root, 'cases/remote')
  mkdirSync(join(dir, 'system'), { recursive: true })
  writeFileSync(join(dir, 'system/controlDict'), 'application foamMultiRun;\nendTime 1;\n')
  return dir
}

function fakeSsh() {
  const dir = mkdtempSync(join(tmpdir(), 'ofw-fake-ssh-'))
  const calls = join(dir, 'calls')
  const exe = join(dir, 'ssh')
  writeFileSync(exe, `#!/bin/sh
last=""
for a in "$@"; do last="$a"; done
if [ -n "\${FAKE_SSH_CALLS:-}" ]; then printf '%s\\n' "$last" >> "$FAKE_SSH_CALLS"; fi
if [ "\${FAKE_SSH_FAIL:-0}" = "1" ]; then echo "ssh: connect to host failed" >&2; exit 255; fi
case "$last" in
  *tail\\ -c*)
    if [ "\${FAKE_LOG_FAIL:-0}" = "1" ]; then echo "tail: cannot open remote log" >&2; exit 1; fi
    printf '%s' "\${FAKE_LOG:-}"
    exit 0
    ;;
esac
if [ "\${FAKE_ALIVE:-1}" = "1" ]; then echo "OFW_PID_ALIVE=1"; echo "OFW_GROUP_ALIVE=1"; else echo "OFW_PID_ALIVE=0"; echo "OFW_GROUP_ALIVE=0"; fi
`)
  chmodSync(exe, 0o755)
  const oldPath = process.env.PATH
  process.env.PATH = dir + ':' + oldPath
  process.env.FAKE_SSH_CALLS = calls
  const restore = () => {
    process.env.PATH = oldPath
    delete process.env.FAKE_SSH_CALLS
    delete process.env.FAKE_LOG
    delete process.env.FAKE_ALIVE
    delete process.env.FAKE_SSH_FAIL
    delete process.env.FAKE_LOG_FAIL
    rmSync(dir, { recursive: true, force: true })
  }
  return { dir, calls, restore }
}

test('openfoam_remote_probe verifies liveness and log, then records success after End', async () => {
  const session = mkdtempSync(join(tmpdir(), 'ofw-probe-session-'))
  const legacy = mkdtempSync(join(tmpdir(), 'ofw-probe-legacy-'))
  const ssh = fakeSsh()
  try {
    const caseDir = caseFixture(session)
    const { tools, exec } = mount(session, legacy, { remoteHosts: ['amd2'] })
    const attached = await tools.openfoam_run_attach.execute({
      casePath: caseDir, site: 'amd2', pid: 4242, pgid: 4242,
      log: '/remote/case/log.run', command: 'mpirun -np 8 foamMultiRun -parallel',
      remoteCasePath: '/remote/case',
    }, exec)
    assert.equal(attached.ok, true, attached.error)
    process.env.FAKE_ALIVE = '1'
    process.env.FAKE_LOG = 'Time = 0.1\nTime = 0.2\n'
    let probe = await tools.openfoam_remote_probe.execute({ run_id: attached.runId }, exec)
    assert.equal(probe.ok, true, probe.error)
    assert.equal(probe.status, 'running')
    assert.equal(probe.verified, true)
    assert.equal(probe.statusSource, 'ssh-probe')
    assert.equal(probe.alive, true)
    assert.equal(probe.pidAlive, true)
    assert.equal(probe.lastTime, 0.2)
    assert.equal(probe.logState, 'running')
    assert.match(probe.logTail, /Time = 0\.2/)
    const registry = join(caseDir, '.openfoam-runs', attached.runId + '.json')
    let rec = JSON.parse(readFileSync(registry, 'utf8'))
    assert.equal(rec.verified, true)
    assert.equal(rec.statusSource, 'ssh-probe')
    assert.equal(rec.status, 'running')
    assert.equal(rec.lastTime, 0.2)
    assert.ok(rec.lastProbeAt)

    const status = await tools.openfoam_solver_status.execute({ run_id: attached.runId }, exec)
    assert.equal(status.ok, true)
    assert.equal(status.status, 'running')
    assert.equal(status.verified, true)
    assert.equal(status.running, true)
    assert.equal(status.lastTime, 0.2)
    assert.equal(status.logState, 'running')

    process.env.FAKE_ALIVE = '0'
    process.env.FAKE_LOG = 'Time = 0.3\nEnd\n'
    probe = await tools.openfoam_remote_probe.execute({ run_id: attached.runId }, exec)
    assert.equal(probe.ok, true, probe.error)
    assert.equal(probe.status, 'success')
    assert.equal(probe.logState, 'finished')
    assert.equal(probe.lastTime, 0.3)
    rec = JSON.parse(readFileSync(registry, 'utf8'))
    assert.equal(rec.status, 'success')
    assert.equal(rec.verified, true)
    assert.equal(rec.logState, 'finished')
    const after = await tools.openfoam_solver_status.execute({ run_id: attached.runId }, exec)
    assert.equal(after.status, 'success')
    assert.equal(after.verified, true)
    assert.equal(after.endTimeReached, false)
    assert.equal(after.running, false)
  } finally {
    ssh.restore()
    resetRunDirs()
    resetSessionCwd()
    rmSync(session, { recursive: true, force: true })
    rmSync(legacy, { recursive: true, force: true })
  }
})

test('openfoam_remote_probe refuses a host not in remoteHosts before calling ssh', async () => {
  const session = mkdtempSync(join(tmpdir(), 'ofw-probe-deny-'))
  const legacy = mkdtempSync(join(tmpdir(), 'ofw-probe-deny-legacy-'))
  const ssh = fakeSsh()
  try {
    const caseDir = caseFixture(session)
    const { tools, exec } = mount(session, legacy, { remoteHosts: ['amd2'] })
    const attached = await tools.openfoam_run_attach.execute({
      casePath: caseDir, site: 't6', host: 't6', pid: 10, log: '/remote/log',
    }, exec)
    assert.equal(attached.ok, true, attached.error)
    const probe = await tools.openfoam_remote_probe.execute({ run_id: attached.runId }, exec)
    assert.equal(probe.ok, false)
    assert.match(probe.error, /not in remoteHosts/)
    assert.deepEqual(probe.allowed, ['amd2'])
    assert.equal(probe.remoteHostsEmpty, false)
    assert.match(probe.hint, /allowed now: amd2/)
    assert.equal(existsSync(ssh.calls), false, 'ssh must not be called for a denied host')
  } finally {
    ssh.restore()
    resetRunDirs()
    resetSessionCwd()
    rmSync(session, { recursive: true, force: true })
    rmSync(legacy, { recursive: true, force: true })
  }
})

test('openfoam_remote_probe says remoteHosts is empty when the list is not configured', async () => {
  const session = mkdtempSync(join(tmpdir(), 'ofw-probe-empty-'))
  const legacy = mkdtempSync(join(tmpdir(), 'ofw-probe-empty-legacy-'))
  const ssh = fakeSsh()
  try {
    const caseDir = caseFixture(session)
    const { tools, exec } = mount(session, legacy)
    const attached = await tools.openfoam_run_attach.execute({
      casePath: caseDir, site: 't6', host: 't6', pid: 10, log: '/remote/log',
    }, exec)
    assert.equal(attached.ok, true, attached.error)
    const probe = await tools.openfoam_remote_probe.execute({ run_id: attached.runId }, exec)
    assert.equal(probe.ok, false)
    assert.equal(probe.remoteHostsEmpty, true)
    assert.deepEqual(probe.allowed, [])
    assert.match(probe.error, /not in remoteHosts/)
    assert.match(probe.hint, /remoteHosts is empty/)
    assert.match(probe.hint, /Settings -> Plugins -> OpenFOAM Workbench/)
    assert.equal(existsSync(ssh.calls), false, 'ssh must not be called for a denied host')
    const status = await tools.openfoam_solver_status.execute({ run_id: attached.runId }, exec)
    assert.equal(status.status, 'unverified')
  } finally {
    ssh.restore()
    resetRunDirs()
    resetSessionCwd()
    rmSync(session, { recursive: true, force: true })
    rmSync(legacy, { recursive: true, force: true })
  }
})

test('openfoam_remote_probe reports an SSH failure and leaves the record unverified', async () => {
  const session = mkdtempSync(join(tmpdir(), 'ofw-probe-fail-'))
  const legacy = mkdtempSync(join(tmpdir(), 'ofw-probe-fail-legacy-'))
  const ssh = fakeSsh()
  try {
    const caseDir = caseFixture(session)
    const { tools, exec } = mount(session, legacy, { remoteHosts: ['amd2'] })
    const attached = await tools.openfoam_run_attach.execute({
      casePath: caseDir, site: 'amd2', pid: 99, log: '/remote/log',
    }, exec)
    assert.equal(attached.ok, true, attached.error)
    process.env.FAKE_SSH_FAIL = '1'
    const probe = await tools.openfoam_remote_probe.execute({ run_id: attached.runId }, exec)
    assert.equal(probe.ok, false)
    assert.match(probe.error, /SSH probe failed/)
    assert.equal(probe.stage, 'liveness')
    const status = await tools.openfoam_solver_status.execute({ run_id: attached.runId }, exec)
    assert.equal(status.status, 'unverified')
    assert.equal(status.verified, false)
  } finally {
    ssh.restore()
    resetRunDirs()
    resetSessionCwd()
    rmSync(session, { recursive: true, force: true })
    rmSync(legacy, { recursive: true, force: true })
  }
})
