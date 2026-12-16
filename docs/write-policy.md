# Write policy

Every mutating tool decides by **impact**, judged by the entry rather than the
file — a wrong `0/U` inlet or `fvSchemes` term converges to a plausible but wrong
answer, so neither is "safe":

| tool / change | default | why |
|---|---|---|
| `clean` | dry run | deletion cannot be undone |
| `case_scaffold` | writes only missing files (`force: true` to overwrite) | an existing setup is the user's |
| `dict_set` on `controlDict` output keys (`writeInterval`, `writeFormat`, …) | applies | organisational, visible in the log |
| `dict_set` on `purgeWrite` | low for `0`, **preview** above 0 | it deletes older time directories |
| `dict_set` on `0/*`, `fvSchemes`, `fvSolution`, `constant/*`, `deltaT`, `application`, anything unknown | **preview** (`applied: false`) until `apply: true` | can change physics or numerics |
| `dict_set` on `controlDict` `libs` / `functions` | **approval** through the DSH user-approval seam only when the written text is a code surface — a `#` directive (`#codeStream`, `#calc`, `#eval`, `#include…`) or a library that does not resolve in the installed OpenFOAM; a plain function object (`fieldMinMax` with `libs ("libfieldFunctionObjects.so")`) is **preview** (`high`), like any physics change | can execute code |

`writeMode: impact | apply | preview` (Settings) overrides the default globally.
`dict_set` edits **single-line entries**, at the top level (`deltaT`) or inside a
block (`PIMPLE/maxDeltaT`, up to three levels) — the same guards apply at the
addressed level, and the rest of the file is untouched line for line. A whole
sub-dictionary (`functions`, `boundaryField`) is refused with an explicit error
rather than half-edited: address a scalar inside it.
`expect: "<current value>"` refuses a write on top of a value you did not see, and
every applied change returns a `changeId` plus an `afterHash`;
`openfoam_dict_undo` reverts it. A whole-file restore is refused when the file changed
after that edit; if the addressed entry still holds the value the edit wrote, only that
entry is reverted (three-way) and the later changes stay. A conflicting entry is refused.
An appended key inherits its neighbours' indentation, so a block keeps its shape.
