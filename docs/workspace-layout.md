# Workspace layout

The **workspace** is the one directory a session is pointed at: the project tree
the user sets in DSH, i.e. the working directory DSH reports for the session. The
plugin's `caseRoots` setting is *not* the workspace — it is a list of directories
relative paths may fall back to when DSH reports none — and conflating the two put
a skeleton, a case and a library into a different project in one session: the
profile pinned `caseRoots[0]` to an old tree, and every creating tool defaulted
there while the session was somewhere else. Without a recorded layout every
session sees a bare directory and invents its own tree; with the two conflated it
filled somebody else's. That is the problem this file and the two
`openfoam_workspace_*` tools exist to remove: the layout is created once, written
into `JOURNAL.md`, and then *read* by later sessions instead of re-decided.

## `cases/` is one level, and a study is a line in the journal

`cases/<name>` is always a case. A second level looks harmless — one paper, ten runs,
one folder — and it costs three things: the journal loses the parent (`## gas_m15`
instead of `## zhang2014/gas_m15`, which is exactly what happened), the rule "one
directory in `cases/` is one case" stops being true and every tool has to know a
depth, and a bundle whose top level holds `fluid/` looks like a multi-region case
missing its `system/`.

Grouping is what the journal is for: `- series: zhang2014` in each variant's identity
block groups ten flat cases into one study, and can be filtered, compared and renamed
without touching a path. A bundle that must stay byte-identical to its source (a
paper's supplementary set) belongs in `refs/<study>/`, read-only material to clone
individual runs from. `openfoam_workspace_audit` reports a directory of cases inside
`cases/` as `cases-nested-series`, with the flattening it expects.

## The two journals, and why they are checked

`cases/CASES.md` answers "what is this variant and why does it exist"; a directory
listing cannot. One section per case, **keyed by its path inside `cases/`**
(`## zhang2014/gas_m15`, not `## gas_m15`, which collided with any top-level variant
and could not be mapped back to a directory). The first three lines are the identity —
`origin:` (which tool or which manual copy produced the tree, and from what),
`purpose:` (one sentence: the question this variant answers) and `created:` — and
every later line is history, written by `dict_set` with the old and the new value.

`postprocessing/figures.md` answers "which files does this picture own, and what does
it not show". An entry is `### <name>` and lists `files:` — several files may belong to
one entry (a script and its PDF and its PNG; a numbered sequence), which is the case
the old append-only log could not express. `openfoam_render out_path` and `openfoam_plot out_path` record themselves;
`openfoam_figure_record` records everything else.

Both journals are compared with the disk by `openfoam_workspace_audit`, and the drift
is a **warn**, not an info: a case with no section, a section for a directory that is
gone, a section without a purpose, a file in `postprocessing/` that no entry mentions,
an entry pointing at a file that is not there. Ten cases against one section used to
be reported as `ok`, which is how a journal rots silently.

## The rule the skeleton encodes

Everything the plugin produces has one of three shapes, and the shape decides the
folder — not the wording of the task:

| shape | what it is | where it lives | how it is built |
|---|---|---|---|
| **runnable** | an OpenFOAM case (`0/`, `constant/`, `system/`) | `cases/<name>/` | `clone_tutorial` / `case_scaffold` / `case_clone` |
| **compiled** | a solver or library repository (`Make/files`) | `src/<name>/` | `clone_solver` + `solver_build` (`EXE` / `libso`) |
| **case-local** | a model used by one case (`customModels/<Class>`) | `cases/<case>/customModels/<Class>/` | `openfoam-code-modify` |

A case never lives at the workspace root and never outside `cases/`: the root has
to keep room for the shared tooling (`scripts/`, `postprocessing/`, `dist/`), and a
variant is cheap — a clone plus one override, not a new skeleton.

## The skeleton

```text
<workspace>/                 # the project root the user sets in DSH
  JOURNAL.md                 # the marker: mode, layout map and the research log (decisions, findings, next)
  refs/                      # papers, code fragments, upstream libraries — the user's, never written
  cases/
    CASES.md                 # the case register: what each case is, its role, its edits and its runs
    base/                    # the validated setup: role: mother, series: radiation
    rad-on/                  # a variant: clone of base + one dict_set override
    test-coarse/             # a cheap test run, same shape
  src/                       # only in code modes: wmake repositories (EXE / LIB)
    myModel/  Make/  *.C  *.H  smoke-tests/  validation/
  scripts/                   # shared helpers: sweep driver, pvpython, comparison
  postprocessing/
    figures.md               # one entry per figure: case, time, field, what it shows, caveat
    *.png
  dist/                      # packages you hand over: archives built by a script, never edited
```

`src/` is created in the `solver` and `library` modes and left alone otherwise. There is
no seed directory: the setup a sweep starts from is a real case in `cases/` marked
`role: mother` in the journal (see below), and a donor that must stay byte-identical to
its source lives under `refs/<study>/seed/`, which is never written. `dist/` holds what
leaves the workspace — a `.tar.gz` of a case pair, an exported set — and a compiled
library does not go there: it belongs where `wmake` put it (`FOAM_USER_LIBBIN`, or the
`libbin` a build was given), because a copy in `dist/` is a second copy that goes stale.
`refs/` may exist before `init` runs (the user drops references there) and is never
touched by it.

### `cases/` is where every variation goes

The user rarely knows the final number of runs — "radiation on, radiation off,
another kinetics, a cheap test". Each of those is a directory under `cases/`,
produced by cloning the validated case and changing one thing:

```text
openfoam_case_clone(src: "cases/base", dst: "cases/rad-on", note: "radiation on, everything else as base")
openfoam_dict_set(casePath: "cases/rad-on", file: "constant/fvModels", ...)
```

The first case of a series is marked in the journal when it is declared validated:

```text
openfoam_case_record(case_path: "cases/base", role: "mother", series: "radiation", purpose: "…")
```

and the audit reports a reference that keeps changing after that — a sweep is supposed to
start from the setup that was validated, not from whatever it became.

The shared `scripts/` and `postprocessing/` stay in one place, so ten variants do
not mean ten copies of the tooling. `openfoam_clean(cases: [...])` cleans the whole
series in one dry run.

### `cases/CASES.md` is the map of the variants

Ten variants are ten directories, and six months later nobody remembers why
`rad-on-2` exists and how it differs from `rad-on`. The journal answers that with
one section per case:

- a **creation line** written by the tool that made the case — `openfoam_case_clone`,
  `openfoam_clone_tutorial` and `openfoam_case_scaffold` take a `note` ("what this
  case is for") and record the source they copied;
- one **change line per applied `openfoam_dict_set`** — `file · entry: old → new` —
  because a clone changes nothing and the difference from the seed *is* the edit;
- one **run line per finished run** — `run <id> · <status> · t=<…> · <wall> [· site:
  <…>] · <command>` — appended by the run tools when a local run ends, and by
  `openfoam_run_record` for a run the plugin did not start (a cluster run), so every
  launch this workspace saw lives in one place, grouped by the case it belongs to.

A preview, a refused edit and a case outside a workspace's `cases/` write nothing;
the machine undo record stays in `<case>/.openfoam-changes/`, and the machine half
of a run stays in `<case>/.openfoam-runs/`. The journal is the human history, not a
rollback or a liveness mechanism.

### `JOURNAL.md` is the research journal: why a decision was made

`cases/CASES.md` records what happened to a case; it cannot record **why**. The
workspace `JOURNAL.md` (the same file that marks the workspace root and carries the
mode and the layout map) has a `## Research log` section for the reasoning:

- `openfoam_note(text, topic?, case_path?, series?)` appends one dated entry —
  `### 2026-12-15 · loosely coupled CHT driver (series: zhang2014)` — with a
  paragraph in human language: what was asked, what was tried, what was learned,
  what is next. The section is created if the journal predates it; the rest of the
  file is left byte-for-byte.
- The log is for decisions, failed hypotheses, verified ports and new tests — not
  for the mechanical events (`dict_set` and `run` lines) that already have a home
  in `cases/CASES.md`. Putting the same event in both is the duplication that once
  removed `WORKSPACE.md ## Tasks` and `runbook.md`.
- The journal also stays the marker: `findWorkspaceRoot` looks for `JOURNAL.md` (or
  the legacy `WORKSPACE.md`), and `mode:` is what the audit reads for `no-src`.
- A workspace created before the rename is migrated in place by
  `openfoam_workspace_init`: `WORKSPACE.md` → `JOURNAL.md` and
  `cases/JOURNAL.md` → `cases/CASES.md`, content untouched, and the audit reports a
  leftover old name as `legacy-marker`.

### The run history lives in the register, next to the edits

There is no separate run file. A finished run is one line in the case's own journal
section, interleaved with the edits in the order they happened — the same case, the
same place, one human history. Two halves still differ:

- `<case>/.openfoam-runs/` is the **machine** half (`runId`, pid, log, verdict) the
  run tools poll for liveness and read back for `openfoam_run_list`; a run started
  outside the plugin (ssh/cluster) is written here by `openfoam_run_attach` with
  its `site`/`host`, `remoteLog`, `pid` and a declared `unverified` status — it is
  never given a local PID check; `openfoam_remote_probe` replaces that with a
  verified status from an allowlisted SSH probe;
- the `run …` line in `cases/CASES.md` is the **human** half, which survives the
  case directory and records runs the plugin never saw — `openfoam_run_record` writes
  a cluster run with a `site:` tag, because a run launched on a cluster is the one a
  study most needs to remember and the one no local daemon knows about.

A local run that reaches a terminal state (`success`, `interrupted`, `stopped`,
`failed`) is appended by the run tools, keyed by `run <id>` so the append is
idempotent across a restart; a cluster run is keyed by the whole line. The audit
reads both files and reports a case with no section and a run with no case.

### `figures.md` is the provenance of a picture

A generated figure is a claim. One row per file records the case, the written time,
the field and what the picture does **not** support (a coarse mesh, a single time).
Write the row when the picture is written.

`openfoam_render` draws into a temporary directory and returns an inline image, so a
frame is a kept artifact only when you keep it: pass `out_path` (relative to the
workspace root) and the tool copies the PNG there and appends one line under
`## Renders` in `postprocessing/figures.md` — file, case, time, field, view and your
`note`. A frame without `out_path` leaves no file and no row; a saved frame without
a note is recorded as `— (no note)`, so the gap stays visible.

`openfoam_plot` writes one entry that owns three files: the PNG, the generic
matplotlib script and the JSON data the script read. Re-plotting to the same path
replaces that entry instead of stacking a second one.

## Modes

The mode is a property of the *task*, not of the workspace: the same project can
hold a calculation today and a custom model next week.

| mode | first tool | wing populated |
|---|---|---|
| `calculation` | `clone_tutorial` / `case_scaffold` / `case_clone` | `cases/` |
| `solver` | `clone_solver` (`Make/files` → `EXE`) | `src/` |
| `library` | own repository, `solver_build libso` (`Make/files` → `LIB`) | `src/` |
| `case-local-model` | `openfoam-code-modify` recipe | `cases/<case>/customModels/` |

The agent classifies the first message and records the mode; it does **not** choose
the folders. When the first message is genuinely ambiguous the agent asks with
`ask_user_question` (2–3 options) before creating anything.

Classification is grounded, not guessed: `openfoam_solver_inspect` reads `Make/files`
and answers `kind: "library"` vs a solver; a directory with `system/controlDict` is a
case; `detect` is reported by the tools as `detectedMode`.

## The three tools

```text
openfoam_workspace_init(mode: "calculation")
openfoam_workspace_audit()
openfoam_note(text, topic?, case_path?, series?)
```

- **`openfoam_workspace_init`** creates the skeleton, writes `JOURNAL.md`, seeds
  `postprocessing/figures.md`. It is
  idempotent and non-destructive: an existing file is kept, an existing `refs/` is
  not walked into, and a second call reports `markerCreated: false` and
  `dirsCreated: []`. Calling it with a different mode updates the `mode:` line and
  leaves the tree alone.
- **`openfoam_workspace_audit`** reports drift, never moves a file. Verdict
  `ok | warn | fail`.
- **`openfoam_note`** appends a human-language entry to the workspace journal's
  `## Research log` (the reasoning behind a decision or a finding, not a mechanical
  event). Refuses with a hint when no `JOURNAL.md` exists.

### What audit reports

| rule | severity | what it means |
|---|---|---|
| `no-marker` | warn | no `JOURNAL.md`: the layout is unrecorded, a later session will invent one |
| `legacy-marker` | info | the workspace still carries `WORKSPACE.md`; `openfoam_workspace_init` renames it to `JOURNAL.md` |
| `no-cases` | warn | no `cases/` directory |
| `no-src` | warn | `mode` is `solver`/`library` but `src/` is missing |
| `case-at-root` | warn | the workspace root is itself a case; variants and tooling cannot sit beside it |
| `case-outside-cases` | warn | an OpenFOAM case in a top-level folder other than `cases/` |
| `unknown-top-level` | info | a file or folder that is not part of the skeleton |
| `legacy-mother-case` | info | `mother-case/` exists: the layout keeps no seed tree (a reference is a case with `role: mother`, a donor lives in `refs/<study>/seed/`) |
| `case-role-mother-modified` | info | a case marked `role: mother` has changes recorded after the role was declared |
| `cases-entry-not-a-case` | info | a stray directory in `cases/` without `system/controlDict` (a nested bundle is `cases-nested-series`, not this) |
| `cases-nested-series` | warn | a directory inside `cases/` that holds cases: `cases/` is one level, grouping belongs in the journal (`series:`) |
| `no-journal` | warn | `cases/` exists but `cases/CASES.md` does not: nothing records what each variant is |
| `case-not-journaled` | warn | a case in `cases/` with no section in `cases/CASES.md` |
| `case-journal-stale` | warn | a section whose directory is gone: the journal describes a case that no longer exists |
| `case-journal-no-purpose` | warn | a section whose `purpose:` is empty or a placeholder |
| `postprocessing-file-undescribed` | warn | a file in `postprocessing/` (a picture, a CSV, a log, a script) that no `### <name>` entry describes |
| `postprocessing-file-missing` | warn | an entry that owns a file the disk does not have |

`downloads/` (the paper fetcher), `.git`, `.gitignore`, `.openfoam-runs` and
`README.md` are tolerated by name; anything else has to earn its place in
`JOURNAL.md`.

## The guard: the layout as an invariant

A prompt line is advice. The same `tools/pre-execute` seam that carries
`enforceToolRouting` also carries `enforceWorkspaceLayout` (`off` / `warn` /
`deny`, default `warn`). A case-creating call — `openfoam_clone_tutorial`,
`openfoam_case_clone`, `openfoam_case_scaffold`, `openfoam_clone_solver` — whose
destination is outside `cases/` or `src/` is

- **`warn`**: allowed, with a `workspaceWarning` attached to the result, so the
  model reads the rule at the moment it matters and the transcript keeps it;
- **`deny`**: refused, redirecting to the right wing (or to
  `openfoam_workspace_init` when no skeleton exists).

A destination outside every configured `caseRoot` is left alone: `openfoam_case_clone`
already refuses that with its own message.

## Why this is a plugin concern, not a prompt convention

A prompt convention is re-read and re-interpreted by every session, which is exactly
how the layouts diverged. The skeleton is created by a tool, recorded in a file the
next session can read, and checked by a second tool, so the invariant survives
context loss, a model switch and a new session. The skill catalog describes each
*procedure*; this file describes the *place* every procedure writes into.
