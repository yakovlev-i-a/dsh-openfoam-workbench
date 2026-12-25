# OpenFOAM Workbench (dsh-openfoam-workbench)

A native **DeepSeek Harness** plugin for OpenFOAM: 72 tools and 19 on-demand
skills for case setup, inspection, meshing, solver development, multi-region CHT
runs, durable background jobs, off-screen renders, paper reproduction and an
experience library. The agent gets one surface — a thin always-on core prompt
(`CORE.md`), procedural skills, and tools that enforce the conventions instead of
asking the model to remember them.

**v0.9.71 · 72 tools · 19 skills** · validated on **OpenFOAM 14**
(org) and **v2606** (com) with **ParaView 6.2** · in the
[awesome-dsh-plugin](https://awesome-dsh-plugin.com/p/yakovlev-i-a/dsh-openfoam-workbench/)
catalog. Pre-1.0: tools and on-disk conventions may still change between minor
versions.

## Install

```bash
dsh plugin --profile web add https://github.com/yakovlev-i-a/dsh-openfoam-workbench/releases/latest/download/dsh-openfoam-workbench.tgz
dsh web
```

The second line is part of the install: DSH imports plugin bundles at boot, so
replacing files on disk changes nothing in memory. `--profile web` is the profile
that serves the Web UI — drop it for the default profile. The link carries no
version: `releases/latest/download/…` is GitHub's alias for the newest release.

Check what is actually loaded — `openfoam_version_info` prints `plugin.version`
and the OpenFOAM installations it found (`all: true` reports every distribution):

```text
openfoam_version_info({ "all": true })
```

Requirements: **DSH `>=0.2.2-rc.1`** (declared as `engines.dsh`, so an older host
refuses to mount the plugin instead of half-running it), a local **OpenFOAM**
install (driven in subprocesses, never vendored), optionally **ParaView 6.x** for
renders, and a POSIX shell — Linux/macOS; Windows and WSL are untested.

## Update

**The same command, then a restart:**

```bash
dsh plugin --profile web add https://github.com/yakovlev-i-a/dsh-openfoam-workbench/releases/latest/download/dsh-openfoam-workbench.tgz
dsh web
```

Nothing updates by itself, on purpose: a tarball install carries no registry
metadata, nothing polls for a new version, and the plugin never phones home. The
link always resolves to the newest release, and an old `plugin.version` after a
restart means the install did not replace the package.

### Pinned and other installs

| you want | command |
|---|---|
| a specific release | `dsh plugin --profile web add https://github.com/yakovlev-i-a/dsh-openfoam-workbench/releases/download/v0.9.35/yakovlev-i-a-dsh-openfoam-workbench-0.9.35.tgz` |
| a git tag | `dsh plugin --profile web add git+https://github.com/yakovlev-i-a/dsh-openfoam-workbench.git#v0.9.35` |
| exactly one commit (bug reports) | `…dsh-openfoam-workbench.git#<40-hex sha>` |
| your own checkout | `dsh plugin --profile web add link:/path/to/dsh-openfoam-workbench` |
| the plugin market | *Plugins → Plugin Market*, search "OpenFOAM" |

All of them end with the same restart.

- **pinned** — the tag freezes the code at what was tested and released; a 40-hex
  commit pins byte for byte what a bug report was filed against. A branch such as
  `#main` also installs but takes unreleased commits and reports the same
  `plugin.version` for all of them.
- **checkout** — `link:` follows your edits after a restart; plain `add /path`
  copies the tree and goes stale silently. Update with
  `git -C /path/to/dsh-openfoam-workbench pull --ff-only`.
- **market** — the catalog entry resolves to the default branch, i.e. `main`. With
  [dshmarket](https://github.com/dsh-market/dsh-market) installed it can also flag
  updates (npm version, or pinned commit vs repository HEAD; enable *Plugins →
  Update checks*). A tarball install gets no such signal and `link:` installs are
  not tracked at all.
- **Discover** — the machine-readable `dsh-plugin-catalog` index lists only
  packages published on npm. This one is not (npm distribution was withdrawn;
  `package.json` keeps `private: true`), so to see it in *Discover* add this
  repository's own index as an index source:
  `https://cdn.jsdelivr.net/gh/yakovlev-i-a/dsh-openfoam-workbench@v0.9.35/market/index.json`.
- **where the version is written down** — the
  [releases page](https://github.com/yakovlev-i-a/dsh-openfoam-workbench/releases)
  (stable-named asset for the install line, version-named one to pin, and the
  commit its tag points at), `market/index.json`, and `openfoam_version_info`.

## Configuration

**Zero configuration.** The bundle ships no paths: at startup the plugin scans
`/opt`, `/usr/lib/openfoam`, `/usr/local` and `~/OpenFOAM` for directories that
contain `etc/bashrc` (org `openfoam14` and com `vYYMM` are told apart by name),
and looks for ParaView in `/opt` and on `PATH`.

Everything is editable from **Settings → Plugins → OpenFOAM Workbench → configure**
once DSH has mounted the plugin (`lib/settings-schema.js` exports a native
schemastery `Config`: `foamRoots`, `allowedReadRoots`, `remoteHosts`, `remoteControl`, `paraviewPython`, `language`, `scaleAskAbove`,
`logTailBytes`, `writeMode`, `enforceToolRouting`, `enforceWorkspaceLayout`, `escalationAuthority`,
`extraCommands`, …). A field appears there only if it is marked volatile — DSH
commits a form save into the running reference and the plugin reads it on the
next call without a restart; the form itself is rendered by `client.js`
(`plugins.row.config`). `adoptRuns` and `corePath` are read at mount and remain
profile-patch only. The schema borrows the schemastery copy that ships with DSH,
so the bundle keeps zero npm dependencies.

Prefer YAML, or discovery found the wrong path? Override in your **profile** patch
(not in this repository):

```yaml
- id: openfoam-workbench
  name: '@yakovlev-i-a/dsh-openfoam-workbench'
  config:
    foamRoots: { org: /opt/openfoam14, com: /usr/lib/openfoam/openfoam2606 }
    paraviewPython: /opt/paraview/bin/pvpython
    allowedReadRoots: [/path/to/source-tree]  # extra roots for the read-only source tools
    language: ru                  # '' = OS locale, 'ru'/'en'/... or a name forces one
```

Restart DSH after install or after changing the patch.

### Several installations at once

```yaml
foamRoots:
  org: /opt/openfoam14
  com: /usr/lib/openfoam/openfoam2606
defaultDistribution: org
```

`openfoam_version_info(all: true)` reports **every** configured distribution.
`openfoam_run`, `openfoam_run_solver_async`, `openfoam_solver_build`,
`openfoam_field_stats` and `openfoam_version_info` take `distribution`
(`org` / `com`) and otherwise use `defaultDistribution`.

## What you get

- **Tools** (`openfoam_*`, 74): env/version, tutorials, copy a case or a series
  (`case_clone`), snapshot a written time into a new case (`case_restart`), the workspace skeleton that stops a session inventing its own
  tree (`workspace_init` + `workspace_audit`), the workspace journal and research log (`journal` at the root, `note` appends a decision), the case register that says what each variant is and which files a picture owns (`case_record`, `figure_record`), solver clone/build/smoke,
  durable async runs (`run_solver_async` → `run_list` / `solver_status` /
  `run_watch`, and a harness job whose `End` wakes the agent; a run that stops
  writing closes its job with a diagnosis after `closeStalledAfterMinutes`; a
  remote runs: `remote_sync` (rsync up/down), `remote_run` (detached `setsid`
  launch + registration), `remote_probe` / `run_watch` (status and log over SSH),
  `remote_stop`; a hand-started run is registered with `run_attach`;
  `remoteControl` = off | ask | allow gates mutations on top of the `remoteHosts`
  allowlist), progress, ETA and
  the final verdict (`solve_verify`), meshing (STL → blockMesh/snappy → checkMesh), renders (inline
  PNG, multi-region, saved frames recorded in `figures.md`), table plots (`openfoam_plot`: .dat/.csv →
  PNG + generic script + JSON data, one `figures.md` entry; `compare_series` for RMS, bias and
  peak shift between two histories; `interface_check` for CHT face count, area,
  normal and gap agreement), verification (`solve_verify`, `mesh_verify`), case editing
  (`dict_set` — entries or whole blocks (`block`+`blockText`, `removeBlock`), which
  also reports a stale note beside the value and takes `comment: keep|drop|append`
  — and `clean`), `0/` fields for a new mesh (`fields_from_template`) and
  zone values (`set_fields`), patch type retyping on a mesh that arrived with every
  patch typed `patch` (`patch_set_type`), a ParaView export that says which file is
  which time (`vtk`), doctor checks (including "the inlet
  velocity lies in its own patch", adaptive-refinement wiring, loose chemistry
  tolerances and unbounded species convection),
  error diagnosis, flux checking (`flow_check`), `dict_set(edits: [...])` for a
  batch of overrides in one preview, the local-time-stepping report
  (`lts_report`: how much flame time the clock really bought), the history a function
  object already wrote (`fo_series`, restarts merged), an axis profile of any
  written field (`profile`, with `time2` answering "did it move"), the whole text
  of a PDF (`pdf_text`), papers, experience, and a usage self-audit that also
  reports the cumulative counts in the profile storage. Verdicts on huge logs read only the tail (`logTailBytes`, 4 MB
  by default) instead of the whole file.
- **Skills** (`SKILL.md`, load on demand, 19): case-builder, cht, lts-ch, remote-runs,
  solver-development, library-dev (a run-time library in its own repo), code-modify,
  meshing, amr (adaptive refinement: the dictionaries, the flux table, the two
  flavours' different meaning for the same pair), radiation (which model, the
  dictionary, the boundaries each flavour has), combustion (which reaction model, the ODE
  integrator, the limiters that are off by default, a composition that can burn),
  mesh-independence, schemes (which
  fvSchemes entry, what a limiter coefficient really does), stats (single case and
  sweeps), transient-settling (has it settled, and on which mesh), viz,
  paper-reproduction, self-evolution. A test keeps every referenced tool registered,
  each description short enough for DSH to show, and every overlapping pair naming
  the other.
- **Presentation**: inline render images, table renders for `check` / `run_list` /
  `mesh_verify` / `version_info` / `solve_verify` / `usage_report`, compact JSON for large payloads, and a `QUESTION` block whenever
  a tool needs a human decision (`needs_input`). In the Web UI every `openfoam_*`
  row and every skill row of this bundle (`Skill · openfoam-cht`) carries a small
  OpenFOAM mark — flow around an obstacle, 26×13 — while other plugins' skills keep
  their plain row. The row keeps the colour DSH gives it (label colour, red on an
  error, whatever the theme uses) and the mark inherits it through
  `currentColor`, so no second palette is introduced. It is one `::before` rule in
  `client.js`: no per-tool registration, no DOM change, no request. The mark is an
  SVG **mask** (~900 bytes inlined as a data URI) because only a mask can be
  painted with `currentColor`; a skill row exposes no name attribute CSS could
  match, so a small `MutationObserver` tags rows whose summary is one of the
  `openfoam-*` skills and untags them when React reuses the node. The drawing lives
  in `inline-icon.svg`; `node scripts/make-icon-mask.mjs` regenerates the embedded
  copy and a test fails when the two drift apart.
  The **session tree** shows when this bundle has a background run in flight: the
  package's own icon — the same mask the tool rows wear — takes the 16 px cell in
  front of the Session's title (the cell the schedule plugin uses for a task's
  clock) while a job of kind `openfoam` is running or stopping — a run on another
  machine arrives as a `bash` job, so a label naming an OpenFOAM command
  (`foamRun`, `mpirun`, `blockMesh`, … — anything with `foam` or a solver utility)
  marks the row too, while `npm test` and an ssh keepalive do not. The row itself cannot tell (`SessionNode` knows running,
  subagents and a pending question, not jobs), so the mark projects the shared `ctx.jobs`
  roster onto the row's Session through the `sidebar.session.row.leading` seat;
  the watcher is reference counted, so N visible rows share one stream per
  Session and close it with the last row. Without React, the jobs service or the
  slot registry the seat is simply not registered and the tool accent above keeps
  working.

## Workspace layout

A workspace is one fixed tree, materialised by `openfoam_workspace_init` and
checked by `openfoam_workspace_audit`. The shape of the thing decides the folder,
not the wording of the task:

| path | what goes there |
|---|---|
| `JOURNAL.md` | the workspace map, the mode, and the research log (decisions, findings) |
| `cases/<name>/` | every runnable case and variant, one level; `cases/CASES.md` is the case register |
| `src/<name>/` | only wmake targets (solver / library repositories), in code modes |
| `refs/` | papers, code fragments, upstream libraries, a byte-identical donor case — never written |
| `scripts/` | shared helpers (sweep drivers, pvpython, comparisons), not per-case copies |
| `postprocessing/` | figures; `figures.md` records each file's case, time, field and caveat |
| `dist/` | packages handed over (archives), generated, never edited |

The reasons and the invariants — why `cases/` stays flat, why the journals are
checked, what a `role: mother` means — are in
[docs/workspace-layout.md](./docs/workspace-layout.md).

## Tested on

`support: full` is a measurement, not a claim: the golden cases in `test/golden/`
must pass on both families, and they run on every push.

| family | tested | support | notes |
|---|---|---|---|
| org (OpenFOAM Foundation) | 14 | `full` | modular `foamRun` + solver module, `physicalProperties`/`momentumTransport`, `surfaceFeatures` |
| com (ESI/OpenCFD) | v2606 | `full` | legacy applications (`simpleFoam`, `rhoPimpleFoam`), `transportProperties`/`turbulenceProperties`, `surfaceFeatureExtract` |
| org 10–13 | – | `partial` | modular conventions assumed, same layouts and rules |
| com 2312–2512 | – | `partial` | legacy conventions assumed |
| anything older or unknown | – | `unknown` | best effort; `openfoam_check` adds an `untested-version` warning |

Capabilities are detected from the installation itself, not from a version table:
`openfoam_version_info` returns a `caps` object (modular
form, post-processing and feature utilities, transport/turbulence file names, 0/
vs 0.orig, support level), and `mesh_plan`, `case_scaffold` and `check` report the
same capabilities, so a generated case always says which conventions it followed.

Golden cases: `cavity` (incompressible), `sphereBox` (compressible), `sphereCht`
(multi-region CHT) and `pitzDaily` (tutorial smoke test). The compressible pair
agrees within ~0.1 % and the CHT solid reaches the same temperature range on both
families. `sphereCht` starts from a **stored mesh fixture** (gzipped polyMesh in
`test/golden/meshes/`), so both families solve exactly the same mesh and only the
dictionaries are generated per run.

```bash
node scripts/run-golden.mjs --distribution org   # verify
node scripts/run-golden.mjs --update             # re-bless a reviewed change
```

`--update` must be a deliberate, reviewed commit: the stored values are the
regression contract. `.github/workflows/golden.yml` runs the same script inside
OpenFOAM containers (`dicehub/openfoam:14`, `dicehub/openfoam:opencfd-2606`);
a tutorial that is not usable on a family is recorded with a reason in
`test/golden/cases.mjs` rather than silently skipped.

## Screenshot

![Multi-region CHT case: temperature field rendered from the case directory](docs/media/cht-render.png)

`openfoam_render` on `multiRegion/CHT/coolingCylinder2D` — 3045 cells, both
regions, temperature. The render reads only the case directory (no GUI).

## The details

The long parts live in `docs/`, one page each — the README stays a map:

| page | what is in it |
|---|---|
| [docs/workspace-layout.md](./docs/workspace-layout.md) | the fixed workspace skeleton: what each folder is for, why `cases/` is flat, the two journals, the drift the audit reports |
| [docs/conventions.md](./docs/conventions.md) | the `<case-dir-name>.foam` entry file, relative paths and the session workspace, the geometry-scale gate, 2D cases and the `empty` axis, multi-region (CHT) behaviour, custom `.so` libraries (`libPaths` / `env` / `libbin`) |
| [docs/write-policy.md](./docs/write-policy.md) | what each mutating tool does by default and why: previews for physics, approval for `libs`/`functions`, `changeId` + `undo` |
| [docs/security.md](./docs/security.md) | what the gates do, what they do not cover, `enforceToolRouting`, and the audited `openfoam_escalate` path |
| [docs/design.md](./docs/design.md) | **why** it is shaped this way: the fact/procedure/tool split, the limits and their reasons, state and what survives what, the release contract, the decision log |

## Prior art & acknowledgements

The plugin is its own implementation: a Cordis bundle with its own tool layer,
runtime, multi-region case model, presentation, tests and prompt design. Two parts
carry lineage, stated precisely:

- **Dictionary parser and doctor checks** — `lib/of-engine.js` is a port of
  [dsh-openfoam-doctor](https://github.com/bushizhanghan/dsh-openfoam-doctor) (MIT):
  the OpenFOAM dictionary parser, the silent-failure rules, the checkMesh and
  run-log parsers. This plugin extends it (region-aware checks, 50 rules, fixes)
  and ships its licence in `licenses/`.
- **Experience format and operation coverage** — the experience-card schema and the
  "inspect → plan → run → verify" coverage were inspired by
  [NullFlux / CFDriver](https://github.com/LZF1111/nullflux) (Apache-2.0). No source
  files were copied.
- **Skill protocols** — the mesh-independence procedure (STEPS A–E), the
  numerical-stats patterns and the PROCEED / REVISE / RERUN taxonomy were adapted
  from [AI-CFD-Scientist `cfd-skills`](https://github.com/csml-rpi/AI-CFD-Scientist/tree/main/cfd-skills);
  the wording in `skills/` was rewritten for this plugin.

OpenFOAM itself is not redistributed: the plugin drives the user's installed
OpenFOAM (GPL-3.0) in subprocesses.
