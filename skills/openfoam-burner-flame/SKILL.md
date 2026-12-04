---
name: openfoam-burner-flame
description: Use for a 1D burner-stabilized premixed flame in OpenFOAM.org 14 — foamRun with multicomponentFluid, the laminar reaction model and its ODE tolerances for a real mechanism, a burner as a cellZone with a semiImplicitSource in volumeMode specific, an outlet that injects products, and a line profile through the front. Theory: openfoam-combustion; numerics: openfoam-schemes; a number: openfoam-stats; settling: openfoam-transient-settling; glow: openfoam-radiation.
---

# openfoam-burner-flame

Gas enters cold, the burner holds a hot zone, and the flame sits where the inlet
velocity matches the burning velocity. It is the cheapest flame there is, and the one
where three silent mistakes — a dead chemistry model, a source in the wrong units, an
outlet that feeds reactants — each still produce a plausible field.

Procedure: a 1D mesh, fresh mixture at the inlet, the burner held by a source in `h`,
then read the temperature profile. Everything below is org-14 specific.

## Step 1 — the case that actually reacts

```text
system/controlDict      application foamRun;  solver multicomponentFluid;
constant/reactionProperties   reactionModel laminar;
constant/chemistryProperties  initialChemicalTimeStep 1e-07; ode {…}  #include "reactions"
constant/physicalProperties   thermoType { type hePsiThermo; mixture coefficientWilkeMulticomponentMixture;
                              transport sutherland; thermo janaf; energy sensibleEnthalpy;
                              equationOfState perfectGas; specie specie; }
                              defaultSpecie N2;   #include "thermo.compressibleGas"
constant/reactions            the mechanism (DRM-19: 54 species, hundreds of reactions)
```

Two findings that stop nothing and kill the case: `chem-reaction-model-missing`
(species and `chemistryProperties` without `reactionProperties` — org-14 prints
"Reaction model not active" and integrates the species **with no source term**, so the
run reaches `End` at the inlet temperature) and `chem-unbounded-yi` /
`chem-limiter-near-central` (`Gauss linear` and `limitedLinear 0.1`).

`#include "reactions"` in `chemistryProperties` is how the mechanism reaches the
integrator; a case that carries `reactions` and does not include it compiles nothing.

## Step 2 — ODE tolerances scale with the mechanism

| mechanism | `absTol` | `relTol` | note |
|---|---|---|---|
| 2–5 species (tutorial-sized) | `1e-8` | `1e-1` | what the OpenFOAM reacting tutorials use |
| DRM-19 (54 species) | `1e-12` | `1e-4` | `1e-2` let seulex return $10^{12}$ and the flame collapsed in a measured session |

`solver seulex` with a large step and a loose tolerance does not fail loudly: the
temperature plateau moves, the species go negative and the flow "detaches" — which
looks like a physical blow-off. If the answer is a burning velocity or a species
profile, tighten and show that the profile stopped moving.

`openfoam_check` warns by mechanism size (`chem-rtol-loose` fires above `1e-3` when the
case has 20 or more species).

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

- **`volumeMode absolute` divides by the zone volume** (`semiImplicitSource.C:138-146`),
  so a volumetric number written there is amplified by $1/V$ — for a
  $5\times10^{-14}\,\mathrm{m^3}$ cell about $2\times10^{13}$: the zone jumps to
  equilibrium and the excess leaves as an acoustic wave (measured 40 kPa, 96 m/s,
  `dt` → $4\times10^{-9}$). `source-volume-mode-absolute` flags it.
- **`h` is on the janaf scale, reference 298.15 K**: $T_{set}\approx S_u/|S_p|$, and $h$
  must come from the thermo, not from integrating $c_p$ from 0 K — a 496 K methane/air
  mixture sits near $2.15\times10^{5}\,\mathrm{J/kg}$, not the double. A 10 % error moves
  the plateau by tens of kelvin and reads as a chemistry bug.
- The zone must exist before `fvModels` is read: `topoSet` writes a `cellSet`,
  `setsToZones -noFlipMap` makes it a `cellZone` (v14 `topoSetDict` needs the set type, a
  `source` and `action new`).

## Step 4 — the outlet must inject products

`U` and the species take `inletOutlet` at the outlet, and their `inletValue` must be the
**burnt** mixture: temperature near the adiabatic flame temperature and products
(`CO2`, `H2O`) rather than fresh fuel. An `inletOutlet` whose `inletValue` is the cold
inlet composition seeds a second flame at the outlet a few milliseconds after a clean
start (measured: 1515 → 1973 K) — the check `outlet-inletvalue-fresh` names it.

`p` needs a reference for an incompressible formulation only; `multicomponentFluid` is
compressible, so it takes `p` from the equation of state and `closed-domain-no-pref` does
not fire.

## Step 5 — read the front

Two ways, in increasing cost:

- `openfoam_profile(field: "T", axis: "x")` — bins the written fields along $x$ without
  sampling; one bin per cell by default, so a 5 µm mesh keeps its resolution. With
  `time2` it answers "did the front move" (`rms`, peak shift).
- a `sets` function object (`lineUniform` in v14; `uniform` is the pre-v14 name and now
  stops the utility with "Unknown sample set type"):

```text
sets
{
    type        sets;
    libs        ("libsampling.so");
    interpolationScheme cellPoint;
    fields      (T CH4 O2 CO2 H2O);
    sets
    {
        axis
        {
            type    lineUniform;
            start   (0 0 0);
            end     (0.05 0 0);      // through the front, along the burner axis
            nPoints 500;
        }
    }
}
```

Sampling writes `postProcessing/sets/<time>/axis_T.xy`; read it with `openfoam_fo_series`.

## Step 6 — the smoke run, then the sweep

Before a 5000-step run spend a minute: 20–30 steps at fixed `dt`, one write, then four
numbers — heat release non-zero, `T` max plausible, species sum one, `U` max below the
acoustic excursion. All three silent failures above are visible in that window.

Sweep the inlet velocity as one case per velocity; the answer is the *difference* of the
profiles (`openfoam_profile` with `time2`), never absolute temperatures across cases.

## Step 7 — Soret (thermal diffusion): check before promising it

There is **no** `thermalDiffusion yes|no` switch in OpenFOAM.org 14. Soret is enabled by
giving per-specie `DT` coefficient functions inside the laminar thermophysical
transport model:

```text
constant/thermophysicalTransport
laminar
{
    model   Fickian;                  // or MaxwellStefan
    mixtureDiffusionCoefficients { … }
    DT                                // presence of this block enables the term
    {
        CH4  <function>;
        O2   <function>;
        …
    }
}
```

`Fickian.C` (and `MaxwellStefan.C`) read `DT` with `coeffDict.found("DT")`; without the
block there is no thermal diffusion, and nothing prints a warning. A recipe that says
`thermalDiffusion yes;` belongs to another code — verify with `openfoam_source_search`
in the build in use before writing it into a case.

## Pitfalls

- 5 µm cells with explicit chemistry: `dt ≤ 2.5e-7` s; a larger step does not always
  crash, it biases the flame speed.
- `semiImplicitSource` on `h` with `implicit` negative is a **sink**; the wrong sign
  flips the plateau and looks like a lean blow-off.
- The burner zone must not touch the outlet: a source within a few cells of a
  `zeroGradient` boundary reads as a second front.
- A `0/` built by hand usually has species that do not sum to one
  ("Min sum of specie mass fractions 0 < 0.999"): build it with
  `openfoam_fields_from_template` from a working case.
- Radiation is usually irrelevant at this scale; if it is enabled, it is a separate
  decision (`openfoam-radiation`).

## Where this skill ends

- why the model is dead, which integrator, what a limiter does → `openfoam-combustion`.
- scheme and limiter choice → `openfoam-schemes`; a number out of a log or a field →
  `openfoam-stats`; whether a transient run settled → `openfoam-transient-settling`.
- a 3D combustor, ignition or a turbulent flame → `openfoam-combustion`, not this skill.
