---
name: openfoam-library-dev
description: Use when developing an OpenFOAM run-time LIBRARY in its own repo (transport model, mixture, specie): read sources with root="workspace", build `wmake -jN libso` into the workspace, check the .so loads, wire it into a case. Not case-local customModels (see openfoam-code-modify), and not a solver main loop (see openfoam-solver-development).
---

# A library, not a case

A case-local model (`customModels/<Class>` with a `Make/` inside the case) is the
`openfoam-code-modify` path. This skill is the other shape: a **library repository**
of your own, built with `wmake libso`, used by a case through `libs (…)` — which is
how thermodynamic transport, mixtures and boundary conditions are extended.

Read `openfoam-code-modify` first if the code has no `Make/` and no `Make/files`
with `LIB = …`; that is a case-local model, and the build recipe differs.

## The workspace
On a fresh workspace call `openfoam_workspace_init(mode: "library")` first: the
repository belongs in `src/`, its validation cases in `cases/`, and the layout is
recorded in `JOURNAL.md`.

## Step 1 — read your own sources with the workbench

The install-scoped tools cannot reach your repository, and using `read`/`grep`
instead loses the structure (regions, patches, dictionaries) and the tool log.
Pass `root: "workspace"`:

```
openfoam_read_source(path: "myTransport/Make/files", root: "workspace")
openfoam_source_search(query: "V_c", root: "workspace")        # where the field is used
openfoam_find_source(query: "kinetic", kind: "solver", root: "workspace")
```

The default (`root: "install"`, or omitted) stays the OpenFOAM tree, so the two
scopes never mix silently. A path outside a configured root is refused — the
workspace scope is the session workspace plus `allowedReadRoots`, not the whole disk.

## Step 2 — inspect before editing

```
openfoam_solver_inspect(modulePath: "<repo>")
```

`kind: "library"` means `Make/files` carries `LIB = …`: there is no main loop, no
`createFields.H` and no `simpleControl`, so those questions are not asked. What to
read in the answer:

- `sources` — every translation unit, not "the first `.C`" (a library has several);
- `noRepository` — a file including `NoRepository` is the template instantiation
  unit: models are registered there, so a new model usually needs a line here and
  in the derived-class header, not only a new `.C`;
- `risks` — for a library the only real one is a target outside
  `$(FOAM_USER_LIBBIN)`.

## Step 3 — build into the workspace

```
openfoam_solver_build(modulePath: "<repo>", libbin: "<case>/lib", jobs: 4)
```

- The order of wmake arguments is fixed: `wmake -jN libso`. `wmake libso -jN`
  fails with "could not change to directory '-jN'" — the target must come last.
- `libbin` must be inside the workspace, because that is where the file sandbox
  lets a build write; the tool refuses a read-only install target with a hint
  naming `libbin`, `libPaths` and `env.LD_LIBRARY_PATH`.
- After a successful build the tool **checks the file itself**: it exists, is not
  empty, `nm -D --defined-only` finds symbols, and `ldd` finds no `not found`
  dependency. A `.so` has no `-help`, so this is the only evidence that it can be
  loaded. A pass is not a proof the model is correct — it is a proof the loader
  will not fail before your code runs.

## Step 3b — when the library is a port, diff it by function

If the code was copied from a native class (or from another version of OpenFOAM),
a whole-file diff drowns the answer in comment and include noise. Compare the two
files by function instead:

```
openfoam_source_diff(a: "myLib/myClass.C", aRoot: "workspace",
                     b: "src/…/myClass.C", bRoot: "install")
```

The answer lists identical functions, differing ones with the changed-line count
and the first difference, signature-only changes, and functions present on one
side only. Comments, blank lines and `lnInclude` includes are ignored, and a
renamed class (`hexRef3D` vs `hexRef8`) still pairs its methods by name and
arity. `b` may be omitted when the install tree has exactly one file with the
same basename.

## Step 3c — check which copy will load before you debug anything

`libs ("libX.so")` is resolved by `LD_LIBRARY_PATH`, and `~/OpenFOAM/<user>-<ver>/platforms/<plat>/lib` usually comes before the directory you just built into. The edit → rebuild → "nothing changed" loop is almost always a second copy, not a stale build:

- `openfoam_check` reports `case-library-shadowed` with every copy, its size, its mtime and which one wins;
- a run that must use the fresh build passes `libPaths: ["<build dir>"]` — that entry goes first;
- `openfoam_solver_build` with `libbin` writes where the loader looks, which is the cheaper fix when the library is a case dependency rather than a work in progress.

Rebuilding the copy that loses the race never fixes it. Record the file you load (path + size) with the run, so the next session does not have to guess.

## Step 4 — use it from a case

1. `libs ("libmyTransport.so")` in `system/controlDict` (this is a `critical`
   dictionary change: `openfoam_dict_set` asks for approval, and that is correct —
   `libs` loads code).
2. The library's own dictionary (`constant/<region>/thermophysicalTransport` or
   `momentumTransport`) selects the model by the name it registers.
3. Give the run the library directory: `openfoam_run_solver_async(…, libPaths:
   ["<case>/lib"])`, or `env: { LD_LIBRARY_PATH: … }`.
4. Run `openfoam_check` — a `case-library-missing` finding means the loader will
   not find the `.so`; then a short run, then `openfoam_solver_status`.

## Validation, not hope

- **L0**: the library builds and the case starts (`libs` resolves).
- **L1**: a value has the right dimension and order of magnitude at a probe point;
  compare with an analytic limit or an external tool (Cantera for transport and
  chemistry) on the *same* state, not on a different case.
- **L2**: a conserved quantity stays conserved (flux balance, `openfoam_flow_check`),
  and the result does not change when the mesh is refined.

Record which level you reached: "the build passed" is L0 and nothing more.

## Pitfalls

- Rebuilding into the default `$FOAM_USER_LIBBIN` **replaces a library the user may
  already use** — always pass `libbin` for experiments.
- Editing a header does not rebuild the units that include it unless the dependency
  file is regenerated: run with `clean: true` when a change "has no effect".
- A missing symbol shows up as `undefined symbol: …` at *load* time, not at build
  time; that means the `.C` was not in `Make/files`.
- `NoRepository` appears in exactly one unit per library; a second copy produces
  duplicate symbols.
- The experience card is worth more than the log: after a verified result, save the
  insertion points and the trap you hit (`openfoam_experience_save`).
