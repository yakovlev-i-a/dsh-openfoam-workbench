---
name: openfoam-paper-reproduction
description: Reproduce a paper or implant its algorithm in OpenFOAM — extract the algorithm contract, probe the case, audit mismatches, then implement. Use for "reproduce this paper", "implant this algorithm", "add the drag model from the paper".
---

# openfoam-paper-reproduction

## When to use
- paper reproduction, algorithm implantation, adding a model from literature

## Four-step method (mandatory, done by hand — no contract tools)
1. Extract the algorithm contract yourself: read the governing source
   (`openfoam_read_source`, `openfoam_source_search`) and write down
   inputs/outputs/equations/governing_type/assumptions. **No** `write` of new
   source before this.
2. `openfoam_inspect_case(case_path, facts: true)` — real facts: solver, phases,
   turbulence, dimensions, patches, fields. **No** BC/property edits before this.
3. Audit the contract against the case facts yourself: list mismatches
   (equations, dimensions, BCs). Non-empty → stop and resolve or report; do not
   proceed.
4. Controlled implantation: find reference → read → clone/write → compile.

## Verify (before calling it a reproduction)
- `openfoam_solver_build` exits 0 and a short run reaches `End` (no FATAL);
- the step-4 audit still passes — a non-empty mismatch list means **not done**;
- a QoI from the paper matches within its stated tolerance, or the delta is reported;
- `openfoam_render` the result and judge it with `read_image`.

## Literature workflow
1. Find the paper: `web_search` / `openfoam_paper_fetch(doi, download=true)` if you
   already have the DOI or arXiv id → PDF.
2. `openfoam_read_paper(path, focus=...)` → sections (truncated per section); for the
   whole text you will quote several times use `openfoam_pdf_text(path)` — it writes
   the complete `.txt`, read it with the harness `read` tool (offset/limit by line).
3. Pull numbered equations, tables and numeric parameters out of that text yourself;
   sanity-check each number (finite, right units) before it reaches a dictionary.
4. `read_image` for figures/tables/formulas that carry numbers.
5. Split into 5–15 todo items, then implement.

## Pitfalls
- Writing new source without the contract → rework.
- Editing BCs without probing the case → wrong physics.
- Proceeding while the audit says pass:false.
