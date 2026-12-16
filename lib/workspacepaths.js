// One fact both the run log and the figure log need: which workspace a case
// belongs to. Leaf module (node builtins only), because `runtime.js` imports it
// and must not depend on the upper layers.
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

// `JOURNAL.md` is the workspace journal (its presence marks the workspace root);
// `WORKSPACE.md` is the name older workspaces still carry — accepted until
// `openfoam_workspace_init` renames it.
const MARKERS = ['JOURNAL.md', 'WORKSPACE.md']

/**
 * The nearest ancestor that carries a workspace marker (`JOURNAL.md`, or the
 * legacy `WORKSPACE.md`). A case can be nested under `cases/<name>/`, so walking
 * up is the only honest way to find "its" workspace.
 */
export function findWorkspaceRoot(startDir) {
  let d = resolve(String(startDir || '.'))
  for (let i = 0; i < 8; i += 1) {
    if (MARKERS.some((m) => existsSync(join(d, m)))) return d
    const up = dirname(d)
    if (up === d) break
    d = up
  }
  return null
}
