// A relative path means "here" — the session directory DSH reports.
//
// A session opened a fresh workspace, called openfoam_workspace_init without a
// root, and the skeleton appeared in a DIFFERENT project. The plugin now keeps
// one base for relative paths: the working directory DSH reports for the
// session, else the process cwd. These tests pin that order.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resetSessionCwd, resolveCase, resolveCaseInfo, setSessionCwd } from '../lib/runtime.js'
import { evaluateWorkspaceCall, resolveWorkspaceRoot } from '../lib/workspacelib.js'

const mk = (name) => {
  const dir = mkdtempSync(join(tmpdir(), 'ofw-' + name + '-'))
  mkdirSync(join(dir, 'cases'), { recursive: true })
  return dir
}

test('a relative case path resolves against the session directory', () => {
  const here = mk('here')
  resetSessionCwd()
  assert.equal(resolveCase({}, 'cases/cavity'), join(process.cwd(), 'cases/cavity'), 'no session directory: process cwd')
  setSessionCwd(here)
  assert.equal(resolveCase({}, 'cases/cavity'), join(here, 'cases/cavity'))
  // An absolute path is never rewritten, and the answer says where it came from.
  assert.equal(resolveCase({}, join(here, 'x')), join(here, 'x'))
  const info = resolveCaseInfo({}, 'cases/cavity')
  assert.equal(info.resolvedFrom.kind, 'sessionCwd')
  assert.equal(info.resolvedFrom.root, here)
  resetSessionCwd()
})

test('the workspace skeleton defaults to the session directory', () => {
  const here = mk('herews')
  resetSessionCwd()
  const withoutSession = resolveWorkspaceRoot({}, '', { defaultRoot: null })
  assert.equal(withoutSession.ok, true)
  assert.equal(withoutSession.root, process.cwd(), 'no session directory: process cwd')
  const withSession = resolveWorkspaceRoot({}, '', { defaultRoot: here })
  assert.equal(withSession.ok, true)
  assert.equal(withSession.root, here)
  // A relative root is relative to the session.
  assert.equal(resolveWorkspaceRoot({}, 'sub', { defaultRoot: here }).root, join(here, 'sub'))
  // An absolute root outside the session workspace is refused.
  const outside = resolveWorkspaceRoot({}, '/etc', { defaultRoot: here })
  assert.equal(outside.ok, false)
  assert.match(outside.error, /outside the session workspace/)
  resetSessionCwd()
})

test('the layout guard judges a new case against the session', () => {
  const here = mk('hereguard')
  const args = { dst: 'wrong-place/mycase' }
  const scoped = evaluateWorkspaceCall({ toolName: 'openfoam_case_clone', args, cfg: {}, mode: 'deny', cwd: here })
  assert.equal(scoped.decision, 'deny')
  assert.match(scoped.reason, /cases\/wrong-place|create cases\//)
  // A path that lands inside another tree is outside the session workspace, so
  // this guard has nothing to say about it — the tool's own checks own that case.
  const other = mk('elsewhere')
  const elsewhere = evaluateWorkspaceCall({ toolName: 'openfoam_case_clone', args: { dst: join(other, 'other', 'c') }, cfg: {}, mode: 'deny', cwd: here })
  assert.equal(elsewhere.decision, 'allow')
})

test('workspace_init writes into the session directory', async () => {
  // The reported failure, end to end: a fresh session was opened while the
  // profile pinned a workspace elsewhere, and `openfoam_workspace_init` without
  // a root materialised the skeleton in the pinned one. Reaching this test means
  // the mount survived the service, the seam is awaited, and the default follows
  // the session.
  const { apply } = await import('../lib/index.js')
  const session = mk('session')
  const tools = {}
  apply({
    systemPrompt: { section() {} },
    skills: { register() {} },
    tools: { register: (t) => { tools[t.name] = t } },
    on: () => {},
    get: (name) => (name === 'workingDirectory' ? { ensure: async () => session } : undefined),
  }, { enforceToolRouting: 'off', enforceWorkspaceLayout: 'off' })
  const out = await tools.openfoam_workspace_init.execute({ mode: 'solver' }, { agent: { id: 'a1' }, signal: undefined })
  assert.equal(out.ok, true, JSON.stringify(out))
  assert.equal(out.root, session)
  assert.ok(existsSync(join(session, 'JOURNAL.md')), 'the marker landed in the session directory')
  resetSessionCwd()
})
