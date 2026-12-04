---
name: openfoam-burner-flame
description: Use for a 1D burner-stabilized premixed flame in OpenFOAM.org 14 — foamRun with multicomponentFluid, the laminar reaction model and its ODE tolerances for a real mechanism, a burner as a cellZone with a semiImplicitSource in volumeMode specific, an outlet that injects products, and a line profile through the front. Theory: openfoam-combustion; numerics: openfoam-schemes; a number: openfoam-stats; settling: openfoam-transient-settling; glow: openfoam-radiation.
---

# openfoam-burner-flame

## What this case is

A **burner-stabilized 1D premixed flame**: a flat mesh a few centimetres long, one cell
thick across (`empty` front/back in a 2D slab), fresh fuel/air entering at $x=0$, and a
**heat source inside a cellZone** near the inlet keeping the mixture hot enough to burn.
The flame does not travel: it sits where the local burning velocity equals the incoming
velocity, so its **position is a result, not an input**.

| what you have | is it this skill? |
|---|---|
| flat 1D mesh, one inlet, a burner cellZone, `multicomponentFluid` | yes |
| a freely propagating flame moving through a still mixture (moving mesh or a frame that follows it) | no — same dictionaries, different frame |
| a 3D combustor, swirl, ignition, turbulent flame | no → `openfoam-combustion` |

Two independent controls define the run: the **inlet velocity** $U_{in}$ and the **burner
power** (the `h` source). Fix the power and raise $U_{in}$: the front moves downstream
until it detaches — **blow-off**. Lower it and the front is pushed into the burner —
**flashback**. A run is stable when the profile stops moving (`time2`), and the burning
velocity is then read from $U_{in}$, not assumed. The answer is a profile, not a number:
$T(x)$, the species and the front thickness.

Three silent mistakes still produce a plausible field — dead chemistry, a source in the
wrong units, an outlet feeding reactants. Everything below is org-14 specific.

## Step 1 — the case that actually reacts

```text
system/controlDict            application foamRun;  solver multicomponentFluid;
constant/reactionProperties   reactionModel laminar;
constant/chemistryProperties  initialChemicalTimeStep 1e-07; ode {…}  #include "reactions"
constant/physicalProperties   thermoType { type hePsiThermo; mixture coefficientWilkeMulticomponentMixture;
                              transport sutherland; thermo janaf; energy sensibleEnthalpy;
                              equationOfState perfectGas; specie specie; } defaultSpecie N2;
                              #include "thermo.compressibleGas"
constant/reactions            the mechanism (DRM-19: 54 species, hundreds of reactions)
```

Two findings that stop nothing and kill the case: `chem-reaction-model-missing` (species
and `chemistryProperties` without `reactionProperties` — org-14 prints "Reaction model
not active", integrates the species **with no source term**, and the run reaches `End` at
the inlet temperature) and `chem-unbounded-yi` / `chem-limiter-near-central` (`Gauss
linear`, `limitedLinear 0.1`). `#include "reactions"` in `chemistryProperties` is how the
mechanism reaches the integrator; `reactions` without the include compiles nothing.

## Step 2 — ODE tolerances scale with the mechanism

| mechanism | `absTol` | `relTol` | note |
|---|---|---|---|
| 2–5 species (tutorial-sized) | `1e-8` | `1e-1` | what the OpenFOAM reacting tutorials use |
| DRM-19 (54 species) | `1e-12` | `1e-4` | `1e-2` let seulex return $10^{12}$ and the flame collapsed in a measured session |

A loose tolerance does not fail loudly: the plateau moves, the species go negative and
the flow "detaches" — which looks like a physical blow-off. If the answer is a burning
velocity, tighten and show that the profile stopped moving. `openfoam_check` warns by
mechanism size (`chem-rtol-loose`: above `1e-3` with 20+ species).

## Step 3 — the burner: a cellZone and a source in `h`, in `volumeMode specific`

```text
constant/fvModels

burner
{
    type            semiImplicitSource;
    cellZone        burner;          // from topoSet: cellSet -> cellZone
    volumeMode      specific;        // W/m3 for h. THIS is the one to use.
    sources
    {
        h
        {
            explicit    <Su>;        // per m3, see the units note below
            implicit    <Sp>;
        }
    }
}
```

- **`volumeMode absolute` divides by the zone volume** (`semiImplicitSource.C:138-146`):
  a volumetric number written there is amplified by $1/V$ — for a
  $5\times10^{-14}\,\mathrm{m^3}$ cell about $2\times10^{13}$, the zone jumps to
  equilibrium and the excess leaves as an acoustic wave (measured 40 kPa, 96 m/s,
  `dt` → $4\times10^{-9}$). `source-volume-mode-absolute` flags it.
- **`h` is on the janaf scale, reference 298.15 K**: $T_{set}\approx S_u/|S_p|$ and $h$
  must come from the thermo — a 496 K methane/air mixture sits near
  $2.15\times10^{5}\,\mathrm{J/kg}$, not the double, and 10 % moves the plateau by tens of
  kelvin.
- The zone must exist before `fvModels` is read: `topoSet` writes a `cellSet`,
  `setsToZones -noFlipMap` makes it a `cellZone` (v14 `topoSetDict` needs the set type, a
  `source` and `action new`).

## Step 4 — the outlet must inject products

`U` and the species take `inletOutlet` at the outlet with an `inletValue` that is the
**burnt** mixture — temperature near the adiabatic flame temperature, `CO2` and `H2O`
rather than fresh fuel. A cold `inletValue` seeds a second flame at the outlet a few
milliseconds after a clean start (measured 1515 → 1973 K); `outlet-inletvalue-fresh`
names it. `p` needs a reference only in an incompressible formulation, so
`multicomponentFluid` takes it from the equation of state.

## Step 5 — read the front

`openfoam_profile(field: "T", axis: "x")` bins the written fields along $x$ without
sampling — one bin per cell by default, so a 5 µm mesh keeps its resolution, and `time2`
answers "did the front move" (`rms`, peak shift). For a table of several fields at once,
a `sets` function object (`lineUniform` in v14; `uniform` is the pre-v14 name and now
stops the utility with "Unknown sample set type"):

```text
sets
{
    type sets;  libs ("libsampling.so");  interpolationScheme cellPoint;
    fields (T CH4 O2 CO2 H2O);
    sets { axis { type lineUniform; start (0 0 0); end (0.05 0 0); nPoints 500; } }
}
```

It writes `postProcessing/sets/<time>/axis_T.xy`; read it with `openfoam_fo_series`.

## Step 6 — the smoke run, then the sweep

Before a 5000-step run spend a minute: 20–30 steps at fixed `dt`, one write, then check
four numbers — heat release non-zero, `T` max plausible, species sum one, `U` max below
the acoustic excursion. All three silent failures above show up in that window.

Sweep the inlet velocity one case per velocity; the answer is the *difference* of the
profiles, never absolute temperatures across cases.

## Step 7 — Soret (thermal diffusion): check before promising it

There is **no** `thermalDiffusion yes|no` switch in OpenFOAM.org 14. Soret is enabled by
giving per-specie `DT` coefficient functions inside the laminar thermophysical
transport model:

```text
constant/thermophysicalTransport
laminar
{
    model Fickian;                       // or MaxwellStefan
    mixtureDiffusionCoefficients { … }
    DT { CH4 <function>; O2 <function>; … }   // this block IS the switch
}
```

`Fickian.C` and `MaxwellStefan.C` read it with `coeffDict.found("DT")`; without the block
there is no thermal diffusion and nothing prints a warning. A recipe that says
`thermalDiffusion yes;` belongs to another code — check with `openfoam_source_search` in
the build in use before writing it into a case.

## Pitfalls

- 5 µm cells with explicit chemistry: `dt ≤ 2.5e-7` s; a larger step does not always
  crash, it biases the flame speed.
- `semiImplicitSource` on `h` with `implicit` negative is a **sink**; the wrong sign
  flips the plateau and looks like a lean blow-off.
- The burner zone must not touch the outlet: a source within a few cells of a
  `zeroGradient` boundary reads as a second front.
- A hand-built `0/` usually has species that do not sum to one ("Min sum of specie mass
  fractions 0 < 0.999"): build it with `openfoam_fields_from_template`.
- Radiation is usually irrelevant at this scale; if enabled it is `openfoam-radiation`.

## Where this skill ends

Dead model, integrator, limiter → `openfoam-combustion`. Schemes → `openfoam-schemes`;
a number out of a log or a field → `openfoam-stats`; "has it settled" →
`openfoam-transient-settling`. A 3D combustor, ignition or a turbulent flame →
`openfoam-combustion`, not this skill.
