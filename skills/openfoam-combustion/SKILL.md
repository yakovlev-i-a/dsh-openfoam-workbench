---
name: openfoam-combustion
description: Use when a reacting case does not burn, burns too fast, or species go negative — the reaction model per flavour (org reactionProperties, com combustionProperties), the ODE integrator and its tolerances, the alphaY/alphaTemp limiters, the initial and boundary composition, and three checks that prove heat release is real. Numerics: openfoam-schemes; findings: openfoam-stats; a refiner: openfoam-amr; soot: openfoam-radiation.
---

# openfoam-combustion

A case burns only when four independent things agree: the reaction model exists and is
switched on, the ODE integrator can integrate the mechanism, the limiters keep the
species bounded, and the composition can burn at all. Each fails silently in a
different way, so diagnose in this order instead of turning knobs.

## Step 1 — is the case reacting at all?

The flavours read different files, and each reads exactly one:

| flavour | file | the switch |
|---|---|---|
| OpenFOAM.org (14) | `constant/[<region>/]reactionProperties` | `reactionModel <name>;` — the file *is* the model |
| OpenFOAM.com (v26xx) | `constant/combustionProperties` | `active true;` (default true) + the model name |

`openfoam_check` reports `chem-reaction-model-missing` when species fields and
`chemistryProperties` exist but this file does not: org-14 then prints "Reaction model
not active" and integrates the species equations **with no source term**. The run
reaches `End`, the residuals look healthy, the temperature sits at the inlet value.

Present but not solved is the other half: in newer org releases the model is created by
an `fvModel`, so a `constant/[<region>/]fvModels` without

```text
reaction
{
    type    reaction;
}
```

leaves the dictionary ignored. Read `constant/fvModels` before believing a model is
active.

## Step 2 — choose the model

Both flavours offer the same families (`src/reactionModels/` in org,
`src/combustionModels/` in com):

| model | assumption | when it is right |
|---|---|---|
| `laminar` | every cell is a reactor; the mechanism alone sets the rate | a resolved flame, a 1D flame, a first run anywhere |
| `EDC` | fine structures mix and burn; needs $k$, $\epsilon$ | turbulent flames with an affordable mechanism |
| `PaSR` | partial stirring, one `Cmix` | turbulent flames; the usual default |
| `FSD` | flame-surface density transport | turbulent premixed with a progress variable |
| `infinitelyFastChemistry`, `diffusion`, `singleStepReaction` | one global reaction, mixing-limited | a smoke run, never a prediction |

`laminar` on a coarse turbulent mesh makes the heat release mesh-dependent — use
`PaSR`/`EDC` with a resolved flame brush, or state that the answer is a mixing-limited
estimate.

## Step 3 — the ODE integrator

```text
initialChemicalTimeStep 1e-07;

ode
{
    solver          seulex;
    absTol          1e-8;
    relTol          1e-1;
}

#include "reactions"
```

- `seulex` is the only solver that is stable for a stiff mechanism over a large step;
  `Euler` is for demonstrations, `rodas*`/`Rosenbrock*` when `seulex` is too expensive.
- `relTol 1e-1` with `absTol 1e-8` is a compromise, not a target: a species starting at
  $10^{-12}$ is allowed a 10 % error. Tighten to `absTol 1e-12` / `relTol 1e-8` when the
  answer is an ignition delay or a species profile, and show that it stopped moving.
- `openfoam_check`: `chem-rtol-loose` above `relTol 1e-1`, `chem-tolerances-loose` above
  `absTol 1e-8`, `chem-initial-step-missing` when the first step is not set.

## Step 4 — limiters, which are off by default

| key | where | off means |
|---|---|---|
| `alphaY` | `system/[<region>/]fvSolution` → `PIMPLE` | composition limiter off; a species undershoots and the kinetics dies |
| `alphaTemp` | same block | temperature limiter off; `alphaTemp 1` is "no limiter" |

```text
PIMPLE
{
    nOuterCorrectors 2;
    alphaY           0.05;
    alphaTemp        0.01;
}
```

Without them the defence is a bounded convection scheme: `div(phi,Yi_h) Gauss linear` is
an **error** (`chem-unbounded-yi`), `limitedLinear 1` is the safe choice, and a
coefficient near zero is not "more accurate" (`chem-limiter-near-central`, see
`openfoam-schemes`). `bounding Y` lines in the solver log are a finding, not noise.

## Step 5 — a composition that can burn

- **Species must sum to one** in every cell at `t = 0`; otherwise "Min sum of specie
  mass fractions 0 < 0.999" and nothing burns. Build `0/` with
  `openfoam_fields_from_template`, set the mixture with `openfoam_set_fields`
  (`setFields` in one call) — not by editing lists by hand.
- **The enthalpy reference is 298.15 K.** `janafThermo` integrates from the standard
  state: sensible enthalpy at 496 K is ≈215 kJ/kg, not the integral from 0 K. A source
  term on `h` must be on that scale.
- **A back-flow boundary must inject products**, not reactants: `inletOutlet` with
  `inletValue` copied from the inlet seeds a second flame at the outlet
  (`outlet-inletvalue-fresh`).
- **A wall is not an inlet:** `zeroGradient` on species is right; a `fixedValue` of fresh
  mixture there burns a film along the wall.

## Step 6 — prove that it burns

1. **Heat release, not temperature.** Watch the reaction-rate field the reacting solver
   writes (a `Qdot`-style field, optionally `fieldAverage`d) with `openfoam_fo_series`.
   High `T` with zero heat release is a hot gas, not a flame.
2. **A species profile through the front.** `openfoam_profile` on `T` and the fuel: a
   front thinner than two cells is under-resolved, and a front sitting on the inlet is
   anchored by the boundary, not by physics.
3. **Two runs, one difference.** Judge a scheme, a tolerance or a limiter by the shift of
   the profile (`openfoam_profile` / `openfoam_field_stats` with `time2`), never by
   comparing absolute numbers across cases.

`openfoam_solve_verify` calls a transient reacting run `PROCEED` when it reaches `End` —
the residual floor is the last step's initial residual, and species are excluded from it
on purpose.

## Pitfalls

- A chemistry crash often prints no `FOAM FATAL`: `mpirun … exited on signal 8` is the
  only trace, and `openfoam_diagnose_error` knows that form. First suspects: `maxDeltaT`
  too large, a limiter that is off.
- `localEuler` is forbidden in a solid region — see `openfoam-lts-ch` for a CHT case.
- A "stable" flame at low inlet velocity can be a flame the mesh holds, not the physics:
  halve the cell size before quoting a burning velocity.
- Radiation moves the temperature of a sooting flame by tens of kelvin and the species by
  little; do not retune the chemistry to compensate (`openfoam-radiation`).

## Where this skill ends

- scheme choice, oscillations, what the limiter coefficient does → `openfoam-schemes`.
- drag, heat flux, residual plateau, QoI tables → `openfoam-stats`; whether a transient
  run settled → `openfoam-transient-settling`.
- regions and the CHT interface → `openfoam-cht`.
- a 1D burner-stabilized flame with an inlet-velocity sweep → the dedicated burner skill,
  not this one.
