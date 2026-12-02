---
name: openfoam-radiation
description: "Use when a case must include thermal radiation — choosing fvDOM vs P1 vs viewFactor by optical thickness, writing radiationProperties and the intensity field, the boundary conditions each flavour has, and checking that radiation is really solved. Not a multi-region set-up (openfoam-cht), a scheme choice (openfoam-schemes), a case build (openfoam-case-builder), whether a run settled (openfoam-transient-settling) or an AMR run (openfoam-amr)."
---

# Radiation: make it exist, then make it right

Radiation fails quietly in two ways and loudly in two others, and every one of them
is cheaper to catch before the run than after it.

## Step 1 — does the case already have it?

```text
openfoam_inspect_case(casePath: "case", facts: true)
openfoam_read_dict(casePath: "case", file: "constant/radiationProperties")
openfoam_read_dict(casePath: "case", file: "constant/fvModels")
```

`openfoam_check` reports the four failures below by name. If
`constant/radiationProperties` exists and `constant/fvModels` has no `radiation`
entry, radiation is **not solved** — the dictionary is only a coefficient table.

## Step 2 — which model?

Pick by optical thickness $\tau = \kappa L$ of the layer you care about:

| situation | model | why |
|---|---|---|
| $\tau \ll 1$ (optically thin, small flame) | `fvDOM` with a few angles | the angular distribution matters, the medium barely absorbs |
| $\tau \gtrsim 1$ (thick, soot, furnace) | `P1` | diffusion-like, cheap, accurate when the medium is thick |
| a few surfaces seeing each other, no participating medium | `viewFactor` | surface-to-surface only |
| no radiation | `noRadiation` | keeps the fields, costs nothing |

In this install the org-14 model set is `fvDOM`, `P1`, `viewFactor`,
`opaqueSolid`, `noRadiation`; the com build adds `solarLoad`.

## Step 3 — the dictionary

`constant/[<region>/]radiationProperties` (org `multicomponentFluid/smallPoolFire2D`):

```text
radiationModel  fvDOM;

fvDOM
{
    nPhi        4;      // azimuthal angles in PI/2
    nTheta      0;      // polar angles in PI (0 for a 2D case)
    tolerance   1e-2;
    maxIter     4;
}

solverFreq 10;          // flow iterations per radiation iteration

absorptionEmissionModel constant;

constant
{
    absorptivity    0.01;
    emissivity      0.01;
    E               0;
}
```

`nPhi` and `nTheta` are read with `lookup<label>` (`src/radiationModels/radiationModels/fvDOM/fvDOM.C:290-291`):
a missing key is a fatal error while the model is constructed, not a default.

Absorption/emission models present in the base tree: `constantAbsorptionEmission`,
`greyMean`, `interpolationLookUpTable`, `noAbsorptionEmission`, `wideBand`,
`binary`. `greyMeanReaction` is **not** in that list — it lives under
`src/reactionModels/...` and therefore only exists in a reacting solver.

For `P1` the same dictionary carries `radiationModel P1;`, an
`absorptionEmissionModel`, and nothing else is mandatory.

## Step 4 — the fvModel is what switches radiation on

```text
// constant/[<region>/]fvModels
radiation
{
    type    radiation;
    libs    ("libradiationModels.so");
}
```

The model object is constructed here (`src/radiationModels/fvModels/radiation/radiation.C:64`
looks up the thermo and calls `radiationModel::New`). Without this entry:

- openfoam.org reads nothing and solves nothing — the incident field keeps its
  initial value and no log line mentions radiation;
- **com** prints `Radiation model not active: radiationProperties not found` when
  the dictionary is missing, and continues.

The `libs` entry belongs inside the fvModel; adding `libradiationModels.so` to
`controlDict` alone does not instantiate anything.

## Step 5 — the field and its boundaries

| model | solved field | boundaries |
|---|---|---|
| `fvDOM` | `0/[<region>/]IDefault` (directional intensity) | `greyDiffusiveRadiation`, `greyDiffusiveViewFactor`, `wideBandDiffusiveRadiation`, `zeroGradient` at an outlet |
| `P1` | `0/[<region>/]G` (incident radiation) | `MarshakRadiation`, `MarshakRadiationFixedTemperature`, `greyDiffusiveRadiation` |

Two boundaries do not travel between flavours:

- `specularRadiation` is registered in the **com** tree
  (`src/thermophysicalModels/radiation/derivedFvPatchFields`) and does not exist in
  org-14 — an org case stops with an unknown patch field type. The org set is
  `greyDiffusiveRadiation`, `greyDiffusiveViewFactor`, `MarshakRadiation`,
  `MarshakRadiationFixedTemperature`, `wideBandDiffusiveRadiation`.
- `MarshakRadiation*` prescribes `G` of the P1 model; with `fvDOM` the solved
  field is `IDefault`, so that boundary describes the wrong quantity.

Emissivity comes from an `emissivityModel` in the boundary, usually
`constantEmissivity` or `lookup`; a black wall is `emissivity 1`. A 2D case needs
`empty` on the front and back patches of the intensity field, exactly like `p`.

## Step 6 — verify that it is on

1. `openfoam_check` — the four rules must be silent before the run.
2. Run a few iterations and read the field:
   `openfoam_field_stats(casePath: "case", field: "IDefault", region: "fluid")`.
   Initial value `uniform 0`, so a **max of 0 after 10 iterations means radiation
   is off**, not converged. The same check works for `G` under P1.
3. `qr` is written by the model, but its value depends on the
   absorption/emission coupling the case sets up (`qem`, `qin`); a zero `qr` is a
   question, not a verdict — compare the intensity field first.
4. Only then compare temperatures: radiation shows up as a wall heat flux and a
   radiative loss, typically a few percent of the convective flux in a small
   flame and tens of percent in a furnace.

## Traps

- Copying a com `radiationProperties` into org: `solarLoad`, `specularRadiation`
  and the `radiation on/off` switch belong to com. org-14 has no switch — the
  fvModel is the switch.
- `nTheta 0` is the 2D setting; on a 3D case it collapses the angular space and
  under-predicts the flux without any warning.
- `solverFreq 1` is expensive; `solverFreq` larger than the flow iteration count
  means radiation is updated rarely and the temperature lags.
- A CHT interface patch is `<region>_to_<other>`: the intensity field needs a
  boundary there too (usually `greyDiffusiveRadiation` with the same emissivity on
  both sides), and a missing entry is caught by `openfoam_check` as
  `region-field-missing-patch`.
- Emissivity above 1 or a missing `E` in the `constant` block is a fatal read at
  construction, not a clamp.

## Where this skill ends

Region building, per-region dictionaries and interface patches are
`openfoam-cht`. Choosing `div`/`laplacian` schemes for the energy equation is
`openfoam-schemes`. Building the case from a tutorial is `openfoam-case-builder`.
