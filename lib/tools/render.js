import { copyFileSync, mkdirSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative } from 'node:path'
import { doRender, renderBlocks } from '../presentation.js'
import { resolveCase } from '../runtime.js'
import { findWorkspaceRoot } from '../workspacepaths.js'
import { recordFigure } from '../figures.js'

/**
 * Persist a rendered frame and record its provenance. `openfoam_render` draws into
 * a temp directory on purpose (a production case may be read-only, and stray PNGs
 * end up in time directories), so a figure becomes a kept artifact only when the
 * caller names a path — and only then is there something to document.
 */
function saveFigure(cfg, args, out) {
  if (!out || !out.ok || !args.out_path) return out
  const caseDir = out.case || resolveCase(cfg, args.case_path || args.casePath)
  const wsRoot = findWorkspaceRoot(caseDir)
  const target = isAbsolute(args.out_path) ? args.out_path : join(wsRoot || caseDir, args.out_path)
  try {
    mkdirSync(dirname(target), { recursive: true })
    copyFileSync(out.path, target)
  } catch (e) {
    return { ...out, out_path: target, outError: `could not save ${target}: ${String(e.message || e)}` }
  }
  const next = { ...out, path: target, out_path: target }
  const rec = wsRoot
    ? recordFigure(wsRoot, {
        // The entry is named after the file, so a second render of the same case
        // and time replaces its own entry instead of stacking anonymous lines.
        name: relative(wsRoot, target) || basename(target),
        files: [relative(wsRoot, target)],
        casePath: relative(wsRoot, caseDir) || '.',
        time: out.time,
        field: out.field,
        shows: args.note,
      })
    : null
  if (rec) next.figureRecord = { file: rec.file, name: rec.name, files: rec.files }
  else if (wsRoot) next.figureNote = 'no postprocessing/figures.md in this workspace: run openfoam_workspace_init to record figures'
  return next
}

export default function renderTools({ cfg, attachImage }) {
  return [
  // --- tool: render a case (pvpython) ---
  {
    name: 'openfoam_render',
    description: 'Off-screen render one frame of a case with pvpython to PNG. DISPLAY is removed, the configured pvpython is tried first and then every discovered build (a ParaView 5.x GLX build aborts headless and is skipped for a 6.x EGL one; the reply names the backend actually used), xvfb-run only as the last resort. Optional field colors it, time_step picks a step (-1 = the last written time), slice cuts the case with a plane so what is inside the domain is visible (a hot body in a box, a channel cross-section) and bounds crops the frame to a box so a seam inside a long domain is readable; multi-region cases render every region (or pass region="fluid"). The camera defaults to an orthographic view along the normal of a plate-like mesh (a 2.8 x 58.2 x 0.2 mm domain is otherwise rendered as a line) and to perspective fitted to the bounds otherwise; view/azimuth/elevation/zoom override it. The frame lives in a temp directory; pass out_path to keep a copy in the workspace, and it is recorded in postprocessing/figures.md with the note. Fails loudly on an empty scene or an unknown field instead of returning a blank PNG.',
    parameters: {
      type: 'object',
      properties: {
        case_path: { type: 'string' },
        field: { type: 'string', description: 'Cell/point field to color by (e.g. T / U / p). Unknown fields return the list of available ones.' },
        region: { type: 'string', description: 'Render one mesh region of a multi-region case (e.g. fluid); by default all regions are shown.' },
        time_step: { type: 'number', description: '0-based step index, or -1 (default) for the last written time. The reply names the time that was rendered, because an index is not a time.' },
        view: { type: 'string', description: 'Camera preset. "xy" / "xz" / "yz" looks orthographically down the remaining axis and fits the frame; "auto" (default) picks that preset when the mesh is a plate (one extent under 2 % of the largest) and perspective otherwise; "custom" forces perspective and honours azimuth/elevation.' },
        azimuth: { type: 'number', description: 'Rotate the camera around its up-axis, in degrees. With view="custom" (or "auto" on a non-plate mesh) only; an explicit non-zero value disables the preset.' },
        elevation: { type: 'number', description: 'Tilt the camera up or down, in degrees. Same rule as azimuth.' },
        zoom: { type: 'number', description: 'Multiplier for the camera distance after the fit: 1 shows the whole mesh, 2 shows it twice as large, 0.5 twice as far. Values above ~8 clip the domain.' },
        slice: {
          description: 'Cut the case with a plane and colour the cut: "x", "y" or "z" through the middle, or {axis, at} with a coordinate in metres ("y:0.2" also works). This is the way to see what is *inside* the domain — a hot body inside a box, a channel cross-section, a flame front — because an outer surface hides everything behind it and no camera angle helps. The view follows the plane unless view is given explicitly.',
          anyOf: [
            { type: 'string', enum: ['x', 'y', 'z'] },
            { type: 'object', properties: { axis: { type: 'string', enum: ['x', 'y', 'z'] }, at: { type: 'number', description: 'Plane coordinate in metres; omitted = the middle of the mesh.' } }, required: ['axis'] },
          ],
        },
        bounds: {
          type: 'array',
          description: 'Crop the picture to a box, in metres: [[x0,y0,z0],[x1,y1,z1]] (a flat list of six numbers works too). The camera is then fitted to the crop, which is the only way to read a seam, a front or a 1 mm band inside a 58 mm domain: zoom magnifies the whole fit and past ~8 clips the geometry. The box is clipped to the mesh, and on a flat (2D) case an axis written as a plane (z=[0,0] or [z0,z0]) shows the whole thickness instead of selecting nothing. Fields that exist only after refinement (cellLevel) are found across all written times, not just the first.',
          items: { type: 'number' },
        },
        out_path: {
          type: 'string',
          description: 'Save a copy of the PNG here and record it in postprocessing/figures.md. Relative resolves against the workspace root (or the case when no workspace is found). Without it the frame stays in a temp directory and nothing is documented.',
        },
        note: {
          type: 'string',
          description: 'One line on what the figure shows (and what it does not) — written beside the file in figures.md. A missing note is recorded as "— (no note)" so the gap stays visible.',
        },
      },
      required: ['case_path'],
    },
    output: { schema: { type: 'object' }, render: (_a, v) => renderBlocks(v) },
    timeoutMs: 360000,
    isConcurrencySafe: () => false,
    execute: async (args) => attachImage(saveFigure(cfg, args, await doRender(cfg, args))),
  },
  ]
}
