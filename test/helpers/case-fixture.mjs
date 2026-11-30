// A throwaway case tree for tests that need real files on disk.
//
// Several tests build a "case" to be *read* (dictionaries, a synthetic polyMesh,
// field files): writing files is the honest way to exercise the readers, and a
// single helper keeps every fixture looking like a case rather than like a
// hand-assembled pile of strings.
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

/**
 * Write `files` (path -> text) under a fresh temporary directory and return it.
 * Paths are relative to the case root and their parent directories are created.
 */
export function tmpCase(files, { prefix = 'ofw-case-' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  for (const [rel, text] of Object.entries(files || {})) {
    const p = join(dir, rel)
    mkdirSync(dirname(p), { recursive: true })
    writeFileSync(p, text)
  }
  return dir
}
