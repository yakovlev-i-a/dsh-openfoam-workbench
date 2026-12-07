---
name: openfoam-amr
description: Use when a case must refine its own mesh while it runs — a refiner in constant/dynamicMeshDict (one field threshold, or refinementRegions over cellZones), the keys each flavour reads with lookup()/get(), the correctFluxes table and the pcorr entry that keep it alive, and how to prove refinement happened. A static mesh is openfoam-meshing, a refinement study is openfoam-mesh-independence, a multi-region case is openfoam-cht, launching it is openfoam-case-builder.
---

# Adaptive mesh refinement

An AMR case is the one where "it runs" means almost nothing: the refiner is
allowed to do nothing at all, an unknown flux name kills the run hours later, and
a missing key kills it at startup. Check the machinery before the first step.

## What the two flavours look like

OpenFOAM.org 14 — a topology changer, in `constant/dynamicMeshDict`:

```
topoChanger
{
    type            refiner;
    libs            ("libfvMeshTopoChangers.so");
    refineInterval  1;          // every N time steps, not seconds
    field           alpha.water;
    lowerRefineLevel 0.001;
    upperRefineLevel 0.999;
    nBufferLayers   1;
    maxRefinement   2;
    maxCells        200000;
    dumpLevel       true;       // write the level field
    correctFluxes   ( (phi none) (nHatf none) (ghf none) );
}
```

OpenFOAM.com v2606 — a dynamic mesh, same file:

```
dynamicFvMesh    dynamicRefineFvMesh;

dynamicRefineFvMeshCoeffs
{
    refineInterval  3;
    field           gamma;
    lowerRefineLevel 0.01;
    upperRefineLevel 0.99;
    nBufferLayers   1;
    maxRefinement   2;
    maxCells        1000000;
    correctFluxes   ( (phi U) (nHatf none) );   // second entry is a VELOCITY FIELD here
}
```

The second entry of a `correctFluxes` pair means something different in the two
flavours. In org it is the mapping **method** and only `none` (plus `NaN` while
refining) exists — anything else is a fatal "Unknown refinement method" at the
first mesh change. In com it names the **velocity field** the flux is
reinterpolated from. Copying a dictionary between flavours silently inverts this.

## Step 1 — start from the working dictionary

Do not write a refiner from memory. Clone the stock case and edit its numbers:

- org 14: `incompressibleVoF/damBreak3D` — single-field refiner on `alpha.water`,
  plus the `"pcorr.*"` solver block that makes it work.
- com: any tutorial with `dynamicRefineFvMesh` (the template ships as
  `src/dynamicFvMesh/dynamicRefineFvMesh/dynamicMeshDict`).

`openfoam_clone_tutorial` the case, then `openfoam_read_dict` its
`constant/dynamicMeshDict` before changing a single line.

## Step 2 — decide what selects the cells

Two modes, and they do not mix:

- **one field, whole domain** — `field` plus `lowerRefineLevel`/`upperRefineLevel`.
  Correct when the interface (or the gradient) moves through the domain: a
  free surface `alpha.water` at `0.001 … 0.999`, a flame front on `T` or on a
  reaction rate.
- **named regions** — `refinementRegions { region1 { cellZone refinementRegion1;
  field ...; lowerRefineLevel ...; upperRefineLevel ...; maxRefinement 1;
  unrefineLevel 10; } }`. The `cellZone` must **already exist in the mesh**; it is
  not created by the refiner. Create it with `topoSet` (a `cellSet` from
  `boxToCell`) and run `topoSet` before the solver — then the mesh carries it as a
  zone on every restart.

Choosing the wrong selector is the quiet failure: with a field whose values sit
entirely above `upperRefineLevel`, nothing is ever marked.

## Step 3 — the keys that are not optional

`openfoam_check` reports them as `amr-required-key-missing`:

- org reads `refineInterval`, `maxCells`, `nBufferLayers` with `lookup()` and
  `dumpLevel` with `Switch(lookup(...))` — all four are fatal when absent
  (`FOAM FATAL IO ERROR: keyword <key> is undefined in dictionary ...`), and
  `refineInterval < 0` or `maxCells <= 0` are "Illegal ..." fatals.
- com reads `correctFluxes`, `refineInterval`, `maxCells`, `maxRefinement`,
  `field`, `lowerRefineLevel`, `upperRefineLevel`, `nBufferLayers` with `get<>()`,
  so the same rule holds; `unrefineLevel` defaults to a huge number and
  `dumpLevel` is optional.

## Step 4 — the flux, and the pcorr that saves it

Refinement replaces faces: the flux carried by the old faces has no meaning on
the new ones. Two independent requirements:

1. **`correctFluxes` covers every `surfaceScalarField` the solver uses.** A field
   missing from the table only produces a warning ("Cannot find
   surfaceScalarField X in user-provided flux mapping table") and then a flux
   that does not satisfy continuity.
2. **A `pcorr` solver entry exists** — `"pcorr.*" { $p_rghFinal; tolerance 1e-4; }`
   in `system/fvSolution` (the stock refining tutorial keeps it). Without it the
   next step starts from an inconsistent flux; `openfoam_check` reports
   `amr-without-pcorr`.

## Step 5 — prove the refinement happened

Three independent proofs, cheapest first:

- `openfoam_check` on the case — the four rules above, before any run.
- the log after a few refinement intervals: the cell count in `checkMesh` output
  and the `Mesh size`/`nCells` line of the solver must grow, then stay bounded by
  `maxCells`.
- `openfoam_field_stats(field: "level")` when `dumpLevel true` — a level field
  that is uniformly 0 means the refiner never marked a cell, which is exactly what
  a wrong `cellZone` or an inverted threshold looks like.

## Step 6 — cost, restart and writing

- `refineInterval` counts **time steps**, so `4` on a case with `deltaT` doubling
  during a run is not "every four seconds".
- `maxCells` is the ceiling that keeps the run alive; a refinement region with
  `maxRefinement 2` is 4× the cells per direction, 64× per cell volume.
- Restarting from a written time with `dumpLevel true` restarts from the written
  level field; without it the case re-derives levels from scratch and can refine
  the same place twice.
- `writeInterval` now writes a mesh that can be several times larger — check the
  disk before a long run.

- A parallel AMR run's mesh lives in `processor*/<time>/polyMesh`, not in
  `processor*/constant/polyMesh`: copying `processorN/<t>/*` into `processorN/0/*`
  leaves no `polyMesh` and the restart stops with `Cannot find file "points"`.
  Reconstruct instead — `openfoam_reconstruct(time: "0.05", toConstant: true)`
  (`reconstructPar -time 0.05`; org 14 has no `reconstructParMesh` binary) — and
  keep `cellLevel`/`pointLevel`, which are written in `<t>/` beside the fields.

## Pitfalls

- A refiner with a `correctFluxes` pair whose method is not `none`/`NaN` (org)
  passes `checkMesh`, passes the first steps, and dies at the first refinement.
- `refinementRegions` naming a cellZone that no `topoSet` action creates refines
  nothing, silently; the run is healthy and the region stays coarse.
- Copying an org dictionary into a com case (or back) inverts the meaning of the
  `correctFluxes` second entry.
- `lowerRefineLevel`/`upperRefineLevel` must bracket a value that actually occurs:
  a `T`-based refiner on a case whose `T` is uniformly 300 refines nothing.
- Refinement changes the mesh under a running solver — a `checkMesh` verdict taken
  at `0/` says nothing about the mesh at `endTime`.
