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
 * @param {{ workingDirectory?: { ensure?: Function } }} ctx plugin context
 * @returns {(exec?: { agent?: unknown, signal?: unknown }) => Promise<string|null>}
 */
export function cwdGetter(ctx) {
  // A Cordis restricted context throws on a property that is not injected, so the
  // read itself has to be guarded: the plugin mounts without the service and the
  // callers fall back to the process cwd.
  let service = null
  try {
    // `ctx.get` reads an optional service without putting it in `inject`: a host
    // that does not compose the working-directory plugin must still mount this one.
    if (ctx && typeof ctx.get === 'function') service = ctx.get('workingDirectory')
    else if (ctx) service = ctx.workingDirectory
  } catch { service = null }
  if (!service || typeof service.ensure !== 'function') {
    return async () => null
  }
  return async (exec) => {
    if (!exec || !exec.agent) return null
    try {
      const dir = await service.ensure(exec.agent, exec.signal)
      return typeof dir === 'string' && dir.startsWith('/') ? dir : null
    } catch {
      return null
    }
  }
}
