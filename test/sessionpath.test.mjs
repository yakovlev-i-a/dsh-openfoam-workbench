// A relative path means "here", not "the caseRoot set in a profile months ago".
//
// A session opened a fresh workspace, called openfoam_workspace_init without a
// root, and the skeleton appeared in a DIFFERENT project — caseRoots[0] from the
// profile. Every creating tool had the same default, so the whole task could be
// built in the wrong tree while every result said `ok: true`. These tests pin the
// order: the session directory DSH reports, then the configured roots.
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
  const old = mk('oldroot')
  const here = mk('here')
  resetSessionCwd()
  assert.equal(resolveCase({ caseRoots: [old] }, 'cases/cavity'), join(old, 'cases/cavity'))
  setSessionCwd(here)
  assert.equal(resolveCase({ caseRoots: [old] }, 'cases/cavity'), join(here, 'cases/cavity'))
  // An absolute path is never rewritten, and the answer says where it came from.
  assert.equal(resolveCase({ caseRoots: [old] }, join(old, 'x')), join(old, 'x'))
  const info = resolveCaseInfo({ caseRoots: [old] }, 'cases/cavity')
  assert.equal(info.resolvedFrom.kind, 'sessionCwd')
  assert.deepEqual(info.resolvedFrom.fallbackRoots, [old])
  resetSessionCwd()
})

test('the workspace skeleton defaults to the session directory', () => {
  const old = mk('oldws')
  const here = mk('herews')
  resetSessionCwd()
  const withoutSession = resolveWorkspaceRoot({ caseRoots: [old] }, '')
  assert.equal(withoutSession.root, old)
  const withSession = resolveWorkspaceRoot({ caseRoots: [old] }, '', { defaultRoot: here })
  assert.equal(withSession.ok, true)
  assert.equal(withSession.root, here)
  // A relative root is relative to the session, not to the old configured root.
  assert.equal(resolveWorkspaceRoot({ caseRoots: [old] }, 'sub', { defaultRoot: here }).root, join(here, 'sub'))
  resetSessionCwd()
})

test('the layout guard judges a new case against the session, not an old root', () => {
  const old = mk('oldguard')
  const here = mk('hereguard')
  const args = { dst: 'wrong-place/mycase' }
  // Without the session directory the old root is the frame: the path is inside
  // it, so the guard speaks.
  const legacy = evaluateWorkspaceCall({ toolName: 'openfoam_case_clone', args, cfg: { caseRoots: [old] }, mode: 'deny' })
  assert.equal(legacy.decision, 'deny')
  // With it, the same call is judged inside the session workspace, and the advice
  // names that workspace rather than the old root.
  const scoped = evaluateWorkspaceCall({ toolName: 'openfoam_case_clone', args, cfg: { caseRoots: [old] }, mode: 'deny', cwd: here })
  assert.equal(scoped.decision, 'deny')
  assert.match(scoped.reason, /cases\/wrong-place|create cases\//)
  // A path that lands inside the OLD root is outside the session workspace, so
  // this guard has nothing to say about it — the tool's own checks own that case.
  const elsewhere = evaluateWorkspaceCall({ toolName: 'openfoam_case_clone', args: { dst: join(old, 'other', 'c') }, cfg: { caseRoots: [old] }, mode: 'deny', cwd: here })
  assert.equal(elsewhere.decision, 'allow')
})

test('workspace_init writes into the session directory, not into caseRoots[0]', async () => {
  // The reported failure, end to end: the profile pinned caseRoots to one project,
  // the session was opened in another, and `openfoam_workspace_init` without a root
  // materialised the skeleton in the pinned one. Reaching this test means the mount
  // survived the service, the seam is awaited, and the default follows the session.
  const { apply } = await import('../lib/index.js')
  const oldRoot = mk('oldmount')
  const session = mk('session')
  const tools = {}
  apply({
    systemPrompt: { section() {} },
    skills: { register() {} },
    tools: { register: (t) => { tools[t.name] = t } },
    on: () => {},
    get: (name) => (name === 'workingDirectory' ? { ensure: async () => session } : undefined),
  }, { caseRoots: [oldRoot], enforceToolRouting: 'off', enforceWorkspaceLayout: 'off' })
  const out = await tools.openfoam_workspace_init.execute({ mode: 'solver' }, { agent: { id: 'a1' }, signal: undefined })
  assert.equal(out.ok, true, JSON.stringify(out))
  assert.equal(out.root, session)
  assert.ok(existsSync(join(session, 'WORKSPACE.md')), 'the marker landed in the session directory')
  assert.equal(existsSync(join(oldRoot, 'WORKSPACE.md')), false, 'the pinned caseRoot was left alone')
  resetSessionCwd()
})
