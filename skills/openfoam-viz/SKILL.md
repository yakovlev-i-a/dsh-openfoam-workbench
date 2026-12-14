---
name: openfoam-viz
description: Generate diagnostic and publication figures from an OpenFOAM case — mesh overview, |U|/p contours, streamlines, y+ map, residual/probe histories — with publication styling (horizontal colorbar, readable fonts, aspect, zoom). Use when you need to see or present a run's flow field.
---

# openfoam-viz

## Figures to make (per case)
- mesh overview (full domain + zoomed near-wall)
- `|U|` contour and `p` contour at the latest non-zero time
- streamlines on a midplane
- y+ map on no-slip walls
- residual history (matplotlib)
- probe/line traces or forceCoeffs history, if configured

## Key rule: what needs GL
- **No GL needed**: probe/forceCoeffs/QoI history → `openfoam_plot` on the `.dat`/`.csv` a function object wrote; a solver log's residual history → `openfoam_residual_series`. Both need no GL; `openfoam_plot` needs `python3` + `matplotlib` and writes the PNG, the script and the data together.
- **Needs GL**: field contours, streamlines, mesh views → `openfoam_render` (pvpython). ParaView 6.x renders off-screen headless (no DISPLAY); legacy 5.x GLX builds need xvfb or an OSMesa/EGL build.
- Fallback when GL is unavailable: `foamToVTK` the case and hand the VTK files to the user, or plot line/probe data with matplotlib.
- **A quantity over many times is not a picture**: do not loop over times with
  `foamToVTK` or per-time tool calls. Read the case with pvpython's OpenFOAM reader and
  `CaseType = 'Decomposed Case'` — it opens `processor*/<time>/` in place (no
  `reconstructPar`, no copy) and one reader serves every time step. Measured: 2904 layers
  in 68 s (≈23 ms per step) on a 32-partition case. `openfoam_vtk` is for handing files to
  someone, and `openfoam_render` is for one frame.

## Camera: a plate is not a 3D box

`zoom` magnifies the **fit**, it does not select a window: on a 2.8 x 58.2 x 0.2 mm plate a 1.5 mm seam is a few pixels wide, and `zoom` above ~8 fills the frame with cut faces. For a detail pass `bounds: [[x0,y0,z0],[x1,y1,z1]]` — the render keeps the cells inside the box, fits the camera to them, and reports `crop.cells`; the tool also says so by itself when the domain is a strip (aspect above 5) and no crop was given.

A field the reader does not list (`cellLevelField` exists only from the first refinement) is read from its file, and the default time is the **last written one** — a transient case at `t=0` is uniform initial data, which is why a render of "the current state" used to look empty.
`openfoam_render` has a `view` preset, and for thin domains it is the difference
between a picture and a line:

- `view: "xy" | "xz" | "yz"` — orthographic, looking down the remaining axis,
  fitted to the frame. This is what a 2D/plate case needs (0.2 mm thick and
  58 mm long: perspective plus a fitted camera renders it as a 300 px strip).
- `view: "auto"` (default) — picks the orthographic preset when the mesh is a
  plate (smallest extent ≤ 2 % of the largest) and perspective otherwise.
- `view: "custom"`, or any non-zero `azimuth`/`elevation` — perspective,
  rotated around the fitted frame. `azimuth` spins around the up-axis,
  `elevation` tilts up/down.
- `zoom` multiplies the camera distance **after** the fit: 1 shows the whole
  mesh, 2 twice as large, 0.5 twice as far. It is not a field-of-view angle, and
  values above ~8 clip the domain.
- multi-region cases: `region="fluid"` renders one region, otherwise every
  region is drawn; a solid and a fluid at different scales need separate
  renders, not one frame.

## A surface hides what is inside: slice, do not tilt

A hot body inside a box renders as a uniformly cold box, and no camera angle, zoom
or colour map reaches it — the outer boundary is all the camera sees. `slice: "y"`
cuts the case with a plane through the middle (`{axis: "y", at: 0.2}` for a
coordinate, `"y:0.2"` also works) and colours the cut, so the body appears at once;
the reply reports `slice.cells` and the view follows the plane. For a channel a
slice across the flow is the readable picture; a lengthwise slice shows the growth
of the boundary layer.

Do **not** hand-write pvpython for this. Three traps bit one session: a distribution
ParaView 5.x crashes headless at the X11 render window (`/opt` 6.x works), `ColorBy`
changed between 5.x and 6.x, and a script written to `/tmp` by one command is gone
by the next. `openfoam_render` already picks a working backend and reports which.

## A table is a plot, not a script

When the data already exists as a table (`.dat` with a `# Time Cd Cl` header, or
CSV), use `openfoam_plot` instead of writing another `plot_*.py`:

- `series: [{path, x, y, label}]` overlays curves; `panels: [[0],[1]]` stacks them;
  `axis: "right"` puts a second quantity on the right axis; `xscale`/`yscale: "log"`
  and `title`/`xlabel`/`ylabel`/`panelTitles` cover the labels.
- A column is addressed by name or 0-based index; the error lists the columns when
  the name does not exist.
- The PNG, a generic Agg script and the JSON data it read are written next to
  `out_path`; with a workspace root it also records one `postprocessing/figures.md`
  entry (`note` = shows, `caveat` = what it does not show). Pass `casePath` so
  relative series paths resolve against the case.
- Use `bash` + python3 only for what the tool does not model: annotations, arrows,
  inset axes, or a non-table transform. Do not rebuild the header parser by hand.
- Before plotting two curves as "the same", run `openfoam_compare_series`: it
  interpolates both onto their shared x grid and returns RMS, bias, max|d|,
  relative RMS and the peak shift, with a match/drift verdict at a threshold.

## Styling (publication quality)
- horizontal colorbar: `position_y ≈ 0.05`, `height ≈ 0.04`, `width ≈ 0.5` — never vertical/default.
- fonts: title ≥ 16, labels/ticks ≥ 14.
- window: `(1600, 900)` for wide/channel geometry, `(1600, 1200)` for tall/square.
- zoomed-feature plots: `zoom 1.5–2.5` after the fit (`openfoam_render`).
- one colormap per field across the whole set, and identical `clim` across cases in one comparison panel.

## Data hygiene
- plot the latest **non-zero** time, not `0/`.
- decimate very large meshes for visualization only (never for QoIs).
- never plot a field that does not exist at that time.
- never invent reference data — skip the comparison series if no reference exists.

## Before you believe a blank or squashed image
- A single row of pixels usually means the camera looks edge-on at a plate — set
  `view` to the plane you care about instead of tilting the perspective camera.
- An empty frame usually means the time step has no field, the field name is
  wrong, or the region was not written — the tool says which, read the message.

## Tools
`openfoam_render` (pvpython), `openfoam_plot` (tables → PNG + `figures.md`), `openfoam_compare_series` (RMS/bias/peak shift), `openfoam_residual_series`, `openfoam_profile`, `openfoam_fo_series`, `bash` + `python3` only for a plot no tool covers, `read_image` to judge the rendered PNGs.
