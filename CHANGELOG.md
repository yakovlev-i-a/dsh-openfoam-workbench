## v0.9.71

### Session workspace is found even when workingDirectory mounts later

`cwdGetter` looked up DSH's optional `workingDirectory` service once at plugin
mount and cached the result. When that service mounts after this plugin (boot
order), the lookup returned `undefined` and every relative path for the whole
session fell back to the host process cwd — on a DSH server started from
`/home/<user>`, `openfoam_read_source(root="workspace")` looked for
`/home/<user>/src/...` instead of the project the session was actually in.

- The service is resolved on every call, so a late-mounting or replaced
  `workingDirectory` is picked up; fallback to process cwd remains only for a
  host that genuinely reports no directory.
- Regression test: `workingDirectory` is absent at `apply` time and appears
  before the first tool call; `openfoam_read_source(root="workspace")` reads the
  session directory.
- Existing `caseRoots` config is gone in this version, so the wrong fallback was
  visible directly as the host home directory; the fix needs a DSH restart to
  load the new module in a running process.

### openfoam_note: an explicit root and an honest "no working directory" error

- When DSH reports no working directory, `openfoam_note` no longer falls back to
  the host process cwd and fails with a misleading `no workspace journal: /home/...`.
  It now says exactly that the session directory is unknown and asks for `root=`
  or `case_path=`.
- `openfoam_note` gained a `root` parameter: name the workspace directory
  directly when the session directory is not reported (or the note must land in
  a different workspace). `resolveWorkspaceRoot` now returns `sessionKnown`.

### README documents the workspace layout

- A new "Workspace layout" section maps the fixed skeleton (JOURNAL.md, cases/,
  src/, refs/, scripts/, postprocessing/, dist/) and links
  `docs/workspace-layout.md`, which carries the reasons and the audit invariants;
  the doc page is also added to the "The details" table.

## v0.9.70

### Tool surface audit: 78 -> 72 tools, CORE back under budget

- Removed `openfoam_compute_first_layer` — the y+ flat-plate correlations are
  now written out in the `openfoam-meshing` skill (no tool needed for arithmetic).
- Removed `openfoam_experience_forget` — a wrong card is a `.json` under the
  experience storage dir; the skill names the file to delete.
- Folded the paper-reproduction automation into the skill: removed
  `openfoam_algo_extract_contract`, `openfoam_algo_case_audit`, `openfoam_paper_search`
  and `openfoam_paper_extract`. The four-step method and the literature workflow
  are now steps in `openfoam-paper-reproduction` (read source + read_paper +
  pdf_text + paper_fetch do the real work); nothing about the method was lost.
- `CORE.md` "Route through tools, not bash" rewritten tighter: 8170 -> 6796 bytes
  (routing decisions kept, duplicate parentheticals that repeat tool descriptions
  dropped); 22 B of headroom grew to ~1.4 KB.
- Tests 626 -> 624; inventory, counts and skills regenerated.



### openfoam_field_edit: per-component fields and patch boundary edits

- New tool `openfoam_field_edit`: `action: "byComponent"` writes a nonuniform
  internalField with one value per connected mesh component (cells joined by
  interior faces, ordered by cell count largest first, each with its centroid —
  the three-balls initialisation); `action: "uniform"` sets a uniform
  internalField; `action: "patch"` changes one patch `type` and optional
  `patchValue`, keeping every other entry of the block (a nonuniform value list,
  Tnbr, kappaMethod). A `.bak` is kept and the edit is logged in cases/CASES.md.
- Tool count 77 -> 78; tests: test/fieldedit.test.mjs (6).

### openfoam_plot: JSONL, event lines, limits, shared axis, subsets

- `.jsonl` / `.ndjson` tables are read like a CSV (one JSON object per line);
- `xlim`, `ylim`, `ylimRight`, `sharedX` (stacked panels share the x axis),
  `vlines` (numbers or `{x, label?, color?, style?}` — ignition, dtC jump,
  restart), per-series `marker`, `xRange: [lo, hi]` and `every: N`;
- relative series/out paths without `casePath` resolve against the session
  workspace (they used to resolve against the process cwd);
- tests: plot.test.mjs (+3).

### Remote runs: sync, launch, watch, stop

- New tools behind two gates — host in `remoteHosts` and `remoteControl`
  (`off` | `ask` default | `allow`; `ask` goes through DSH approval and fails
  closed without it):
  - `openfoam_remote_sync`: rsync the case up (artefacts excluded) or chosen
    paths down (`postProcessing`, a log, a time directory);
  - `openfoam_remote_run`: detached `setsid bash -lc` launch on the host
    (remote bashrc, optional `libPaths`, optional `decomposePar -allRegions`),
    registers the run with host/pid/pgid/remoteLog;
  - `openfoam_remote_stop`: SIGTERM to the process group, then SIGKILL;
  - `openfoam_run_watch` on a remote record now polls the host over SSH and
    caches the fetched tail as `logFile`; `openfoam_run_list(probe: true)`
    refreshes every remote run in one call; `openfoam_remote_probe` keeps the
    fetched log beside the record and reports `file`/`endTime` like a local run.
- The `openfoam-remote-runs` skill documents the managed loop and keeps the
  manual recipe for schedulers / `remoteControl: off`.
- Tool count 74 -> 77; tests: test/remote-control.test.mjs (9).

### openfoam_case_restart: continue a run from a written time

- New tool `openfoam_case_restart`: copies system/ and constant/, puts the fields
  written at a chosen time into 0/ (per region for a multi-region case), sets
  controlDict startTime, optionally rewrites a patch boundary condition
  (`bc: [{region?, field, patch, type, value?}]` — only the type word and value
  change, the rest of the block stays), and records the origin in
  cases/CASES.md. A mesh inside the chosen time (AMR) becomes the case mesh;
  `regions` takes a subset; `reconstruct: true` runs reconstructPar -time <t>
  when the serial time is missing but processor*/<time> exists.
- Tests: test/restart.test.mjs (6), tool count 73 -> 74.

### Field-report fixes: custom libraries, clone times, plot fallback

- `openfoam_check`: a patch type no stock build knows is an **info** finding when
  `system/controlDict` loads its own libraries (`libs`), because only the loader
  can say which types they register; `specularRadiation` on an org case is
  likewise info instead of a warning once the case loads its own library. Cases
  without `libs` still get the warning/error.
- `openfoam_case_clone`: `times` now accepts an array of time names
  (`["0.2","0.4"]`) to copy chosen times; `postProcessing/` follows any time
  selection; `.openfoam-changes` is never copied.
- `openfoam_plot`: when the case is outside a marked workspace, figures are
  recorded in the session workspace instead of stopping with "no workspace root
  found".

### One base for relative paths: the session workspace (caseRoots removed)

- `caseRoots` is gone. Relative paths (`casePath`, `root`, `dest`, `dst`, source
  `root="workspace"`, run registry scan) resolve against the **session
  workspace** — the directory DSH reports (`workingDirectory`), with the process
  cwd only as the fallback when the host reports none.
- `allowedReadRoots` is the one config left: extra directories the read-only
  source tools may look in besides the session workspace.
- Adoption and reconciliation of live runs are deferred to the first tool call
  that learns the session directory when DSH does not report it at mount.
- Hints, the settings schema, the Settings form and the docs say the same thing:
  the session workspace is the base, `allowedReadRoots` is the only extra root.

### Settings form for the plugin configuration

- DSH shows a plugin's Settings form only for **volatile** Config fields, and only
  when a client registers a `plugins.row.config` occupant for the row. Every live
  field of `lib/settings-schema.js` is now `.volatile()` (23 of 25; `adoptRuns`
  and `corePath` are read once at mount and stay profile-patch only).
- `lib/index.js` unwraps each volatile reference through a getter, so a Settings
  save takes effect on the next call without a remount; `responseLanguage` is
  derived from `language` on every read.
- `client.js` registers the settings card for
  `@yakovlev-i-a/dsh-openfoam-workbench#openfoam-workbench`: `remoteHosts`,
  `caseRoots`, `language`, write/routing/workspace/capacity settings, run and
  log limits, `extraCommands`, `envAllow`, `foamRoots` and the tool paths. Save
  sends only changed fields with the revision the page read; an unparsable
  number or JSON is refused before any write.
- Settings hints now name the path with the configure control:
  `Settings -> Plugins -> OpenFOAM Workbench -> configure`.

### Remote runs: the allowlist is explained at attach time

- `openfoam_run_attach` now returns `probeAllowed` and, when the host is not in
  `remoteHosts`, a `warning` naming the host and the Settings path (an empty list
  says so) instead of letting the agent discover it only at probe time.
- `openfoam_remote_probe` names what is allowed and distinguishes an empty
  `remoteHosts` from a missing host; the run stays registered as `unverified`.
- `openfoam-remote-runs` skill: "when the probe refuses" — do not retry, tell the
  user which host to add, use plain ssh for liveness meanwhile.

### Audit follow-ups: clearer dead-ends and paper routing

- `openfoam_read_source` now reports `foundIn` when the path exists in the other
  scope (workspace vs install) and the hint says which `root=` to pass.
- `openfoam_reconstruct` on a failed `reconstructPar` runs the log through
  `openfoam_diagnose_error` and returns `diagnosis` + a cause-first hint.
- `openfoam_read_paper`, `openfoam_pdf_text` and `openfoam_paper_extract`
  describe which one to use for sections vs whole text vs tables/equations.
- `openfoam_paper_extract`, `openfoam_call_graph`, `openfoam_experience_forget`
  and `openfoam_learn_error_pattern` are routed in the paper-reproduction,
  solver-development and self-evolution skills instead of relying on their
  descriptions alone.

### STL render folded into stl_inspect

`openfoam_stl_render` did only a visual check, while `openfoam_stl_inspect`
already reported the same bbox/volume/watertightness numbers for an existing STL.

- `openfoam_stl_inspect(stl_path, …, render: true, azimuth?, elevation?, zoom?)`
  adds the inline PNG to the numeric report — one tool instead of two.
- `openfoam_stl_render` is removed (74 → 73 tools); the `openfoam-meshing` skill
  and the registry test point at `openfoam_stl_inspect(render: true)`.

### The workspace journal is human too: one `JOURNAL.md`, a case register and a research log

`runbook.md` and `WORKSPACE.md ## Tasks` were removed as duplication, and after
that nothing recorded *why* a decision was made: `cases/JOURNAL.md` records the
mechanical events (identity, `dict_set` edits, runs), not the reasoning. The
workspace journal `JOURNAL.md` now carries a `## Research log` section.

- `openfoam_workspace_init` writes `JOURNAL.md` in the workspace root (mode, layout
  map, research log) instead of `WORKSPACE.md`; `cases/JOURNAL.md` became
  `cases/CASES.md` (the case register). A workspace with the old names is migrated
  in place by `openfoam_workspace_init` (content untouched), `findWorkspaceRoot`
  still accepts the legacy `WORKSPACE.md`, and the audit reports a leftover old
  marker as `legacy-marker` (info).
- New tool `openfoam_note(text, topic?, case_path?, series?)` appends one dated entry
  to `## Research log`: what was asked, tried, learned, next — in human language.
  The section is created when missing; the rest of the file is left untouched.
- CORE.md: after every action that settles something (a decision, a failed
  hypothesis, a verified port, a new test), check whether `JOURNAL.md` is missing
  the entry and write it with `openfoam_note`.
- `docs/workspace-layout.md`, `docs/design.md` and the skills follow the new names.

### The critical tier asks only for a real code surface

`dict_set` treated every `functions/*` and `libs` write as critical, so adding a
plain `fieldMinMax` block asked for approval with the reason "(critical impact)"
— a prompt that neither explained itself nor corresponded to any risk.

- `functions`/`libs` stays critical only when the written text is a code surface:
  a `#` directive (`#codeStream`, `#calc`, `#eval`, `#include…`), a `libs (...)`
  entry naming a library that does not resolve in the installed OpenFOAM
  (`FOAM_LIBBIN`, `FOAM_USER_LIBBIN`, `~/OpenFOAM/*/platforms/*/lib`), or a
  `$`-variable path the check cannot resolve. A stock function object
  (`libs ("libfieldFunctionObjects.so")`) is `high` — preview unless
  `apply:true` — and applies without an approval prompt.
- When the installed libraries cannot be probed `functions`/`libs` stay critical
  conservatively.
- The approval reason now states the cause: "critical: code directive
  (#codeStream/#calc/#eval/#include)" or "critical: libs names \"libevil.so\",
  which is not in the installed OpenFOAM".
- `lib/impact.js` exports `libsSurface`, `libNamesIn`, `libFileCandidates` and
  `criticalWhy`; `classifyImpact` takes `{ codeSurface, libsChecked }`.

### A remote run started by hand is visible in the registry

Cluster runs launched through `ssh + setsid + mpirun` never created a run record,
so `openfoam_run_list` did not know about them and only the local
`docs/runbook.md`/journal notes remembered them.

- `openfoam_run_attach(casePath, site, pid|pgid, log, command, remoteCasePath)`
  writes `<case>/.openfoam-runs/<id>.json` with `site`, `host`, `transport: ssh`,
  `remoteCasePath`, `remoteLog` and the declared command; no SSH connection is
  opened in this step.
- External records start as `unverified` / `declaredStatus: running`; they never
  use the local `pidAlive`, log reader or process-group signals.
- `openfoam_remote_probe` (new) verifies a registered remote run over SSH when its
  host is listed in the new `remoteHosts` config: fixed `kill -0`/`ps` liveness
  checks and a bounded `tail -c` of `remoteLog`, no arbitrary remote commands.
  It updates the record to `verified`/`statusSource: ssh-probe`, parses the log
  for `running`/`success`/`failed`/`interrupted`, journals terminal states, and
  refuses hosts outside `remoteHosts`, invalid hosts and local runs. New
  `openfoam-remote-runs` skill (19th) covers cluster launch, attach, probe,
  manual stop and the common detached-process/log pitfalls.
- Tests: `test/remoteprobe.test.mjs` uses a fake `ssh` on PATH for running ->
  success, allowlist refusal before ssh, and ssh failure leaving `unverified`.
- `openfoam_run_list` finds registries in the session workspace as well as
  `caseRoots`/cwd, shows `unverified` separately from `running`, and accepts
  `casePath`, `site` and `limit` filters. `openfoam_solver_status` reports the
  declared state; `openfoam_solver_stop` and `openfoam_run_watch` refuse remote
  records instead of touching a same-numbered local PID or log.
- Tests: attach an external run outside `caseRoots`, see it through the session
  workspace in `run_list`/`solver_status`, filter unverified, and refuse local
  stop/watch.

## v0.9.69

### A clone lands in the session workspace, not only in caseRoots

A session opened in `/media/yakovlev-i-a/retro-ssd/lc-cht-zhang-implementation`
with the profile's `caseRoots` pinned to another project
(`/media/yakovlev-i-a/adata-legend-512/openfoam-dev`). `inspect_case` and
`checkMesh` accepted the workspace by absolute path, but `openfoam_case_clone`
refused the destination as outside every configured caseRoot and forced a manual
copy.

- The allowed destination is now the session workspace plus every configured
  caseRoot; a relative `dst` resolves against the session workspace (falling back
  to `caseRoots[0]`). `openfoam_clone_tutorial` and `openfoam_clone_solver` use
  the same base.
- A destination outside both the session workspace and every caseRoot is still
  refused, with the full allowed-root list in the message.
- Test: a clone into (and relative to) a session workspace outside caseRoots
  succeeds, while an unrelated path is refused.

## v0.9.68

### A usage tally for each storage path

The cross-session usage counter was one process-wide object tied to the first
`usage.json` it saw. With a clean home, the mount in one test initialised the
profile's usage file; a later registry that passed its own temporary `usagePath`
received the first store's counters instead of its file, and could miss tools
that lived in the other tally.

- The store is now a map keyed by `usagePath`: two profiles (or two mounts) in one
  process read, count and flush their own file, and the exit hook flushes every
  store it touched.
- Regression test: two distinct usage files in one process keep separate counters.

## v0.9.67

### Display maths must be fenced on its own lines

A message that opened `$$` at the start of a line and closed it at the end of a
formula line (`...,$$ где ...`) was parsed by the Web renderer as one unclosed
math block; KaTeX failed and its fallback painted the rest of the message red.

- The Language rule in `CORE.md` now requires both `$$` delimiters alone on
  their own line and `$...$` for an inline formula inside a sentence.
- A test guards the wording and the prompt stays under its 8 KB budget.

### A CHT interface is checked on both sides at once

`checkMesh` checks the fluid and the solid separately, so a 201-vs-200 face
interface passes both and only appears later as a heat-flux error.

- `openfoam_interface_check` reads both ASCII `polyMesh` patch surfaces, matches
  faces by centre with a spatial grid (brute force for small patches), and reports
  face counts, one-to-one vs nearest mapping, unmatched faces, max/mean/p95 gap,
  normal dot, area ratio and a verdict.
- The two-region case and the `<other>_to_<this>` patch pair are auto-detected; a
  missing or ambiguous pair returns the available regions and patch names.
- A default tolerance of half a mean A-face size accepts a non-conformal 1:2
  interface but still reports it as `nearest`; a gap beyond the tolerance is
  `incomplete` and fails. Same-direction normals and >1% area mismatch warn.
- Tests: exact one-to-one, 1:2 mapping, strict-tolerance gap, same-direction
  normals, auto-pairing and unknown patches.

### Two histories compare in one call

"Did the curve move?" was a fresh Python script per comparison. The new
`openfoam_compare_series` reads two tables and answers numerically.

- Both series are sorted and linearly interpolated onto the union of their x
  values inside the shared range, so different write intervals are compared on
  the same grid instead of an exact-time intersection.
- Reports the point count, overlap, RMS, bias (`b - a`), maximum absolute
  difference, RMS of `a`, relative RMS (`RMS(a-b) / RMS(a)`) and the shift of the
  absolute peak, then a `match`/`drift` verdict at `threshold` (default 2%).
- A non-overlapping range and a bad column are refused with the reason; the error
  lists the available columns.
- Tests: identical histories, a signed constant offset, different x grids,
  peak shift, threshold behaviour, non-overlap and a bad column.

### Undo survives a change elsewhere in the file

`openfoam_dict_undo` refused on any `afterHash` mismatch. After a crash restart a
later write to the same dictionary — even to an unrelated entry — made an earlier,
still-applied edit impossible to undo, and its hint pointed at a `changes=` argument
the tool does not take.

- A mismatch still refuses a whole-file restore, but if the addressed entry still
  reads the value that change wrote, only that entry is reverted on top of the
  current file (`threeWay: true`); every later change is preserved.
- A conflicting entry is refused with the current value in `conflict`, so the two
  values are visible instead of a bare hash error.
- A change that also edited an attached comment keeps the whole-file snapshot rule:
  a snapshot cannot be merged, so it is refused when the file moved.
- Tests: revert with a later top-level entry, remove an appended entry with a later
  entry, refuse a conflicting value, and a plain undo still restores the entry.

### A table becomes a recorded figure

Every history or probe table in a workspace was plotted by a hand-written
`plot_*.py`; each one parsed its own header and none of them recorded provenance.
`openfoam_plot` closes that gap.

- Reads OpenFOAM `.dat` (last `# Time Cd Cl` header) or CSV, addressing a column by
  name or 0-based index; a header/data width mismatch or a non-numeric cell is an
  error naming the line and column, not a silent shift.
- Overlays series or stacks them in panels, with a left/right axis, log scales,
  titles and axis labels; `panels` must cover every series exactly once.
- Writes the PNG plus the generic matplotlib script and the JSON data it read, so
  the figure is reproducible; with a workspace root it records one
  `postprocessing/figures.md` entry with the PNG, script and data as its files.
- Needs `python3` + `matplotlib` (not pandas); the error names which is missing.
- Tests: parser shapes, a real PNG with its record, panels/right axis, unknown
  column, non-PNG output and an uncovered series.

### A dictionary edit cannot land outside its block

`openfoam_dict_set` with `entry: "PIMPLE/maxCo"` and `append: true` on

    PIMPLE
    {}

reported `ok: true` and wrote `maxCo 0.9;` after the closing brace, where the solver
never sees it. The line-based sub-dictionary finder treated the `{}` line as the body
start and looked for a closing brace on the next line; only `PIMPLE {}` on one line
was special-cased.

- A block whose opening and closing brace share a line now resolves as a one-line
  block whatever the name/brace line layout, and the caller rewrites that line.
- A `}` inside a `//` or `/* */` comment on the brace line no longer makes the block look closed.
- Tests: `PIMPLE\n{}`, `PIMPLE\n{   }`, `PIMPLE\n{ a; }`, and the tool-level append.

### A built solver can live outside the OpenFOAM tree

`openfoam_solver_build` could only install an EXE where `FOAM_USER_APPBIN` pointed,
and that directory is read-only on a system-wide OpenFOAM: the way through was a
hand-sourced bash with `FOAM_USER_APPBIN=...`. `openfoam_run` then refused the binary
because the name was not whitelisted and the custom directory is not on PATH.

- `binDir` (absolute) overrides `FOAM_USER_APPBIN` for an EXE, symmetric with `libbin`.
  The tool checks writability before wmake, creates the directory, and reports
  `binDir`, `binary` and `installed`.
- A successful build registers the absolute binary path (only a real, executable file)
  as trusted for the session; `openfoam_run` and the async tool launch it by path.
- `libbin` on an EXE and `binDir` on a LIB are refused with the right parameter named.
- Verified by building a tiny EXE into a workspace `binDir`, smoke-testing it and
  launching the same absolute path through `openfoam_run`.

### A multi-region case reconstructs every region

`openfoam_reconstruct` called `reconstructPar -time <t>` without `-allRegions`. In
org 14 `setRegionNames.H` then selects only `region0`, so a CHT case either failed or
came back incomplete. The time check also assumed `processor0/<time>`, while some
decompositions use `processor0/<region>/<time>`.

- Regions are read with `caseRegions`; `-allRegions` is passed when `regionSolvers`
  (or `system/regionSolvers`) is present, otherwise each region is reconstructed by
  name with `-region` — the `.com` layout and an implied region list both work.
- Times are read from `processor0/<time>` or `processor0/<region>/<time>`.
- Each region gets its own `checkMesh`; a static mesh is checked in
  `constant/<region>/polyMesh` because `reconstructPar` writes `<t>/polyMesh` only
  when the topology changed (AMR).
- `toConstant` copies each region's reconstructed mesh into
  `constant/<region>/polyMesh` with a `.bak`; a static mesh is a no-op instead of an
  error.
- Verified on `tutorials/multiRegion/CHT/coolingSphere` (4 ranks, one step): both
  regions reconstructed, mesh OK (45000 + 3375 cells).

### A launch asks before it saturates the machine

`mpirun -np 8 foamRun` on a six-core host with other runs already plugged in starts
happily and only gets slower — no error anywhere. Two real sessions measured it: the
step went from 0.064 s to 2.5 s, and a host sat at 1-minute load 29.79 on 6 CPUs while
the plugin knew of no runs at all.

- Before a solver launch the run tools compare the requested ranks with
  `host CPUs − ranks of runs this plugin holds` (`running`, `stopping`, `stalled`).
- More ranks than free → `needs_input` (`parallel-capacity`) with the numbers and three
  answers: run anyway, reduce to the free cores, wait. Nothing starts unanswered.
- A busy host whose ranks still fit → the run starts and the reply carries
  `capacityNote`; a question there would nag and get switched off.
- Cheap utilities (`blockMesh`, `checkMesh`, `decomposePar`, `foamToVTK`, …) are never
  gated. A cluster queue cannot be seen from here, and the note says so.
- `capacityGate: ask | warn | off` (default `ask`); `openfoam_run_list` reports
  `runningRanks` and the host capacity, so what is already booked is visible.

### A solver you built runs without an `extraCommands` entry

`openfoam_run` refused a custom solver (`foamMultiRunLCCHT`) with "not in the command
whitelist": the list knew `foamMultiRun` but not the user's compiled clone, so the run
fell back to a hand-sourced bash. The run gate now trusts an EXE that
`openfoam_solver_build` compiled this session — its name comes from `Make/files` and is
bounded to a single identifier, so it can never be an arbitrary command — and says so in
the refusal hint and both run-tool descriptions.

### One run history, in the journal — no separate runbook

Two append-only diaries at the workspace root (`runbook.md ## Runs` and
`WORKSPACE.md ## Tasks`) recorded the same kind of event as two other files. A run
belongs to a case, and a case already has a journal section, so the run line now
lives there, interleaved with the edits.

- `runbook.md` and `## Tasks` are gone. `WORKSPACE.md` is declarative (brief + layout +
  mode), and the single human history of the workspace is `cases/JOURNAL.md`.
- A finished local run appends `run <id> · <status> · t=… · <wall> · <command>` to the
  owning case's section, idempotently by `run <id>`; the machine half stays in
  `<case>/.openfoam-runs/` (liveness, `run_list`).
- `openfoam_run_record` (68th tool) writes a run the plugin did not start — a cluster
  run, a colleague's run — with a `site:` tag, deduplicated by the whole line. This is
  the run the study most needs to remember and no local daemon ever saw.
- `docs/workspace-layout.md` renames the two-record section and shows the merged shape.

### `postprocessing/` is not only pictures

The audit called an undescribed file a `figure`, which is wrong once the directory holds
what a study actually leaves there: a CSV a plot script read, a `log`, a `.py`. The rule is
renamed and the wording follows.

- `figure-not-recorded` → `postprocessing-file-undescribed`, `figure-missing-file` →
  `postprocessing-file-missing`; the message names the kinds of file an entry may own.
- `openfoam_figure_record` says explicitly that an entry owns any file type: a PNG, a PDF,
  a plotting script, the CSV it read, a log.
- `figures.md` header and `docs/workspace-layout.md` follow the same wording.

### No seed directory: a reference is a role, a donor is `refs/`, a package is `dist/`

`mother-case/` promised a pristine seed and, in a real workspace, sat empty for hours
while the actual seed was hand-copied under `deploy/` — together with a second copy of
`src/` and of `scripts/`. A directory nothing reads is a trap, and a second copy of the
sources goes stale silently.

- The skeleton no longer creates `mother-case/`. A workspace with one is reported once as
  `legacy-mother-case`, with the two places its content belongs.
- The setup a sweep starts from is a case, marked `role: mother` in `cases/JOURNAL.md`
  (`openfoam_case_record(role:)`); `variant` and `scratch` are the other two roles. A
  change recorded below the role line means the reference has moved since it was
  declared, and the audit says so (`case-role-mother-modified`) — exactly the "we
  changed it until it was unrecognisable" case, now visible.
- A donor that must stay byte-identical to its source lives under `refs/<study>/seed/`:
  `refs/` is not a creation wing, so nothing writes into it.
- `dist/` is added as the single output directory (packages you hand over: archives
  built by a script) and is tolerated by the audit without being walked. A compiled
  library does not belong there — it belongs where `wmake` put it.
- `docs/` is tolerated by name: study notes are legitimate content of a workspace.

### A slice, because a surface hides what is inside

A 2 × 0.4 × 0.4 m box with a 350 K sphere inside rendered as a uniformly cold box: the
outer boundary is all a camera sees, and no angle, zoom or colour map reaches the
interior. Two fixes on the same report.

- `openfoam_render` takes `slice: "x" | "y" | "z"` (or `{axis, at}` / `"y:0.2"` for a
  coordinate): the case is cut with a plane, the cut is coloured by the same field, and
  the view turns to look along the plane. The reply reports `slice.cells`, and
  `slice-outside` / `slice-empty` say when the plane misses the mesh instead of
  returning a blank frame. Verified on the reported case: the disc appears, 6022 cells.
- `docs/conventions.md` and the `openfoam-viz` skill name the route: a surface hides the
  interior, so slice instead of tilting — and do not hand-write pvpython for it (a
  distribution ParaView 5.x crashes headless, `ColorBy` differs between 5.x and 6.x, and
  a script in `/tmp` is gone by the next command).

### Three times of a file (documentation only)

`docs/conventions.md` now states what a date can and cannot prove: `ctime` is not
creation, `btime` is real on ext4 here, and a comparison of dates is worthless once a
tree was copied — measured case: `polyMesh/points` 6 ms older than the `blockMeshDict`
that produced it. No tool was added; the questions that matter are already answered by
`case-library-shadowed`, by `wmake`'s log, and by the journal.

### `cases/` stays one level; a study is a line in the journal

Two rules of this plugin disagreed about nesting. `cases-entry-not-a-case` called any
directory in `cases/` that is not a case "remove it", while the journal audit walked the
same tree recursively and found sixteen cases, eight of them inside `cases/zhang2014/`.
A paper's bundle is a real thing and needs a place, so the place is now named.

- `cases/` is one level: `cases/<name>` is always a case. A study groups its runs with
  `- series: <study>` in each variant's identity block, which the journal already
  indexes, filters and can rename without touching a path. A bundle that must stay
  byte-identical to its source belongs in `refs/<study>/`.
- `openfoam_case_record` takes `series`, and the identity block writes and reads it.
- New audit rule `cases-nested-series` (warn) names how many runs sit inside the
  directory and the flattening it expects; `cases-entry-not-a-case` no longer fires for
  the same tree, so one problem is reported once.
- `docs/workspace-layout.md` states the rule and the findings table is up to date (the
  journal rules were listed as `info` after they became `warn`).

### A journal nobody reads is not a journal

A workspace held sixteen runs and a section in `cases/JOURNAL.md`; `postprocessing/`
held two pictures and an empty table. The audit called that `ok`, because an
unrecorded case was an **info** finding, the summary table in `figures.md` was never
filled by anything, and the only writer of a figure row was `openfoam_render` with
`out_path`. Three separate holes, one symptom: the journals did not describe the
workspace.

- A case section now carries its identity — `origin` (which tool or which manual copy,
  and from what), `purpose` (the sentence the variant answers) and `created` — with
  the edit history below it. `openfoam_case_record` writes or corrects that block, which
  is the only way a tree that arrived by hand can enter the journal at all.
- Sections are keyed by the path inside `cases/` (`## zhang2014/gas_m15`), not by the
  directory name: a bundle of runs used to produce `## gas_m15`, which collides with a
  top-level variant and cannot be mapped back to a directory.
- `figures.md` holds named **entries** instead of an append-only line log: `### <name>`
  owns `files:`, and one entry may own a script and its PDF and PNG, or a numbered
  sequence. `openfoam_figure_record` records what a script produced; `openfoam_render
  out_path` records itself under the file's own name.
- `openfoam_workspace_audit` compares both files with the disk and reports drift as a
  **warn**: a case with no section, a section whose directory is gone, a section with no
  purpose, a file in `postprocessing/` that no entry mentions, an entry pointing at a
  file that is not there. A directory under `cases/` that holds cases is reported as a
  series with no entry.

### `rm -rf [0-9]*` is a deletion of `0`, and the guard never saw it

A session removed the fields directory twice with the same command: `[0-9]*` looks
like "the time directories" and matches `0`. The routing guard classified *writes* to
case dictionaries, so a deletion — no `system/`, `constant/` or `0/` path in the
command, no `>>` — was not a hit at all, and the cleaner that exists for exactly this
was never suggested.

- A shell deletion (`rm`, `rmdir`, `unlink`, `shred`, `find -delete`) is classified as
  a deletion. When a token can match `0`, `constant/` or `system/` — `[0-9]*`, `*`, a
  literal `0` — it is refused **in every routing mode short of `off`** (in `warn` too:
  `warn` prefers a plugin tool, it does not licence data loss) and the reason names the
  directories it would have taken.
- `rm -rf 0.5 processor*`, `./postProcessing` and `find -delete` on case artefacts are
  a deletion too, redirected to `openfoam_clean`; `/tmp/scratch` and `rm -f notes.txt`
  are left alone, because noise teaches users to bypass the guard.
- In `warn` mode the note now rides on the tool result as `routingWarning`: it used to be
  computed and attached to nothing, so `rm -rf 0.5` and a shell `blockMesh` looked
  exactly like a clean run.
- `openfoam_clean` says why it exists: a time is a number (`keepLatest`, `keepTimes`,
  `keepRegex`), not a glob, and `0/`, `constant/`, `system/` are out of reach.

### A relative path means "here", and "here" is the session, not a pinned profile root

A session opened a fresh workspace, called `openfoam_workspace_init` without a root, and
the skeleton appeared **inside a different project**: the profile's `caseRoots[0]`, an old
tree the plugin had been pointed at months earlier. Every creating tool defaulted there,
so a whole task could be built in the wrong directory while every result said `ok: true`.
The plugin never asked DSH where the session was, and `CORE.md` asserted the wrong thing
in writing ("the workspace is `caseRoots[0]`").

- The plugin now reads the session directory from DSH (`workingDirectory.ensure`) on
  every tool call and resolves **relative paths against it**: a case path, a clone
  destination, a scaffold path, the workspace root. `caseRoots` stays as the fallback for
  a context that reports no directory, and as the containment boundary.
- The layout guard (`enforceWorkspaceLayout`) judges a new case against the session
  workspace; a tree inside an old `caseRoots` entry is not its business.
- `CORE.md` and `docs/workspace-layout.md` state the rule instead of the opposite one:
  the workspace is the session's working directory, `caseRoots` is not the workspace.
- The seam that carries both guards is now awaited (it resolves the session directory);
  a restricted context without the service still mounts, and the getter never throws.

### The workspace layout is a frame, not a per-task improvisation

A session starts on the directory the user set in DSH, and with no recorded layout
every task invented its own tree: a case at the root here, a `mother-case` there,
renders next to the dictionaries. The layout is now created once and read
afterwards. Two tools, `docs/workspace-layout.md` and a short section in `CORE.md`:

- `openfoam_workspace_init(mode, task)` materialises the skeleton — `WORKSPACE.md`,
  `refs/`, `cases/`, `mother-case/`, `scripts/`, `postprocessing/figures.md`,
  `runbook.md` — and adds `src/` only for the `solver`/`library` modes. Idempotent
  and non-destructive: `refs/` is never written, an existing file is kept, and a
  second call reports `markerCreated: false` and `dirsCreated: []`.
- `openfoam_workspace_audit()` reports drift with a fix per finding: a case outside
  `cases/`, a case at the workspace root, an unknown top-level folder, a missing
  marker, a code mode without `src/`. It reads only and never moves a file.
- The layout encodes one rule: everything runnable is a case in `cases/` (a variant
  is `case_clone` plus one override), everything compiled with wmake is in `src/`,
  and a case-local model is `cases/<case>/customModels/`.
- A rendered frame becomes a recorded figure only when it is kept: `openfoam_render`
  gained `out_path` (copy the PNG into the workspace, relative to its root) and
  `note` (one line on what it shows). A saved frame appends one line under
  `## Renders` in `postprocessing/figures.md` — file, case, time, field, view,
  note — and a missing note is written as `— (no note)` instead of being dropped.
  A frame without `out_path` still lives only in a temp directory, because a
  production case may be read-only.
- `runbook.md` is written by the plugin, not by the agent's memory: a run that
  reaches a terminal state appends one line under `## Runs` (case, verdict, last
  time, wall time, `runId`, command), keyed by the run's `startedAt` so the line
  is deterministic and the append idempotent across snapshots and a restart. The
  human table above it is never rewritten.
- The layout is enforced at the seam, not only described: `enforceWorkspaceLayout`
  (`off` / `warn` / `deny`, default `warn`) watches the case-creating tools and
  attaches a `workspaceWarning` when a case or repository lands outside
  `cases/`/`mother-case/`/`src/`, refusing with a redirect in `deny` and asking for
  `openfoam_workspace_init` on a bare workspace.
- `cases/JOURNAL.md` is the map of the variants: a case cloned six times is six
  directories, and the journal says what each one is. `case_clone`,
  `clone_tutorial` and `case_scaffold` take a `note` and write the creation line
  (purpose and source); every **applied** `dict_set` appends one change line,
  `file · entry: old → new`, because a clone changes nothing and the difference
  from the seed is exactly the edit. A preview, a refused edit or a case outside
  `cases/` writes nothing, and the machine undo record stays in
  `.openfoam-changes/`: the journal is history, not a rollback. `workspace_audit`
  reports an unjournaled case (`case-not-journaled`) and a missing file
  (`no-journal`).
- The mode (`calculation`, `solver`, `library`, `case-local-model`) is the agent's
  classification of the first message and changes only which wing is populated, not
  the folders; the mode is recorded in `WORKSPACE.md`, so the next session reads it
  instead of deciding again.

### The context budget is read, not guessed

Long sessions kept announcing "context is running out" from a number the model had
invented — one said 17k left while the proxy measured 258 903 of 1 048 576 tokens
used, and no request ever hit the real window. `CORE.md` now forbids estimating the
remainder: the billed input comes from `acp_status`, and the threshold in a
compression nudge (say "200k") is the amount of foldable history, not the model
window. Blocking a goal or asking for a new session "because the context is
exhausted" now requires the measured number, not an estimate.

Tests 497 → 521 (`test/workspace.test.mjs`, `test/runbook.test.mjs`, `test/figures.test.mjs` and `test/journal.test.mjs` are new).

### The loader picks the library, not your build; and a run can die without a word

A session lost hours to a library that was rebuilt correctly and never loaded, and to a
run the kernel killed silently. Both were reported as tools that "do not work".

- `case-library-shadowed`: `openfoam_check` lists every copy of a `libs (...)` entry on
  the loader path with size and mtime, says which one a run will load, and states that
  rebuilding another copy cannot change it.
- Liveness reads `/proc/<pid>/stat`: `kill(pid, 0)` succeeds for a **zombie**, so an
  OOM-killed run reported `stalled (pid alive)` long after `ps` was empty.
- Peak RSS per rank is sampled while the run is alive (`peakRssMB`, `peakRssRanks`), and
  `solve_verify` reports `oom` with the `dmesg` lines when a bad verdict has no error of
  its own. An unreadable ring buffer yields nothing, never a claim.
- `mpirun -np 4 --bind-to none --map-by node -mca btl tcp foamRun -parallel` parses: the
  launcher's options are skipped instead of being read as the application, while `-x`
  and `--env` still pass the variable allowlist.
- A refused `env.X` names the setting that fixes it (`envAllow`) instead of reading as a
  policy against the user's variable.
- `openfoam_render` renders a **decomposed** case straight from `processor*/`
  (`CaseType="Decomposed Case"`) instead of an empty scene that forced a reconstruction
  for a picture.
- `openfoam_reconstruct` reports which mesh checks failed, and for an AMR mesh says that
  split faces fail the volume/skewness checks by construction.
- `openfoam_usage_report` returns one table with `session` and `total` per tool: "90
  calls, 19 tools" read as "the plugin never saw my renders" because the first list was
  this process and the accumulated file was a second one.

Not added, on purpose: `seam_report`, `amr_stats`, `run_compare`, `mesh_figure`,
`env` — each encodes one project's acceptance test; the general parts already have a
tool (`field_stats`, `profile`, `solve_verify`, `render`, `dict_set`).

## v0.9.66

### Back from processor*/ — one tool, org-aware

A restart from a refined parallel mesh used to be a manual copy of
`processorN/0.05/*` into `processorN/0/*`, which drops `polyMesh` and stops with
`Cannot find file "points" in directory "polyMesh"`. `openfoam_reconstruct` is
the missing step:

- `time: "latest"` or `"0.05"` maps to `-latestTime` / `-time`, `fields: false`
  to `-noFields`; it reports the reconstructed times, the cell count, the
  `checkMesh` verdict and whether `cellLevel`/`pointLevel` came with the fields;
- `toConstant: true` copies `<time>/polyMesh` into `constant/polyMesh` (the old
  one is kept as `polyMesh.bak`) — the re-decompose/restart recipe after AMR;
- **org-14 has no `reconstructParMesh`** binary: `reconstructPar` reconstructs the
  mesh and the fields together (`readUpdateReconstruct` → `writeComplete`), so
  the tool drives it for both; the whitelist entry stays for com builds;
- `openfoam_run` gained `time` for `decomposePar` only (`-latestTime`/`-time`)
  and reports the resulting `processorDirs`/times; any other app is refused and
  pointed at `openfoam_reconstruct`.

Tests 489 → 494 (`test/reconstruct.test.mjs` is new).

### Who calls this, and what it reaches

"The AMR seam only freezes when `syncParallel` is false — does `reorderCoupledFaces`
still reach `processorPolyPatch::order`?" was answered by reading files and drawing
the tree by hand. `openfoam_call_graph` answers it from the sources:

- direction `callers` (who calls it), `calls` (what it calls, depth 1–3) or `both`;
- scans `src` of the install by default, or any path in the install or your workspace,
  so the same query runs against a re-implementation;
- calls written with the parenthesis on the next line (`coupledPolyPatch::order` then
  `(`) are found too;
- cycles and overload sets are marked (`cycle`, `overloaded`/`omittedSites`) instead
  of being expanded into noise; names it cannot resolve are listed as `unresolved`
  rather than dropped;
- a symbol that is not defined returns suggestions by name fragment, not an empty answer.

It is lexical, not a compiler: a member access `owner()` may resolve to an unrelated
`owner()` of another class — `via` gives the call line, so the claim stays checkable.

### Blocks are editable, not just keys

`functions { … }` in controlDict and `topoChanger { … }` in dynamicMeshDict are
blocks, and the entry editor rightly refused them — every session that needed one
fell back to write/python. `openfoam_dict_set` now takes the block too:

- `block` + `blockText` creates or replaces a sub-dictionary by dotted path
  (`functions/forces`, `topoChanger/mover`); a missing ancestor chain is created;
- `removeBlock: true` deletes it and leaves a valid empty parent;
- the body is re-indented, `${VAR}` is left untouched, and unbalanced braces or
  an unterminated string are refused before anything is written;
- impact and approval stay per block: `functions/*` is critical and needs the
  approval service, a live run still asks again, a preview shows the action
  (`created`/`replaced`/`removed`) and the line;
- undo restores the whole previous file from the journal snapshot, and
  `dict_set(edits: [...])` accepts block edits in the same batch;
- a failed path lists the blocks that do exist.

### Diff by function, not by file

Porting a class between OpenFOAM versions was answered with a hand-written parser:
strip comments, match definitions, count lines, and hope the fragments cut out of
the two files line up. One "differing" block turned out to be a cut artifact and
produced a wrong conclusion. `openfoam_source_diff` is that comparison as a tool:

- two files, each resolved in `install` or `workspace` (install-to-workspace is the
  usual case), compared **by function**: identical, differing (number of changed
  lines plus the first difference), signature-only, or present on one side only;
- comments, blank lines and `lnInclude` includes never count as a difference;
- a renamed class (`hexRef3D` vs `hexRef8`) still pairs its methods by name and
  arity, and reports the rename; overloads are paired by arity;
- `b` may be omitted when the install tree holds exactly one file with the same
  basename — the common "my port against the reference" call;
- non-function content (constants, includes) is reported at file level, and a file
  with no parsed definitions falls back to the whole-file verdict instead of
  answering "identical".

### Switches in `env`, a wall for a run, and a crop that fits a flat mesh

A session that built an AMR library could not pass its own switches (`AMR_*`) to a run;
every measurement that needed them went through bash and left the registry, the verdict
and the ETA behind. The same session found a 2D case refusing a crop box written as a
plane. Three changes, one per workaround:

- `env` on `openfoam_run`, `openfoam_run_solver_async` and `openfoam_solver_build` accepts
  any name matched by the built-in safe prefixes (`FOAM_*`, `OMP_*`, `MPI_*`, …) or by the
  new `envAllow` setting (exact name, `PREFIX_`/`PREFIX*`, or `/regex/`). The accepted
  names travel as NAME/VALUE argv pairs and are exported as data — never `eval` — while
  `LD_PRELOAD`, `LD_AUDIT`, `PATH`, `BASH_ENV` and the other loader/shell hooks stay
  refused whatever `envAllow` says. The refusal names `envAllow`, so a switch is no longer
  a reason to leave the tool. `mpirun -x NAME=VALUE` in a command string reaches the solver
  the same way, so it passes the same gate — a hook is refused in argv too, and a switch
  accepted through `envAllow` is accepted there.
- `wallLimit_s` stops a run that overruns its budget: it ends `stopped` with
  `stoppedBy: "wall-limit"`, the snapshot and reply keep `wallLimitS` and `wallDeadline`,
  and the log stays intact for `openfoam_solve_verify`. The timer is stored with the run,
  so a restart still enforces it.
- `openfoam_render` bounds: equal limits are accepted, a box is clipped to the mesh, and on
  a flat (2D) mesh an axis written as a plane (`z=[0,0]`) shows the whole thickness instead
  of selecting nothing. A box that still misses the cell-centre plane names the mesh
  bounds, the axis and the requested interval instead of only "no cell". Cell selection is
  vectorised (`vtkCellCenters` + numpy), so the 400k-cell cap and the per-cell Python loop
  are gone; `vtkExtractCells` is imported from `vtkFiltersCore` or, on builds that keep it
  there, `vtkFiltersExtraction` — the hard import from the first module broke every crop.
- `openfoam_solver_build` now returns `buildCommand`, the exact `wmake` argv, so the
  `-jN` before `libso` order is readable without a shell.

### A window on a seam, a field the reader does not list, and the last time by default

A session produced a ParaView render of one seam by hand, with its own script, and named
three gaps in `openfoam_render`. Two were real, and one of them was two defects at once:

- `bounds: [[x0,y0,z0],[x1,y1,z1]]` crops the picture to a box — the cells whose centre
  lies inside it are kept (`vtkExtractCells` on the fetched block), the camera is fitted
  to what remains, and the reply carries `crop.cells`. `zoom` was the wrong tool for this
  and always had been: it magnifies the whole-domain fit and past ~8 clips the geometry.
  When the domain is a strip (aspect above 5) and no crop was given, the reply says so in
  a `hint` instead of leaving the user to guess.
- The field list came from the time the reader opened, so `cellLevelField` — written from
  the first refinement onwards — was reported as "not a field of this case" while
  `0.05/cellLevelField` was on disk. The renderer now reads that file itself when the
  reader's list lacks the name (scalar fields; the reply says `injected: true`).
- `time_step: -1` (the default, documented as "the last") rendered **t = 0**: the reader
  was never moved. It now selects the last written time and the reply names it, because
  an index is not a time.

Discrete fields still render with a continuous colour table: `NumberOfTableValues` is not
reachable through the Python API in ParaView 6.2, so `cellLevel 0/1` gets an interpolated
palette. That is a known limitation of the reader, not of the tool, and the number to read
is the histogram, not the shade.

### A registry is not a live run, and an edit on a live run is a question

A session lost two runs the honest way: the log a running solver still writes lives in
`.openfoam-runs/`, and `openfoam_clean what:["runs"]` deleted the whole directory —
record, log and the file the harness job was streaming, so the job had nothing left to
follow. The same report showed the other half: `dict_set` on a `system/` dictionary
during a live run only *warned*, and a run died on an `endTime` edit made for a template.

- `openfoam_clean` never touches a live run. `what:["runs"]` now drops the **log** of a
  finished run and keeps its record (compaction: 1.2 GB of `.openfoam-runs/` becomes a
  readable registry); `what:["runRecords"]` drops record and log of finished runs. A run
  still going is reported under `skipped` with its id and `t = …`.
- `openfoam_dict_set` asks through the approval seam before writing a `system/`
  dictionary while a run of that case is alive, and refuses when the answer is no. A
  preview never asks, and the reason names the run ids.
- `chem-rtol-loose` scales with the mechanism: 20+ species warn above `1e-3`, smaller
  mechanisms above `1e-1` (what the tutorials use). A measured DRM-19 case with
  `relTol 1e-2` returned $10^{12}$ from seulex and the flame collapsed.

### A skill for the 1D burner flame

`openfoam-burner-flame` (18th skill) now opens with the configuration itself: what
"burner-stabilized" means (the flame sits where $S_u$ meets $U_{in}$, so its position is a
result), a three-row table separating it from a freely propagating flame and from a 3D
combustor, and the two independent controls with blow-off and flashback named. Then:
`foamRun` + `multicomponentFluid`, the laminar
reaction model, ODE tolerances per mechanism size, the burner as a `cellZone` with
`semiImplicitSource` in `volumeMode specific` (the `absolute` amplification worked out),
an outlet whose `inletValue` must be the burnt mixture, a `lineUniform` profile through
the front, and a 20-step smoke run before the sweep. It also corrects a widespread
recipe: **OpenFOAM.org 14 has no `thermalDiffusion` switch** — Soret is the `DT` block
inside the laminar thermophysical transport coefficients, and without it nothing prints
a warning.

Tests 453 → 459 (`test/cleansafe.test.mjs` is new).

- `openfoam_check` gained `decompose-mesh-only-at-a-time`: a decomposition whose mesh
  lives only in `processor*/<time>/polyMesh` (what `decomposePar -time <t>` produces after
  AMR or on a moving mesh) leaves no `processor*/constant/polyMesh`, and a solver starting
  from constant stops with `Cannot find file "points" in directory "polyMesh"`. The rule
  names the times it found and asks for `decomposePar -time <t> -constant` (`-force` when
  the partition changed). Reported from a session that lost a restart to it.

- **`skills/openfoam-combustion`** — the general combustion skill: the reaction model of
  each flavour (`constant/reactionProperties` in org with no switch, `combustionProperties`
  with `active` in com), the "Reaction model not active" failure and its org-14 `fvModel`
  half, model choice (`laminar`/`EDC`/`PaSR`/`FSD`) with the mesh consequence, the ODE
  integrator (`seulex`, `absTol`/`relTol`, why the stock `relTol 1e-1` is a compromise),
  the `alphaY`/`alphaTemp` limiters that are off by default, a composition that can burn
  (species sum, the 298.15 K enthalpy reference, `inletOutlet` seeding a second flame) and
  three proofs that heat release is real.
- `docs/design.md` gained "how a skill gets discovered: the description is the router" —
  the four-part description contract (trigger, payload, promise, boundaries), the
  front-loading rule forced by DSH's 500-character cut, the difference between what
  `test/skills.test.mjs` can check and what is a review duty, and the two-level convention
  (siblings with boundaries versus an umbrella skill that routes in its body).
- Three checks were wrong on stock tutorials and are fixed: `closed-domain-no-pref` no
  longer fires for a compressible solver (the equation of state supplies the pressure);
  `outlet-inletvalue-fresh` requires an injected *composition*, not merely a colder
  `inletValue` (`counterFlowFlame2D` legitimately has one); `chem-rtol-loose` moved from
  `relTol > 1e-4` to `> 1e-1`, and the two missing-limiter rules became `info` — stock
  cases omit both, so the advice must not compete with real findings.

- **ParaView where it is the cheaper reader.** `openfoam_vtk` now says when *not* to use
  it: it writes a whole reconstructed copy, while the ParaView OpenFOAM reader opens a
  decomposed case in place (`CaseType="Decomposed Case"`, no `reconstructPar`) and serves
  every time step from one reader. `CORE.md`, `docs/conventions.md` ("Reading a quantity
  over thousands of times: let the reader do it", with the measured 2904 layers in 68 s
  and the ~93 000-file alternative), and the `viz`/`stats` skills carry the same rule, so
  an agent stops building a hand-made VTK pipeline for a history.
## v0.9.65

**A case can be wrong in ways that run to `End`.** A session reproducing a 1D
premixed flame with DRM-19 spent most of its time on failures that print nothing
useful: chemistry that never happened, a source term written into a file nobody
opens, a source multiplied by $10^{14}$, and an outlet that injected the fresh
mixture into the products. This release turns each of them into a doctor rule, and
fixes the three small things the same session hit in the plugin itself.

### A reused log name made a new run look finished

The launch wrapper sources a bashrc before `exec … >"$log"`, so for a second or two
the **previous** run's file is still on disk. With a reused `logName` the first
snapshot read its `End` and reported `status: success, lastTime: 0.5` at zero bytes
written — the new run was declared finished before it started, and the job settled.
The log is now emptied **before** the spawn (`test/logtruncate.test.mjs`).

### Three smaller things

- `openfoam_dict_set` says so when a run of the case is alive and the dictionary is
  under `system/`: OpenFOAM re-opens it on the next step
  (`fileModificationChecking`), so the edit is not harmless. The reply carries
  `runNote` and `liveRuns`; the change is still allowed.
- `openfoam_profile` defaults to **one bin per cell** (10…200) instead of one per
  eight. A 0.2 mm fuel dip in a 35 mm flame used to be averaged into 0.9 mm bins and
  read as "no effect". The reply now reports `binResolution` (cells per bin) and a
  `binNote` when the curve is coarser than the field.

### Seven setup rules (`openfoam_check`)

`chem-reaction-model-missing` (org reads `constant/[region/]reactionProperties`,
com `combustionProperties`), `fvmodels-dead-location` (v14 reads
`constant/fvModels` then `constant/fvOptions` and stops — a file in `system/` is
never opened), `fvmodels-wrapped`, `source-volume-mode-absolute`
(`Su = value/V_zone`), `sample-set-legacy-type` (`uniform` -> `lineUniform` in
v14), `decompose-subdomains-mismatch`, `outlet-inletvalue-fresh`.

Every rule has a fixture that must fire and a control case that must stay silent
(`test/rule-coverage.test.mjs`, `test/setupchecks.test.mjs`).

Tools 60, skills 16, tests 435 -> 450 counted with `node --test test/*.test.mjs`.

## v0.9.64

**A run is not its leader, and "the leader pid is dead" is not "the run is over".**
A session stopped a baseline run with `job_kill`; `mpirun` died, six `foamRun`
ranks kept solving, and with two such runs on six cores the step time went from
0.064 s to 2.5–5.8 s. `openfoam_solver_stop` could not help: it signalled the
leader pid and answered "already ended" exactly when the orphans were left, while
`openfoam_run_list` showed the dead runs as `running`.

### What changed (`openfoam_solver_stop`)

- The stop signals the run's **process group** and every process still holding the
  run log, SIGTERM first and SIGKILL after 3 s. An MPI launcher may put its
  daemons in their own session, but the ranks inherit the log redirect, so the
  log is the handle that survives a dead leader.
- `alreadyEnded` now requires that the leader, the group **and** the log holders are
  all gone. Reproduced with four `foamRun` ranks: SIGKILL to `mpirun` left two of
  them running and the old code refused to touch them.
- A snapshot of such a run reports `leftoverProcesses: true` with `leftoverPids`
  and a note pointing at `openfoam_solver_stop`, so a list cannot present it as
  cleanly finished.
- `CORE.md` says it once: stop a run with `openfoam_solver_stop`, never `job_kill`
  (which only removes the watcher).

Three tests pin the mechanism (`test/stopgroup.test.mjs`): a dead leader with a
living rank is reported as leftover, the stop reaches it and the run ends
`stopped`, and a run that really ended signals nothing.

Tools 60, skills 16, tests 431 → 434 counted with `node --test test/*.test.mjs`.

## v0.9.63

**Radiation is the quietest physics in the plugin: every failure mode is silence.**
A `radiationProperties` with no `radiation` entry in `constant/fvModels` solves
nothing and prints nothing — the intensity field keeps its initial zero. A
`fvDOM` block without `nPhi`/`nTheta` dies during construction, not at the first
step. Two boundary conditions do not travel between flavours: `specularRadiation`
is registered in the com tree only, and `MarshakRadiation` prescribes `G` of P1,
not `IDefault` of `fvDOM`. So this release adds four doctor rules and a skill
rather than a setup tool: the model is a choice (which walls, what emissivity, a
2D `empty` set), not a file to generate.

### Rules (`openfoam_check`)

- `radiation-properties-missing` — the fvModel exists, the dictionary does not.
  **error** for org (the dictionary is opened with `MUST_READ`,
  `radiationModelNew.C:40-51`), **warn** for com, which prints "Radiation model
  not active" and runs with radiation off.
- `radiation-not-solved` — a real `radiationModel` in the dictionary and no
  `radiation` fvModel to instantiate it.
- `radiation-fvdom-angles-missing` — `nPhi`/`nTheta` read with `lookup<label>`
  (`fvDOM.C:290-291`) and therefore mandatory.
- `radiation-bc-not-in-this-flavour` — `specularRadiation` outside a com case, and
  `MarshakRadiation*` with `fvDOM`.

Silent on the stock set-ups that must stay silent: `multicomponentFluid/smallPoolFire2D`
(fvDOM, 2D) and the `gas` region of `multiRegion/CHT/reverseBurner` (P1, and no
`radiation on` line at all — org-14 has no such switch, the fvModel is the switch).

### Skill

`openfoam-radiation` (16th): the model choice by optical thickness, the full
dictionary, the fvModel block, the field and boundary table per model, the
verification order that ends the silent case (`field_stats` on `IDefault`: a max of
0 after ten iterations means radiation is off, not converged), and an explicit
boundary against `openfoam-cht`, `openfoam-schemes`, `openfoam-case-builder`,
`openfoam-amr` and `openfoam-transient-settling` — the overlap guard demanded all
five by trigger words and the description still had to stay under DSH's 500.

### Found while proving the rules on real cases

- `checkCase` without a `regions` list reported `missing-file: system/fvSchemes not
  found` for a **multi-region** case whose dictionary lives in
  `system/<region>/fvSchemes`. It now discovers the regions itself (`caseRegions`)
  when the caller passes none, so a direct call and the tool agree.
- `specularRadiation` in an org case is a **warning**, not an error: this
  repository's `libradiationModels.so` exports no such symbol
  (`nm -D … | grep -c specular` → 0 against 27 in com), but a case can register it
  from its own library — the report's case does exactly that with
  `libspecularRadiation.so` in `controlDict libs`, and only the loader knows which
  types a library adds.
- Three boundary types that stock org-14 tutorials use were missing from the known
  list and produced false `unknown-bc-type` warnings:
  `prghTotalHydrostaticPressure` (`smallPoolFire2D`), `turbulentEpsilon` and
  `externalTemperature` (`multiRegion/CHT/reverseBurner`).

### Counts

60 tools, 16 skills. Tests 410 → 431, counted with the CI command
(`node --test test/*.test.mjs`).

## v0.9.62

**A file index is not a time.** `foamToVTK` names its output by a numeric index
(`case_500.vtk` was `t = 0.5 s` on one build; a restart renumbers everything), so
two pictures from different times look interchangeable. A session compared them
and reported the conclusion as if the times matched — the tool that can remove
that class of mistake is a tool, not a skill.

### New tool

- `openfoam_vtk` (60th) converts a case with `foamToVTK` and returns the map a
  reader needs: per region, `map: [{ time, file, path, patches }]`, read from the
  conversion log itself (`Time:` blocks with `Internal`/`Patch` for org,
  `Internal`/`Boundary` and relative paths for com). It loops `-region` per
  region (org has no `-allRegions`), asks for `-useTimeName` where the build has
  it and falls back when it does not, passes a field list as one
  `(p T)` argument so no quoting reaches a shell, and takes `times`,
  `latestTime`, `noZero`, `noInternal`, `ascii`, `parallel`/`nprocs`.

### A conversion that writes nothing

`foamToVTK` prints every path and exits **0** on a read-only case. The tool now
checks the files it named: `reported 6 file(s) and wrote none of them` with the
reason (read-only directory → `openfoam_case_clone`), `partial` when some are
missing, and `nothing-listed` when the log describes no output. Proven on the
real CHT case, which is on a read-only volume:

```text
ok: false
error: "foamToVTK reported 6 file(s) and wrote none of them"
hint: "the case directory is not writable: foamToVTK writes VTK/ inside the case …"
```

### Verified

- `.tmp_channel` (org, 2 written times, 4 patches): 8 files, 36 122 B,
  `map[1] = { time: "0.5", file: ".tmp_channel_0.5.vtk" }`;
- the same case through **com**: 8 files, 51 012 B, patches read from the
  `Boundary` lines and the `_500/` directory layout;
- `-time 0.5` → one time, 4 files; `-time 0` on a case whose only written time is
  `0` → one row;
- 8 unit tests (`test/vtk.test.mjs`) pin both log layouts, the argv order, the
  map, the file-name time, and the verdict rule.

Docs: `docs/conventions.md` "VTK for ParaView: which file is which time".

## v0.9.61

### Adaptive refinement was the one silent-failure surface with no checks

A refiner does not announce itself: a missing key is a startup fatal, an unknown flux
mapping dies hours later at the first mesh change, and a refinement zone that no
`topoSet` action ever created refines nothing and says nothing. Four rules now run in
`openfoam_check`, grounded in the sources of both flavours:

- `amr-required-key-missing` — org 14 reads `refineInterval`, `maxCells`,
  `nBufferLayers` and `dumpLevel` with `lookup()`; com v2606 reads eight keys with
  `get<>()`, `correctFluxes` included. Missing one is a `FOAM FATAL IO ERROR` at
  startup, not a warning.
- `amr-without-pcorr` — after refinement the flux does not satisfy continuity, and a
  case without a `pcorr` solver entry starts the next step from it.
- `amr-correct-fluxes-method` — the org refiner implements only `none` (and `NaN`
  while refining); anything else is a fatal "Unknown refinement method" at the first
  mesh change.
- `amr-refinement-zone-missing` — the `cellZone` of a `refinementRegions` entry that
  neither the mesh nor a `topoSet` action provides.

AMR is its own skill (`openfoam-amr`), not a section of `openfoam-cht` or
`openfoam-meshing`: the dictionaries, the flux table and the two flavours' different
meanings for the same pair are a procedure of their own.

### A mesh whose patches are all typed `patch`

Meshes produced outside OpenFOAM arrive with every patch typed `patch`, so the solver
treats an inlet as a wall. `openfoam_patch_set_type` retypes named patches in
`constant/[<region>/]polyMesh/boundary`, preview first, `.bak` on write, and reports
the patches that already carry the type and the ones that do not exist. It changes the
mesh only — the field boundary conditions in `0/` are the caller's next step, and the
reply says so.

### A build that ignored `Make/options`

`wmake` tracks source dependencies, not compiler flags: after a `Make/options` change
the old objects stay and the "successful" build keeps the previous library. The tool
now hashes `Make/options` + `Make/files` after each successful build into
`.dsh-build.json` next to them, and forces `wclean` when the recipe changed —
reported as `rebuilt: "Make/options or Make/files changed since the last build"`.
Verified on a throwaway module: first build 8.1 s, changed `LIB_LIBS`, second build
5.4 s with `wclean` first and the log showing recompilation.

### Three false positives from the same session

- `libs ("$FOAM_USER_LIBBIN/libmine.so")` is legal and OpenFOAM expands it; we cannot,
  and probing `lib$FOAM_USER_LIBBIN/libmine.so.so` reported the library as missing.
  Names containing `$` are now skipped by `case-library-missing`.
- `openfoam_case_clone` refused a destination under a second configured case root. It
  now accepts any root in `caseRoots` (relative `dst` still resolves against the
  first) and names the offending path in the refusal.
- The geometry-scale gate asked "is this millimetres?" on a stock tutorial:
  `damBreak` is 0.584 m. A case inside a `tutorials/` tree is a reference case and the
  gate stays quiet there.

### Counts

59 tools, 15 skills. Tests 401 → 410, counted with the CI command
(`node --test test/*.test.mjs`).

## v0.9.60

### The job card named the time reached but not the time it was running to

`openfoam_run_solver_async` registers its run as a harness job, and the card in the
GUI showed `running · t=0.00025334` — a number with nothing to compare it against:
1 % of a 0.02 s case, 0.03 % of a 1 s one. The progress line now carries the case's
own destination: `running · t=0.00025334 / 0.02`.

`endTime` is read once, from `system/controlDict`, when the job is registered — not
on every poll — through the `dictEntry` the rest of the plugin uses. An entry that is
not a plain number (`endTime $stopAt;`) is left out rather than printed as if it
were seconds. Runs adopted after a host restart pass `casePath` from the durable
record, so they show it too; a job already watched by the old process keeps its old
line until that host restarts.

### The session tree said nothing about a run that will wake the agent

A session running `mpirun -np 6 foamRun` showed it only inside that session's header
popover. Every other row of the tree was indistinguishable from an idle one, while a
*scheduled* task on a row gets a clock in the 16 px cell before the title. The tree
could not show a job even in principle: `SessionNode` carries `running`,
`runningSubagentCount`, `pendingInteraction` and `completed` — no job bit — and the
one slot the jobs UI fills is `conversation.session.header.actions`.

The bundle now fills `sidebar.session.row.leading` too, with this package's own icon
— the same mask the `openfoam_*` tool rows wear, so the cell says *which* producer
woke the Session — while a job of kind `openfoam` is running or stopping; the tooltip
carries the label and the progress line (`t=… / endTime`). A run on another machine reaches the host as a
`bash` job (`ssh` + `mpirun`), so the seat also accepts a live job whose *label*
names an OpenFOAM command: anything containing `foam` (`OpenFOAM`, `foamRun`,
`foamMultiRun`, `foamDictionary`) plus `blockMesh`, `checkMesh`, `snappyHexMesh`,
`decomposePar`, `reconstructPar`, `setFields` and `mpirun`. `npm test` and an ssh
keepalive still keep the cell empty; the price of a substring match is that a job
merely tailing `log.foamRun` marks the row while it lives. A command line is clipped
to 90 characters in the tooltip. The seat reuses the embedded `MARK_URL`, so
`node scripts/make-icon-mask.mjs` moves the row mark and the tool rows together. The seat's owner props are only the row's
`SessionId`, so the mark projects the shared `ctx.jobs` roster onto that Session —
the watcher is reference counted, one `job.list` stream per Session with a visible
row, released with the last row. Rows render the seat only while their primary state
is idle, so the status dot keeps the cell whenever the agent itself is busy, and a
second (scheduled) seat in the same cell simply pushes the title.

Registration is best-effort by design: no React, no jobs service, no slot registry —
or `ctx.jobs` appearing later than the plugin — and the seat is not registered at
all, leaving the tool accent untouched. Two framework details cost a round of
debugging: cordis refuses to read a service the fiber did not declare (`cannot get
property "slots" without inject`), so the seat waits inside `ctx.inject(['slots',
'jobs'], …)` rather than probing `ctx.slots`; and `locale` is optional, so it is read
through `ctx.get('locale')`, which bypasses that guard. The cost is one roster stream per visible
Session; if that ever shows up in a profile, gate the seat on the open Session or
drop it back to the header popover.

### A design document, and a guard for every number it publishes

The reasons behind the shape of this bundle lived in commit messages, in the tests and
in four pages that each explained a piece. `docs/design.md` now owns them: the
fact/procedure/tool split and the rule that puts a piece of knowledge in one of the
three, the ten principles, a limits table with the *reason* for each number, state and
what survives what, the eleven-step release contract, how an audit is run, and a dated
decision log. `docs/layout.md` is gone — it was the same material with stale numbers.
The README table points at the new page.

The document was gitignored once ("internal working document, never published"),
drifted, and was deleted in `7b38b5e`; rebuilding the knowledge took a session. So it
is tracked, shipped in the tarball, and guarded: `test/release.test.mjs` now reads
`package.json`, `README.md`, `locale/*.json` and every `docs/*.md` page and fails on
any tool or skill count that disagrees with the tree, on a count claim that spans
lines, and on *any* published test count — the suite cannot know its own size, so that
number rots silently. Historical lines (a version tag or an arrow) are exempt.

The guard earned its keep immediately: `package.json` advertised 12 skills while the
bundle shipped 14, and the README advertised 395 tests while the suite ran 398.

### The skill catalog has no byte cap; descriptions and ownership do

Our own 4 KB cap on the catalog (`test/skills.test.mjs`, added in v0.3.5) punished the
wrong thing. DSH truncates a *description* at 500 chars
(`dsh-tool-skill`, `DEFAULT_CATALOG_DESCRIPTION_MAX_LENGTH`) and imposes no total
budget; for comparison, a public CFD bundle ships 16 skills at ~6.7 KB of catalog. The
cap is gone, the description limit is asserted directly, and an ownership guard took
its place: two descriptions that share three or more significant trigger words must
name each other, because two procedures competing for one trigger make the model
invent a third.

Four descriptions gained the boundary sentence the guard demands, each near the start
where truncation cannot reach it: `openfoam-case-builder` hands multi-region cases to
`openfoam-cht` and mesh production to `openfoam-meshing`; `openfoam-meshing` ends at a
verified mesh and hands figures to `openfoam-viz`; `openfoam-library-dev` names both
`openfoam-code-modify` and `openfoam-solver-development`; and
`openfoam-transient-settling` hands number extraction to `openfoam-stats`.

Tests 391 → 401, counted with the CI command (`node --test test/*.test.mjs`).

## v0.9.59

Four defects reported from a real session, each reproduced before it was fixed.

### `closed-domain-no-pref` was an error on every closed case

OpenFOAM 14 keeps the pressure reference **inside** the algorithm
sub-dictionary — `PIMPLE { pRefCell 0; pRefValue 0; }`, as in
`tutorials/fluid/buoyantCavity` — and the rule looked only at the top level of
`fvSolution`, so a correctly referenced closed domain was reported as an `error`.
A false `error` blocks a green audit on every cavity-type case. The lookup now
scans the top level **and** one level of sub-dictionaries.

### `run_watch` counted the steps in its tail window

`progressFrom` sees only the last 200 KB of the log, so a 2000-step run whose
tail held 217 steps answered `steps: 217` while `openfoam_solve_verify` (which
counts the whole file) said 2000. The verdict now carries `steps` from
`countTimeSteps` over the whole log and `stepsInWindow` for the window, so both
questions have an answer and neither is mislabelled.

### `solver_status` ignored `lines`

The parameter was not declared, so `lines: 3` was silently dropped and every poll
returned ~3 KB of log — a real context cost per poll. `lines` now exists
(default 40, max 400), the reply reports `logTailLines` and `logTailTruncated`.

### A moving lid is not a dead inlet

`inlet-parallel-to-patch` fired on a wall with a prescribed tangential velocity
(a lid-driven cavity, a belt). Zero flux through a moving wall is correct, so the
rule now skips patches whose mesh type is `wall`; non-wall patches keep the
warning.

Tests 392 → 394.

## v0.9.58

A report from a session that developed a *library* rather than a case: the
plugin covered the calculations almost completely and the development half
almost not at all — every read of the user's own source went through `read`/
`grep` because the source tools only knew the installation tree.

### Your own sources are a scope, not a blind spot

- `openfoam_read_source`, `openfoam_source_search` and `openfoam_find_source`
  take `root` = `install` (default, unchanged), `workspace` (the configured
  `caseRoots` — a library or solver repository) or a path inside a configured
  root. A path outside every root is refused: a read tool that accepts any
  absolute path is a file-exfiltration surface, not a convenience.
- Verified on a real library repository: reading `kineticTheoryTransport/Make/files`
  with `root: "workspace"` works, `source_search` finds `Soret` in it, and the
  install scope still resolves `applications/modules/…` (it keeps its own
  resolver, which tries the install root before `src/`).

### `openfoam_solver_inspect` knew only solvers

A library has no main loop and no `createFields.H`, so the solver-shaped checks
produced three false conclusions on a real repository ("mainSource = the first
`.C`", "no simple/pimple/piso control header detected"). It now reads `LIB = …`
from `Make/files` and:

- reports `kind: "library"` or `"solver"` and only asks loop/control questions for
  a solver;
- lists **every** translation unit (`sources`), not the first one, and which of
  them includes `NoRepository` (the template-instantiation unit where models are
  registered);
- flags a library target outside `$(FOAM_USER_LIBBIN)`.

### A library build is now verified, and `libbin` actually decides

- After a successful library build the tool inspects the file: it exists, is not
  empty, `nm -D --defined-only` finds dynamic symbols, and `ldd` reports no
  `not found` dependency. A `.so` has no `-help`, so this is the only evidence
  that it can be loaded at all.
- **Found while testing it**: `libbin` was checked for writability and then never
  passed to `wmake`, so the library was installed into the sourced
  `FOAM_USER_LIBBIN` (silently replacing the user's copy) and the new check
  reported "the library was not written". `FOAM_USER_LIBBIN` is now set for the
  build, the check and the smoke run.
- Verified on a real library: built into a workspace `libbin`, 3 410 256 bytes,
  2 603 dynamic symbols, no unresolved dependency.

### A skill for the other discipline

`skills/openfoam-library-dev/SKILL.md`: a run-time library in its own repository —
reading it through the workspace scope, `wmake -jN libso` (the target must come
last), `libbin` inside the workspace, `NoRepository` as the registration unit,
`libs ("…")` in the controlDict as a `critical` change asking for approval, and
three validation levels where "the build passed" is only L0. `openfoam-code-modify`
stays the case-local `customModels/<Class>` path; the two now say which is which.

The skill catalog stayed inside its 4 KB always-on budget by trimming four
descriptions that had grown into abstracts (3 837 bytes now).

Tools 58, skills 14, tests 386 → 392.

## v0.9.57

A run that stops writing is not a run that finished. The job stayed open for as
long as the process lived, so a hung solver could keep a job — and its progress
line — forever, while nobody was told anything.

### A stalled run closes its job, with a way out

- The bridge now tracks how long `runSnapshot` reports `stalled` (ten minutes of
  silence, `STALL_MS` in `lib/runtime.js`) and closes the job as **failed** after
  a grace window **(`closeStalledAfterMinutes`, 30 by default, `0` disables**).
- The notice says what it does not know: "no output for 30 min: the run is
  stalled (pid alive, t=…). It may be inside one very long step or hung — check
  with `openfoam_solver_status`, stop it with `openfoam_solver_stop`, or wait
  again with `openfoam_run_watch`." The registry record and the pid are untouched:
  the agent wakes with a decision to make, not with a dead job.
- Verified by two tests: a stalled snapshot settles `failed` after the window; with
  the window off the job stays open (and the test cancels it, because a referenced
  interval keeps the host awake on purpose).

### One instruction instead of a habit

`CORE.md` gained: "a long run -> `openfoam_run_solver_async`, then wait with
`openfoam_run_watch` or end the turn: the harness job's `End` wakes you. Never
poll a run on a timer." The habit it replaces is the one that made an agent
re-check a log every few minutes instead of letting the notice arrive.

### The profile caps the wake-ups

`cordis.patch.yml` in the live profile now sets, for `tool-jobs`,
`completionDelivery: wakeup` with `maxConsecutiveWakes: 6`: a run that crashes in
a loop can wake the session at most six times in a row instead of every restart.
Documented in `docs/conventions.md` beside the watchdog rules — the same place
that says the plugin schedules nothing by itself and that periodic checking is a
scheduled task, not a timer inside the plugin.

Tests 384 → 386.

## v0.9.56

A real session's report, triaged rather than agreed with: eight claims were real,
four were not, and the four mattered — two of them pointed at a fix that would
have made things worse.

### The wmake failure was argument order, not the `-j4` token

`openfoam_solver_build` ran `wmake libso -j4` and `wmake` answered
`could not change to directory '-j4'`, because options must come before the
target. The report proposed `wmake libso -j 4`, which fails the same way with
`'-j'`. Verified by building a throwaway library three ways; the tool now runs
`wmake -j4 libso` (`wmakeArgv(isLib, jobs)`), and the order is pinned by a test.

### Two checks confidently answered in the wrong dialect

- `no-energy-flux-scheme` accepted only `div(phi,e)` and `div(phi,h)`, so a
  reacting case whose energy group is `div(phi,Yi_h)` — every
  `multicomponentFluid` case — was told it had no energy equation. The check also
  never ran at all on a multi-region case, because it needed an `application` and
  a CHT case names its solvers in `regionSolvers`.
- `unbounded-viscous` fired on laminar cases, where `nuEff == nu` and there is no
  eddy viscosity for a limiter to bound. It is now skipped when
  `simulationType laminar`.

### A failed run now arrives with a plan

When a harness job settles as failed, the settlement carries a diagnosis: the
fatal line, the `diagnose_error` category and the first two steps to try, instead
of a bare "the solver died — look at the log tail".

### Two new tools

- **`openfoam_profile`** averages a written field into bins along one axis and
  returns the curve — the profile a 1D or 2D case is judged on. Cell coordinates
  come from the mesh (vertex centroids, no written `C`), values from the field
  files, and with `time2` the reply adds `rms` between the two curves and the
  shift of the peak: "did it move", answered in one call instead of a script.
  Works on a decomposed, read-only or reacting case.
- **`openfoam_pdf_text`** writes the whole text of a PDF to a `.txt` beside it
  (`pdftotext -layout`, page ranges `7`, `3-9`, `12-`), because `read` refuses a
  binary file and `read_paper` truncates each section; the reply carries the path
  and a preview, and the rest is read with the ordinary file reader.

### Small ones

- `openfoam_dict_set` takes `edits: [...]`: one preview, one approval and one
  reply for a batch of overrides (a case variant is a clone plus eight of them),
  with a `changeId` per edit and the reverse-undo hint.
- `openfoam_clean` gained `keepLatest` and `keepRegex` (it already reported the
  freed megabytes).
- `openfoam_run_watch` says where a valid `run_id` comes from.
- `openfoam_check` always reports `skipped`, so "no findings" can no longer hide
  "could not check" (the reply also says so in a `note`).
- The experience library and the usage counters moved out of the package into
  `~/.dsh/storages/openfoam-workbench/` (`$DSH_HOME` respected); existing cards
  are migrated once, and `openfoam_usage_report` adds the cumulative counts from
  previous sessions beside this process's.
- New skill **`openfoam-transient-settling`**: how to say a transient run has
  settled (trend over written times, profile shift, rms, a monitor series), and
  why a coarse mesh settles earlier.

Refuted, with evidence: `-j4` as a token, "clean reports no megabytes", a
"compare against reference data" promise in the description, and a missing
multivariate-scheme skill (it is in `openfoam-schemes`). Not built on purpose:
`transport_probe` (needs generated C++ and a build), `reference_compare` as a
monolith (its core is the profile), `watch_later` (the harness job already wakes
the agent), and a separate Cantera skill.

Tests 372 → 383.

## v0.9.55

The second audit of the surface, and four of the seven findings were the same
kind of thing: a check that could not tell "clean" from "could not read".

### A swallowed exception had killed the camera preset for three releases

`doRender` read `region` one statement before declaring it. The
`ReferenceError` landed in a bare `catch { bounds = null }`, so the mesh bounds
were always unknown, `viewPresetFor(null, …)` always answered `custom`, and the
automatic orthographic view for a plate never ran: a 2D case (0.2 mm of 58.2 mm)
was rendered edge-on. The decision now lives in `renderPreset(dir, {view,
region, azimuth, elevation})`, which needs no ambient state, and a failed
geometry read is reported as `boundsError` instead of being mistaken for "this is
not a plate".

### A block comment above an entry is a note too

`attachedComments` walked only `//` lines, so `/* why */ maxDeltaT 1e-4;` kept its
note through `comment: "drop"` and was never reported by `keep`. OpenFOAM's own
`caseDicts` use that style 264 times. Block comments are now detected (a C++
banner and a rule of dashes stay structure), and `drop` removes every line of the
block.

### The routing guard now sees a solver started in the shell

`enforceToolRouting` only knew "bash writes a case dictionary". `foamRun -case
case`, `mpirun -np 5 foamMultiRun -parallel`, `cd case && blockMesh && checkMesh`
and a hand-made `grep -r setRDeltaT $FOAM_SRC` all passed unremarked — and a run
launched that way never enters the registry, so it has no log tail, no ETA, no
completion notice and is not adopted after a restart. Those calls are now
classified (`kind: "run"` / `"read"`), redirected to `openfoam_run_solver_async`,
`openfoam_run`, `openfoam_mesh_verify` or `openfoam_source_search`, and refused in
`deny`/`strict` without an escalation: an exception cannot make a shell-launched
solver visible.

### Small ones

- `openfoam_version_info` `refresh` was declared and ignored; it now re-probes the
  installation and reports `caps.source: "probe"` instead of the built-in table.
- `openfoam_case_clone` names the destination it refused, not only the root
  (`destination /tmp/x is outside caseRoots[0] (/cases)`).
- `openfoam_mesh_verify` with no input says what it needs instead of
  `case not found: `.
- `openfoam_fo_series` points at the catalogue entry when a function is stored as
  `fluid/inletFlux` rather than `inletFlux` in region `fluid`.
- `caseRoots` is documented as it behaves: a relative path resolves against the
  first entry; absolute paths always work.

Tests 361 → 372.

## v0.9.54

A dictionary comment is a claim about another case, not an instruction to this
one. `maxDeltaT  1e-4;   // cap for u = 0.5 m/s` is true of the case it was
written for; the user asking for 2 m/s makes the number, not the note, current.
Agents handled that badly in two ways: before the write they treated the note as
a competing requirement and re-derived a decision the user had already made, and
after the write the plugin left the note in place, so the file argued with
itself.

### `openfoam_dict_set` reports the note it is about to outdate

- The reply now carries `comment: {action, line, inline?, above?}` for the entry it
  edited — the inline `// …` after the semicolon, or the unbroken `//` block
  directly above it (a `// *****` banner is structure, and a blank line breaks the
  attachment).
- New parameter `comment: "keep" | "drop" | "append"` (default `keep`):
  `drop` deletes the note, `append` keeps every original word and adds
  `(was 1e-4; changed by openfoam_dict_set to 5e-5)`.
- A change that touched the comment stores a snapshot of the previous file, so
  `openfoam_dict_undo` restores the note along with the value
  (`restoredFrom: "snapshot …"`); the snapshot is bounded to 512 KB.

### Bug found while building it: an edit silently deleted the inline comment

`replaceTopLevelEntry` rebuilt the line as `indent + keyword + " " + value + ";"`,
so any inline note on that line disappeared with no mention in the reply. It now
keeps everything after the semicolon and reuses the original whitespace between
keyword and value, so an aligned dictionary stays aligned
(`maxDeltaT    1e-4;` → `maxDeltaT    5e-5;`).

### Instructions, not more checks

- `CORE.md` gained "A comment is not an instruction": the user's value wins, say
  once what the note claimed, close the question with `comment:"drop"`/`"append"`,
  never re-derive the decision.
- `docs/conventions.md` gained "A comment that contradicts the value" with the
  three modes; the `openfoam-case-builder` skill says the same in its step 4.
- Deliberately **not** built: a doctor rule comparing numbers inside comments with
  the values beside them — a note mentioning a mesh size, a date or a CFL number
  would fire on a healthy case.

7 new tests (`test/dict-comments.test.mjs`); suite 361/361.

## v0.9.53

Everything in a series run is repeated by hand today: copy the mother case, read
what a function object already wrote, clean five cases, judge a mesh a script
left behind. Four small changes, two new tools.

- **`openfoam_fo_series`** reads `postProcessing/` directly — the `.dat` files a
  `surfaceFieldValue`, `forceCoeffs`, `probes`, `wallShearStress` or `graph` wrote.
  No utility runs, so it works on a read-only, decomposed or reacting
  multi-region case whose physics `foamPostProcess` cannot construct. A restart
  leaves several `<startTime>` directories; they are merged into one history with
  the later start time winning on a repeated time. Call it without `function` to
  see what exists, with `format: "csv"` to get text, with `from`/`to`/`field`/
  `maxPoints` to narrow (both ends are kept when downsampling).
- **`openfoam_case_clone`** copies any readable case into `caseRoots[0]` — the
  mother of a series, a reference run, a colleague's case — carrying `0/`,
  `constant/` and `system/`, and never `processor*`, `.openfoam-runs`, VTK or
  logs. `times: true` adds the numeric time directories and `postProcessing/`.
  It refuses to leave `caseRoots`, to overwrite without `force`, or to nest a
  clone inside its own source.
- **`openfoam_clean(cases: [...])`** applies the same `what` to a whole series in
  one call: dry run by default, one summary, a per-case verdict, and a read-only
  or missing case no longer aborts the rest.
- **`openfoam_mesh_verify(polyMeshPath)`** judges a bare mesh directory (a script
  wrote `constant/polyMesh`, no case around it): a temporary skeleton links the
  mesh in, checkMesh runs as usual, the skeleton is removed and the caller's
  directory is only read.
- **`lib/foio.js`** holds the reader: path attribution (region, function, start
  time), `#`-header column handling, restart merge, downsampling.
- **Tests**: `test/foio.test.mjs` (8) and `test/clone-clean.test.mjs` (6).
- Two bugs of my own, caught before release: the clone predicate skipped `0/`
  (a clone without fields), and `SKIP` also matched `postProcessing`, so
  `times: true` never carried it.

## v0.9.52

A restart was a silent hole in the watchdog: the job object and its poll loop die
with the host, the solver keeps running, and the record on disk stays `running`
while nobody is watching.

- **The run record now carries `owner`.** `startSolverRun` takes the agent id and
  `openfoam_run_solver_async` passes it, so a later process knows who to notify.
  A record written before this release has no owner and is skipped explicitly.
- **The next host adopts what it finds.** `lib/jobs-bridge.js` gained
  `adoptLiveRuns(cfg, jobs)`: it reads every record still marked `running`,
  registers it again with the stored owner, log and run id, and stores the new
  `jobId`. The mount calls it **before** `reconcileAll`, because reconcile would
  quietly mark the run finished and the agent would never hear about it.
- **The claim that a finished run still owes a notice.** Adoption does not
  require a live pid: a run that ended (or crashed) while the host was down is
  adopted too, settles on the first tick and delivers the notice it owed —
  `completed` when the log ends with `End`, `failed` when the process died
  without it. Without this, a restart was indistinguishable from success.
- **Limits.** At most eight adoptions per mount, so a busy registry cannot flood
  the job list; `adoptRuns: false` disables the whole path; a record without an
  owner is reported in `skipped` rather than guessed at.
- **`test/adoption.test.mjs`** (8 tests): an adopted run settles `completed` and
  the record gains `jobId` and `success`; a dead pid whose log ends with `End`
  still settles `completed`; a dead pid without `End` settles `failed`; a record
  without owner is skipped; a finished record is left alone; the cap holds; a
  missing `jobs` service is a no-op; and mounting the plugin adopts a leftover
  run through the real `apply(...)` path.
- Suite **340/340**, `scripts/check-dead-exports.mjs` clean, no tool added: the
  fix is lifecycle, not surface.

## v0.9.51

A rule that cannot fire reads as coverage. This release makes every rule prove
that it can.

- **`test/rule-coverage.test.mjs` demands a fixture per rule.** It extracts the
  rule ids from `lib/of-engine.js` (`F('id', …)`, capitals included — the first
  attempt used `[a-z0-9-]` and could not see `chem-alphaY-missing`) and fails
  when one has no fixture, when a fixture names a rule that no longer exists,
  and when a rule fires without a title, a detail and a fix. 49 rules, 49 cases.
- **Two rules had never fired in any case, and the new test found both:**
  - `unbounded-scalar-advection` tested the scheme against `/Gauss linear;/`,
    but a parsed dictionary value never carries the semicolon, so the condition
    was always false. It is now `/^Gauss\s+linear\b/i` and fires on
    `div(phi,k) Gauss linear;` as it was meant to.
  - `coupled-bc-on-wall` required the boundary type to *start* with `coupled`
    or `mapped`, while the com interface type is
    `compressible::turbulentTemperatureCoupledBaffleMixed` — the exact trap the
    rule exists for. The test is now a case-insensitive substring search; the
    interface patches themselves stay exempt because their mesh type is
    `mappedWall`.
- **`openfoam_check` now says what it could not check.** `checkCase` threads a
  `skip(rule, reason)` callback into the two checks that need the mesh and the
  velocity field; the tool collects those reasons and returns `skipped` plus a
  note, because an empty findings list used to mean both "clean" and "could not
  read the mesh". A case with no `0/U` at all stays silent — a solid region has
  no velocity field, and noise there is not information.
- **`scripts/check-dead-exports.mjs`, also a CI step.** It collects every
  `export` under `lib/` and fails when no other file mentions the name; the
  loader contract in `lib/index.js` is whitelisted. The sweep that produced it
  removed 60 internal exports in v0.9.50 — this keeps them from coming back.
  Verified against a temp tree (a real use survives, a substring such as
  `timerValue` does not count as a use of `timer`).
- Verified on the real CHT case: with regions passed, `openfoam_check` reports
  six findings — `no-purge`, `stray-foam-file`, and per region
  `unbounded-viscous`, `pimple-no-outer` ×2, `u-empty-patch` — and no skip,
  no false `coupled-bc-on-wall` (the interface patches are `mappedWall`).
- 332 tests (273 + 49 coverage cases + 4 skip cases + 4 dead-export cases + the
  updated expectations). Documentation drift fixed while here: `docs/layout.md`
  still said "65 tools", "SKILL.md × 11" and "196 tests".

## v0.9.50

The checks were reading the wrong directory on a multi-region case.

- **`regionPath` knew about `system/` and `constant/` but not `0/`.** A check
  that asked for `0/U` of region `fluid` was handed `<case>/0/U`, which does not
  exist on a split case, so `readCaseDict` returned `null` and the check
  finished silently: `inlet-parallel-to-patch` and `vector-along-empty-axis`
  could never fire on a CHT case, and `openfoam_flow_check` fell back to
  guessing inlet/outlet roles from the flux sign instead of reading the
  velocity boundary condition. `regionPath` now prefixes `system/`, `constant/`,
  `0/`, `0.orig/` and `0_orig/` with the region; verified on a real CHT case,
  `readCaseDict('0/U', 'fluid')` returns the parsed field with its seven
  boundary conditions where it used to return `null`.
- **A single-region mesh now serves as the fallback for a region lookup.**
  `readMeshGeometry` (`lib/flowcheck.js`) asked only `constant/<region>/polyMesh`,
  so a caller that passed a region for a case whose mesh was never split got no
  normal and the inlet check did nothing. It now tries the region mesh and then
  `constant/polyMesh`, the same rule `boundaryPatches` already followed.
- Both are pinned by a new test: a synthetic `constant/fluid/polyMesh` case with
  `U = (0 0 1)` must raise `inlet-parallel-to-patch`, `U = (1 0 0)` must not,
  and the single-region shape must still be found through the fallback.
- **Sixty internal exports became internal.** `scan2.mjs` (in the audit
  scratchpad) collected every `export` and searched for its token in the rest of
  `lib/`, `test/` and `client.js`: 60 symbols are referenced only inside their
  own file. They keep their callers; only the `export` keyword went. The
  loader contract in `lib/index.js` (`name`, `inject`, `Config`, `apply`) is
  untouched.
- **`runSnapshot` no longer depends on a warmed cache.** `logTailFile`,
  `logFinished`, `logMtime` and `logState` now take `opts` and forward it to
  `runLogPath`, and `runSnapshot` passes `casePath` through all of them; before,
  only the first `readRun` warmed the module-global run-directory map and every
  later log read relied on it. `openfoam_run_watch` also passes `casePath` to
  `runLogPath` directly.

## v0.9.49

One sentence that pointed the wrong way.

- **`openfoam_run_watch` no longer advises a hand-made bash watchdog.** Since
  v0.9.48 a run started by `openfoam_run_solver_async` is a harness job whose
  settlement wakes an idle agent, so its timeout note now says exactly that:
  end the turn instead of waiting, and come back to `run_watch` only when you
  want another window of output inside the same turn. The tool description
  keeps its real job — wait now, get the verdict — and drops "use it for
  anything longer than a couple of minutes", which had become false advice.
- A test pins the wording, so the workaround cannot creep back into the
  description of a tool whose job it now is to be optional.

## v0.9.48

A long run stops being a number you poll and becomes a job the harness watches.

- **`openfoam_run_solver_async` registers the run as a harness job.** The reply
  now carries `jobId` next to `runId`: the solver's log is a live ring that
  `job_output(jobId)` reads, `job_kill(jobId)` controls, and — the point — its
  settlement notice wakes an idle agent, so nobody has to hand around a
  background `bash` watchdog. Without the `jobs` service, without an agent
  identity, or without a log, the reply says `jobId: null` and a `jobNote`
  naming what to use instead (`solver_status`, `run_watch`); nothing fails.
- **`lib/jobs-bridge.js`** is the bridge: `logTailSource` is a pull source over
  the growing `<case>/.openfoam-runs/<id>.log` (line-aligned chunks, resumable
  offsets, a truncated log reports `lossy` instead of repeating bytes),
  `runOutcome` turns the registry snapshot into the completion notice, and
  `startRunJob` owns polling (`5000 ms`), progress and cancellation.
- **A job cancel means stop watching, not stop the solver.** A closed session or
  a host restart must not kill a twenty-minute run, so `cancel` settles
  `killed` with `the solver keeps running as <runId>`; `jobStopOnCancel: true`
  opts into stopping it with the run. `openfoam_solver_stop` and
  `openfoam_run_watch` are unchanged, and `openfoam_solver_status` now reports
  the `jobId`.
- **The poll timer is referenced on purpose.** An `unref()`'d watcher lets the
  host go idle, and a job that never settles never wakes anybody — the e2e run
  in `.tmp_verify` proved it by hanging.

## v0.9.47

One skill for the numerics, and a rule for the coefficient that looks bounded
but is not.

- **New skill `openfoam-schemes`** (12 skills): which sub-dictionary owns each
  term, the advection menu and what `bounded` is really for, the limiter
  coefficient, the multivariate group, `snGrad`/`laplacian` versus mesh
  non-orthogonality, and how to verify a scheme change on a number instead of a
  picture. Written against the org-14 sources and the CFD Direct user guide's
  numerical-schemes chapter, not from memory.
- **`limitedLinear k` is not "k is an accuracy knob in the useful direction".**
  The limiter is `max(min(2r/k, 1), 0)` (`limitedLinear.H:76,95`), so `k = 1` is
  the *strongest* limiting and `k → 0` tends to central differencing. The extreme
  `k = 0` is not pure `linear` either: `2/small` makes ψ = 1 wherever the gradient
  ratio is positive and ψ = 0 where it is negative, i.e. a sign switch that is
  central on a monotone front and upwind at every extremum — the reason it can
  look both accurate and free of undershoots.
- **New doctor rule `chem-limiter-near-central`** (warn): a species/enthalpy
  convection entry in the `limitedLinear` family with a coefficient of 0.25 or
  less. It fires for `0`, `0.1`, `0.25`, in the plain, `V`, `01` and `bounded`
  forms, and stays silent for `0.3` and `1`. The detail text explains the blend
  and names `limitedLinear 1` / `limitedLinear01 1` as the bounded alternatives;
  a deliberately unbounded benchmark is a legitimate choice, so it is a warning
  with the mechanism, not an error.
- `openfoam_check` therefore distinguishes the two different mistakes:
  `chem-unbounded-yi` (error, `Gauss linear` and friends) and
  `chem-limiter-near-central` (warn, a limiter that has been dialled out).
- Counts: **54 tools, 11 → 12 skills, 258 → 259 tests.** No tool was added; the
  new surface is text plus one rule.

## v0.9.46

Checks, not wrappers. The third field report's actionable items, chosen so that
each one either fixes a wrong answer or makes a silent physics mistake visible —
plus one new tool for the trap that cost two runs.

- **`read_source` and `find_source` looked in the wrong place.** Both resolved a
  relative path against `src/` only, so the package's own examples failed:
  `read_source("applications/modules/multicomponentFluid/setRDeltaT.C")` answered
  `not found: /opt/openfoam14/src/applications/...` and
  `find_source("setRDeltaT", kind="source")` found 0 candidates. `resolveSource`
  (`lib/runtime.js`) now tries the install root first and then every root;
  `openfoam_find_source` searches `applications/` for `kind="source"` as well.
  Same inputs now: 199 lines read, 3 and 6 candidates.
- **`dict_set` says why a dotted name failed.** `PIMPLE.maxDeltaT` answered only
  "entry not found at top level". A dot is part of an OpenFOAM keyword, so the
  error now names the block that does exist and spells the working form:
  `The block "PIMPLE" exists, so address the key inside it: entry="PIMPLE/maxDeltaT"`.
- **A run in a case outside `caseRoots` is reachable.** The registry scan only
  looked under the configured roots, so a second agent's run (or a case under
  `/media/...` with `caseRoots` pointing elsewhere) was invisible to
  `solver_status` and `solver_stop` — and two hosts could disagree about the same
  id. `findRunDir(cfg, id, opts)` now accepts a case path, and
  `openfoam_solver_status`, `openfoam_solver_stop` and `openfoam_run_watch` take
  `casePath`. Without it the answer is "no such run"; with it, the real state.
- **The doctor catches an inlet that pushes along its own wall.** `vector-along-empty-axis`
  only covered the 2D `empty` axis; the general case is an inlet whose velocity is
  nearly perpendicular to the patch normal. New rule `inlet-parallel-to-patch`
  (`lib/of-engine.js`, geometry from `patchNormal` in `lib/flowcheck.js`) fires
  below `|U·n̂|/|U| = 0.2` and names the angle: "patch inlet: U is 90.0° from the
  patch normal". It catches a `fixedValue` inlet that carries no flux on any mesh,
  not only a 2D one.
- **Reacting cases get chemistry checks.** `checkChemistry` reads
  `chemistryProperties`, the `PIMPLE` limiters and the species convection scheme
  and reports: `chem-ode-block-missing`, `chem-tolerances-loose` (absTol above
  1e-8), `chem-rtol-loose` (relTol above 1e-4), `chem-initial-step-missing`,
  `chem-alphaY-missing`, `chem-alphaY-range`, `chem-alphaTemp-missing`,
  `chem-alphaTemp-off` (alphaTemp 1 means "off", not "off the top of the scale"),
  and `chem-unbounded-yi` — an error, because `Gauss linear` on `div(phi,Yi_h)`
  produces negative mass fractions. The report's real case passes with 0 findings.
- **New tool `openfoam_lts_report`: did the gas actually advance?** With local
  time stepping the clock and the flame are different clocks: `deltaT 0.1` with
  `PIMPLE/maxDeltaT 1e-5` moves the gas 1e-5 s per clock step and the solid 0.1 s,
  so a "1000 s" run is 0.1 s of flame with no crash, no NaN and no warning
  (`lib/ltsreport.js`). The tool sums the `Flow time scale` maxima (smoothed,
  which is what OpenFOAM applies), compares them with the clock read from
  `Time = …` lines and with the **observed** `clockTime/steps` (the dictionary is
  edited between runs), and returns `ok | warn | fail` with the effective flame
  time and a hint naming `PIMPLE/maxDeltaT`. Two "successful" 1000 s runs in the
  report were worth 10 s and 0.1 s of flame.
- Counts: **53 → 54 tools, 11 skills, 245 → 258 tests.** `CORE.md` routes
  "did the gas really advance?" to `lts_report`.

## v0.9.45

The second code audit's two deferred minors, finished.

- **Command whitelist, launcher flags with a separate value.** `commandAllowed`
  (`lib/of-case.js`) skipped only `-np`/`-n` when walking a `mpirun`/`mpiexec`
  prefix, so a flag whose value is the next word — `mpirun -x VAR`, `-host host`,
  `-wdir dir` — had its value read as the application and rejected as
  "not in the whitelist". Fail-safe but misleading. It now also skips the value of
  `-x`, `-env`, `-host`, `-hostfile`, `-machinefile`, `-wdir`, `-wd`, `-path`,
  `-prefix`, `-npernode` (the `-x=VAR` inline form already parsed as one token).
- **Quote-aware command fallback in the launcher.** `startSolverRun`
  (`lib/runtime.js`) had a defensive string branch that split on whitespace and
  ignored quotes. `splitCommandArgs` moved from `of-case.js` into `runtime.js` —
  a leaf that nothing imports from — so both the validator and the launcher now
  share one tokenizer with no import cycle, and the fallback honours quotes,
  backslash escapes and an unterminated quote.
- Also folded into this release: the v0.9.41 audit's A1 (nested `functions/...`
  and `libs/...` paths now classify as `critical`, not `high`) and the removal of
  7 dead exports and 9 orphaned imports, committed in `f96e566`.

## v0.9.44

Two things the prompt budget was hiding.

The 3 KB ceiling on `CORE.md` was never a harness rule — it was a discipline this
plugin wrote for itself in v0.3.2, and it had started to cost more than it bought:
v0.9.43 had to buy a two-line maths rule by compressing three neighbouring
sentences, which is not a trade a prompt should be making. The cap is now **8 KB**
(the runtime warning above 32 KB in `lib/core.js` is unchanged), so a routing line
or a rule is added because it is right, not because bytes were found for it.

`locale/ru.json` claimed "10 CFD-скиллов" while the bundle ships 11 and the English
card said 11 — DSH reads `locale/<language>.json` `meta.title`/`meta.description`
and shows them as the bundle's localized card, so the Russian plugin card was
visibly wrong. A test now checks every tool/skill count stated in a locale card
against `test/fixtures/inventory.json`, in both languages.

## v0.9.43

The always-on prompt now fixes how maths is written. Without a rule the agent
describes an equation in prose symbols — `nu = mu/rho`, `p ~ rho*U^2` — and only
reaches for LaTeX when asked, which is backwards: the Web UI renders maths
(micromark's math extensions with `singleDollarTextMath` on, KaTeX styles present),
so `$x^2$` inline and `$$...$$` display arrive as typeset formulas, and a client
without KaTeX at least sees readable source instead of an ASCII imitation.

- `CORE.md` `## Language` gained the rule: maths as LaTeX (`$x^2$` inline,
  `$$...$$` display), never with text symbols like `sigma`, `^2`, `->`, in every
  answer and not only in tool output.
- Paid for out of the 3 KB prompt budget by compressing three neighbouring
  sentences (the dead-end paragraph, the preview sentence, the usage-report
  sentence) — the file is 3071 bytes against the 3072-byte cap, and
  `test/tools.test.mjs` now fails if the LaTeX rule or its two examples disappear.

## v0.9.42

The release pipeline runs on a machine without OpenFOAM, and `version_info`
answered `{ok: false}` with no identity at all there, which failed a test that
asserts the loaded build. The tool now always reports `plugin: {name, version,
language}` — the question "which build am I talking to?" is answerable even when
no distribution was found — and a regression test pins that shape.

## v0.9.41

The surface is smaller on purpose. A revision of every tool and skill found 16
tools that were a strict subset of another tool or had no producer at all, four
skills that repeated each other, and an always-on prompt sitting at 3071 of its
3072 allowed bytes — the budget was spent on routing lines for duplicates.

Every removal below was verified by running both sides on the same real input
before it was deleted, and every merge kept the surviving tool's behaviour:

- **Merged into an existing tool** (no capability lost): `mesh_box_stl` and
  `mesh_stl_check` → `stl_generate(bbox_min, bbox_max)` / `stl_inspect` +
  `mesh_verify`; `geom_verify` → `stl_inspect(expected_bbox)` (returns `pass` and
  `checks: watertight, positive volume, bbox matches expected`);
  `env_check` → `version_info(all: true)`; `log` → `mesh_verify(log_path)` for a
  saved checkMesh log and `solve_verify` for a solver log; `run_progress` →
  `solve_verify`, which now returns `time`, `endTime`, `secondsPerStep` and `eta`
  while the run is live; `case_probe_facts` → `inspect_case(facts: true)`
  (accepts `case_path` as before); `dry_compile` and `solver_smoke` →
  `solver_build(dryRun: true, smoke: true)`; `paper_param_verify` →
  `paper_extract(verify: true, expected_units: {…})`.
- **Removed** (duplicate or dead): `compare_render` (`render` twice),
  `post_verify`, `list_cases`, `read_document` (the harness `read` tool covers
  text), `experience_export_sft` and `experience_eval_compare` (nothing in the
  plugin ever produced the records the latter compared).
- **Skills 12 → 11**: `openfoam-analyze` folded into `openfoam-stats` as "Pattern
  N — several cases: the QoI table" (its collection, trends, correlation and
  RMSE/MAE recipe kept verbatim in spirit); every skill that named a removed tool
  now names the surviving call.
- `CORE.md` rewritten around the surviving tools and back inside the budget
  (3064 of 3072 bytes), so the always-on prompt routes to `inspect_case(facts:
  true)`, `solve_verify`, `run_watch` and `stl_generate` instead of the tools they
  replaced.

69 tools → **53**, 12 skills → **11**, 240 tests still green.

## v0.9.40

The transient verdict now actually runs. v0.9.36 taught `solve_verify` that a
transient case is judged on completion, not on the last step's initial residual —
but `steadyFrom` asked for `fvSchemes` without the `system/` prefix, so it read a
file that does not exist and returned `null` for every case. The old rule (compare
the floor with 1e-3) stayed in force, which is why a healthy 33-minute CHT stage
was still reported as `REVISE`.

- `steadyFrom` reads `system/fvSchemes` and `system/<region>/fvSchemes`; a
  multi-region case answers from the first region that has a `ddtSchemes.default`,
  and an unreadable case still returns `null` instead of guessing.
- Measured on the case that produced the report: `stage1-coupled.log` (10 000
  steps, t = 0.1, 0.185 s/step) now gives `state: finished`, `decision: PROCEED`,
  with the reason "transient run: residual floor 0.0014703535 (p) is the initial
  residual of the last time step, not a convergence criterion"; the 1000 s stage
  reports 9 800 steps and t = 1000.
- `test/runwatch.test.mjs` covers single-region, region-dir and unreadable cases.

## v0.9.39

A long run is now something the agent can watch, a dictionary key inside a block is
something it can reach, and a rank that dies under MPI is a diagnosable failure
instead of a silent stop.

- **`openfoam_run_watch`** (new, 69th tool) — one blocking window over a run log:
  `run_id` or `log_path`, `timeout_s` (default 120, max 1800), `poll_s`. It returns
  the verdict (finished / failed / still running) with `time`, `endTime`, `steps`,
  `secondsPerStep`, ETA, and `reason` + `firstErrorLine` on failure. This is the
  answer to the real gap: `openfoam_run_solver_async` registers the run in the
  workbench registry, not as a DSH background job, so no completion event reaches
  the agent and nobody polls after the turn ends.
- **Status no longer contradicts the log.** `openfoam_solver_status` read
  `<id>.log` even when the run was started with `logName`, and required the *last*
  non-empty line to be exactly `End` — a `foamMultiRun` log ends `End`, a blank
  line, `Finalising parallel run`, so every finished CHT run was reported as
  `interrupted` while `solve_verify` said finished. The registry now follows the
  recorded log path, accepts `End` among the last six non-empty lines, reads
  `lastTime` from the last `Time = …` line (leading whitespace and the `s` suffix
  included), corrects a stale `interrupted` record to `success`, and reports
  `endTime`, `endTimeReached` and `logVerdict`.
- **`solve_verify` counted zero steps** on every indented parallel log: the counter
  required `Time` in column 0. Fixed in `lib/runtime.js` (`TIME_LINE`,
  `TIME_VALUE`), the same tolerant pattern the log parser already used.
- **`openfoam_dict_set` reaches into a block**: `entry: "PIMPLE/maxDeltaT"` (up to
  three levels) with the same `expect`, structure guard, journal and undo as a
  top-level key. `maxCo`/`maxDeltaT`/`minDeltaT` live in the `PIMPLE` sub-dictionary
  of the fluid region's `fvSolution` (`singleRegionSolutionControl::dict()` returns
  `mesh.solution().subDict("PIMPLE")`), so switching LTS on used to need an
  escalation and a manual edit. An appended key inherits its neighbours'
  indentation; a one-line block is rewritten in place.
- **A dead MPI rank is a pattern, not a mystery**: `diagnose_error` learned
  `mpirun noticed that process rank N … exited on signal 8` (plus `MPI_ABORT`). A
  chemistry crash prints no `FOAM FATAL` — the log only carries the signal — so
  the pattern names signals 8/9/11 and points at the step limits.
- **Skills**: `openfoam-case-builder` and `openfoam-cht` now say that a long run
  needs a watchdog (`openfoam_run_watch`, or a real background job) rather than
  hope; `openfoam-lts-ch` documents the two-clock decoupling (with `deltaT 0.1`
  and `maxDeltaT 1e-5` the gas advances 1e-5 per global step while the solid
  advances 0.1 — the flame cannot move, with no crash and no warning) and the two
  step limiters that are off by default (`alphaTemp`, `alphaY`).
- Tests: `test/runwatch.test.mjs` (7), `test/nested-dict.test.mjs` (7), and the
  tool count is 69 in `test/inventory.test.mjs` / `test/registry.test.mjs`.

## v0.9.38

The `0/` directory becomes something the agent can build instead of hand-edit, and
`field_stats` can answer "did it change".

- **`openfoam_fields_from_template`** — `0/` for a new mesh. When a case is
  remeshed, its `0/` files still hold one value per cell of the *old* mesh (the
  reacting CHT case that triggered this carries a 8352-value list in `CH4`, `T`,
  `O2`, `N2`); the solver then refuses to start, or `mapFields` maps values by
  index and silently produces different physics. The tool takes class,
  dimensions and `boundaryField` from a reference case (itself by default) and
  sets each `internalField` to one uniform value. It never invents a physical
  value: a per-cell list becomes `needsValue` with the most frequent entry as an
  explicit suggestion (`suggestion.share` says how much of the old mesh it
  covered), and `values: {"T": "300"}` accepts one. A boundary key that matches
  no patch of the new mesh is reported as `stalePatches`, so a rename is caught
  before the solver is. Preview by default, `.bak` on write; `lib/fieldwrite.js`,
  `test/fieldwrite.test.mjs`.
- **`openfoam_set_fields`** — initial composition, hot spot, seeded zone. Writes
  `system/[<region>/]setFieldsDict` (`defaultValues`, `zones` of type box /
  sphere / cylinder / set / …, `extrapolatePatches`) and can run `setFields
  [-region]`; every field is checked to exist in `0/` and to carry the right
  number of components first, because `setFields` silently sets nothing for a
  field that does not exist, and a box that misses the mesh is reported as a
  warning. Verified on the real CHT case: a 15 mm box at 450 K over a 300 K
  default, then `field_stats T` → 8352 cells, min 300, max 450.
- **`openfoam_field_stats` gained `time2`**: two written steps in one call,
  reporting each range and the change between them (`p` at 0 and 0.5 on a
  4-processor channel: 0/0 → 0.000282916/0.0452882).
- The always-on core gained two routing lines for the new tools (3 KB budget kept).

## v0.9.37

The tools that read a result no longer depend on a utility being able to build the
physics, and the camera stops rendering a plate as a line.

- **`openfoam_field_stats` reads the field files itself.** Min/max used to come
  from `foamPostProcess`, which fails on a reacting multi-region case
  (`reactionModel … available objects … are 0()`), writes
  `postProcessing/<region>/…` so it cannot touch a read-only case, and on a
  decomposed case silently reported the *serial* time directory (min 0, max 0 on a
  field that is not zero). The new reader (`lib/fields.js`) parses
  `internalField` in all four spellings and merges `processor*/` results, so it
  works on a read-only, decomposed or reacting case and writes nothing. An ASCII
  `uniform` internalField is expanded with the cell count from the mesh `owner`
  header, and a binary or oversized file falls back to the utility. `parallel`
  selects between `processor*/<time>/<field>` and `<time>/<field>` (default: on
  when `processor*` exist). Verified against the utility on a 4-processor case:
  identical min/max, while the serial utility answered 0/0 — the failure mode the
  field report hit is now impossible.
- **`openfoam_render` camera presets.** `view: "xy" | "xz" | "yz"` renders
  orthographically down the remaining axis and fits the frame — a 2.8 × 58.2 ×
  0.2 mm case was previously a 300 px strip. `view: "auto"` (default) chooses that
  preset when the mesh is a plate (smallest extent ≤ 2 % of the largest) and
  perspective otherwise, so `elevation=90` is no longer the only way to see a 2D
  case. `zoom` is documented as the multiplier of the camera distance after the
  fit (1 = whole mesh), and `azimuth`/`elevation`/`zoom` finally have parameter
  descriptions at all. Same `view` for `openfoam_compare_render`.
- **`skills/openfoam-cht`** now covers building the regions on org-14
  (`createZones` + `splitMeshRegions -cellZones all`, the quoted word list, the
  deprecated `-overwrite`) and post-processing per region (`foamToVTK` has no
  `-allRegions`, `surfaceFieldValue` reads `region <name>`, a solid has no `phi`).
- **New `skills/openfoam-lts-ch`** — LTS in the gas with a transient or steady
  solid: the three clocks (`deltaT`, `PIMPLE { maxCo; maxDeltaT }`, CFL), the
  `Using LTS` and `Flow time scale min/max` log lines, and the fatal
  `solid solver does not support LTS` / `keyword PIMPLE is undefined`.
- **`skills/openfoam-viz`** gained a camera section (presets, `zoom` semantics,
  what a one-pixel row means), and **`skills/openfoam-self-evolution`** now says to
  recall *before* planning even with an empty library.
- 215 tests.

## v0.9.36

A case that moves no fluid is now a finding, and the field report that produced
it is closed item by item.

- **`openfoam_flow_check`** (66th tool) — sums the boundary flux `phi` on every
  patch and compares it with what each velocity boundary condition intends. This
  is the failure no residual, convergence or mesh check can see: a 2D case whose
  inlet velocity points along the `empty` axis carries zero flux, continuity is
  then trivially satisfied, every residual falls to 0, the run reaches `End` and
  the temperature and heat-release fields still look physical.
  - Read-only: the flux is parsed out of the written `phi` field files, so no
    post-processing utility runs, no `postProcessing/` directory is written and a
    read-only case works. (On a reacting multi-region case `foamPostProcess`
    cannot build the physics at all — `reactionModel` and `objectRegistry region0`
    failures — so a utility-based probe was abandoned.)
  - Per patch: role from the `U` condition (`fixedValue`, `flowRateInletVelocity`
    vs `zeroGradient`, `inletOutlet`, `waveTransmissive`), area and mean normal
    velocity from the polyMesh, signed flux. Findings: `inlet-without-flux`
    (error), `no-flow-through-boundaries` (error), `outlet-without-flux` (warn),
    `mass-imbalance` (warn), `no-flow-boundaries` (info — a lid-driven cavity is
    not a problem). Decomposed cases are summed over `processor*/`.
- **Quoted arguments** — the run whitelist tokenizer now honours `'…'` and `"…"`,
  so `foamToVTK -fields '(T p)'`, `splitMeshRegions -cellZones 'fluid solid'` and
  `foamPostProcess -func "cellMax(U)"` pass one argument each instead of leaking
  the quotes to OpenFOAM ("invalid first character found : ''").
- **`mpirun` without `-parallel`** is refused with the reason ("every rank runs
  its own complete serial copy of the case and they overwrite each other").
- **Doctor: `vector-along-empty-axis`** — a vector field with a component along
  the one-cell-thick axis of a 2D mesh is an error before the solver starts.
- **`solve_verify` reads transient runs as transient**: a `ddtSchemes` entry of
  `Euler`/`backward` means the residual floor of the last step is not a
  convergence criterion, so the verdict is completion instead of `REVISE`.
  Species (`CH4`, `CO2`, …) no longer dominate the floor; the core fields do, and
  the reason names the worst field.
- **`clean`** learned `vtk` (`VTK/`, `vtk/`) and `runs` (`.openfoam-runs/`).

## v0.9.35

The README is a map again: 237 lines instead of 491, and the long parts moved to
`docs/` unchanged in substance.

- `docs/conventions.md` — the `<case-dir-name>.foam` entry file, relative paths and
  `caseRoots`, the geometry-scale gate, multi-region (CHT) behaviour, custom `.so`
  libraries (`libPaths` / `env` / `libbin`).
- `docs/write-policy.md` — the impact table and the `changeId` / `undo` contract.
- `docs/security.md` — what the gates do, what they do not cover,
  `enforceToolRouting` and the audited `openfoam_escalate` path.
- `docs/layout.md` — the file layout, `CORE.md` and the marketplace index.
- README now runs: what it is → install → update → configuration → what you get →
  tested on → screenshot → the details table → prior art. Install and update are the
  first thing a reader meets, and both are one version-less command.
- `docs/` ships in the npm tarball so the links work from an installed package.

## v0.9.34

Installing is one command that never mentions a version, and so is updating.

- `releases/latest/download/dsh-openfoam-workbench.tgz` — every release now carries
  a stable-named tarball next to the version-named one, so GitHub's "latest"
  alias resolves to a real file. Install and update are the same line, followed by
  a restart of the host that boots the profile.
- README: Install and Update rewritten around that line; tag / commit / checkout /
  market installs moved to a short table with the trade-off of each; the release
  page, `market/index.json` and `openfoam_env_check` named as the three places the
  version is written down.
- `scripts/release-upload.sh <tag>` packs and uploads both asset names, so a release
  cannot ship without the stable one; it prints the URL and checks that it resolves.
- README Layout refreshed (it still said 61 tools / 60 tests, and missed
  `client.js`, the routing and escalation modules, the scaffolds and the tools).

## v0.9.33

The ParaView entry file stays one file, and the doctor sees the other one.

- A case directory can carry a `case.foam` it inherited from a copy, or from a
  render helper an older build wrote into the case. The plugin only ever writes
  `<case-dir-name>.foam` (`ensureFoamFile`, every creating path) and only accepts
  that (`findFoamFile`), so the stray was invisible: it opens fine in ParaView and
  quietly survives every copy.
- `openfoam_check` now reports `stray-foam-file` (a `.foam` file that is not the
  case entry file, with the exact delete/rename fix) and `stale-render-script`
  (a leftover `.pv_render.py` from an older build).
- `openfoam_inspect_case` lists every `.foam` file in `foamFiles` and carries a
  hint naming the accepted one when a stray is present.
- The render script no longer has a hardcoded `case.foam` fallback: it derives the
  name from the case directory, and `openfoam_render` always passes the accepted
  name instead of `none`.
- 196 tests.

## v0.9.32

The mark reaches the skill rows.

- Skill rows, `Skill · openfoam-cht`, now carry the same mark in front of the
  name. A skill row exposes no name attribute CSS could match on — its root says
  only `data-tool="skill"` — so a small `MutationObserver` in `client.js` tags the
  rows whose summary is one of this bundle's `openfoam-*` skills with
  `data-ofw-skill` and removes the tag again when React reuses the node for
  another skill. Other plugins' skills keep their plain row.
- Still one `::before` rule, one mask, `currentColor`: the skill mark follows the
  row colour exactly like the tool mark, error state included.
- The mid guide line of the mark is thicker (`stroke-width` 25 instead of 15),
  from the redrawn `inline-icon.svg`.
- Repository hygiene: `openfoam_icon_colored.svg` (a byte-identical copy of
  `icon.svg`) and `inline-icon-backup.svg` are gone; `icon.svg` is the vector
  source and `inline-icon.svg` the row mark.
- 190 tests: a new behavioural test drives the observer (our row tagged, another
  plugin's not, a reused node untagged, attribute mutations ignored, cleanup).

## v0.9.31

Presentation, and the plugin icon.

- The tool row keeps the colour DSH gives it; the OpenFOAM mark in front of the
  name is an SVG **mask** painted with `currentColor`, so it follows the row
  (label colour, red on an error, both palettes) instead of introducing a second
  accent. The blue `#3b518c` / `#9db4e0` rules are gone.
- The mark now has three streamlines (the redrawn `inline-icon.svg`) and lives in
  the stylesheet as a 1.2 KB data URI, so `client.js` shrank from 17 KB to 4 KB.
- `scripts/make-icon-mask.mjs` regenerates the embedded mask from
  `inline-icon.svg` (`--check` fails when the two drift, and a test runs it).
- The plugin icon is the coloured flow drawing: `icon.png` is its 512x512 PNG
  export (the catalog accepts raster only) and `icon.svg` ships as the vector
  source for surfaces that take one.
- 189 tests.

## v0.9.30

The rest of the field report: patch keys, tutorial search, and the verdict of a
failed run.

- `openfoam_check` treats `boundaryField` keys as `wordRe` patterns, the way
  OpenFOAM does: `".*"`, `"(inlet|outlet)"` and `"wall.*"` no longer produce a
  false "no boundaryField entry" plus "no such patch" pair on a case that runs.
  A key that matches no patch is still an error, and a macro key (`$…`) withholds
  the coverage verdict instead of guessing. The coupled-BC-on-wall rule expands a
  key to the patches it covers.
- `openfoam_find_tutorial` splits the query into tokens and matches them against
  the case path **and** the text of `system/controlDict` (`application`, `solver`,
  `regionSolvers`, `fvModels`), so `cht multiRegion regionSolvers` finds
  `multiRegion/CHT/*`; results report which tokens matched and whether every
  token did (`matchedAll`).
- `openfoam_solve_verify` and `openfoam_run_progress` no longer print an ETA for
  a failed run: the state is `failed`, the decision `FAILED`, and the result
  carries `reason` (sigfpe/fatal/nan/segv/diverged) plus `firstErrorLine`
  `{line, text}` and a reason string quoting it. The org `sigFpe` startup banner
  is not mistaken for a failure.
- 187 tests (6 new).

## v0.9.29

Case libraries, and the environment a case needs to run (field report from an
AMR + viewFactor + CHT case: the tools could not load the case's own `.so`).

- `openfoam_run`, `openfoam_run_solver_async`, `openfoam_field_stats` and
  `openfoam_solver_build` accept `libPaths` and `env`. Only library locations are
  accepted (`LD_LIBRARY_PATH`, plus `FOAM_USER_LIBBIN` for a build); `LD_PRELOAD`,
  `LD_AUDIT` and `PATH` are refused, because they would let a call choose the
  code that runs.
- `openfoam_run_solver_async(logName=…)` names the run log without leaving the
  run registry, so `run_list`/`status`/`progress` still find it.
- `openfoam_solver_build(libbin=…)` installs into a directory the run can reach,
  and refuses up front with the resolved target when that directory is not
  writable instead of letting `wmake` fail with "Permission denied".
- `openfoam_check` gains `case-library-missing`: every `libs (...)` entry is
  resolved against `FOAM_LIBBIN`/`FOAM_USER_LIBBIN` and the
  `~/OpenFOAM/*/platforms/*/lib` trees; the finding names the directory that holds
  the library and the exact `libPaths` call.
- `openfoam_diagnose_error` recognises `dlopen error` / `Cannot open shared
  object file` / `Unknown fvMeshTopoChanger type` as a missing case library.
- `openfoam_field_stats` explains a `dlopen` failure instead of returning "no
  statistics parsed".
- 181 tests (7 new: the env whitelist, lib path merging, `logName` validation,
  `libs (...)` parsing, the library rule, the diagnosis).

## v0.9.28

npm distribution withdrawn.

- The registry is no longer part of the release: `package.json` is `private`
  again, `publishConfig` and `.github/workflows/publish.yml` are gone, and the
  README documents the git spec and the release tarball as the install paths.
- The three versions that had reached npm (`0.0.0-stage`, `0.9.26`, `0.9.27`) are
  **deprecated** with a message pointing at the git install; removing them
  outright needs a 2FA session (a bypass-2FA token may not unpublish), so it is
  left as a manual step if the account ever enrols a security key.
- Each release now carries `yakovlev-i-a-dsh-openfoam-workbench-<version>.tgz`,
  installable with `dsh plugin add <tarball-url>` — versioned without a registry.
- 174 tests.

## v0.9.27

- The npm account enables publishing only with proof of presence: the first
  attempt (web-login session, no 2FA) staged `0.9.26` and the staged version
  blocked republishing that number (`E409 Cannot publish over previously staged
  version`). `0.9.27` is the same content published with a granular access token
  that has `bypass_2fa`.
- 174 tests.

## v0.9.26

Packaging for distribution.

- `package.json`: `private` is now `false` with `publishConfig.access: public`, so
  the package can be published to npm as
  `@yakovlev-i-a/dsh-openfoam-workbench` (still `0.x`, as agreed).
- README documents all three install paths: a commit-pinned git spec, the npm
  package, and a local checkout.
- Repository metadata moved to the current state (65 tools) and the
  `dsh-plugin` topic is set for discovery.
- 174 tests.

## v0.9.25

`strict` routing with an audited exception path.

- **`enforceToolRouting: 'strict'`**: a `bash`/`write`/`edit` call that writes a
  case dictionary is refused with a message that names the plugin tool *and* the
  escalation call.
- **`openfoam_escalate({ target, operation, toolsTried, why, ttlMinutes })`**
  (65th tool) grants **one single-use token** for one target, valid 10 minutes.
  The request is verified against the call history: at least one named plugin
  tool must have been called **and failed** in the last 15 minutes, so the
  exception carries evidence instead of a claim. The hook consumes the token on
  the next matching write, so one escalation authorises exactly one write.
- **`escalationAuthority: 'auto' | 'ask'`** (default `auto`, as agreed for the
  first release): `auto` issues the token from the verified evidence, `ask`
  routes the decision to the DSH approval answerer and fails closed without it.
- `openfoam_usage_report` gains an `escalations` section (active, used, expired
  and the recent request/consume events), next to the `routing` section, so
  "which tools were tried, why it failed, what was let through" is an artifact.
- 174 tests (evidence verification, single use, TTL and target scoping,
  auto/ask authority, strict vs warn vs deny).

## v0.9.24

Steering the agent onto the plugin's tools, in layers.

- **New `enforceToolRouting` setting** (`off` / `warn` / `deny`, default `warn`).
  The plugin subscribes to DSH's `tools/pre-execute` waterfall and classifies
  every call: a `bash`/`write`/`edit` that writes a case dictionary
  (`system/`, `constant/`, `0/`, or a known dictionary file name) is a bypass.
  `warn` records it, `deny` returns a refusal naming the tool to use
  (`openfoam_dict_set`, `openfoam_read_dict`) so the change is classified,
  journaled and reversible.
- `openfoam_usage_report` now carries a `routing` section (bypass attempts with
  tool, target and decision), so "the work went through bash" is visible instead
  of inferred.
- `lib/routing-guard.js` is deliberately conservative: reads, `ls`, solver runs
  and the plugin's own tools are never flagged; the shell patterns are known to
  be evadable (printf/python indirection), which the README states plainly —
  the guard is a deterrent and a signal, the sandbox stays the boundary.
- 169 tests (routing classification, warn/deny/off modes, hook wiring).

## v0.9.23

Security review follow-up: the write gate and the run whitelist, again.

- **Braces are refused in a scalar value.** `value='{ } libs ("libevil.so")'`
  used to pass every check (one line, no `;`, balanced braces) and produced
  `writeInterval { } libs ("libevil.so");` as a *low* impact change — the line
  parser saw only `writeInterval` and the injected entry was invisible to the
  structural guard. Any `{`/`}` in a value is now an error by name.
- **Every `#` directive is critical.** `#includeEtc`/`#includeIfPresent`/
  `#includeFunc`/`#inputMode`/`#remove` were applied as low/high because the
  pattern used a trailing word boundary after `#include`; any `#word` token now
  forces approval (`#codeStream`, `#calc`, `#eval`, absolute includes, rewrites).
- **Structural invariant**: replacing one entry may not change the number of
  semicolons in the file (an append is exempt by design), on top of the existing
  top-level key comparison.
- **Argument whitelist**: `-case`, `-dict`, `-solver`, `-roots`, `-hostRoots`,
  `-libs` are refused in both `-x value` and `-x=value` forms.
- **`clean(force:true)` requires approval**: forcing past the case-marker guard is
  destructive and now fails closed without an answerer.
- `test/golden/work/` (generated runs, ~2.6 MB including a 49k-line mesh) is out
  of git and gitignored.
- Tests: 165, including regressions for each item above.

## v0.9.22

A clean com v2606 install fixed the segfaults, and com now passes the whole
golden matrix.

- The com crashes were **the local installation**, not the case or the plugin: a
  fresh `openfoam2606` from the official apt repository runs `rhoPimpleFoam` and
  `chtMultiRegionFoam` normally. `scripts/reinstall-com.sh` documents the purge +
  reinstall (the apt install ships no tutorials; `openfoam2606-tutorials` is a
  separate package).
- **Compressible golden `sphereBox` on both families**: org and com agree within
  ~0.1 % (`p` 99.88-100.07 kPa, `T.max` 300.036 K, `U.max` ~17.5 m/s), which also
  showed that the earlier org setup (separate `p`/`p_rgh` pair) over-pressurised
  the box; both families now use one `p` field with a wave-transmissive outlet.
- **CHT golden `sphereCht` on both families**: com gets its own mesh fixture
  (`sphereChtCom`, built by com's `splitMeshRegions`; the mapped-patch metadata is
  not portable), plus com-side dictionary requirements: solid `p` field,
  enthalpy solvers (`h`/`hFinal`), `heRhoThermo` keys, interface condition
  `compressible::turbulentTemperatureCoupledBaffleMixed`. Solid heats 300 ->
  313.1-313.9 K on com (org: 311.4-312.2 K), gas max 500 K on both.
- Only `pitzDaily` stays org-only, with the reason recorded (the apt install has
  no tutorials directory).
- 161 tests.

## v0.9.21

- **`openfoam_case_scaffold` family `compressible`**: family-aware rho-thermo
  (`hePsiThermo` + internal energy + `p`/`p_rgh` for org's `foamRun fluid`;
  `heRhoThermo` + enthalpy + `p` for com's `rhoPimpleFoam`), with the working
  scheme set (`div(phi,(p|rho))` vs `div(phi,h)`/`div(phid,p)`), `constant/g`,
  `pRef`, laminar transport, and the gas initialised at rest so the inlet drives
  the flow instead of an impulsive pressure wave.
- **Golden case `sphereBox`**: compressible gas around the sphere on the stored
  snappy mesh (17587 cells); QoI recorded on org 14. The values are regression
  references of this transient blocked-duct run, not a validated benchmark.
- **CHT scaffold is family-complete as far as the solvers allow**: interface
  temperature is `coupledTemperature` on org and
  `compressible::turbulentTemperatureCoupledBaffleMixed` (with `Tnbr`,
  `kappaMethod`, `sampleMode`) on com; com thermo keys (`Hf`, `heRhoThermo`,
  `constIso`/`hConst`) and a fixed-value inlet are used where com's dictionary
  API differs.
- Two com findings recorded, both build-level, not case-level:
  `rhoPimpleFoam` and `chtMultiRegionFoam` **segfault** in this com v2606
  installation (`dictionary::clone()`), and org's `mappedWall` interface
  metadata is not portable to com (needs a com-built fixture).
- 161 tests.

## v0.9.20

Golden cases start from **stored meshes**, and the tool surface stays at 64.

- `test/golden/meshes/` — two fixtures (gzipped `polyMesh`): `sphereFlow`
  (snappy: 100 mm cube minus 50 mm sphere, 17587 cells, level 1-2) and
  `sphereCht` (blockMesh + sphere cell zone + `splitMeshRegions`: 7448 fluid /
  552 solid). Both families read the same files, so a golden run is deterministic
  and takes seconds.
- `sphereCht` golden now copies the fixture and only generates dictionaries
  (`zero` mesh commands at run time); the runner reads `.gz` boundaries.
- **`openfoam_create_zone` removed** (the 65th tool): the golden path no longer
  needs it, the underlying commands (`createZones`, `topoSet`, `setsToZones`) are
  whitelisted, and a tool that only writes one small dictionary and calls a
  whitelisted command does not justify the extra surface. `caps.splitRegions`
  keeps the org/com difference as data.
- Verified: org runs `cavity`, `pitzDaily`, `sphereCht` green; com runs `cavity`
  green (skips carry their reasons).

## v0.9.19

Cell zones are now a capability, which is the step that unblocks multi-region
work on both families.

- **`caps.zoneTool`** (`createZones` on org, `topoSet` on com) and
  **`caps.splitRegions`** (`-cellZones all -defaultRegion fluid` vs
  `-cellZones -overwrite`), both probed from the installation.
- **New tool `openfoam_create_zone`**: carves one cell zone out of a single mesh
  from a sphere/box/cylinder, distribution-aware, writes the dictionaries the
  mechanism needs (com also needs `fvSchemes`/`fvSolution` placeholders before
  splitting). Verified: org `createZones` -> `solid`, com `topoSet`+`setsToZones`
  -> `solid`.
- **Golden recipe `sphereCht` is mechanism-agnostic**: `blockMesh` -> `zone` ->
  `splitMeshRegions`, all through the capability; org stays green.
- **CHT scaffold knows the com layout** as far as it is understood:
  `thermophysicalProperties`, `turbulenceProperties`, case-level `constant/g`,
  `heRhoThermo` + `sensibleEnthalpy` and `div(phi,h)`/`div(phid,p)` schemes for
  com; org keeps `hePsiThermo` + internal energy.
- Remaining com blocker, recorded with the exact reason: com injects per-region
  boundary conditions with `changeDictionary -region` from a shared `0.orig` and
  names the interface condition `turbulentTemperatureCoupledBaffleMixed`, so
  `coupledTemperature` is not accepted on a `mappedWall`.

## v0.9.18

The golden matrix is proven in CI, not just locally.

- `.github/workflows/golden.yml` runs on every push to main: docker images
  `dicehub/openfoam:14` and `dicehub/openfoam:opencfd-2606`, Node bootstrapped
  inside the image, installation located via `WM_PROJECT_DIR` or a glob/find
  fallback, containers started with `--user root --entrypoint bash` (the images
  ship a login-shell entrypoint and an unprivileged user).
- Verified in CI: org container finds `/home/openfoam/OpenFOAM-14` and runs
  `cavity`, `pitzDaily`, `sphereCht` — all ok; com container finds
  `/home/openfoam/OpenFOAM-2606`, runs `cavity` ok (identical QoI to org) and
  skips the other two with recorded reasons.
- `run-golden.mjs` exits 2 when a requested distribution is not installed
  (before, a missing installation made the run pass silently).
- Discovery also scans the home directories container images use.

## v0.9.17

Golden cases: stored reference quantities for real OpenFOAM runs.

- `test/golden/` — three cases with a recipe (`cases.mjs`): `cavity`
  (incompressible, both families), `pitzDaily` (compressible, org 14) and
  `sphereCht` (the sphere-in-box CHT case that the scaffold itself builds).
- `scripts/run-golden.mjs` — discovers installations, prepares/clones each case,
  runs mesh + solver, extracts the quantities (cells, non-orthogonality, field
  min/max, final time) and compares with `test/golden/expected/<distribution>.json`
  (`--update` re-blesses, a reviewed change).
- `test/golden-schema.test.mjs` — catches a broken expected file or a declared
  quantity without a value in the normal (OpenFOAM-free) test job.
- `.github/workflows/golden.yml` — the same script inside OpenFOAM containers,
  matrix `org` (dicehub/openfoam:14) and `com` (dicehub/openfoam:opencfd-2606).
- Verified locally: `org` runs all three cases green; `com` runs `cavity` green
  with **identical** QoI to org (0.344284, 0.0485151), `pitzDaily` is skipped
  with a recorded reason (rhoPimpleFoam segfaults in this com build) and
  `sphereCht` is skipped (com has no `createZones`; use topoSet + setsToZones).
- Fixed on the way: the incompressible scaffold wrote `simpleFoam` for transient
  cases (now `pimpleFoam`), the pressure reference was missing from the PIMPLE
  block, and a closed domain got no `pRefCell` in the algorithm actually used.

## v0.9.16

- **`openfoam_case_scaffold` with `family: "cht"`** writes a complete
  conjugate-heat-transfer case once the region meshes exist:
  - per-region `system/<r>/{fvSchemes,fvSolution}` and `constant/<r>/*`
    (fluid: `hePsiThermo` air + laminar momentum/thermophysical transport + `g`/`pRef`;
    solid: `heSolidThermo` with `{rho, Cv, kappa}` from the call), `0/<r>/*`;
  - `coupledTemperature` on the `<region>_to_<other>` interface patches and
    physical conditions on the outer walls/inlets/outlets, chosen from the
    patch roles of the region's own `polyMesh/boundary`;
  - org glue `system/regionSolvers` + `#includeIfPresent` controlDict for
    `foamMultiRun`; com glue `constant/regionProperties` + `chtMultiRegionFoam`;
  - the root `system/fvSolution` that `foamMultiRun` requires.
- Verified end to end on a fresh sphere-in-box case: `blockMesh` -> `createZones`
  -> `splitMeshRegions` -> scaffold -> `foamMultiRun` with **no manual edits**
  (solid 300 -> 311-312 K, gas 482-501 K over 0.02 s).
- Doctor: `coupledTemperature`/`coupledPressure`/... are known patch-field types,
  and region field findings name the field path with its region.
- 153 tests (CHT scaffold: org/com glue, interface BC placement, refusals).

## v0.9.15

The second live test — a conjugate-heat-transfer sphere-in-box (solid sphere
conducting heat, small `Cv` to heat fast) — plus the fixes it exposed.

- **`openfoam_field_stats` takes `region`**, so per-region extrema work in CHT
  cases (`-region solid`).
- **Doctor: multi-region field/patch consistency** (`checkRegionFieldPatches`):
  a `boundaryField` entry that names no patch of the region is a warning, a
  patch without an entry is an error, and a `coupled`/`mapped` condition on a
  plain wall patch is an error — the exact trap of `splitMeshRegions` naming
  interface patches `<region>_to_<other>` while templates still say `wall`.
- **Whitelist**: `createZones`, `foamSetupCHT`, `setsToZones`; the classic
  compressible solvers are spelled correctly now (`rhoPimpleFoam` was
  `rhopimpleFoam`, so it could never run).
- README states the targets explicitly: **org 14 and com v2606** are tested;
  other releases stay `partial`/`unknown` until added.

## v0.9.14

Version-capability layer, wired through the tools that generate content.

- **`lib/versions.js` v2**: one capability object per installation — `family`,
  `modular`, `support` (full/partial/unknown), `blockMeshScale`,
  `featuresUtility`/`featuresDict`/`featuresDictStyle`, `postProcess`,
  `fieldStats`, `transportFile`, `turbulenceFile`, `regionModel`, `zeroDir`.
  `probeCaps()` asks the installation itself (version + which utilities exist)
  and caches the result; `versionCaps()` gives the same object without probing.
- **`openfoam_mesh_plan`** is capability-driven: `scale` vs `convertToMeters`,
  snappy quality keys, and the feature dictionary the family expects
  (`surfaceFeaturesDict` on org, `surfaceFeatureExtractDict` on com). The result
  reports `caps` and an advisory on partial/unknown releases.
- **`openfoam_case_scaffold`** takes `caps`: modular (`foamRun` + `solver`) vs
  legacy (`simpleFoam`), `physicalProperties`/`momentumTransport` vs
  `transportProperties`/`turbulenceProperties`; org 9 now falls back to the
  legacy form instead of assuming the modular one.
- **`openfoam_check`** reports `caps` and adds an `untested-version` warning when
  the release is outside the support matrix.
- **`openfoam_env_check`/`openfoam_version_info`** return `caps` per
  distribution; README documents the support matrix and the capability model.
- Tests: capability matrix (org 14/9, com v2606/v2512), scaffold and mesh_plan
  conventions per capability, feature-dictionary naming.

## v0.9.13

All findings from the sphere-in-box live test (F1-F12), plus a first step towards
a version-capability layer.

- **`lib/versions.js`**: one capability object per installation (`family`, `modular`,
  `snappyQualityKeys`, `fieldStats`, `postProcess`, `features`, `thermoFile`,
  `turbulenceFile`, `regionModel`, `zeroDir`) from the distribution/version.
- **F1/F9** whitelist: `surfaceFeatureExtract`, `surfaceFeatures`, `foamPostProcess`.
  Parentheses are allowed in command arguments again (`-func cellMax(U)`); `;`,
  `|`, `&`, backticks, `$` and redirects stay forbidden.
- **F3** `mesh_plan` emits `errorReduction 0.75`, `nSmoothScale 4`, `maxIter 100`
  (org 14 aborted in the morphing phase without them).
- **F2** `mesh_plan` writes a placeholder `system/controlDict` when the case has
  none, so `blockMesh` can start; it says so in `notes` and never overwrites one.
- **F7** the doctor reports unknown `patchField` types (`unknown-bc-type`) and
  knows that `alphat*WallFunction` exists only as `compressible::...`.
- **F12** the doctor flags compressible cases without an energy-flux scheme, and
  `div(phi,e)` without the pressure-work term `div(phi,(p|rho))`.
- **F6** `no-nonortho-correctors` reads the algorithm the case actually uses
  (transient -> PIMPLE/PISO, steady -> SIMPLE).
- **F10** `openfoam_case_scaffold` takes `family` and refuses anything but
  incompressible-laminar instead of silently writing an incompressible case.
- **F11** patch roles use the `type` when given and know sphere/ball/obstacle/
  airfoil/blade/... names, so a sphere gets `noSlip`.
- **F8** new read-only `openfoam_field_stats` (min/max, magnitude) built on the
  distribution's `postProcess`/`foamPostProcess` and `cellMin`/`cellMax`.
- **F5** the geometry-scale gate ignores floating-point noise at the threshold.

## v0.9.12

- **Live approval verified end to end** on a real profile: `dict_set` on
  `controlDict.libs` requested approval with `{hasService, hasAgent, hasCallId}`
  all true, `allowed-once` applied the write, `rejected` left the file unchanged,
  and `openfoam_dict_undo` restored the previous value afterwards.
- The result carries the **actual** outcome (`allowed-once` / `rejected` /
  `cancelled` / `unavailable`) instead of a generic "refused".

## v0.9.11

- **The approval service is resolved when it is needed, not at mount time.** The
  `approval` service is mounted by the base bundle after this plugin, so
  `ctx.get('approval')` during `apply()` returned `undefined` and every critical
  change failed closed with "service is not mounted". The plugin now keeps a
  getter and resolves the service inside the tool call; the refusal also reports
  `approval: {hasService, hasAgent, hasCallId}` so a live smoke test shows
  exactly what is missing (on this host: agent ✓, callId ✓).

## v0.9.10

Security pass from the third audit: the write gate and the file layer.

- **No dictionary-entry injection**: `entry` must be a plain OpenFOAM key
  (`[A-Za-z_][A-Za-z0-9_.:]*`), and `value` must be a single line without `;`
  and with balanced braces. `value="50;\nlibs (\"...\")"` was previously
  written as a low-impact change and is now refused by name.
- **Executable directives are critical**: a value containing `#codeStream`,
  `#calc`, `#eval`, `#include` or `codeStream` requires approval regardless of
  the entry it is written to.
- **Path containment**: `containedPath()` refuses `..`, absolute paths and
  symlinks that leave the case, and `read_dict`/`dict_set`/`dict_undo` use it, so
  `system/../../outside.txt` is no longer readable or writable. Experience card
  ids are validated as slugs before deletion.
- **`clean` requires a case marker** (`system/controlDict`, `system/blockMeshDict`
  or `constant/polyMesh`); a directory named `2024` with `build.log` is no longer
  treated as a time directory unless `force: true`.
- **`commandAllowed` refuses context-changing arguments** (`-libs`, `-case`,
  `-roots`, `-hostRoots`), not just non-whitelisted applications.
- **Paper downloads are size-capped** (50 MB) and use the package version in the
  User-Agent.
- **Metadata**: the market index ru description is generated from the package
  description (it said 61 tools), the stray `.tmp-pack.json` is gone, and
  `.gitignore` covers files as well as directories.

## v0.9.9

Hotfix: the plugin failed to mount in a real DSH profile.

- `lib/index.js` read the optional approval service as `ctx.approval`, but the
  restricted Cordis context throws on any property that is not declared in
  `inject`, so `apply()` aborted with `cannot get property "approval" without
  inject` and the whole entry stayed inactive (no tools, no skills, no core
  section). The lookup now goes through `ctx.get('approval')`, which returns
  `undefined` when the service is absent.
- Regression test: `apply()` is mounted against a Proxy context that throws on
  every uninjected property; the tool set must still register.

## v0.9.8

Second reliability pass from the v0.9.7 audit.

- **TOCTOU guard**: the change is computed from a snapshot whose hash is kept;
  right before the journal and the write (i.e. after a possibly long approval
  wait) the file is re-read and compared, and a concurrent modification aborts
  the change instead of overwriting the newer content. The refusal tells the
  agent to re-read and prepare the edit again.
- **`undo` is depth-aware**: the top-level entry is removed only at brace depth
  0, so an identical `key ...;` inside a nested dictionary is left alone.
- **Strict `purgeWrite`**: only a literal zero (`0`, `0.0`, `00`) is low impact;
  `-1`, `abc` and an empty value are high. `runTimeModifiable` moved to high as
  well (it changes how dictionaries are re-read during a run).
- **Metadata**: `package.json` description now states 63 tools (the market index
  is regenerated from it), and two guards check the description count and the
  index description.
- Approval answers now report `approval: {outcome, hasAgent, hasCallId}` so the
  live smoke test can be verified without guessing.

## v0.9.7

Reliability release: no new tools, only the defects the v0.9.6 review found.

- **`purgeWrite` is value-aware**: `0` stays low impact, any value `> 0` is high
  impact (preview), because it deletes older time directories — a long run's
  history is not an organisational setting.
- **Approval is always required for `libs`/`functions`**; the `approvals` switch
  is gone (it never took effect and implied the protection was optional). A
  missing agent identity or a missing answerer refuses the change (fail-closed).
- **Sub-dictionaries are refused explicitly**: `dict_set` edits single-line
  top-level entries; `functions { ... }` now returns a named error instead of a
  confusing "entry not found", and the block is never half-edited.
- **Undo of an appended key removes the line** (`existedBefore` is recorded in
  the journal) instead of writing an empty value.
- **No file is written without a durable undo record**: the journal is written
  before the case file, and a failure aborts the change (the temp file and any
  journal entry are rolled back).
- **Release consistency**: the market index guard now verifies that the pinned
  commit really carries the indexed version, and the README intro tool count is
  checked against the status line and the registry.

## v0.9.6

- **Impact-based write policy** (`lib/impact.js`): the decision comes from the
  entry semantics, not the file. `controlDict` output keys apply; boundary and
  initial conditions, `fvSchemes`, `fvSolution`, `constant/*`, `deltaT` and
  `application` **preview** (`applied: false`, rendered as `NOT APPLIED`) until
  `apply: true`; `controlDict` `libs`/`functions` request user approval through
  the DSH `ctx.approval` seam and fail closed when it is not mounted.
  `writeMode: impact | apply | preview` (Settings) overrides it.
- **`expect`** refuses a write whose current value differs, and every applied
  change gets a `changeId` + `afterHash`.
- **`openfoam_dict_undo`** (63rd tool) reverts a change and refuses when the file
  changed after it, so a later edit is never silently discarded.
- CORE.md: a write tool answering `applied: false` has changed nothing - apply it
  or say so.
- Tests: classification (0/U and 0/Yi high, writeInterval low, deltaT high,
  unknown high, libs critical), mode overrides, expect, undo + stale undo, and
  approval allowed-once / rejected / missing-service fail-closed.

## v0.9.5

- **No shell string is built from paths or commands.** Every OpenFOAM call
  (`openfoam_run`, the async registry, `mesh_verify`, `stl_fit`, `wmake`,
  `solver_smoke`, `version_info`, `env_check`) now runs through one static
  script with the bashrc, working directory, log path and command passed as
  positional parameters / argv (`FOAM_RUN_SCRIPT`, `FOAM_LOG_SCRIPT`,
  `runFoam`, `spawnFoamLog`). A path containing `"`, `'`, `$()`, backticks,
  `;` or newlines can no longer become shell code; the whitelist also returns
  the parsed `argv` instead of a string to re-split.
- `set --` clears the positional parameters before sourcing: OpenFOAM's com
  `etc/bashrc` forwards `"$@"` into `etc/config.sh/setup`, so a non-empty list
  made the probe hang (this surfaced as a 30 s stall per distribution in
  `openfoam_env_check`).
- Child processes run with `stdin: ignore`.
- Security section in the README states explicitly that the plugin executes
  local commands as the OS user and is not a sandbox.
- Tests: injection regression suite (paths with `$()`, quotes, spaces,
  backticks; bashrc path with substitution; argv literalness; whitelist argv).

## v0.9.4

- **Iron rule 1 is no longer absolute.** "Every turn calls a tool" forced a tool
  call even for conceptual questions ("why does the pressure equation carry this
  correction?"), which produced theatre calls and less natural answers. It now
  splits the two cases: verify with a tool when the answer depends on the user's
  case, the installed OpenFOAM or a run result; answer a conceptual question
  directly, citing the source only when the version matters. Rule 3
  ("Check, don't guess") still pins the anti-hallucination side, and the routing
  table is unchanged.

## v0.9.3

- **Explicit `foamRoot` beats discovery.** Discovery filled `foamRoots` even when
  the profile set the legacy single `foamRoot`, and `rootFor` prefers
  `foamRoots[distribution]`, so a configured install was silently replaced by
  whatever was installed on the machine. Discovery now runs only when neither
  `foamRoot` nor `foamRoots` is configured. This is also why the v0.9.1 CI
  failure only reproduced without OpenFOAM installed. Regression test added.

## v0.9.2

- **CI fix**: `openfoam_list_solvers` treated `applications/modules` like
  `applications/solvers` and only accepted directories that hold `Make/files`.
  Module directories are solvers in their own right (org layout), so the tool
  now lists them directly and walks only `applications/solvers` and
  `applications/legacy` down to the `Make/files` level. Verified: org 42
  solvers, com 69 including `chtMultiRegionFoam`.

## v0.9.1

Second-review fixes (1-9 from the agreed list).

- **`limiter-wide-open` advice is legal**: OpenFOAM rejects `k > 1`
  (`should be >= 0 and <= 1`); the fix now says `limitedLinear 1` only, with the
  k in (0,1] scale stated.
- **`caseBBox` reads only the `vertices` block and applies `scale`**: a hex block
  resolution tuple `(30 10 10)` is no longer read as a vertex, so CHT and
  multi-block cases stop reporting a 30 m box and a false `geometry-scale` ask.
- **`closed-domain-no-pref`** recognises `waveTransmissive`, `fixedFluxPressure`,
  `prghPressure`, `advective`, `supersonicFreestream`, `pinnedValue` as pressure
  references (a transmissive outlet is not a closed domain).
- **`u-empty-patch`** is one finding per case listing all empty patches.
- **blockMesh vertex heuristics**: the wrong `block-vertex-mismatch` rule
  (`hexCount*8 > vertexCount`) is removed and `vertex-count` is advice, not an
  error (blocks share vertices).
- **`mesh_verify`/doctor problems** now include the threshold lines behind
  "Failed N mesh checks." (`faces with face pyramid volume < 2e-11: 10001`), so a
  failure no longer comes back with an empty problems list.
- **`list_solvers`** recurses `applications/{solvers,modules,legacy}` to the
  `Make/files` level; com now lists 69 solvers including `chtMultiRegionFoam`.
- **`resolvedFrom`** tracing on the path-bearing answers (inspect_case,
  case_probe_facts, check) - `{kind, root, input}`.
- **`openfoam_case_scaffold`** writes `case-manifest.json` (application,
  algorithm, distribution, compressible, phases, turbulence, patches) and its
  description states it writes no geometry; `paper_search` reports `degraded`
  when a source failed.

## v0.9.0

- **`openfoam_case_scaffold`**: a case can now be built from nothing. Writes
  `controlDict`, `fvSchemes`, `fvSolution`, the constant files and `0/U`, `0/p`
  for incompressible **laminar** flow (SIMPLE steady or PIMPLE transient),
  deriving the boundary conditions from the case's own patches (inlet/outlet/
  wall/empty/symmetry, with `pRefCell` for closed domains) and falling back to
  the `inlet/outlet/walls` set `mesh_plan` creates. Distribution-aware: org 14
  gets `application foamRun; solver incompressibleFluid;` plus
  `momentumTransport`/`physicalProperties`; com v2606 gets `application
  simpleFoam;` plus `turbulenceProperties`/`transportProperties`. Runs the doctor
  afterwards and returns its findings. Verified end to end on both: STL → mesh
  plan → blockMesh → solver → `End` (2.2 s per run).
- **`stl_generate` creates the case directory** instead of failing with
  "case not found", so the first step of a from-scratch build works.
- Turbulent/compressible/CHT requests are refused with a tutorial hint rather
  than guessed.
- README: a "Supported versions" matrix (org 14 vs com v2606) and an explicit
  statement that other branches are best effort.

## v0.8.1

- **`steps` describes the whole run.** On a log larger than `logTailBytes` the
  tools counted the tail window and reported it as the total (224 MB / 74 318
  steps came back as 1 331). `progressFrom` now takes a full-file count:
  `steps` is the run total, `stepsInWindow` is what the tail saw, and
  `logWindow.truncated` says the window was smaller. Counting costs ~0.25 s per
  90 MB (measured) and is bounded by a 4 s budget; `solve_verify` exposes the
  same fields next to `metrics.timeSteps`.

## v0.8.0

Fixes from the first external review (BFER series, ESI v2512) except the two
feature requests, which land in v0.9.0.

- **`limiter-wide-open` was inverted.** `limitedLinear k` computes
  `psi = clamp(2r/k, 0, 1)` (`limitedLinear.H`), so k -> 0 is the disabled
  limiter and k = 1 is the conservative default. The rule now warns only below
  0.1 and its advice no longer asks for a weaker scheme.
- **Run registry next to the case.** Records and logs go to
  `<case>/.openfoam-runs` (discovered across `caseRoots`), never into whatever
  `caseRoots[0]` happens to be; `runsDir` is a documented setting.
- **Log arguments.** `log_path` and `path` are interchangeable on
  `run_progress`, `solve_verify` and `residual_series`; a wrong name returns
  "log_path (alias: path) is required — got: ...", and "case not found" lists
  the searched roots.
- **`mesh_verify` verdict.** `failed` mirrors `pass`, and a checkMesh that
  cannot run now reports the OpenFOAM message in `problems`/`regions[].error`.
- **`0_orig`.** Initial fields are found in `0/`, `0.orig/` or `0_orig/` by
  inspect_case, case_probe_facts, the doctor and `restore0Dir`; `probe_facts`
  reads patch names from `polyMesh/boundary` (it used to disagree with
  inspect_case) and accepts `case_path`/`casePath`.
- **`read_source`** lists similarly named files and points at
  `openfoam_find_source` instead of a bare "not found".
- The four log tools now say which one to call (metrics vs progress vs verdict
  vs series).
- Release guard: a test fails when the README status line and `package.json`
  disagree, when the CHANGELOG lacks the current version, or when the package
  `files` list misses CHANGELOG/LICENSE/NOTICE/client.

## v0.7.0

Marketplace readiness.

- **CI**: `.github/workflows/tests.yml` runs the unit suite on Node 20/22/24 for
  every push and pull request (the suite is host-agnostic; host-dependent tests
  skip themselves).
- **Packaging**: `exports["./package.json"]` added (tools that resolve the
  manifest by subpath no longer fail), icon and client verified through a
  consumer-style resolution, `npm pack` ships 48 files / 243 KB.
- **Docs**: Requirements section, marketplace install path, a committed render
  as the README screenshot.
- **`scripts/make-market-index.mjs`** builds a format-1 index entry pinned to a
  commit (version, publishTimestamp, git source, engines, icon URL); a test runs
  it through the real `@deepseek-ai/dsh-plugin-market-index` validator and
  `marketInstallTarget`.

## v0.6.2

- **PNG plugin icon.** `icon.png` (512×512, 143 KiB) replaces `icon.svg`; the
  package export `./icon` points at it. DSH reads the icon as a base64 data URL
  and caps raw bytes at 256 KiB, so the 1254×1254 source was downscaled and
  re-encoded (PNG is explicitly supported alongside SVG/JPEG/WebP).

## v0.6.1

- **`needs_input` is language-neutral.** The payload now carries the decision
  (`kind`, numbers in `data`, stable option ids with English labels) and one
  English instruction for the model; the user-facing wording is the agent's job
  (CORE.md: ask in `{{language}}`, translate the labels). `lib/i18n.js` and the
  `responseLanguage` reads in `mesh_plan`/`check` are gone, so every future gate
  needs one template, not one per language. The registry renders
  `[<kind>] <ask>` + `id: label` options and still accepts the legacy
  `{question, options}` shape.

## v0.6.0

- **Settings page.** `lib/settings-schema.js` exports a native schemastery
  `Config` (resolved from the DSH installation, so the bundle stays
  dependency-free) with fields for `foamRoots`, `foamBashs`, `defaultDistribution`,
  `paraviewExe/Python`, `pythonPath`, `caseRoots`, `extraCommands`, `corePath`,
  `logTailBytes`, `scaleAskAbove` and `language`. Without the host library the
  export degrades to `undefined` and the plugin works as before.
- **One language for human-facing tool text.** `lib/i18n.js` holds the
  geometry-scale question/options template per language; `mesh_plan` and `check`
  now emit the same question in the resolved language (Russian and English
  shipped, others fall back to English). The Russian hardcode in `check` is gone.
- Tests: settings schema (native marker, a field for every default, graceful
  degradation) and language coverage for both gate call sites (79 total).

## v0.5.0

- **Zero-configuration installs.** `cordis.patch.yml` ships an empty config; the
  plugin discovers OpenFOAM installations (`/opt`, `/usr/lib/openfoam`,
  `/usr/local`, `~/OpenFOAM`, `$WM_PROJECT_DIR`) and ParaView (`/opt`
  directories, `PATH`). Explicit profile config still wins.
- **Configurable response language.** `language: ''` follows the OS locale
  (`LC_ALL`/`LC_MESSAGES`/`LANG`); `language: ru` (or any code/name) forces one.
  `CORE.md` carries a `{{language}}` placeholder resolved on every assembly, so
  the same file serves every language; `openfoam_env_check` reports the choice.
- `caseRoots: []` now warns in the config warnings instead of failing later.
- Discovery/language tests (5) and the machine-neutral patch guard.

## v0.4.4

- Web UI: the call summary of every `openfoam_*` tool row is blue
  (`#3b518c` light, `#9db4e0` dark) through the client half.

## v0.4.3

- Web UI: orange ring around `openfoam_*` rows and an orange tool name
  (replaced by the blue summary in v0.4.4).

## v0.4.2

- Browser half of the bundle (`client.js`, `dsh.client`) that styles
  `openfoam_*` tool rows.

## v0.4.0

- Region-aware doctor: `check` walks `system/<r>/`, `0/<r>/`, `constant/<r>/`,
  tags findings with their region and accepts `region=`.

## v0.3.9

- `<case-dir-name>.foam` is created on every case-creating path and is the only
  accepted ParaView entry file.
- Geometry-scale gate: `mesh_plan`/`check` ask the human (`needs_input`) when the
  bounding box exceeds `scaleAskAbove` (0.1 m).

## v0.3.8

- Dead-code removal, boundary-parser dedup, `restore0Dir` wired as a builtin.

## v0.3.7

- Tail-read logs (`logTailBytes`, 4 MB) and table renders for eight tools.

## v0.3.6

- com multi-region: `regionProperties` groups, `0.orig/` + `restore0Dir`,
  per-region renders.

## v0.3.5

- `openfoam-cht` skill and skills guard tests.

## v0.3.4

- Registration layer (`lib/registry.js`): strict schema, render wrapper,
  per-tool telemetry, `needs_input` question block.

## v0.3.0

- Multi-region (CHT) support, honest verifiers, tool routing, `openfoam_usage_report`.

## v0.2.0

- Bundle version in `env_check`/`version_info`; documented update flow.

## v0.1.0

- Initial prototype: case inspection, doctor, meshing, runs, renders.
