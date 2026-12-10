import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { resolveCase, run, textOut } from './runtime.js'
import { ensureFoamFile, findFoamFile } from './of-case.js'
import { meshBounds } from './of-engine.js'
import { discoverParaviewAll } from './discover.js'

export const PV_RENDER_SCRIPT = `import sys, os, json, re
from paraview.simple import *

def main():
    def num(s, d):
        try:
            return float(s[1:]) if s.startswith('n') else float(s)
        except Exception:
            return d

    case = sys.argv[1]
    field = sys.argv[2] if len(sys.argv) > 2 and sys.argv[2] != 'none' else ''
    step = int(num(sys.argv[3] if len(sys.argv) > 3 else 'n-1', -1))
    az = num(sys.argv[4] if len(sys.argv) > 4 else 'n0', 0.0)
    el = num(sys.argv[5] if len(sys.argv) > 5 else 'n0', 0.0)
    zoom = num(sys.argv[6] if len(sys.argv) > 6 else 'n1', 1.0)
    out = sys.argv[7] if len(sys.argv) > 7 else 'render.png'
    region = sys.argv[8] if len(sys.argv) > 8 and sys.argv[8] != 'none' else ''
    # The entry file is named after the case directory (the plugin's one convention);
    # never fall back to a hardcoded name the plugin's own finder would not accept.
    foam_name = sys.argv[9] if len(sys.argv) > 9 and sys.argv[9] != 'none' else os.path.basename(os.path.normpath(case)) + '.foam'
    view_preset = sys.argv[10] if len(sys.argv) > 10 and sys.argv[10] != 'none' else 'auto'
    crop = sys.argv[11] if len(sys.argv) > 11 and sys.argv[11] != 'none' else ''
    slice_spec = None
    if len(sys.argv) > 12 and sys.argv[12] != 'none':
        _s = sys.argv[12].split(':')
        slice_spec = (_s[0], float(_s[1]) if len(_s) > 1 and _s[1] else None)
    def case_time_dirs():
        found = {}
        try:
            for name in os.listdir(case):
                try:
                    found[float(name)] = name
                except Exception:
                    continue
        except Exception:
            pass
        return found

    def read_field_file(time_value, name):
        # A field written only after refinement (cellLevelField appears at the first
        # refinement) is missing from the reader's list, because the list comes from
        # the time the reader opened. The file itself is there: read it.
        dirs = case_time_dirs()
        if not dirs or time_value is None:
            return None
        best = min(dirs, key=lambda t: abs(t - time_value))
        if abs(best - time_value) > 1e-9 * max(1.0, abs(time_value)):
            return None
        base = os.path.join(case, dirs[best])
        path = os.path.join(base, region, name) if region else os.path.join(base, name)
        if not os.path.exists(path):
            path = os.path.join(base, name)
        if not os.path.exists(path):
            return None
        try:
            text = open(path, 'r', errors='ignore').read()
        except Exception:
            return None
        uni = re.search(r'internalField\\s+uniform\\s+([^;]+);', text)
        if uni:
            raw = uni.group(1).strip()
            if raw.startswith('(') or ' ' in raw:
                return None
            try:
                scalar = float(raw)
            except Exception:
                return None
            return {'values': None, 'uniform': scalar, 'field': name}
        non = re.search(r'internalField\\s+nonuniform\\s+List<(\\w+)>\\s*(\\d+)\\s*\\(', text)
        if not non or non.group(1).lower() != 'scalar':
            return None
        count = int(non.group(2))
        if count <= 0 or count > 4000000:
            return None
        start = non.end()
        end = text.find(')', start)
        if end < 0:
            return None
        body = text[start:end].replace('\\n', ' ')
        values = [float(x) for x in body.split()]
        if len(values) < count:
            return None
        return {'values': values[:count], 'uniform': None, 'field': name, 'file': path}

    foam = os.path.join(case, foam_name)
    if not os.path.exists(foam):
        open(foam, 'w').close()
    reader = OpenFOAMReader(FileName=foam)
    # A decomposed case is not "empty": the reader looks for a serial polyMesh that
    # is not there and reports an empty scene while processor*/ holds the whole run.
    # Reconstructing just to look at one frame was the workaround; CaseType is the
    # switch that avoids it.
    decomposed = False
    if os.path.isdir(os.path.join(case, 'processor0')):
        try:
            reader.CaseType = 'Decomposed Case'
            decomposed = True
        except Exception:
            decomposed = False
    avail = []
    try:
        avail = [str(x) for x in list(reader.MeshRegions.Available or [])]
    except Exception:
        pass
    if region:
        want = [x for x in avail if x == region or x.endswith('/' + region + '/internalMesh')]
        if not want:
            print('META ' + json.dumps({'ok': False, 'reason': 'region not available', 'region': region, 'regions': avail}))
            sys.exit(3)
    else:
        want = [x for x in avail if x.endswith('/internalMesh')]
        if not want:
            want = ['internalMesh']
    try:
        reader.MeshRegions = want
    except Exception:
        pass
    # A field may appear only once the refiner first wrote it (cellLevel starts at
    # the first refinement, not at t=0), so the array list of the time the reader
    # happens to be parked on is not the list of fields this case has. Probe a few
    # times and take the union before deciding the field is missing.
    def arrays_now():
        c, p = [], []
        try:
            c = [str(x) for x in list(reader.CellArrays.Available or [])]
        except Exception:
            pass
        try:
            p = [str(x) for x in list(reader.PointArrays.Available or [])]
        except Exception:
            pass
        return c, p

    times = []
    try:
        # The reader has not run yet at this point, and TimestepValues and the
        # array lists are both empty until it has: make it read once first,
        # otherwise the union below is a union of nothing.
        UpdatePipeline()
        reader.UpdatePipelineInformation()
        times = [float(t) for t in list(reader.TimestepValues)]
    except Exception:
        times = []
    cells, points = arrays_now()
    union_cells, union_points = list(cells), list(points)
    if times and len(times) > 1:
        n = len(times)
        probes = sorted({0, 1, n // 2, n - 2, n - 1} & set(range(n)))
        for k in probes:
            try:
                reader.UpdatePipeline(times[k])
            except Exception:
                continue
            c2, p2 = arrays_now()
            union_cells += [x for x in c2 if x not in union_cells]
            union_points += [x for x in p2 if x not in union_points]
    # Missing from the reader's list is not the same as missing from the case: a field
    # written by the refiner or by a function object may exist only at later times, and
    # the reader keeps the list of the time it opened. Decide below, after the time is set.
    if field:
        try:
            reader.CellArrays = [field]
        except Exception:
            try:
                reader.PointArrays = [field]
            except Exception:
                pass
    UpdatePipeline()
    view = GetActiveViewOrCreate('RenderView')
    display = Show(reader, view)
    source = reader
    ncells = 0
    try:
        ncells = int(reader.GetDataInformation().GetNumberOfCells())
    except Exception:
        ncells = 0
    if ncells <= 0:
        # Reader builds that do not honour the MeshRegions list fall back to
        # their default selection; only a second zero is a real empty scene.
        try:
            reader.MeshRegions = ['internalMesh']
            UpdatePipeline()
            ncells = int(reader.GetDataInformation().GetNumberOfCells())
        except Exception:
            pass
    if ncells <= 0:
        print('META ' + json.dumps({'ok': False, 'reason': 'empty scene', 'regions': want, 'available': avail}))
        sys.exit(5)
    crop_bounds = None
    if crop:
        try:
            vals = [float(x) for x in crop.split(',')]
            if len(vals) == 6 and vals[3] >= vals[0] and vals[4] >= vals[1] and vals[5] >= vals[2]:
                crop_bounds = vals
        except Exception:
            crop_bounds = None
        if crop_bounds is None:
            print('META ' + json.dumps({'ok': False, 'reason': 'unreadable bounds', 'bounds': crop}))
            sys.exit(7)
    # -1 means the last written time: leaving the reader where it starts makes
    # "the latest state" render t=0, which is exactly when a transient case shows
    # nothing interesting.
    shown_time = None
    if times:
        k = step if 0 <= step < len(times) else len(times) - 1
        try:
            reader.UpdatePipeline(times[k])
        except Exception:
            pass
        try:
            view.ViewTime = times[k]
            shown_time = times[k]
        except Exception:
            shown_time = None
    cropped_cells = None
    crop_meta = None
    slice_meta = None
    injected = None
    if field and field not in union_cells and field not in union_points:
        injected = read_field_file(shown_time, field)
        if injected is None:
            print('META ' + json.dumps({'ok': False, 'reason': 'field not available', 'field': field, 'regions': avail, 'cellArrays': union_cells[:60], 'pointArrays': union_points[:20], 'times': len(times), 'time': shown_time}))
            sys.exit(4)
    if crop_bounds or injected or slice_spec:
        try:
            from vtkmodules.vtkCommonDataModel import vtkUnstructuredGrid
            from vtkmodules.vtkCommonCore import vtkIdList
            # vtkExtractCells lives in vtkFiltersCore on some ParaView builds and in
            # vtkFiltersExtraction on others; the wrong one kills every crop.
            try:
                from vtkmodules.vtkFiltersCore import vtkExtractCells
            except ImportError:
                from vtkmodules.vtkFiltersExtraction import vtkExtractCells
            data = servermanager.Fetch(reader)
            block = data.GetBlock(0) if data.IsA('vtkMultiBlockDataSet') else data
            nblock = int(block.GetNumberOfCells())
            if injected:
                from vtkmodules.vtkCommonCore import vtkDoubleArray
                arr = vtkDoubleArray()
                arr.SetName(field)
                if injected['uniform'] is not None:
                    arr.SetNumberOfTuples(nblock)
                    arr.Fill(injected['uniform'])
                else:
                    values = injected['values']
                    if len(values) != nblock:
                        print('META ' + json.dumps({'ok': False, 'reason': 'field size does not match the mesh', 'field': field, 'values': len(values), 'cells': nblock}))
                        sys.exit(11)
                    arr.SetNumberOfTuples(nblock)
                    for i, v in enumerate(values):
                        arr.SetValue(i, v)
                block.GetCellData().AddArray(arr)
            if crop_bounds:
                mb = block.GetBounds()
                req = [float(v) for v in crop_bounds]
                # A flat (2D) mesh has one extent of zero or one cell: a crop box
                # written as a plane on that axis (z=[0,0]) asks for the whole
                # thickness, not for an empty slab. A box that overhangs the mesh is
                # clipped, not refused.
                ext = [mb[1] - mb[0], mb[3] - mb[2], mb[5] - mb[4]]
                diag = max(1.0, (ext[0] * ext[0] + ext[1] * ext[1] + ext[2] * ext[2]) ** 0.5)
                tol = 1e-9 * diag
                lo = [req[0], req[1], req[2]]
                hi = [req[3], req[4], req[5]]
                flat = []
                for k in range(3):
                    mlo, mhi = mb[2 * k], mb[2 * k + 1]
                    if hi[k] - lo[k] <= tol:
                        # A plane: keep every cell along this axis, provided the
                        # plane actually lies in the mesh.
                        if lo[k] < mlo - tol or lo[k] > mhi + tol:
                            print('META ' + json.dumps({'ok': False, 'code': 'crop-outside', 'reason': 'the bounds lie outside the mesh on one axis',
                                'bounds': req, 'meshBounds': list(mb), 'axis': 'xyz'[k], 'requested': [lo[k], hi[k]], 'mesh': [mlo, mhi]}))
                            sys.exit(8)
                        lo[k], hi[k] = mlo, mhi
                        flat.append('xyz'[k])
                    else:
                        lo[k], hi[k] = max(lo[k], mlo), min(hi[k], mhi)
                        if lo[k] > hi[k] + tol:
                            print('META ' + json.dumps({'ok': False, 'code': 'crop-empty', 'reason': 'the bounds enclose no cell',
                                'bounds': req, 'meshBounds': list(mb), 'axis': 'xyz'[k], 'requested': [req[k], req[k + 3]], 'mesh': [mlo, mhi]}))
                            sys.exit(8)
                # Cell centres, vectorised. A per-cell GetBounds() loop was both the
                # reason a large crop was refused (400k cap) and a minute of wall
                # time on a fine mesh; the fallback keeps older ParaViews working.
                sel_tol = 1e-6 * diag
                ids = []
                try:
                    import numpy as np
                    from vtkmodules.vtkFiltersCore import vtkCellCenters
                    from vtkmodules.util.numpy_support import vtk_to_numpy
                    centres = vtkCellCenters(block)
                    centres.Update()
                    pts = vtk_to_numpy(centres.GetOutput().GetPoints().GetData())
                    sel = ((pts[:, 0] >= lo[0] - sel_tol) & (pts[:, 0] <= hi[0] + sel_tol)
                           & (pts[:, 1] >= lo[1] - sel_tol) & (pts[:, 1] <= hi[1] + sel_tol)
                           & (pts[:, 2] >= lo[2] - sel_tol) & (pts[:, 2] <= hi[2] + sel_tol))
                    ids = [int(i) for i in np.nonzero(sel)[0]]
                except Exception:
                    ids = []
                    for cid in range(nblock):
                        bb = block.GetCell(cid).GetBounds()
                        cx, cy, cz = (bb[0] + bb[1]) / 2.0, (bb[2] + bb[3]) / 2.0, (bb[4] + bb[5]) / 2.0
                        if lo[0] - sel_tol <= cx <= hi[0] + sel_tol and lo[1] - sel_tol <= cy <= hi[1] + sel_tol and lo[2] - sel_tol <= cz <= hi[2] + sel_tol:
                            ids.append(cid)
                if not ids:
                    print('META ' + json.dumps({'ok': False, 'code': 'crop-empty', 'reason': 'the bounds enclose no cell',
                        'bounds': req, 'meshBounds': list(mb), 'note': 'no cell centre falls inside the box; widen it or drop bounds'}))
                    sys.exit(8)
                idlist = vtkIdList()
                for cid in ids:
                    idlist.InsertNextId(cid)
                extract = vtkExtractCells()
                extract.SetInputData(block)
                extract.SetCellList(idlist)
                extract.Update()
                grid = vtkUnstructuredGrid()
                grid.ShallowCopy(extract.GetOutput())
                cropped_cells = int(grid.GetNumberOfCells())
                crop_meta = {'bounds': req, 'meshBounds': [mb[0], mb[1], mb[2], mb[3], mb[4], mb[5]],
                             'flatAxes': flat, 'cells': cropped_cells}
            else:
                grid = block
            if slice_spec:
                axis_name, at = slice_spec
                k = 'xyz'.index(axis_name)
                mb2 = grid.GetBounds()
                tol2 = 1e-9 * max(1.0, ((mb2[1] - mb2[0]) ** 2 + (mb2[3] - mb2[2]) ** 2 + (mb2[5] - mb2[4]) ** 2) ** 0.5)
                if at is None:
                    at = 0.5 * (mb2[2 * k] + mb2[2 * k + 1])
                if at < mb2[2 * k] - tol2 or at > mb2[2 * k + 1] + tol2:
                    print('META ' + json.dumps({'ok': False, 'code': 'slice-outside', 'reason': 'the slice plane lies outside the mesh', 'axis': axis_name, 'at': at, 'mesh': [mb2[2 * k], mb2[2 * k + 1]]}))
                    sys.exit(12)
                from vtkmodules.vtkFiltersCore import vtkCutter
                from vtkmodules.vtkCommonDataModel import vtkPlane
                nrm = [0.0, 0.0, 0.0]
                nrm[k] = 1.0
                org = [0.0, 0.0, 0.0]
                org[k] = at
                plane = vtkPlane()
                plane.SetNormal(nrm[0], nrm[1], nrm[2])
                plane.SetOrigin(org[0], org[1], org[2])
                cutter = vtkCutter()
                cutter.SetInputData(grid)
                cutter.SetCutFunction(plane)
                cutter.Update()
                cut = cutter.GetOutput()
                slice_cells = int(cut.GetNumberOfCells())
                if slice_cells == 0:
                    print('META ' + json.dumps({'ok': False, 'code': 'slice-empty', 'reason': 'the plane cuts no cell', 'axis': axis_name, 'at': at}))
                    sys.exit(12)
                grid = cut
                slice_meta = {'axis': axis_name, 'at': at, 'cells': slice_cells}
            producer = TrivialProducer(registrationName='ofwShown')
            producer.GetClientSideObject().SetOutput(grid)
            Hide(reader, view)
            display = Show(producer, view)
            source = producer
        except SystemExit:
            raise
        except Exception as err:
            print('META ' + json.dumps({'ok': False, 'reason': 'crop failed', 'detail': str(err), 'bounds': crop_bounds}))
            sys.exit(9)
    if field:
        for loc in ('CELLS', 'POINTS'):
            try:
                ColorBy(display, (loc, field))
                break
            except Exception:
                continue
    # A domain that is much longer in z than in x/y looks like a tiny square
    # from the default -z view (e.g. a 3.5 x 3.5 x 49 m channel): turn the camera
    # so the long axis spans the frame.
    try:
        b = source.GetDataInformation().GetBounds()
        ex, ey, ez = b[1] - b[0], b[3] - b[2], b[5] - b[4]
        if ez > 2 * max(ex, ey):
            view.GetActiveCamera().Azimuth(90)
    except Exception:
        pass
    # Camera preset. A plate (one extent far below the others) is only readable
    # along the axis it is thin in, and perspective + a fitted camera turns it
    # into a line; an explicit request always wins over the automatic choice.
    preset = view_preset if view_preset in ('xy', 'xz', 'yz') else 'custom'
    if preset in ('xy', 'xz', 'yz') and az == 0 and el == 0:
        try:
            b = source.GetDataInformation().GetBounds()
            c = [(b[0] + b[1]) / 2.0, (b[2] + b[3]) / 2.0, (b[4] + b[5]) / 2.0]
            axis = {'xy': 2, 'xz': 1, 'yz': 0}[preset]
            span = max(b[1] - b[0], b[3] - b[2], b[5] - b[4], 1e-12)
            pos = [c[0], c[1], c[2]]
            pos[axis] = pos[axis] + 4.0 * span
            up = [0.0, 0.0, 0.0]
            up[1 if axis == 2 else 2] = 1.0
            cam0 = view.GetActiveCamera()
            view.CameraParallelProjection = 1
            cam0.SetFocalPoint(c[0], c[1], c[2])
            cam0.SetPosition(pos[0], pos[1], pos[2])
            cam0.SetViewUp(up[0], up[1], up[2])
            cam0.OrthogonalizeViewUp()
            ResetCamera(view)
            view.GetActiveCamera().Zoom(zoom)
            Render()
        except Exception as err:
            print('META ' + json.dumps({'ok': False, 'reason': 'view preset failed', 'detail': str(err), 'preset': preset}))
            sys.exit(6)
    else:
        ResetCamera(view)
        cam = view.GetActiveCamera()
        cam.Azimuth(az)
        cam.Elevation(el)
        cam.Zoom(zoom)
        Render()
    try:
        b = source.GetDataInformation().GetBounds()
        meta_frame = {'preset': preset, 'bounds': [b[0], b[1], b[2], b[3], b[4], b[5]]}
    except Exception:
        meta_frame = {'preset': preset}
    SaveScreenshot(out, view, ImageResolution=[1200, 800])
    print('META ' + json.dumps({'ok': True, 'regions': want, 'cells': ncells, 'field': field, 'time': shown_time, 'crop': crop_meta, 'slice': slice_meta, 'injected': bool(injected), 'decomposed': decomposed, 'camera': meta_frame}))

main()
`

function parseRenderMeta(stdout) {
  const line = String(stdout || '').split('\n').find((l) => l.trim().startsWith('META '))
  if (!line) return null
  try { return JSON.parse(line.trim().slice(5)) } catch { return null }
}

/**
 * The crop box a render was asked for, as the script's argv string.
 *
 * A flat domain and a window on one seam are the same picture only if the camera
 * fits the window; zoom cannot do it, because it magnifies what the fit already
 * contains and, past ~8, clips the geometry instead of showing more of it.
 */
const SLICE_PERP = { x: 'yz', y: 'xz', z: 'xy' }

/**
 * The slice a render was asked for: an axis and a coordinate in metres. A view
 * that looks along the plane's own axis is what makes a slice readable, so the
 * preset that follows replaces the automatic one.
 */
export function slicePlane(v) {
  if (v == null || v === false || v === '') return { text: 'none' }
  let axis = null
  let at = null
  if (typeof v === 'string') {
    const t = v.trim().toLowerCase()
    if (/^[xyz]\s*:\s*[-\d.eE+]+$/.test(t)) {
      const [a, n] = t.split(':')
      axis = a
      at = Number(n)
    } else axis = t
  } else if (typeof v === 'object' && !Array.isArray(v)) {
    axis = String(v.axis == null ? '' : v.axis).toLowerCase().trim()
    at = v.at == null ? null : Number(v.at)
  } else {
    return { error: 'slice must be an axis name ("x", "y", "z") or {axis, at}', hint: 'slice: "y" cuts through the middle; {axis: "y", at: 0.2} cuts at y = 0.2 m' }
  }
  if (!/^[xyz]$/.test(String(axis))) {
    return { error: `unknown slice axis: ${axis === null ? '' : axis}`, hint: 'use "x", "y" or "z", optionally with a coordinate: "y:0.2"' }
  }
  if (at != null && !Number.isFinite(at)) return { error: 'slice.at must be a number in metres', hint: 'slice: {axis: "y", at: 0.2}' }
  return {
    axis,
    at,
    text: at == null ? axis : `${axis}:${at}`,
    preset: SLICE_PERP[axis],
    note: at == null ? `a slice through the middle of the mesh (axis ${axis})` : `a slice at ${axis} = ${at} m`,
  }
}

export function cropBox(bounds) {
  if (bounds == null) return { box: null, text: '', error: null }
  let vals = null
  if (Array.isArray(bounds) && bounds.length === 2 && Array.isArray(bounds[0]) && Array.isArray(bounds[1])) {
    vals = [...bounds[0], ...bounds[1]].map(Number)
  } else if (Array.isArray(bounds)) {
    vals = bounds.map(Number)
  }
  if (!vals || vals.length !== 6 || !vals.every((v) => Number.isFinite(v))) {
    return { box: null, text: '', error: 'bounds needs six numbers: [[x0,y0,z0],[x1,y1,z1]]' }
  }
  for (const k of [0, 1, 2]) {
    // Equal limits are legal: on a flat (2D) mesh `z: [0, 0]` means "this plane",
    // and the render expands it to the whole (one-cell) thickness. Refusing it
    // forced every 2D crop to guess a thickness.
    if (!(vals[k + 3] >= vals[k])) {
      return { box: null, text: '', error: `bounds: max must not be less than min on any axis (axis ${'xyz'[k]}: ${vals[k]} -> ${vals[k + 3]})` }
    }
  }
  return { box: vals, text: vals.join(','), error: null }
}

/**
 * Why a picture is unreadable, when the cause is the frame rather than the data.
 *
 * A 1:21 domain fitted whole puts the interesting seam in a three-pixel band, and
 * the usual reaction — raise zoom — makes it worse: zoom magnifies about the
 * centre and past ~8 clips the geometry. The answer is a crop, so say so.
 */
export function aspectHint(bounds, crop, zoom) {
  if (crop) return null
  if (!bounds || !bounds.min || !bounds.max) return null
  const ext = [0, 1, 2].map((k) => Number(bounds.max[k]) - Number(bounds.min[k])).filter((e) => Number.isFinite(e) && e > 0)
  if (ext.length < 2) return null
  const ratio = Math.max(...ext) / Math.min(...ext)
  if (ratio < 5) return null
  const z = Number(zoom) || 1
  const where = z > 1 ? 'zoom magnifies what the fit already contains and clips past ~8' : 'the interesting band is a few pixels wide'
  return `the domain is ${ratio.toFixed(0)}:1, so the camera fits the whole of it and ${where}. Pass bounds=[[x0,y0,z0],[x1,y1,z1]] to crop the picture to the region you mean.`
}

/**
 * Which camera preset a case wants.
 *
 * A plate — one extent far below the others, e.g. a 2.8 x 58.2 x 0.2 mm 2D case —
 * is only readable along the axis it is thin in: perspective plus a fitted camera
 * turns it into a line. An explicit request always wins, and an unknown geometry
 * falls back to the perspective path that existed before.
 */
export function viewPresetFor(bounds, { view = 'auto', azimuth = 0, elevation = 0 } = {}) {
  const want = String(view || 'auto').toLowerCase()
  const angled = Number(azimuth) !== 0 || Number(elevation) !== 0
  if (want === 'custom' || angled) return 'custom'
  if (want === 'xy' || want === 'xz' || want === 'yz') return want
  if (!bounds || !bounds.min || !bounds.max) return 'custom'
  const ext = [0, 1, 2].map((k) => Number(bounds.max[k]) - Number(bounds.min[k]))
  if (!ext.every((e) => Number.isFinite(e) && e >= 0)) return 'custom'
  const biggest = Math.max(...ext)
  if (!(biggest > 0)) return 'custom'
  if (Math.min(...ext) > 0.02 * biggest) return 'custom'
  return { 0: 'yz', 1: 'xz', 2: 'xy' }[ext.indexOf(Math.min(...ext))]
}

// The camera preset needs the mesh bounds, and the bounds need the region. Both
// questions live here, in one signature, because the first version of this code
// read `region` before it was declared: the ReferenceError was caught and turned
// into `bounds = null`, so "auto" silently became "custom" and a 2D plate was
// rendered edge-on for several releases. A helper can be tested; a swallowed
// exception inside a 400-line function cannot.
export function renderPreset(dir, { view = 'auto', region = '', azimuth = 0, elevation = 0 } = {}) {
  let bounds = null
  let boundsError = null
  try {
    bounds = meshBounds(dir, String(region || ''))
  } catch (e) {
    boundsError = String((e && e.message) || e)
  }
  return { preset: viewPresetFor(bounds, { view, azimuth, elevation }), bounds, boundsError }
}

/**
 * The pvpython builds to try, best first: the configured one, then every
 * discovered /opt (EGL, 6.x) before the PATH (often a distribution GLX build).
 * A build that aborts on X_GLXCreateContext must not decide the answer — the
 * next one may render headless without a display at all.
 */
function pvCandidates(cfg) {
  const out = []
  const seen = new Set()
  const add = (pv) => {
    if (!pv || seen.has(pv)) return
    seen.add(pv)
    if (pv !== 'pvpython' && !existsSync(pv)) return
    out.push(pv)
  }
  add(cfg && cfg.paraviewPython)
  for (const c of discoverParaviewAll()) add(c.paraviewPython)
  if (!out.length) out.push('pvpython')
  return out
}

/**
 * Run a ParaView script with the first pvpython that finishes it.
 *
 * `isDone(r)` decides success (the script may exit 0 without writing its PNG).
 * Each candidate runs with DISPLAY removed: on this machine a real :0 session is
 * reachable but its GLX context is not what a headless render wants, and a 6.x
 * EGL build is happier with no DISPLAY at all. Only after every candidate failed
 * is xvfb-run tried, once, with the best candidate.
 */
async function runPv(cfg, runArgs, isDone, timeoutMs = 300000) {
  const tried = []
  const candidates = pvCandidates(cfg)
  for (const pv of candidates) {
    const r = await run('/usr/bin/env', ['-u', 'DISPLAY', pv, ...runArgs], { timeoutMs })
    const log = (r.stdout || '') + (r.stderr ? '\n[stderr]\n' + r.stderr : '')
    const done = r.ok && isDone()
    tried.push({ pv, ok: done, log })
    if (done) return { ok: true, pv, r, log, tried }
  }
  if (existsSync('/usr/bin/xvfb-run')) {
    const pv = candidates[0]
    const r = await run('/usr/bin/xvfb-run', ['-a', pv, ...runArgs], { timeoutMs })
    const log = (r.stdout || '') + (r.stderr ? '\n[stderr]\n' + r.stderr : '')
    const done = r.ok && isDone()
    tried.push({ pv: 'xvfb-run ' + pv, ok: done, log })
    if (done) return { ok: true, pv: 'xvfb-run ' + pv, r, log, tried }
  }
  return { ok: false, pv: null, r: null, log: tried.map((t) => t.log).join('\n'), tried }
}

/** Why no backend rendered, naming every build that was tried. */
function pvFailure(tried) {
  const builds = tried.map((t) => t.pv)
  return {
    error: 'headless rendering unavailable: no discovered ParaView could create an offscreen GL context',
    tried: builds,
    hint: 'A distribution ParaView 5.x is a GLX build: its pvpython aborts without a display even under xvfb. Try an EGL/OSMesa build (a ParaView 6.x under /opt is picked automatically) or point paraviewPython at one; the tool unsets DISPLAY and tries every candidate before giving up.',
    log: tried.length ? String(tried[tried.length - 1].log || '').slice(-1200) : '',
  }
}

export async function doRender(cfg, args) {
  const dir = resolveCase(cfg, args.case_path || args.casePath)
  if (!dir || !existsSync(dir)) return { ok: false, error: 'case not found: ' + dir }
  // Script and PNG live in a temp dir: rendering must not write into the case
  // (a production case may sit on a read-only mount, and stray .png files end
  // up in the time directories).
  const work = join(tmpdir(), 'ofwb-render-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6))
  try { mkdirSync(work, { recursive: true }) } catch (e) { return { ok: false, error: 'cannot create render dir: ' + (e.message || e) } }
  const script = join(work, 'render.py')
  try { writeFileSync(script, PV_RENDER_SCRIPT) } catch (e) { return { ok: false, error: 'cannot write render script: ' + (e.message || e) } }
  const field = String(args.field || 'none')
  const step = args.time_step != null ? Number(args.time_step) : -1
  const az = Number(args.azimuth) || 0
  const el = Number(args.elevation) || 0
  const zoom = Number(args.zoom) || 1
  const view = String(args.view || 'auto')
  if (!/^(auto|xy|xz|yz|custom)$/i.test(view)) return { ok: false, error: `unknown view preset: ${view}`, hint: 'use "xy", "xz", "yz", "auto" or "custom"' }
  const region = String(args.region || '')
  const crop = cropBox(args.bounds)
  if (crop.error) return { ok: false, error: crop.error, hint: 'pass bounds as [[x0,y0,z0],[x1,y1,z1]] or [x0,y0,z0,x1,y1,z1], in metres' }
  const slice = slicePlane(args.slice)
  if (slice.error) return { ok: false, error: slice.error, hint: slice.hint }
  const { preset, bounds, boundsError } = renderPreset(dir, { view, region, azimuth: az, elevation: el })
  // A slice is unreadable from any other direction, so "auto" follows the plane.
  const shownPreset = slice.axis && /^auto$/i.test(view) ? slice.preset : preset
  const foam = findFoamFile(dir) || ensureFoamFile(dir).path
  const out = join(work, 'render.png')
  // Always hand over the accepted entry-file name: `none` would let the script fall
  // back to a name the rest of the plugin does not accept.
  const runArgs = [script, dir, field, 'n' + step, 'n' + az, 'n' + el, 'n' + zoom, out, region || 'none', foam ? basename(foam) : basename(dir) + '.foam', shownPreset, crop.text || 'none', slice.text || 'none']
  const pvRun = await runPv(cfg, runArgs, () => existsSync(out))
  const r = pvRun.r
  const log = pvRun.log
  // A script that rejects the field or the region exits 0 and prints META with
  // ok:false — the picture is missing, but the reason is in that line, not in a
  // GLX complaint. Read it from the last attempt before calling the backend dead.
  const lastLog = pvRun.ok ? log : (pvRun.tried.length ? pvRun.tried[pvRun.tried.length - 1].log : log)
  const meta = parseRenderMeta(lastLog)
  if (meta && meta.ok === false) {
    if (meta.reason === 'field not available') {
      return {
        ok: false,
        error: `field '${field}' is not in this case`,
        available: { regions: meta.regions, cellArrays: meta.cellArrays, pointArrays: meta.pointArrays },
        hint: 'cellArrays lists the fields ParaView exposes (multi-region readers expose the union); regions look like /fluid/internalMesh',
      }
    }
    if (meta.reason === 'region not available') {
      return {
        ok: false,
        error: `no such mesh region: ${meta.region}`,
        regions: meta.regions,
        hint: 'pass region="fluid" (or "solid"); the available regions are listed in regions',
      }
    }
    if (meta.reason === 'empty scene') {
      return {
        ok: false,
        error: 'empty scene: the selected mesh regions contain no cells',
        regions: meta.regions,
        available: meta.available,
        hint: 'multi-region cases need MeshRegions like /fluid/internalMesh; pass region="<name>" or check that the case actually has a mesh',
      }
    }
    if (meta.code === 'slice-empty' || meta.code === 'slice-outside') {
      return {
        ok: false,
        error: `${meta.reason} (axis ${meta.axis}${Array.isArray(meta.mesh) ? `, mesh ${meta.mesh[0]}..${meta.mesh[1]}` : ''}, metres)`,
        slice: { axis: meta.axis, at: meta.at, mesh: meta.mesh },
        hint: 'slice takes an axis and a coordinate in metres: slice: {axis: "y", at: 0.2}; leave at out and the plane goes through the middle of the mesh.',
      }
    }
    if (meta.code === 'crop-empty' || meta.code === 'crop-outside') {
      const want = Array.isArray(meta.requested) ? `requested ${meta.requested[0]}..${meta.requested[1]}` : ''
      const mesh = Array.isArray(meta.mesh) ? `mesh ${meta.mesh[0]}..${meta.mesh[1]}` : ''
      return {
        ok: false,
        error: `${meta.reason} (${meta.axis ? 'axis ' + meta.axis : 'one axis'}: ${want}${want && mesh ? ', ' : ''}${mesh}, metres)`,
        bounds: meta.bounds,
        meshBounds: meta.meshBounds,
        axis: meta.axis,
        requested: meta.requested,
        mesh: meta.mesh,
        hint: 'bounds select by cell centre, in metres. On a flat (2D) case the through-thickness extent is zero or one cell: write that axis as a plane inside the mesh (z=[z0,z0], or z=[0,0]) and the whole thickness is shown; a box that misses the cell-centre plane selects nothing. meshBounds gives the limits to use.',
      }
    }
    return { ok: false, error: meta.reason || 'render failed', meta }
  }
  if (!pvRun.ok) {
    return { ok: false, ...pvFailure(pvRun.tried) }
  }
  if (r && r.ok && existsSync(out)) {
    return {
      ok: true, path: out, case: dir, field, time_step: step, time: meta ? meta.time : null,
      ...(meta && meta.decomposed ? { decomposed: true, note: 'rendered straight from processor*/ with CaseType="Decomposed Case" — a picture does not need reconstructPar' } : {}),
      region: region || null, regions: meta && meta.regions, cells: meta && meta.cells, view: shownPreset,
      ...(slice.axis ? { slice: (meta && meta.slice) || { axis: slice.axis, at: slice.at, cells: null }, sliceNote: slice.note } : {}),
      ...(cfg && cfg.paraviewPython && pvRun.pv && pvRun.pv !== cfg.paraviewPython ? { renderBackend: pvRun.pv, backendNote: `paraviewPython (${cfg.paraviewPython}) could not render headless; this frame was rendered with ${pvRun.pv}` } : {}),
      ...(crop.box ? { crop: meta && meta.crop ? meta.crop : { bounds: crop.box, cells: null } } : {}),
      ...(meta && meta.crop && Array.isArray(meta.crop.flatAxes) && meta.crop.flatAxes.length
        ? { projectedAxes: meta.crop.flatAxes, cropNote: `the box was flat on ${meta.crop.flatAxes.join(', ')}: the whole thickness along that axis is shown` }
        : {}),
      ...(boundsError ? { boundsError, boundsHint: 'the mesh bounds could not be read, so an "auto" view fell back to custom' } : {}),
      // A slice already reframes the picture, so the aspect hint would be noise there.
      ...(aspectHint(bounds, crop.box || slice.axis, zoom) ? { hint: aspectHint(bounds, crop.box || slice.axis, zoom) } : {}),
    }
  }
  return { ok: false, error: 'render failed', log: String(log || '').slice(-1200) }
}

const PV_STL_SCRIPT = `import sys
from paraview.simple import *

stl, out = sys.argv[1], sys.argv[2]
def num(s, d):
    try:
        return float(s[1:]) if s.startswith('n') else float(s)
    except Exception:
        return d
az = num(sys.argv[3] if len(sys.argv) > 3 else 'n0', 0.0)
el = num(sys.argv[4] if len(sys.argv) > 4 else 'n0', 0.0)
zoom = num(sys.argv[5] if len(sys.argv) > 5 else 'n1', 1.0)
r = OpenDataFile(stl)
r.UpdatePipeline()
view = GetActiveViewOrCreate('RenderView')
Show(r, view)
view.ViewSize = [1200, 900]
ResetCamera(view)
cam = view.GetActiveCamera()
cam.Azimuth(az)
cam.Elevation(el)
cam.Zoom(zoom)
Render()
SaveScreenshot(out, view, ImageResolution=[1200, 900])
print('DONE', out)
`

export async function doRenderStl(cfg, args) {
  const stl = resolveCase(cfg, args.stl_path || args.stlPath)
  if (!stl || !existsSync(stl)) return { ok: false, error: 'stl not found: ' + stl }
  const base = join(tmpdir(), 'ofwb-stl-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5))
  const script = base + '.py'
  const out = join(dirname(stl), '.stl_render_' + Date.now().toString(36) + '.png')
  try { writeFileSync(script, PV_STL_SCRIPT) } catch (e) { return { ok: false, error: 'cannot write render script: ' + (e.message || e) } }
  const runArgs = [script, stl, out, 'n' + (Number(args.azimuth) || 0), 'n' + (Number(args.elevation) || 0), 'n' + (Number(args.zoom) || 1)]
  const pvRun = await runPv(cfg, runArgs, () => existsSync(out))
  if (pvRun.ok) return { ok: true, path: out, stl, renderBackend: pvRun.pv }
  return { ok: false, error: 'stl render failed', ...pvFailure(pvRun.tried), log: pvRun.log.slice(-1200) }
}

// --- paper / document helpers ---

export const renderBlocks = (v) => (v && v.image ? [...textOut(v), { type: 'image', attachment: v.image }] : textOut(v))
const renderCompare = (v) => {
  const out = textOut(v)
  for (const r of [v && v.a, v && v.b]) if (r && r.image) out.push({ type: 'image', attachment: r.image })
  return out
}

export function makePresentation(ctx) {
// --- presentation helpers: inline images + tool-call cards ---
async function attachImage(result) {
  if (!result || !result.ok || !result.path || !existsSync(result.path)) return result
  try {
    const att = ctx.get('attachments')
    if (!att || typeof att.saveImage !== 'function') return result
    const ref = await att.saveImage({ data: readFileSync(result.path), mediaType: 'image/png', name: 'render.png' })
    return { ...result, image: ref }
  } catch (e) {
    return result
  }
}

const fmtDuration = (ms) => {
  if (ms == null) return ''
  const s = Math.round(ms / 1000)
  if (s < 60) return s + 's'
  const m = Math.floor(s / 60)
  if (m < 60) return m + 'm' + (s % 60) + 's'
  return Math.floor(m / 60) + 'h' + (m % 60) + 'm'
}
function fmtTable(headers, rows) {
  const all = [headers, ...rows]
  const widths = headers.map((_, i) => Math.max(1, ...all.map((r) => String(r[i] == null ? '' : r[i]).length)))
  const fmt = (r) => r.map((c, i) => String(c == null ? '' : c).padEnd(widths[i])).join('  ')
  return [fmt(headers), widths.map((w) => '-'.repeat(w)).join('  '), ...rows.map(fmt)].join('\n')
}

const RENDERS = {
  openfoam_check: (_args, v) => {
    if (!v || v.ok === false) return textOut(v)
    const f = v.findings || []
    if (!f.length) return [{ type: 'text', text: `check: ${v.path || ''} — no findings` }]
    const multi = f.some((x) => x.region)
    const body = multi
      ? fmtTable(['REGION', 'SEVERITY', 'RULE', 'TITLE'], f.map((x) => [x.region || '(case)', x.severity || '', x.rule || '', x.title || '']))
      : fmtTable(['SEVERITY', 'RULE', 'TITLE'], f.map((x) => [x.severity || '', x.rule || '', x.title || '']))
    const fixes = f.map((x, i) => `  ${i + 1}. ${x.fix || ''}`).join('\n')
    return [{ type: 'text', text: `check: ${v.path || ''} — ${f.length} finding(s)\n\n${body}\n\nfixes:\n${fixes}` }]
  },
  openfoam_run_list: (_args, v) => {
    if (!v || v.ok === false) return textOut(v)
    const runs = v.runs || []
    if (!runs.length) return [{ type: 'text', text: 'runs: none' }]
    const rows = runs.map((r) => [r.runId || '', r.status || (r.running ? 'running' : ''), fmtDuration(r.durationMs), r.lastTime == null ? '' : r.lastTime, r.command || ''])
    return [{ type: 'text', text: `runs: ${runs.length}\n\n${fmtTable(['ID', 'STATUS', 'TIME', 'LAST TIME', 'COMMAND'], rows)}` }]
  },
  openfoam_mesh_verify: (_args, v) => {
    if (!v || v.ok === false) return textOut(v)
    const m = v.metrics || {}
    const rows = Object.entries(m).map(([k, val]) => [k, typeof val === 'object' ? JSON.stringify(val) : String(val)])
    const head = `mesh verify: ${v.pass === true ? 'PASS' : v.pass === false ? 'FAIL' : '?'}`
    const regions = Array.isArray(v.regions) && v.regions.length > 1
      ? '\n\n' + fmtTable(['REGION', 'VERDICT', 'CHECKS'], v.regions.map((r) => [r.region, r.pass ? 'Mesh OK' : r.failedChecks ? `${r.failedChecks} failed` : 'no Mesh OK', r.command]))
      : ''
    const warn = v.warnings && v.warnings.length ? '\n\nwarnings:\n' + v.warnings.map((w) => '  - ' + w).join('\n') : ''
    const sug = v.suggestions && v.suggestions.length ? '\n\nsuggestions:\n' + v.suggestions.map((s, i) => `  ${i + 1}. ${s}`).join('\n') : ''
    return [{ type: 'text', text: `${head}${regions}\n\n${fmtTable(['METRIC', 'VALUE'], rows)}${warn}${sug}` }]
  },
  openfoam_solve_verify: (_args, v) => {
    if (!v || v.ok === false) return textOut(v)
    const m = v.metrics || {}
    const rows = [
      ['state', v.state || (m.finished ? 'finished' : '?')],
      ['decision', v.decision || '?'],
      ['time', m.lastTime == null ? '?' : String(m.lastTime)],
      ['steps', m.timeSteps == null ? '?' : String(m.timeSteps)],
      ['residual floor', m.residualFloor == null ? '?' : String(m.residualFloor)],
      ['diverged', m.diverged ? 'yes' : 'no'],
      ['seconds/step', m.secondsPerStep == null ? '?' : Number(m.secondsPerStep).toFixed(3)],
      ['ETA', m.eta || '-'],
    ]
    const reasons = (v.reasons || []).length ? '\n\nreasons:\n' + v.reasons.map((r) => '  - ' + r).join('\n') : ''
    const errors = (m.errors || []).length ? '\n\nerrors:\n' + m.errors.map((e) => '  - ' + e).join('\n') : ''
    return [{ type: 'text', text: `${fmtTable(['FIELD', 'VALUE'], rows)}${reasons}${errors}` }]
  },
  openfoam_usage_report: (_args, v) => {
    if (!v || v.ok === false) return textOut(v)
    const called = Array.isArray(v.called) ? v.called : []
    const rows = called.slice(0, 30).map((c) => [c.name, String(c.count), c.failed ? String(c.failed) : ''])
    const head = `calls: ${v.calls ?? 0} | used: ${called.length} | unused: ${(v.unused || []).length}`
    if (!rows.length) return [{ type: 'text', text: head + '\n\n(nothing called yet)' }]
    return [{ type: 'text', text: `${head}\n\n${fmtTable(['TOOL', 'CALLS', 'FAILED'], rows)}` }]
  },
}

  return { attachImage, renderBlocks, renderCompare, RENDERS, fmtTable, fmtDuration }
}
