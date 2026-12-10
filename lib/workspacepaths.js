// One fact both the run log and the figure log need: which workspace a case
// belongs to. Leaf module (node builtins only), because `runtime.js` imports it
// and must not depend on the upper layers.
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

/**
 * The nearest ancestor that carries a workspace marker (`WORKSPACE.md` or
 * `runbook.md`). A case can be nested under `cases/<name>/`, so walking up is the
 * only honest way to find "its" workspace.
 */
export function findWorkspaceRoot(startDir) {
  let d = resolve(String(startDir || '.'))
  for (let i = 0; i < 8; i += 1) {
    if (existsSync(join(d, 'runbook.md')) || existsSync(join(d, 'WORKSPACE.md'))) return d
    const up = dirname(d)
    if (up === d) break
    d = up
  }
  return null
}
