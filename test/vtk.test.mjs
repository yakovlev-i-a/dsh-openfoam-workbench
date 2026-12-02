// The VTK export earns its tool because of the naming: foamToVTK numbers its
// files by an index (`case_500.vtk` for t = 0.5 on one build, something else
// after a restart), and a session compared two pictures without noticing. These
// tests pin the parser for both flavours, the argv it builds, and the rule that
// an exit code is not evidence that a file was written.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { conversionVerdict, parseVtkLog, patchNameOf, timeOfVtkFile, timeMap, vtkArgv, wasWritten } from '../lib/vtklib.js'

const ORG_LOG = `Create time

Time: 0
    volScalarFields            : p

    Internal  : "/case/VTK/case_0.vtk"
Combining patches:
    patch 0 inlet
    patch 1 outlet
    discarding empty/nonConformal/processor patch 2 frontAndBack
    Patch     : "/case/VTK/inlet/inlet_0.vtk"
    Patch     : "/case/VTK/outlet/outlet_0.vtk"

Time: 0.5
    volScalarFields            : p

    Internal  : "/case/VTK/case_0.5.vtk"
    Patch     : "/case/VTK/inlet/inlet_0.5.vtk"
    Patch     : "/case/VTK/outlet/outlet_0.5.vtk"
End
`

const COM_LOG = `Create mesh for time = 0.5

VTK mesh topology: 0 s, 126620 kB
Time: 0.5
    volScalar    : p
    Internal  : "VTK/case_500/internal.vtu"
    Boundary  : "VTK/case_500/boundary/inlet.vtp"
    Boundary  : "VTK/case_500/boundary/walls.vtp"
Wrote in 0 s, 126752 kB

End: 0 s, 126752 kB (peak)
`

test('an org log gives one block per time with its internal and patch files', () => {
  const times = parseVtkLog(ORG_LOG)
  assert.equal(times.length, 2)
  assert.deepEqual(times.map((t) => t.time), ['0', '0.5'])
  assert.equal(times[1].internal, '/case/VTK/case_0.5.vtk')
  assert.deepEqual(times[1].patches.map((p) => p.patch), ['inlet', 'outlet'])
  assert.equal(times[0].patches.length, 2, 'the combined-patch list is not a written file')
})

test('a com log names Boundary files and relates them to the patch', () => {
  const times = parseVtkLog(COM_LOG)
  assert.equal(times.length, 1)
  assert.equal(times[0].internal, 'VTK/case_500/internal.vtu')
  assert.deepEqual(times[0].patches.map((p) => [p.patch, p.file]), [
    ['inlet', 'VTK/case_500/boundary/inlet.vtp'],
    ['walls', 'VTK/case_500/boundary/walls.vtp'],
  ])
})

test('a patch name comes from the directory (org) or the file (com)', () => {
  assert.equal(patchNameOf('/case/VTK/walls/walls_1000.vtk'), 'walls')
  assert.equal(patchNameOf('VTK/case_500/boundary/inlet.vtp'), 'inlet')
  assert.equal(patchNameOf('/nowhere'), 'nowhere')
})

test('the argv keeps a field list as one argument and puts the target last', () => {
  const argv = vtkArgv({ fields: ['p', 'T'], region: 'fluid', times: ':10,20:', latestTime: true, useTimeName: true, noZero: true, ascii: true })
  assert.deepEqual(argv, ['foamToVTK', '-region', 'fluid', '-fields', '(p T)', '-time', ':10,20:', '-latestTime', '-useTimeName', '-noZero', '-ascii'])
  const par = vtkArgv({ parallel: true, nprocs: 4, fields: 'p T' })
  assert.deepEqual(par.slice(0, 5), ['mpirun', '-np', '4', 'foamToVTK', '-parallel'])
  assert.ok(par.includes('(p T)'))
  assert.deepEqual(vtkArgv({}), ['foamToVTK'])
})

test('the map carries the time, the file and the resolved path', () => {
  const map = timeMap(parseVtkLog(ORG_LOG), '/case')
  assert.equal(map.length, 2)
  assert.deepEqual(map[0], { time: '0', timeValue: 0, file: 'case_0.vtk', path: '/case/VTK/case_0.vtk', patches: 2 })
  const comMap = timeMap(parseVtkLog(COM_LOG), '/case')
  assert.equal(comMap[0].path, '/case/VTK/case_500/internal.vtu')
})

test('the time in a file name is read back when the build names files by time', () => {
  assert.equal(timeOfVtkFile('/case/VTK/case_0.5.vtk'), '0.5')
  assert.equal(timeOfVtkFile('/case/VTK/case_10000.vtk'), '10000')
  assert.equal(timeOfVtkFile('/case/VTK/inlet/inlet.vtk'), null)
})

test('a file that exists with content counts as written, an absent one does not', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ofw-vtk-'))
  try {
    const good = join(dir, 'a.vtk')
    writeFileSync(good, 'x')
    assert.equal(wasWritten(good), true)
    assert.equal(wasWritten(join(dir, 'missing.vtk')), false)
    writeFileSync(join(dir, 'empty.vtk'), '')
    assert.equal(wasWritten(join(dir, 'empty.vtk')), false, 'an empty file is not a conversion')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('an exit code of zero is not evidence that anything was written', () => {
  assert.deepEqual(conversionVerdict({ exitCode: 0, files: 6, written: 6 }), { ok: true, kind: 'ok' })
  assert.deepEqual(conversionVerdict({ exitCode: 0, files: 6, written: 0 }), { ok: false, kind: 'not-written' })
  assert.deepEqual(conversionVerdict({ exitCode: 0, files: 6, written: 5 }), { ok: false, kind: 'partial' })
  assert.deepEqual(conversionVerdict({ exitCode: 0, files: 0, written: 0 }), { ok: false, kind: 'nothing-listed' })
  assert.deepEqual(conversionVerdict({ exitCode: 2, files: 6, written: 6 }), { ok: false, kind: 'exit' })
})
