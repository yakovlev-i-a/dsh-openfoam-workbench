# Case register

One section per case in `cases/`: what it is, where it came from, and every
difference from that source. The first three lines of a section are its identity —
`origin` (how the directory came to exist), `purpose` (what the case is for) and
`created` — and every later line is history: the edits, in the order they were
applied.

## Reading this file

- a section is named after the case directory, so a directory without one is drift
  that `openfoam_workspace_audit` reports;
- `origin: …` says which tool (or which manual copy) produced the tree, and what it
  was produced from — that is the lineage a reproduction needs;
- `purpose: …` is one sentence: the question this variant answers. "no purpose
  recorded" is an honest value and the audit keeps asking for a real one;
- `series: …` groups variants that belong to one study (a paper, a sweep) without a
  second directory level: `cases/` is flat, and the register is the index;
- `role: mother` marks the validated setup a sweep starts from (`variant` a run of that
  sweep, `scratch` anything else). The role replaces a seed directory: the reference is a
  real case with a history, so what happens to it is recorded;
- history lines are `<time> · …` in the order they happened, of two kinds: an edit
  (`<file> · <entry>: <old> → <new>`) and a run (`run <id|cluster> · <status> ·
  t=<…> · <wall> [· site: <…>] · <command>`);
- the machine undo record stays in `<case>/.openfoam-changes/`; this register is
  history, not a rollback mechanism;
- why a decision was made lives in the workspace `JOURNAL.md` (`## Research log`),
  not here: this file records what happened to each case.
