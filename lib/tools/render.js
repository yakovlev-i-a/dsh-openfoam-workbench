import { doRender, renderBlocks } from '../presentation.js'

export default function renderTools({ cfg, attachImage }) {
  return [
  // --- tool: render a case (pvpython) ---
  {
    name: 'openfoam_render',
    description: 'Off-screen render one frame of a case with pvpython to PNG. DISPLAY is removed, the configured pvpython is tried first and then every discovered build (a ParaView 5.x GLX build aborts headless and is skipped for a 6.x EGL one; the reply names the backend actually used), xvfb-run only as the last resort. Optional field colors it, time_step picks a step (-1 = the last written time) and bounds crops the frame to a box so a seam inside a long domain is readable; multi-region cases render every region (or pass region="fluid"). The camera defaults to an orthographic view along the normal of a plate-like mesh (a 2.8 x 58.2 x 0.2 mm domain is otherwise rendered as a line) and to perspective fitted to the bounds otherwise; view/azimuth/elevation/zoom override it. Fails loudly on an empty scene or an unknown field instead of returning a blank PNG.',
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
        bounds: {
          type: 'array',
          description: 'Crop the picture to a box, in metres: [[x0,y0,z0],[x1,y1,z1]] (a flat list of six numbers works too). The camera is then fitted to the crop, which is the only way to read a seam, a front or a 1 mm band inside a 58 mm domain: zoom magnifies the whole fit and past ~8 clips the geometry. The box is clipped to the mesh, and on a flat (2D) case an axis written as a plane (z=[0,0] or [z0,z0]) shows the whole thickness instead of selecting nothing. Fields that exist only after refinement (cellLevel) are found across all written times, not just the first.',
          items: { type: 'number' },
        },
      },
      required: ['case_path'],
    },
    output: { schema: { type: 'object' }, render: (_a, v) => renderBlocks(v) },
    timeoutMs: 360000,
    isConcurrencySafe: () => false,
    execute: async (args) => attachImage(await doRender(cfg, args)),
  },
  ]
}
