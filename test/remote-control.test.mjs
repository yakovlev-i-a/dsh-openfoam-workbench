// Remote mutations (sync, launch, stop, remote watch) sit behind two gates: the
// host must be in remoteHosts, and remoteControl must be ask (DSH approval,
// fail-closed without the service) or allow. A fake ssh and a fake rsync on PATH
// record what would have run, so no network or host is involved.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../lib/index.js'
import { resetRunDirs, resetSessionCwd, setSessionCwd } from '../lib/runtime.js'

const cwdOf = (dir, extra = {}) => { setSessionCwd(dir); return extra }

function fakes() {
  const dir = mkdtempSync(join(tmpdir(), 'ofw-fake-remote-'))
  const sshCalls = join(dir, 'ssh.calls')
  const rsyncCalls = join(dir, 'rsync.calls')
  writeFileSync(join(dir, 'ssh'), `#!/bin/sh
printf '%s\\n' "$*" >> "${sshCalls}"
last=""
for a in "$@"; do last="$a"; done
case "$last" in
  *setsid*) echo "OFW_PID=4242"; exit 0 ;;
  *"tail -c"*) printf '%s' "\${FAKE_LOG:-}"; exit 0 ;;
  *'kill -TERM'*) echo "OFW_STOPPED=1"; exit 0 ;;
esac
if [ "\${FAKE_ALIVE:-1}" = "1" ]; then echo "OFW_PID_ALIVE=1"; echo "OFW_GROUP_ALIVE=1"; else echo "OFW_PID_ALIVE=0"; echo "OFW_GROUP_ALIVE=0"; fi
`)
  writeFileSync(join(dir, 'rsync'), `#!/bin/sh
printf '%s\\n' "$*" >> "${rsyncCalls}"
if [ "\${FAKE_RSYNC_FAIL:-0}" = "1" ]; then echo "rsync: link failed" >&2; exit 12; fi
exit 0
`)
  chmodSync(join(dir, 'ssh'), 0o755)
  chmodSync(join(dir, 'rsync'), 0o755)
  const oldPath = process.env.PATH
  process.env.PATH = dir + ':' + oldPath
  const cleanup = () => { process.env.PATH = oldPath; rmSync(dir, { recursive: true, force: true }) }
  const calls = (file) => { try { return readFileSync(file, 'utf8').trim().split('\n').filter(Boolean) } catch { return [] } }
  return { sshCalls, rsyncCalls, calls, cleanup }
}

function workspace() {
  const root = mkdtempSync(join(tmpdir(), 'ofw-rmt-ws-'))
  writeFileSync(join(root, 'JOURNAL.md'), '# workspace\n')
  mkdirSync(join(root, 'cases'), { recursive: true })
  return { root, clean: () => rmSync(root, { recursive: true, force: true }) }
}

function caseDir(root) {
  const dir = join(root, 'cases/remote')
  mkdirSync(join(dir, 'system'), { recursive: true })
  mkdirSync(join(dir, '0'), { recursive: true })
  mkdirSync(join(dir, 'constant'), { recursive: true })
  writeFileSync(join(dir, 'system/controlDict'), 'application foamMultiRun;\nendTime 1;\n')
  writeFileSync(join(dir, 'system/regionSolvers'), 'fluid fluid;\nsolid solid;\n')
  writeFileSync(join(dir, 'system/fvSchemes'), 'ddtSchemes { default Euler; }\n')
  return dir
}

function mount(root, extra = {}, approval = undefined) {
  const tools = {}
  resetRunDirs()
  resetSessionCwd()
  apply({
    systemPrompt: { section() {} },
    skills: { register() {} },
    tools: { register(t) { tools[t.name] = t } },
    on: () => {},
    get: (name) => (name === 'approval' ? approval : undefined),
  }, { ...cwdOf(root), enforceWorkspaceLayout: 'off', ...extra })
  return tools
}

test('a host outside remoteHosts is refused before any ssh or rsync call', async () => {
  const ws = workspace()
  const f = fakes()
  try {
    const dir = caseDir(ws.root)
    const tools = mount(ws.root, { remoteHosts: ['amd2'], remoteControl: 'allow' })
    const r = await tools.openfoam_remote_sync.execute({ casePath: dir, host: 'intruder', remoteDir: '/work/case' }, {})
    assert.equal(r.ok, false)
    assert.match(r.error, /not in remoteHosts/)
    assert.deepEqual(f.calls(f.rsyncCalls), [])
    assert.deepEqual(f.calls(f.sshCalls), [])
  } finally { f.cleanup(); ws.clean() }
})

test('remoteControl off refuses, and ask without an approval service fails closed', async () => {
  const ws = workspace()
  const f = fakes()
  try {
    const dir = caseDir(ws.root)
    const off = await mount(ws.root, { remoteHosts: ['amd2'], remoteControl: 'off' }).openfoam_remote_run
      .execute({ casePath: dir, host: 'amd2', remoteDir: '/work/case', command: 'foamRun', bashrc: '/opt/openfoam14/etc/bashrc' }, {})
    assert.equal(off.ok, false)
    assert.match(off.error, /remote control is disabled/)
    const ask = await mount(ws.root, { remoteHosts: ['amd2'] }).openfoam_remote_run
      .execute({ casePath: dir, host: 'amd2', remoteDir: '/work/case', command: 'foamRun', bashrc: '/opt/openfoam14/etc/bashrc' }, { agent: { id: 'a' } })
    assert.equal(ask.ok, false)
    assert.match(ask.error, /approval service is not mounted/)
    assert.deepEqual(f.calls(f.sshCalls), [])
  } finally { f.cleanup(); ws.clean() }
})

test('remoteControl ask goes through the approval seam: allowed-once runs, rejected does not', async () => {
  const ws = workspace()
  const f = fakes()
  try {
    const dir = caseDir(ws.root)
    const reasons = []
    let verdict = 'allowed-once'
    const approval = { request: async (req) => { reasons.push(req.reason); return verdict } }
    const tools = mount(ws.root, { remoteHosts: ['amd2'] }, approval)
    const ok = await tools.openfoam_remote_sync.execute({ casePath: dir, host: 'amd2', remoteDir: '/work/case' }, { agent: { id: 'a' }, callId: 'c1' })
    assert.equal(ok.ok, true)
    assert.match(reasons[0], /rsync to amd2/)
    const before = f.calls(f.rsyncCalls).length
    verdict = 'rejected'
    const no = await tools.openfoam_remote_sync.execute({ casePath: dir, host: 'amd2', remoteDir: '/work/case' }, { agent: { id: 'a' } })
    assert.equal(no.ok, false)
    assert.match(no.error, /approval rejected/)
    assert.equal(f.calls(f.rsyncCalls).length, before, 'a rejected approval sends no rsync')
  } finally { f.cleanup(); ws.clean() }
})

test('sync up sends the case with the artefacts excluded; sync down fetches the named paths', async () => {
  const ws = workspace()
  const f = fakes()
  try {
    const dir = caseDir(ws.root)
    const tools = mount(ws.root, { remoteHosts: ['amd2'], remoteControl: 'allow' })
    const up = await tools.openfoam_remote_sync.execute({ casePath: dir, host: 'amd2', remoteDir: '/work/case' }, {})
    assert.equal(up.ok, true, up.error)
    const upCall = f.calls(f.rsyncCalls)[0]
    assert.match(upCall, /--exclude=\.openfoam-runs/)
    assert.match(upCall, /--exclude=processor\*/)
    assert.match(upCall, new RegExp(dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '/'))
    assert.match(upCall, /amd2:\/work\/case\//)
    const down = await tools.openfoam_remote_sync.execute({ casePath: dir, host: 'amd2', remoteDir: '/work/case', direction: 'down', paths: ['postProcessing', 'log.foamMultiRun'] }, {})
    assert.equal(down.ok, true, down.error)
    const downCalls = f.calls(f.rsyncCalls).slice(1)
    assert.ok(downCalls.some((c) => c.includes('amd2:/work/case/postProcessing')))
    assert.ok(downCalls.some((c) => c.includes('amd2:/work/case/log.foamMultiRun')))
    const bad = await tools.openfoam_remote_sync.execute({ casePath: dir, host: 'amd2', remoteDir: '/work/case', direction: 'down', paths: ['../etc'] }, {})
    assert.equal(bad.ok, false)
    assert.match(bad.error, /must be relative/)
  } finally { f.cleanup(); ws.clean() }
})

test('remote_run launches detached with the remote bashrc and registers the run', async () => {
  const ws = workspace()
  const f = fakes()
  try {
    const dir = caseDir(ws.root)
    const tools = mount(ws.root, { remoteHosts: ['amd2'], remoteControl: 'allow' })
    const r = await tools.openfoam_remote_run.execute({
      casePath: dir, host: 'amd2', remoteDir: '/work/case',
      command: 'mpirun -np 4 foamMultiRun -parallel',
      bashrc: '/opt/openfoam14/etc/bashrc', libPaths: ['/work/lib'], decompose: true,
    }, {})
    assert.equal(r.ok, true, r.error)
    assert.equal(r.pid, 4242)
    assert.equal(r.pgid, 4242)
    assert.match(r.remoteLog, /^\/work\/case\/log\.mpirun\./)
    const call = f.calls(f.sshCalls)[0]
    assert.match(call, /setsid bash -lc/)
    assert.match(call, /decomposePar -allRegions/)
    assert.match(call, /LD_LIBRARY_PATH=.*\/work\/lib/)
    const rec = JSON.parse(readFileSync(join(dir, '.openfoam-runs', r.runId + '.json'), 'utf8'))
    assert.equal(rec.host, 'amd2')
    assert.equal(rec.pid, 4242)
    assert.equal(rec.remoteCasePath, '/work/case')
    assert.equal(rec.transport, 'ssh')
    const listed = await tools.openfoam_run_list.execute({}, {})
    assert.equal(listed.runs[0].runId, r.runId)
    assert.equal(listed.runs[0].remote, true)
    assert.equal(listed.runs[0].status, 'unverified')
  } finally { f.cleanup(); ws.clean() }
})

test('remote_run refuses a command outside the whitelist or with shell metacharacters', async () => {
  const ws = workspace()
  const f = fakes()
  try {
    const dir = caseDir(ws.root)
    const tools = mount(ws.root, { remoteHosts: ['amd2'], remoteControl: 'allow' })
    const bad = await tools.openfoam_remote_run.execute({ casePath: dir, host: 'amd2', remoteDir: '/work/case', command: 'rm -rf /', bashrc: '/opt/openfoam14/etc/bashrc' }, {})
    assert.equal(bad.ok, false)
    assert.match(bad.error, /command refused/)
    const meta = await tools.openfoam_remote_run.execute({ casePath: dir, host: 'amd2', remoteDir: '/work/case', command: 'foamRun; rm -rf /', bashrc: '/opt/openfoam14/etc/bashrc' }, {})
    assert.equal(meta.ok, false)
    assert.deepEqual(f.calls(f.sshCalls), [])
  } finally { f.cleanup(); ws.clean() }
})

test('remote_stop kills the group over ssh and marks the record stopped', async () => {
  const ws = workspace()
  const f = fakes()
  try {
    const dir = caseDir(ws.root)
    const tools = mount(ws.root, { remoteHosts: ['amd2'], remoteControl: 'allow' })
    const launched = await tools.openfoam_remote_run.execute({
      casePath: dir, host: 'amd2', remoteDir: '/work/case',
      command: 'foamRun', bashrc: '/opt/openfoam14/etc/bashrc',
    }, {})
    assert.equal(launched.ok, true, launched.error)
    const stopped = await tools.openfoam_remote_stop.execute({ run_id: launched.runId, casePath: dir }, {})
    assert.equal(stopped.ok, true, stopped.error)
    assert.equal(stopped.status, 'stopped')
    const killCall = f.calls(f.sshCalls).find((c) => c.includes('kill -TERM'))
    assert.ok(killCall, 'a kill -TERM to the process group was sent')
    assert.match(killCall, /kill -TERM -- -4242/)
    const rec = JSON.parse(readFileSync(join(dir, '.openfoam-runs', launched.runId + '.json'), 'utf8'))
    assert.equal(rec.status, 'stopped')
    assert.equal(rec.statusSource, 'ssh-stop')
  } finally { f.cleanup(); ws.clean() }
})

test('run_watch on a remote run polls the host and returns the verdict with the cached log', async () => {
  const ws = workspace()
  const f = fakes()
  try {
    const dir = caseDir(ws.root)
    const tools = mount(ws.root, { remoteHosts: ['amd2'], remoteControl: 'allow' })
    const launched = await tools.openfoam_remote_run.execute({
      casePath: dir, host: 'amd2', remoteDir: '/work/case',
      command: 'foamRun', bashrc: '/opt/openfoam14/etc/bashrc',
    }, {})
    assert.equal(launched.ok, true, launched.error)
    process.env.FAKE_ALIVE = '0'
    process.env.FAKE_LOG = 'Time = 1s\nEnd\nFinalising parallel run\n'
    const watched = await tools.openfoam_run_watch.execute({ run_id: launched.runId, timeout_s: 5, poll_s: 1 }, {})
    assert.equal(watched.ok, true, watched.error)
    assert.equal(watched.remote, true)
    assert.equal(watched.status, 'success')
    assert.equal(watched.decision, 'PROCEED')
    assert.ok(watched.logFile && existsSync(watched.logFile), 'the fetched log is kept beside the record')
    delete process.env.FAKE_ALIVE
    delete process.env.FAKE_LOG
  } finally { f.cleanup(); ws.clean() }
})

test('run_list probe refreshes remote statuses over SSH', async () => {
  const ws = workspace()
  const f = fakes()
  try {
    const dir = caseDir(ws.root)
    const tools = mount(ws.root, { remoteHosts: ['amd2'], remoteControl: 'allow' })
    const launched = await tools.openfoam_remote_run.execute({
      casePath: dir, host: 'amd2', remoteDir: '/work/case',
      command: 'foamRun', bashrc: '/opt/openfoam14/etc/bashrc',
    }, {})
    assert.equal(launched.ok, true, launched.error)
    process.env.FAKE_ALIVE = '1'
    process.env.FAKE_LOG = 'Time = 0.5s\n'
    const listed = await tools.openfoam_run_list.execute({ probe: true }, {})
    const row = listed.runs.find((r) => r.runId === launched.runId)
    assert.ok(row.remoteProbe, 'the probe result is attached')
    assert.equal(row.remoteProbe.status, 'running')
    assert.equal(row.remoteProbe.alive, true)
    delete process.env.FAKE_ALIVE
    delete process.env.FAKE_LOG
  } finally { f.cleanup(); ws.clean() }
})
