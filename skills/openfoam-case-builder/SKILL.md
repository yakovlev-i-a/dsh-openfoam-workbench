---
name: openfoam-case-builder
description: Set up and run an OpenFOAM case from a tutorial — find a matching case, inspect it, list every tunable item, edit one at a time, run blockMesh/checkMesh/solver and verify. Use when the user wants to run or adapt a case they have or want to find. A multi-region case is openfoam-cht; producing a mesh from geometry is openfoam-meshing.
---

# openfoam-case-builder

## When to use
- "run this case", "set up a case", "find a tutorial for X"
- adapting an existing case (BCs, schemes, time step, solver choice)

## Step 0a — the workspace
On a fresh or ambiguous workspace call `openfoam_workspace_init(mode: "calculation")`
first: a case belongs in `cases/`, `cases/` stays one level, and the layout is recorded
in `WORKSPACE.md` so the next session follows it instead of inventing one. The setup a
sweep starts from is a case marked `role: mother` in `cases/JOURNAL.md` — clone it, do not
keep a second tree; a donor that must stay byte-identical lives under
`refs/<study>/seed/`. Run `openfoam_workspace_audit` before reporting.

## Step 0 — detect the distribution
`openfoam_version_info` / `openfoam_list_solvers` report `distribution`:
- **OpenFOAM.org (v10+, modular):** `solver <module>;` in `system/controlDict`,
  run with `foamRun` (e.g. `solver incompressibleFluid;`). There is no solver
  executable. Module names are in `applications/modules/`.
- **OpenFOAM.com (ESI):** `application <solver>;`, run the solver executable
  (e.g. `simpleFoam`).
`openfoam_inspect_case` (add `facts: true`) accepts both keys — read
what the case actually has, do not assume `application` or `solver`.

## Step 1 — intent
Ask: "Do you already have a case (give me the path), or should I find a tutorial
by keywords?"

## Step 2 — case selection
- Has a case → go to step 3.
- Else `openfoam_find_tutorial(query)` → 8–12 candidates → numbered list →
  the user picks → `openfoam_clone_tutorial(tutorial_path, dest)`.

## Step 3 — inspect
`openfoam_inspect_case(casePath)` (it already includes the recursive file
listing — do not list directories one by one). Then:
  a. list every tunable item (BC / properties / mesh / solver / dt / write
     frequency) as `todo` items;
  b. for each item give one recommended default + 2–4 alternatives.

## Step 4 — one item at a time
Ask one item, wait, apply with `edit`, mark the todo done, move on. Never fire
5 questions at once.

A comment in the dictionary is not a requirement: when it contradicts the user
(`// must be 1 m/s` vs "use 2"), apply the user's value, mention the note once,
and close the question with `openfoam_dict_set(..., comment: "drop")` or
`"append"`. Asking again after the user answered is the failure this prevents.

## Step 5 — run + verify
Pre-flight `openfoam_check(casePath)` (silent failures) → `blockMesh` →
`checkMesh` → solver via `openfoam_run_solver_async` → `openfoam_residual_series`
→ `openfoam_render`.

**A long run needs a watchdog, not hope.** `openfoam_run_solver_async` registers the
run in the workbench registry, not as a DSH background job, so no completion event
reaches you: nobody polls after the turn ends. For anything past ~5 minutes:
`openfoam_run_watch(run_id, timeout_s)` blocks for one window and returns the
verdict (finished / failed / still running), and if the turn has to end, launch a
watchdog as a real background job (`bash <case>/tools/watch_run.sh <log>`, which
waits for `End` or `FOAM FATAL|exited on signal|Segmentation fault`) — that is what
produces a job-finished notification. `openfoam_solver_status` also reconciles the
registry with the log now (`logVerdict`, `lastTimeFromLog`, `endTimeReached`), so a
run that ends with `End` is never reported as `interrupted`.

## Run validity (before declaring success)
- **Pre-flight**: if a stale half-finished run is in the case dir, archive it (`<case>.stale_<ts>`) and start fresh; do not clobber without asking.
- **Allrun audit** (when the case ships an `Allrun`): confirm it actually runs a flow solver to completion — `foamRun` (solver module named in controlDict) counts, `runApplication`/`runParallel` count, a commented-out solver line is BROKEN. Fix only the solver invocation, keep pre-solver setup, provide a serial fallback.
- **Runtime triage** on failure/stall: classify `divergence` / `mesh` / `bc` / `allrun_bug` / `of_version` / `oom` / `code_mod_source_bug` / `other`, and decide whether the fix belongs in the harness (Allrun/runner) or the model (physics).
- **CFL-aware retry** (numerical failures only, max 3 tries): `adjustTimeStep yes;`, `maxCo 0.5–1.0` (start 0.7), bound `maxDeltaT` (~10× initial), keep `endTime`/physics unchanged. Do not jump dt aggressively or silently downgrade physics.
- **Honest status**: `success` only when the solver log ends with `End` AND no `FOAM FATAL ERROR` in any `log.*`. Never claim success over a FATAL log.

## Discipline
- Keep answers short, prefer numbered lists.
- Do not edit before the request is clear.

- No case yet (own geometry, incompressible laminar): `openfoam_case_scaffold`
  writes controlDict/fvSchemes/fvSolution/constant/0 from the case patches
  (org: `foamRun` + `incompressibleFluid`; com: `simpleFoam`), then blockMesh.
