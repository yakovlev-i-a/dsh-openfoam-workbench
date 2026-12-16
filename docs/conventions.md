# Case conventions, multi-region cases, case libraries

How the tools treat a case on disk. All of it is enforced by the tools, not by
the prompt.

- **`<case-dir-name>.foam`** — `clone_tutorial`, `mesh_plan`, `run`,
  `run_solver_async` and `render` create the ParaView entry file named after the
  case directory; `case.foam` is never accepted or written. `inspect_case` reports
  `foamFile` and every other `.foam` in `foamFiles`, and `check` warns about a
  stray `case.foam` — the usual souvenir of a case copied from an older one, or of
  a render helper an older build wrote into the case directory.
- **Relative paths** — a relative `casePath` resolves against the session
  workspace (the working directory DSH reports for the session); only when DSH
  reports no directory does it fall back to the process cwd. Absolute paths always
  work. There is no configured case-root list: the workspace is the one tree the
  plugin searches and writes in, and a case elsewhere is addressed by an absolute
  `casePath`. Run records and logs live in `<case>/.openfoam-runs` unless
  `runsDir` pins a directory.
- **Geometry-scale gate** — `mesh_plan` and `check` compare the bounding box with
  `scaleAskAbove` (default `0.1` m). Above it the result carries a
  language-neutral `needs_input` payload (`{kind, ask, data, options: [{id,
  label}]}`) rendered as a QUESTION block; the agent asks with
  `ask_user_question` in the user's language (`CORE.md` `{{language}}`) and
  continues only after the answer. `scaleAskAbove: 0` disables it.

## Multi-region (CHT) cases

A multi-region case (`foamMultiRun`, `chtMultiRegionFoam`, `system/<region>/…`)
is understood end to end, not treated as a broken single-region case:

```text
inspect_case        -> regions, regionSolvers, per-region fields/patches
read_dict           -> "fluid/fvSchemes", "system/fluid/…", "0/fluid/T", or region="fluid"
mesh_verify         -> checkMesh -region <r> per region, verdict from checkMesh itself
run / run_async     -> mpirun -np N foamMultiRun (whitelisted launcher)
solve_verify        -> t, steps, s/step, ETA, RUNNING | finished, no false divergence from the sigFpe banner
run_watch           -> the same verdict, but blocks until the run leaves RUNNING/STALLED
render              -> every mesh region (or region="fluid"), errors on an empty scene
plot                -> .dat/.csv series, overlays/panels, left/right axis, PNG + script + data recorded
compare_series      -> two histories on a common grid: RMS, bias, max|d|, relative RMS, peak shift
interface_check     -> two CHT patch surfaces: face count, area, normals, gap, 1:1 vs mapping
```

`mesh_verify` takes its verdict from what checkMesh prints (`Mesh OK.` /
`Failed N mesh checks.`) and reports the stricter workbench thresholds (aspect
ratio, non-orthogonality, skewness) as warnings. The doctor is region-aware too:
it reads `system/<r>/fvSchemes|fvSolution`, `0/<r>/*` and `constant/<r>/*`, tags
every finding with its region, and accepts `region="<name>"`. `checkMesh
-allRegions` does not exist in OpenFOAM.org — the per-region call is the only
honest one.

## A comment that contradicts the value

A dictionary copied from another case carries that case's assumptions as prose:
`maxDeltaT 1e-4;   // cap for u = 0.5 m/s`. The user asks for a different value,
and the note suddenly argues with them. It has no authority — it is a claim about
another geometry, another speed, another month. The user's value wins.

`openfoam_dict_set` therefore reports the comment attached to the entry it just
edited (inline on the line, or the unbroken `//` block directly above it) and
takes `comment`:

| `comment` | effect |
|---|---|
| `keep` (default) | the note stays; the reply says it no longer matches |
| `drop` | the note is deleted — a stale note is worse than no note |
| `append` | every original word stays, plus `(was 1e-4; changed by openfoam_dict_set to 5e-5)` |

A change that touched the comment stores a snapshot of the previous file, so
`openfoam_dict_undo` restores the note as well as the value. A `// *****` banner
is structure, not a note, and a comment separated by a blank line belongs to the
file rather than to the entry below it.

## What a function object already wrote

A case often holds the answer in `postProcessing/` long before anybody
post-processes it: `surfaceFieldValue` fluxes, `forceCoeffs`, `probes`,
`wallShearStress`, `graph`/`sets` lines. `openfoam_fo_series` reads those `.dat`
files directly — no utility, so it works on a read-only, decomposed or reacting
multi-region case whose physics `foamPostProcess` cannot construct:

```text
fo_series(casePath, function: "inletFlux")          -> columns + series
fo_series(casePath, function: "inletFlux", field: "sum(phi)", from: 0.5)
fo_series(casePath, function: "forces", format: "csv", maxPoints: 500)
fo_series(casePath)                                 -> what exists under postProcessing/
```

Two traps this tool removes: a restart writes a new `<startTime>` directory, so a
naive reader sees three short series instead of one history (`fo_series` merges
them and the later start time wins on a repeated time), and `foamPostProcess
-func` puts the *case's* dictionaries in scope — `-dict` only changes which
dictionary is read, not that `system/functions` and `#includeFunc` are loaded.
For a line profile `graph`/`sets` is the writer that works: OpenFOAM 14 spells the
uniform sample line `type lineUniform` (v13 and earlier: `type uniform`).

## Copying and cleaning a series

`openfoam_case_clone` duplicates a case — the mother of a series, a reference
run, a colleague's case — from anywhere readable into the session workspace (the process cwd when DSH reports none), carrying
`0/`, `constant/` and `system/` and never `processor*`, `.openfoam-runs`, `VTK`
or logs; `times: true` adds the numeric time directories and `postProcessing/`.
`openfoam_clean` takes `cases: [...]` for the whole series: one dry run, one
summary, a per-case verdict, and a read-only or missing case does not abort the
rest. A bare mesh directory (a script wrote `constant/polyMesh`, no case around
it) goes to `openfoam_mesh_verify(polyMeshPath)` — a temporary skeleton links the
mesh in, so checkMesh runs both region- and flag-wise as usual and the caller's
directory is only read.

## Case libraries (custom `.so`)

A case can ship its own compiled library — a custom `fvMeshTopoChanger`, an
`fvOption`, a boundary condition — and list it in `system/controlDict`:

```text
libs ("libamrTopoChanger.so");
```

OpenFOAM loads those with `dlopen()`, so the file must be on the loader path of
the process that creates the mesh. That path derives from `FOAM_USER_LIBBIN`,
which depends on `$USER`: a case built with a stripped environment (`env -i …`)
installs into `~/OpenFOAM/-<version>/platforms/…`, while the same command from a
normal shell looks in `~/OpenFOAM/<user>-<version>/platforms/…`. The solver then
stops with `dlopen error` or `Unknown fvMeshTopoChanger type`, naming neither the
library nor the directory.

Three tools close that gap:

- **`libPaths`** (`run`, `run_solver_async`, `field_stats`, `solver_build`) —
  directories prepended to `LD_LIBRARY_PATH`, e.g.
  `libPaths: ["/home/me/OpenFOAM/-14/platforms/linux64GccDPInt32Opt/lib"]`.
- **`env`** — the same explicitly: `{LD_LIBRARY_PATH: "…:…"}`, plus any name matched by
  the built-in safe prefixes (`FOAM_*`, `OMP_*`, `MPI_*`, `HYDRA_*`, `SLURM_*`, …) or by
  the `envAllow` setting (exact name, `PREFIX_`/`PREFIX*`, or `/regex/`), so a case can
  pass its own switches (`AMR_PROTECT_SEAM=1`) without a shell wrapper. The values are
  exported as data, and `LD_PRELOAD`, `LD_AUDIT`, `PATH`, `BASH_ENV` and the other loader
  and shell hooks are refused even when `envAllow` would match them, because they would
  let a call choose the code that runs.
- **`solver_build(libbin=…)`** — install a library where the run can reach it
  (overrides `FOAM_USER_LIBBIN` for `wmake`). Without it the build reports the
  resolved target and refuses up front when that directory is not writable.

`check` resolves every `libs (…)` entry against `FOAM_LIBBIN`, `FOAM_USER_LIBBIN`
and the `~/OpenFOAM/*/platforms/*/lib` trees; `case-library-missing` names the
directory that does hold the library plus the exact `libPaths` call.
`diagnose_error` recognises the `dlopen` / `Unknown fvMeshTopoChanger type`
messages and points at the same fix. Background runs keep the extra environment in
their registry entry, so `run_list` / `solver_status` / `solve_verify` still track
them.

## 2D cases and the `empty` axis

A 2D case is one cell thick along one axis, and the two patches on that axis are
`empty`. Nothing can flow across them — and that is exactly what makes a 2D case
easy to break silently: a velocity that points along the `empty` axis carries zero
flux, continuity is then satisfied by definition, every residual falls to 0 and
the run reaches `End` looking healthy while the domain has no through-flow at all.

Two checks cover it, and they are complementary:

- **`check`** raises `vector-along-empty-axis` (error) *before* a run: it reads
  which axis the `empty` patches are normal to from the patch geometry, then looks
  for a vector field with a component along it.
- **`flow_check`** raises `inlet-without-flux` (error) *after* a write: it sums the
  boundary `phi` per patch from the written field files and compares it with what
  each velocity condition intends. Read-only — no utility runs, nothing is written
  into the case, and a decomposed case is summed over `processor*/`.

Both work for single- and multi-region cases; a compressible or reacting case is
allowed a mass imbalance up to 5 % (density and composition change store mass in
the domain), an incompressible one must balance to a fraction of a percent.

The same failure exists without an `empty` axis: an inlet whose velocity lies *in*
the plane of its own patch pushes nothing through it. `check` therefore also runs
`inlet-parallel-to-patch` (warn) on every `fixedValue`-style velocity inlet — it
takes the patch normal from the face geometry and reports the angle, e.g. "patch
inlet: U is 90.0° from the patch normal". `flow_check` remains the authoritative
answer, because only the written flux knows what the mesh really saw.

## Adaptive refinement (AMR)

A refiner is the one piece of a case that can be wired up wrongly and still run:
the mesh stays coarse, the level field stays flat, and nothing is printed. `check`
reports four things about it, grounded in the sources of both flavours
(`src/fvMeshTopoChangers/refiner/refiner_fvMeshTopoChanger.C` in org 14,
`src/dynamicFvMesh/dynamicRefineFvMesh/dynamicRefineFvMesh.C` in com v2606):

| rule | severity | what it means |
|---|---|---|
| `amr-required-key-missing` | error | org reads `refineInterval`, `maxCells`, `nBufferLayers`, `dumpLevel` with `lookup()`; com reads eight keys with `get<>()` — a missing one is a startup fatal |
| `amr-without-pcorr` | warn | after refinement the flux violates continuity; the solver's `pcorr` entry is what repairs it |
| `amr-correct-fluxes-method` | error | in org the second entry of a pair is a *method* and only `none`/`NaN` exist |
| `amr-refinement-zone-missing` | warn | a `refinementRegions` `cellZone` that neither the mesh nor a `topoSet` action creates refines nothing |

The two flavours mean different things by the same pair: in com
`(phi U)` names the velocity field the flux is reinterpolated from, and
`correctFluxes` is mandatory. Copying a dictionary between flavours inverts it.
The procedure itself (which selector, how to prove refinement happened, cost and
restart) is the `openfoam-amr` skill.

## Radiation

Radiation is the physics with the quietest failure mode in the whole of
OpenFOAM: a `radiationProperties` with no `radiation` entry in
`constant/fvModels` selects a model that is never constructed, so the run
completes, the temperatures look plausible and the intensity field stays at the
zero it was initialised with. `check` reports four things about it:

| rule | severity | what it means |
|---|---|---|
| `radiation-properties-missing` | error (org) / warn (com) | the fvModel exists and the dictionary does not: org opens it with `MUST_READ` and stops, com prints "Radiation model not active" and runs without radiation |
| `radiation-not-solved` | warn | the dictionary names a model and no fvModel instantiates it |
| `radiation-fvdom-angles-missing` | error | `nPhi`/`nTheta` are read with `lookup<label>`; a missing one is fatal during construction |
| `radiation-bc-not-in-this-flavour` | error | `specularRadiation` is a com boundary only; `MarshakRadiation*` is a `G` boundary and does not fit `fvDOM`'s `IDefault` |

The switch is the fvModel, not a key in the dictionary: org-14 has no
`radiation on` line any more. The set-up itself — model choice by optical
thickness, the dictionary, the boundary per model, and how to prove radiation is
really on — is the `openfoam-radiation` skill.

## A mesh that arrived with every patch typed `patch`

A mesh produced outside OpenFOAM — from an STL, from another code — often types
every patch `patch`, so an inlet behaves as a wall and a wall as a free boundary.
`openfoam_patch_set_type` retypes named patches in
`constant/[<region>/]polyMesh/boundary`: preview by default, `.bak` on write,
exactly one line changed per patch, and a report of the patches that already
carried the type and of names that do not exist. It edits the **mesh** only — the
field boundary conditions in `0/` still have to match, which is why the reply ends
with "run `openfoam_check`".

## Reacting cases

`check` reads `constant/[<region>/]chemistryProperties`, the `PIMPLE` limiters in
`system/[<region>/]fvSolution` and the species convection in `fvSchemes`. It warns
about loose ODE tolerances (absTol above 1e-8, relTol above 1e-4), a missing
`initialChemicalTimeStep`, a missing `alphaY` (the composition limiter is then off)
and `alphaTemp 1` (which means the temperature limiter is off, not "off the top of
the scale"), and it raises an **error** for unbounded species convection
(`div(phi,Yi_h) Gauss linear` gives negative mass fractions).

A limiter coefficient is the other half of that check. `limitedLinear k` returns
$\psi=\max(\min(2r/k,1),0)$, so $k=1$ is the *strongest* limiting and $k\to0$
tends to central differencing; at $k=0$ the scheme becomes a sign switch — central
where the gradient ratio is positive, upwind at every extremum. Because the family
still looks bounded, that setting uses to be mistaken for "accurate but safe".
`check` reports it as `chem-limiter-near-central` (warn) below 0.25, and the
`openfoam-schemes` skill explains the whole menu with the source references. A chemistry crash is
often a bare `signal 8` with no `FOAM FATAL` line at all — `openfoam_diagnose_error`
knows the `mpirun … exited on signal` form.

```text
openfoam_lts_report(run_id: "run…")   # or log_path: "stage1.log"
```

With local time stepping the clock and the flame are different clocks: `deltaT 0.1`
with `PIMPLE/maxDeltaT 1e-5` advances the gas 1e-5 s per clock step while the solid
advances 0.1 s. Nothing crashes, nothing warns, and a "1000 s" run can be 0.1 s of
flame. `openfoam_lts_report` sums the `Flow time scale` maxima, compares them with
the clock and with the observed step (`clockTime/steps`, because the dictionary is
edited between runs) and returns `ok | warn | fail` plus the effective flame time.

A run that stops writing closes its job. `runSnapshot` marks a run `stalled`
after ten minutes without log growth; the bridge then waits
`closeStalledAfterMinutes` (30 by default, `0` disables) and settles the job as
failed with the detail "no output for 30 min: the run is stalled (pid alive,
t=…)" plus the three ways out (`solver_status`, `solver_stop`, `run_watch`). The
record and the pid stay, so the agent wakes with a decision to make rather than
with a dead job.

Periodic checking is a scheduled task, never a timer inside the plugin. The live
profile also caps consecutive wake-ups (`tool-jobs: maxConsecutiveWakes: 6`), so a
run that crashes in a restart loop cannot wake the session forever.

## Setup mistakes that run to `End`

A case can be wrong in ways that no residual, no `End` and no picture reveals. Each
of these is a rule in `openfoam_check`, and each was reported from a real session
that lost hours to it:

| rule | what it catches |
| --- | --- |
| `chem-reaction-model-missing` | `chemistryProperties` and species fields, but neither `constant/reactionProperties` (org-14) nor `constant/combustionProperties` (com). The log says "Reaction model not active" once, then the species equations carry no source terms. |
| `fvmodels-dead-location` | `system/fvModels` or `system/fvOptions`. v14 opens `constant/fvModels`, falls back to `constant/fvOptions`, and stops — a file in `system/` is never read, not even `system/fvOptions`. |
| `fvmodels-wrapped` | Models wrapped in `fvModels { … }` inside `constant/fvModels`. `foamDictionary` parses it; the solver stops with "keyword type is undefined". |
| `source-volume-mode-absolute` | `semiImplicitSource` with `volumeMode absolute` and a value that looks volumetric. The dictionary number is divided by the **volume of the zone** (`Su = value/V_zone`), so a W/m³ figure is amplified by $1/V$ and the zone reaches equilibrium at once — the excess leaves as an acoustic wave. `specific` writes per m³. |
| `sample-set-legacy-type` | `sets { type uniform; }`. v14 registers `lineUniform`, `lineCell`, `lineFace`, `arcUniform`, `boxUniform`. |
| `decompose-subdomains-mismatch` | `numberOfSubdomains` different from the `processor*` directories that exist. `decomposePar` reads the dictionary, not `-np`. |
| `outlet-inletvalue-fresh` | `inletOutlet` at an outlet with `inletValue` equal to the fresh inlet mixture. Reverse flow then injects reactants into products and a second flame grows at the boundary a few milliseconds after a "clean" start. |
| `decompose-mesh-only-at-a-time` | A decomposition whose mesh sits only in `processor*/<time>/polyMesh`, with no `processor*/constant/polyMesh`. `decomposePar -time <t>` writes the mesh of that time and no constant mesh, so a solver starting from constant dies with `Cannot find file "points" in directory "polyMesh"` — and that is exactly what a restart on a refined or moving mesh does. Measured on a two-time case: `-time 0.5` gave only `processor0/0.5`, `-time 0.5 -constant` gave both. |

Two more facts a check cannot decide, so they live here:

- **The enthalpy reference is 298.15 K.** `janafThermo` integrates `hs` from the
  standard state, so the equilibrium enthalpy of a burner at 496 K is about
  $215456\ \mathrm{J/kg}$, not the value obtained from 0 K. `h = Su/|Sp|` for a
  `semiImplicitSource` on `h` must use that scale; an error of 10 % in the enthalpy
  moves the plateau by tens of kelvin and looks like physics.
- **A decomposition is not refreshed by `-time` alone.** Once `processor*/constant/polyMesh`
  exists it is not touched by a later `decomposePar -time <t>`, and when the mesh has moved
  into a time directory (AMR, a moving mesh) `-time` writes only `processor*/<t>/`. Pass
  `-constant` with the time, and `-force` when the partition changed:
  `decomposePar -time 5 -constant -force`.

- **`topoSetDict` in v14 wants a set type and a source.** Each entry needs
  `cellSet`/`cellZoneSet` (or another set type) plus a `source` (`boxToCell`,
  `setToCellZone`, …), and `boxToCell` also needs `action new;`. `topoSet` itself
  reports itself as superseded by `createZones` but still works.

## Reading your own sources

`openfoam_read_source`, `openfoam_source_search`, `openfoam_find_source`,
`openfoam_source_diff` and `openfoam_call_graph` default to the OpenFOAM installation. A library or solver you are developing lives in your
workspace, and those tools reach it with `root: "workspace"` (the configured
the session workspace, plus `allowedReadRoots`) — or with `root: "<path>"` when the path lies inside one of those roots.
Anything else is refused, because a read tool that accepts any absolute path is an
exfiltration surface rather than a convenience. The install scope keeps its own
resolver: it tries the install root before `src/`, which is why
`applications/modules/…` resolves without a prefix.

A library is inspected as a library: `openfoam_solver_inspect` reads `LIB = …` from
`Make/files` and then reports `kind: "library"`, every translation unit and which
one includes `NoRepository`, instead of looking for a pressure loop that a library
does not have. `openfoam_solver_build` verifies the `.so` afterwards (exists,
non-empty, dynamic symbols, no `not found` dependency) — `-help` does not exist for
a library, so the file is the evidence.

## Where the plugin keeps its state

Experience cards live in `~/.dsh/storages/openfoam-workbench/experience/` (or
`$DSH_HOME/storages/...`), and `usage.json` sits beside them. Both used to live
inside the installed package, so every update silently wiped the library; cards
found in the old `.experience/` directory are copied over once and never
overwritten. `openfoam_usage_report` shows this process's counts and the
cumulative ones from previous sessions.

## An axis profile is the answer to "did it move"

For a 1D or 2D case the field is a curve, not a number:

```text
openfoam_profile(casePath: "flame", field: "T", time: "1.0", time2: "1.2")
```

The tool places cells on the axis from the mesh (vertex centroids, so no written
`C` is needed), reads the values from the field files, and with `time2` adds
`compare.rms` between the curves and `compare.peak.shift`. Read them together: a
front that moved less than a cell and an `rms` of a few percent of the field
range means settled for that quantity — not for every quantity, and not on every
mesh. A coarse mesh damps oscillations and settles earlier, which is why the
profile is compared across meshes before a result is quoted (`openfoam-mesh-independence`).

## VTK for ParaView: which file is which time

`foamToVTK` names its files by a numeric index, not by time (`case_500.vtk` was
`t = 0.5 s` on one build, and a restart renumbers everything), so two pictures
from different times look interchangeable — a session compared them and did not
notice.

```text
openfoam_vtk(casePath: "case_4_1", fields: ["T", "CH4"], times: ":10,20:")
```

The tool converts (one `-region` per region — there is no `-allRegions`), asks
for time-named files where the build supports `-useTimeName`, and returns
`map: [{ time, file, path, patches }]` per region read from the conversion log
itself, so the answer holds either way. Two practical notes:

- a read-only case makes `foamToVTK` print every path and exit **0** without
  writing a byte; the tool therefore checks the files on disk and reports
  `reported N file(s) and wrote none of them` instead of success (`openfoam_case_clone`
  copies the case somewhere writable);
- a decomposed run keeps its times in `processor*/` until `reconstructPar`, and
  `-time` on a serial case with no such time selects nothing.

### Reading a quantity over thousands of times: let the reader do it

`openfoam_vtk` exists for the case where someone needs the *files*. It is the wrong
tool for a series: it writes a whole reconstructed copy of the case, and a decomposed
run of 2904 times with 32 partitions would also mean parsing ~93 000 ASCII field files
if the reading were done per time.

A reader does it differently. ParaView's OpenFOAM reader has a `Case Type` property —
the library's own message when a `processor*` tree is opened as reconstructed is *"If
you are trying to read a parallel decomposed case, set Case Type to Decomposed Case"* —
and with `CaseType="Decomposed Case"` it reads `processor*/<time>/<region>/<field>` in
place, keeps one reader for the whole series and no reconstruction is written.
Measured on a real CHT case: **2904 time layers in 68 s (≈23 ms per step), no
`reconstructPar`, no extra bytes on disk.**

```python
from paraview.simple import OpenFOAMReader, PassArrays
reader = OpenFOAMReader(FileName='/abs/path/case.foam')
reader.CaseType = 'Decomposed Case'        # the whole point: no reconstructPar
reader.MeshRegions = ['/fluid/internalMesh']  # or the union ParaView exposes
# then walk reader.TimestepValues and extract with a Slice/Probe/Integrate Variables
```

Rules of thumb, in order of preference:

| the question | the route |
|---|---|
| one time, or a handful | `openfoam_field_stats`, `openfoam_profile`, `openfoam_fo_series` — no utility, no copy, works read-only |
| a history a function object already writes | `openfoam_fo_series` (it merges restart directories) |
| a quantity at every time step, or through a plane/surface on a big decomposed case | pvpython with the OpenFOAM reader, `CaseType="Decomposed Case"` |
| someone needs the files (external tool, archive, no ParaView) | `openfoam_vtk` |

The cost of getting this wrong is asymmetric: the per-time route is not merely slower,
it is the one that makes an agent write a hand-made VTK pipeline and then reconstruct
the case into 30 GB.

## A glob is not a filter

`rm -rf [0-9]*` looks like "remove the time directories" and removes `0` as well, because `0` is a single digit. Restoring the fields from the tutorial is the usual next hour. Two rules follow:

- the shell deletion of a case tree is classified as a deletion, not a write. When the pattern can match `0/`, `constant/` or `system/` the call is refused **in every routing mode short of `off`** — `warn` exists to prefer a plugin tool, not to allow losing the fields — and the refusal names the directories it would have taken;
- `openfoam_clean` is the tool that exists for this: dry run by default, `keepLatest` / `keepTimes` / `keepRegex` select what survives, and `0/`, `constant/`, `system/` are structurally out of reach. A number is a better filter than a glob because `0.5` is not `0`.

## A library name is resolved by the loader, not by your build

`libs ("libamrTopoChanger.so")` names a file, and the file that loads is the first of that name on `LD_LIBRARY_PATH` — usually `~/OpenFOAM/<user>-<ver>/platforms/<plat>/lib` before the build tree you just compiled. Edit, rebuild, rerun, nothing changes: the run is still loading the old copy, and nothing says so. `openfoam_check` now reports `case-library-shadowed` with every copy, its size and mtime, and which one wins; the fix is one `libPaths` entry, not a rebuild.

The same applies to a case switch. `env.AMR_MIRROR_SEAM` is refused by an allowlist, and the refusal now names the setting to change (Settings → Plugins → OpenFOAM Workbench → `envAllow`) instead of suggesting a rename in your source.

## Three times of a file, and the one that survives a copy

A file has `mtime` (content written), `ctime` (the inode changed — `chmod`, `chown`,
`rename` and a new hard link all count) and `btime` (created). `ctime` is **not**
creation time, whatever `ls -lc` suggests; `btime` exists only where the filesystem
keeps it (ext4 through `statx`, xfs, btrfs — often absent on tmpfs and NFS). On this
machine `stat -c '%w %y'` and Node's `statSync().birthtime` are both real, so a date
question is one `stat` away: no plugin tool wraps it.

A date comparison is not a verdict, because **copying destroys the order**. `cp`
without `-p` stamps every file "now" in walk order, `git checkout` stamps the checkout,
unpacking an archive stamps the unpack. Measured in a healthy case: `polyMesh/points`
sat 6 ms **older** than the `system/blockMeshDict` that produced the mesh, because the
case arrived as a copy — so "the mesh is older than its dictionary" would fire on a good
case, and "this `.so` is older than its sources" means nothing once the build tree was
copied.

Three consequences:

- the question "which copy will the loader take" is answered by `case-library-shadowed`
  (every copy with size and mtime, plus the winner), not by comparing dates by hand;
- the question "did my edit get into the library" is answered by `wmake`'s own
  `Compiling …` lines, which `openfoam_solver_build` returns in its log — a date
  heuristic would argue with `make` and lose;
- for a case, "when was it made and why" belongs to the journal (`created:` and the
  timestamped bullets), which records decisions; the directory's mtime records the last
  touch, which is usually a write of one field.

Where dates are genuinely useful: `stat -c '%w %y' <file>` to see what a file is, and
`find -newermt '<date>' -name '*.C'` to see what moved since a moment — both are shell
work, and the plugin deliberately has no tool for either.

## A run that stops without a word

Two failures look identical in a log — the last residual, then nothing:

- **A zombie.** `kill(pid, 0)` succeeds for a process whose parent has not reaped it, so an OOM-killed run answered "pid alive, stalled" for hours. Liveness now reads `/proc/<pid>/stat` and treats `Z` as dead.
- **A kernel kill.** No `FOAM FATAL`, no `End`, no rank line: only `dmesg` knows. `solve_verify` reports `oom` (with the kernel lines) when the verdict is bad and OpenFOAM itself said nothing. Peak RSS per rank is sampled while the run is alive (`peakRssMB`, `peakRssRanks`) because after the kill it is gone, and that number is what says "fewer cells per rank".

MPI flags are parsed, not refused: `mpirun -np 4 --bind-to none --map-by node foamRun -parallel` and `-mca btl tcp` reach the whitelist with `foamRun` as the application. `-x` and `--env` still pass the same allowlist as `env`, because they set the same variables.

## Three reasons a render shows the wrong thing

**A window on a seam cannot be made with `zoom`.** The camera is fitted to the whole domain, so a 1.5 mm window inside a 58 mm plate is a few pixels, and `zoom` magnifies the fit rather than the window — past ~8 it clips the geometry and the picture fills with cut faces. Pass `bounds: [[x0,y0,z0],[x1,y1,z1]]`: the cells whose centre is inside the box are kept (a real subset, not a camera trick), the camera is fitted to what is left, and the reply reports `crop.cells`. The hint that says so appears by itself when the domain's aspect ratio is above 5 and no crop was asked for.

**A field written later is not a field of the case.** `OpenFOAMReader` lists the arrays of the time it opened, so `cellLevelField`, which the refiner writes from the first refinement onwards, is absent at `t=0` and the render used to answer "field not available" while `0.05/cellLevelField` sat on disk. The renderer now reads that file itself when the reader's list lacks the name (scalar fields; the reply says `injected: true`), and it renders the **last** written time by default rather than the first — a transient case at `t=0` is uniform initial data.

`openfoam_vtk` is still the right tool when the files themselves are needed (an external program, an archive); the renderer is for looking.

**A surface hides everything behind it.** A hot sphere inside a 2 × 0.4 × 0.4 m box renders as a uniformly cold box: the outer boundary is what the camera sees, and no camera angle, zoom or colour map reaches the interior — the report "the sphere at 350 K is not visible" is a property of looking from outside, not a bug. `slice: "y"` cuts the case with a plane (through the middle by default, `{axis: "y", at: 0.2}` for a coordinate) and colours the cut, where the disc appears at once; the reply reports `slice.cells`. Hand-written pvpython is the wrong route here for three reasons that all bit one session: a distribution ParaView 5.x crashes headless at the X11 interactor (`/opt` 6.x works), `ColorBy` differs between 5.x and 6.x, and a script written to `/tmp` by one command is gone by the next — the plugin's own pipeline is the one that survives.

## A run does not own the machine

`mpirun -np 8 foamRun` on a six-core box with three other runs already plugged in
does not fail: it starts, everything gets slower, and no line in any log says why.
Measured twice in real sessions — leftover ranks took the step from 0.064 s to
2.5 s, and a host sat at 1-minute load 29.79 on 6 CPUs with zero runs the plugin
knew about.

So before a solver launch the run tools compare what is asked with what is free:
`free = host CPUs − ranks of runs this plugin holds` (`running`, `stopping` and
`stalled` records all count — a stalled run still holds its cores), and the host's
1-minute load is read as a second signal. `availableParallelism()` is used rather
than `cpus().length`, so a container that reports its host's 64 cores does not let a
run ask for 64.

- **more ranks than free** — the tool returns `needs_input` (`parallel-capacity`)
  with the numbers and three answers: run anyway, reduce to the free cores, wait.
  The agent asks in the user's language; nothing starts until it is answered.
- **busy host, but the ranks fit** — the run starts and the reply carries
  `capacityNote` with the numbers. A question here would nag on every loaded
  workstation and get switched off.
- **cheap utilities are never gated** — `blockMesh`, `checkMesh`, `decomposePar`,
  `foamToVTK` and the like finish in seconds.
- **a cluster is not this machine.** The plugin cannot see a queue, and the note
  says so instead of pretending: a local load average is not a cluster verdict.

`capacityGate: ask | warn | off` (default `ask`) sets the behaviour; `warn` starts the
run and only reports. The session itself cannot enumerate the host's processes from
inside the sandbox (`ps` shows three pids), which is why the second signal is
`loadavg` and the first is the plugin's own registry — `openfoam_run_list` now
reports `runningRanks` so the agent can see what is already booked.

## A long run needs a watchdog, not hope

`openfoam_run_solver_async` starts the process, records it in the workbench
registry (physics: `t`, residuals, ETA, verdict) and, when the host has the
`jobs` service, registers the same run as a **harness background job**: its log
becomes that job's output ring, so `job_output(jobId)` reads it, and the
settlement notice wakes an idle agent by itself. The reply carries both ids —
`runId` for the domain tools, `jobId` for the host.

- `openfoam_run_watch(run_id | log_path, timeout_s, poll_s)` still blocks for one
  window and returns the verdict with `time`, `steps`, `secondsPerStep`, ETA, and
  `reason` + `firstErrorLine` on failure. Use it when you want to wait *now*; the
  job notice is the path for "come back when it is done".
- Cancelling the job (`job_kill`) stops the watch but leaves the solver running:
  a closed session or a host restart must not kill a production run. Set
  `jobStopOnCancel: true` for the other reading, or stop the run with
  `openfoam_solver_stop(runId)`.
- **A run is not its leader.** Killing `mpirun` does not necessarily kill the ranks
  it started (measured: SIGKILL to the leader left `foamRun` processes writing to the
  log, and a session with two such runs on six cores went from 0.064 s to 2.5 s per
  step). `openfoam_solver_stop` therefore signals the run's **process group** and every
  process still holding the run log, and it does so even when the leader pid is already
  gone — the old check answered "already ended" in exactly that case. A snapshot of
  such a run reports `leftoverProcesses: true` with `leftoverPids`, so
  `openfoam_run_list` cannot show a dead run as cleanly finished.
- Without the `jobs` service (a minimal profile, or a headless call with no agent
  identity) the reply says so in `jobNote` and the registry-only flow applies.
- A job object lives in the host process, so a restart (every plugin upgrade)
  would otherwise leave the solver running with nobody watching. The run record
  carries its `owner`, and the next host **adopts** every record still marked
  `running` before it reconciles the registry: the run is watched again, and one
  that ended while the host was down settles on the first tick and delivers the
  notice it owed. `adoptRuns: false` turns this off, and adoption is capped at
  eight runs per mount.
- A run in a case outside the session workspace needs `casePath` on `solver_status`,
  `solver_stop` and `run_watch` — otherwise the registry scan cannot see it.
- `openfoam_solver_status` reconciles the registry with the log (`logVerdict`,
  `lastTimeFromLog`, `endTimeReached`): a run whose log ends with `End` is reported
  as finished even when the registry record still says `interrupted`, and a
  `foamMultiRun` log that ends `End`, blank, `Finalising parallel run` counts as
  finished.
- A rank dying under MPI (`mpirun noticed … exited on signal 8`) is a crash even
  though the log carries no `FOAM FATAL` line.
