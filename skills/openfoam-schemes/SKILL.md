---
name: openfoam-schemes
description: Choose and change the fvSchemes entries of an OpenFOAM case — which sub-dictionary owns each term, the advection-scheme menu and what a limiter coefficient really does, the multivariate group for species plus enthalpy, and how to verify a scheme change instead of hoping. Use when switching a scheme, chasing oscillations or negative scalars, tuning a limiter coefficient, or judging a case's numerics before trusting its result.
---

# openfoam-schemes

## When to use
- a run oscillates, a scalar goes negative, or `bounding` messages fill the log;
- the user asks which scheme to use, or wants `linear` / `limitedLinear` /
  `LUST` / `linearUpwind` / `upwind` changed;
- a result must be defended numerically (front speed, flame shape, drag) and the
  question "is this the scheme or the mesh?" is open;
- the case is steady and someone copied a transient `div(phi,U)` line into it.

## Read the case first
1. `openfoam_read_dict(casePath, "fvSchemes")` — and with `region` for a
   multi-region case. Never guess what is there.
2. `openfoam_mesh_verify` — the non-orthogonality decides `snGradSchemes` and
   `laplacianSchemes`, not taste.
3. `openfoam_check` — it already reports loose `relTol`, missing `ddtSchemes`
   entries, unbounded species convection and a near-central limiter coefficient.

## Who owns which term
| sub-dictionary | term | notes |
|---|---|---|
| `ddtSchemes` | `default` | `steadyState`, `Euler`, `backward`, `CrankNicolson 0.9`, `localEuler` |
| `gradSchemes` | `grad(U)`, `grad(p)` | `Gauss linear`; `cellLimited Gauss linear 1` on bad meshes |
| `divSchemes` | `div(phi,U)`, `div(phi,Yi_h)` | advective **and** non-advective terms share one dictionary — `default none` is the safe form |
| `laplacianSchemes` | `default` | only `Gauss <interpolation> <snGrad>` |
| `interpolationSchemes` | `default linear` | almost never changed |
| `snGradSchemes` | `default` | `corrected` / `limited corrected 0.33` / `orthogonal` / `uncorrected` |
| `wallDist` | `method meshWave` | needs `meshWave` for wall functions |

A missing term with `default none` fails at the first solve, not at
`checkMesh` — that is why `openfoam_check` looks at `fvSchemes` before a run.

## The advection menu
- `linear` — second order, **unbounded**: negative mass fractions, wiggles.
- `linearUpwind grad(U)` — second order, upwind biased, much less unbounded;
  requires a gradient entry.
- `LUST grad(U)` — 75 % `linear` + 25 % `linearUpwind`; still needs the gradient.
- `limitedLinear k` — blends central (`ψ = 1`) with upwind (`ψ = 0`).
- `limitedLinearV k` — the same with one limiter for the whole vector.
- `limitedLinear01 k` — for a field bounded in `[0, 1]` (flame regress variable).
- `vanLeer`, `Minmod`, `SuperBee`, `MUSCL`, `Gamma` — NVD/TVD limiters.
- `upwind` — first order, bounded, diffusive; often fine for `k`, `epsilon`.

`bounded Gauss ...` is for **steady** runs: it adds the
`(∇·U)·φ` term so the material derivative stays bounded before convergence.
In a transient run it is a mistake.

## What the coefficient really does
`limitedLinear k` returns, per face,

$$\psi=\max\!\left(\min\!\left(\frac{2r}{k},1\right),0\right),\qquad
\phi_f=\psi\,\phi_f^{\mathrm{central}}+(1-\psi)\,\phi_f^{\mathrm{upwind}}$$

with `twoByk_ = 2/max(k, small)` (`limitedLinear.H:76,95`). So:

- `k = 1` is the **strongest** limiting — k-ω-era stability, most diffusion;
- `k → 0` tends to central differencing;
- `k = 0` is a special case, not "pure linear": `2/small` is enormous, so
  ψ = 1 wherever the gradient ratio `r` is positive **and** ψ = 0 wherever it is
  negative. It behaves as a sign switch — central on a monotone front, upwind at
  every local extremum. That is why it can look both accurate and bounded, and
  why it still clips a flame peak.

Novice error to check for: `limitedLinear 1` used "because 1 sounds accurate".
It is the most diffusive setting of the family.

## The multivariate group
`div(phi,Yi_h)` is not two entries: `multicomponentFluid` builds one
convection scheme from that key and applies it to every species **and** the
enthalpy (`thermophysicalPredictor.C:40,83`). `multivariateScheme` computes the
limiter per field and takes the minimum (`multivariateScheme.C:72-83`), so one
conservative choice covers the whole group.

Only limiter families exist in the multivariate table — `limitedLinear`,
`limitedCubic`, `limitedLimitedLinear`, `limitedLinear01`, `vanLeer`, `MUSCL`,
`Minmod`, `SuperBee`, `Gamma`. **`Gauss linear` cannot be used there**: the
factory answers `Unknown discretisation scheme linear`. A per-field form exists
(`multivariateSelection`) but its leaves must still be limiter families:

```text
div(phi,Yi_h)   Gauss multivariateSelection
{
    CH4     limitedLinear01 1;
    O2      limitedLinear01 1;
    N2      limitedLinear01 1;
    h       limitedLinear 1;
}
```

## snGrad and laplacian
`corrected` keeps second order and needs a non-orthogonal correction; the
correction grows with the angle between the cell-centre vector and the face
normal, and above roughly 70–75° it can destabilise the run. Then use
`limited corrected 0.33` (stable) or `0.5` (more accurate):

```text
snGradSchemes    { default limited corrected 0.33; }
laplacianSchemes { default Gauss linear limited corrected 0.33; }
```

`orthogonal`/`uncorrected` are for meshes under ~5° non-orthogonality only.

## Changing a scheme safely
1. One key at a time, with
   `openfoam_dict_set(..., apply: true)` and the preview it prints first.
2. Keep `endTime`, `writeInterval` and the initial fields identical, so the two
   runs are comparable.
3. Compare a **number**, not a picture: `openfoam_field_stats` at the same time,
   plus one monitor (front position, probe value, `flow_check` flux).
4. `openfoam_check` again — a scheme change can invalidate a neighbour setting.

## Pitfalls
- A scheme comparison is not a mesh-independence study. A 6 % front-speed lag can
  be the limiter, the mesh, or the reconstruction; separate them by refining the
  mesh (`openfoam-mesh-independence`) before blaming the numerics.
- `limitedLinear 0` and friends remove the limiter from the *front*, not from the
  extrema — zeros and peaks are still clipped to upwind. If a profile is
  flattened exactly at its peak, that is the limiter, not the physics.
- `Gauss linear` on species convection is an **error** in `openfoam_check`, not a
  preference: the kinetics will fail on a negative `Y` with a bare `signal 8`.
- A steady case keeps `bounded`; a transient case keeps `Euler`/`backward` and no
  `bounded`. Mixing them is the classic way to get a plausible, wrong answer.
