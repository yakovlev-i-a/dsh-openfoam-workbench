---
name: openfoam-transient-settling
description: Decide whether a transient OpenFOAM run has really settled — read the trend over written times (profile shift, rms, a monitor series), not one residual or one picture. Use when a run looks stable, before quoting a steady result, or when two meshes disagree. Pulling the numbers out of the log and the fields is openfoam-stats.
---

# Has the transient settled?

A transient run that reaches `End` proves nothing. "It looks stable on the last
frame" is a single sample of three things that move: the flame front, the
amplitude of an oscillation, and the residual floor. Each needs a different
reading, and each is cheap once the case writes its times.

## Step 1 — check that the case moves fluid at all

Before any convergence talk:

```text
openfoam_flow_check(casePath)      # per-patch flux, zero-flux inlet, imbalance
openfoam_check(casePath)           # static: empty axis, inlet in its own patch, chemistry limits
```

A 2D case whose inlet velocity points along the `empty` axis solves beautifully:
flux 0, continuity `1e-9`, every residual at machine zero. `openfoam_flow_check`
is the only tool that sees it (`inlet-without-flux`).

## Step 2 — the trend, not the last number

Two written times a few steps apart answer "did it move":

```text
openfoam_profile(casePath, field: "T", time: "1.0", time2: "1.2")
  -> compare.rms, compare.peak.from, compare.peak.to, compare.peak.shift

openfoam_field_stats(casePath, field: "T", time: "1.0", time2: "1.2")
  -> compare.change: min/max at both times

openfoam_fo_series(casePath, function: "inletFlux")   # a monitor the case already writes
```

Read them as:

| reading | settled | still moving |
| --- | --- | --- |
| `compare.rms` between two late times | small against the field range (a few %) | the same size as the field |
| `compare.peak.shift` | ~0, or a fraction of a cell | a cell or more per interval |
| `field_stats` max/min | flat | drifting in one direction |
| a monitor series | flat band | a growing or decaying oscillation |

If the case writes `postProcessing/`, prefer the series: it is one number per
step, so trend and period are visible. `openfoam_fo_series` merges restarts.

## Step 3 — say which quantity settled

A flame can sit still while its amplitude still breathes. Ask three questions
separately and write the answers down: position (peak, front), amplitude (max
`T`, min `U`), and shape (`rms` between two late profiles). A case that passes
one and fails another is not settled — it is at a still point of an oscillation.

## Step 4 — mesh, before you trust any of it

A coarse mesh damps oscillations, so it settles earlier and looks better. Run the
same case on the baseline and on a mesh refined 10 % near the wall and 5 %
elsewhere (`openfoam-mesh-independence`), then compare the *settled* values, not
the transient history:

```text
openfoam_profile(casePath: meshA, field: "T", time: "tEnd")
openfoam_profile(casePath: meshB, field: "T", time: "tEnd")
```

If the refined case is still moving where the coarse one was flat, the coarse
"steady" result is a numerical artefact — the amplitude error was masked, not
absent.

## Pitfalls

- **A long clock is not a long flame.** With LTS in the gas, `deltaT` is the
  clock and `PIMPLE/maxDeltaT` caps the gas step; `deltaT 0.1` and `maxDeltaT
  1e-5` advance the flame 10⁴ times slower than the log's `Time` suggests. Run
  `openfoam_lts_report(log_path)` before believing any "it ran 1000 s"
  (`openfoam-lts-ch` has the full recipe).
- **Restarting changes the history.** After a restart the profile merge keeps the
  later start time for a repeated time — which is what you want for a
  continuation, but it means two branches are never in the same series.
- **Changing the inlet speed while restarting** does not recompute `phi`: the
  first step then carries an inconsistent flux and the front jumps. Re-run from
  a written time with a decomposed case (`openfoam_clean(what: ["processorDirs"])`
  then `decomposePar -allRegions -force`) or from scratch.
- **One picture is not a trend.** A frame with a plausible temperature field is
  exactly what a half-converged run shows.
- **A residual plateau is not settlement.** In a transient run the residual floor
  is the initial residual of the last step, not a criterion (`openfoam_solve_verify`
  says so in its reason line).

## Report the verdict, not the run

Give the user three lines: the quantity, the two times compared, and the
number — "front position 0.0213 → 0.0214 m between t = 1.0 and 1.2 (0.5 % of the
domain), rms 3 K of a 900 K range, flat monitor over 400 steps: settled". If the
numbers do not support "settled", say which one does not and what would: more
physical time, a refined mesh, or a limiter that is not the cause of the
stability.
