// Where the session actually is.
//
// Every path in this plugin resolves against the session workspace: DSH's
// `workingDirectory.ensure(agent)` returns the directory the session is working
// in, which is also the directory the file sandbox allows. A host that reports no
// directory falls back to the process cwd.
//
// The getter is deliberately forgiving: without the service (tests, a bare
// context) it returns null and every caller falls back to the process cwd.

/**
 * Build the async `getCwd(exec)` a tool or a guard needs.
 *
 * The optional service is looked up on every call, never cached at mount: DSH
 * may mount `workingDirectory` after this plugin (and during boot a service that
 * is still loading is not returned by `ctx.get` yet). Caching the first lookup
 * made every tool fall back to the host process cwd — `/home/...` — for the
 * whole session, even though DSH reported the real project directory.
 *
 * @param {{ get?: Function, workingDirectory?: { ensure?: Function } }} ctx plugin context
 * @returns {(exec?: { agent?: unknown, signal?: unknown }) => Promise<string|null>}
 */
export function cwdGetter(ctx) {
  const service = () => {
    try {
      // `ctx.get` reads an optional service without putting it in `inject`: a host
      // that does not compose the working-directory plugin must still mount this one.
      if (ctx && typeof ctx.get === 'function') {
        const s = ctx.get('workingDirectory')
        if (s && typeof s.ensure === 'function') return s
      }
      if (ctx) {
        const s = ctx.workingDirectory
        if (s && typeof s.ensure === 'function') return s
      }
    } catch { /* a restricted context has no service yet */ }
    return null
  }
  return async (exec) => {
    if (!exec || !exec.agent) return null
    const s = service()
    if (!s) return null
    try {
      const dir = await s.ensure(exec.agent, exec.signal)
      return typeof dir === 'string' && dir.startsWith('/') ? dir : null
    } catch {
      return null
    }
  }
}
