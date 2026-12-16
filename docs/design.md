# Design

Why this bundle is shaped the way it is. The *what* lives in the README and in
[`conventions.md`](./conventions.md); the tool contracts in
[`write-policy.md`](./write-policy.md); the gates in [`security.md`](./security.md).
This page owns the reasons, the limits and the decisions.

If this page and the tests disagree, **the tests are right** — the numbers here are
explanations, and every number that could rot is checked by a test
(`test/release.test.mjs`, `test/skills.test.mjs`, `test/tools.test.mjs`,
`test/rule-coverage.test.mjs`).

## 1. What it is

A Cordis plugin for DeepSeek Harness that turns a model into an OpenFOAM operator.
It mounts four kinds of surface:

- an always-on prompt section rendered from [`CORE.md`](../CORE.md) on every model
  step (so editing it changes the agent without a restart);
- tools (`openfoam_*`), registered through one choke point (`lib/registry.js`) that
  owns the schema, rendering, telemetry and every safety check;
- skills — procedures loaded on demand by the model, one `SKILL.md` each;
- an experience library and a set of durable runs, the only state that outlives a
  session.

It speaks to two OpenFOAM flavours that disagree about file names and solver
entry points: **org** (`foamRun` + modules, `physicalProperties`,
`momentumTransport`, `regionSolvers`) and **com** (`simpleFoam`, `rhoPimpleFoam`,
`chtMultiRegionFoam`, `thermophysicalProperties`, `turbulenceProperties`,
`regionProperties`). Nothing in the code branches on a version string; see §3.1.

## 2. The three layers, and the rule that puts knowledge in one of them

Every piece of knowledge has exactly one home, and the home is decided by what the
agent would have to do with it:

| the knowledge is… | it goes to | example |
|---|---|---|
| a fact you can read out of the case files | a **doctor rule** in `lib/of-engine.js`, with a fixture | `pRefCell` sits inside `PIMPLE`, so a closed domain has a reference |
| a sequence of steps, judgement, "when to stop" | a **skill** (`skills/<name>/SKILL.md`) | how to decide that a transient run settled |
| something that must *run* — a solver, a utility, a Python render | a **tool** | `openfoam_flow_check` reads the flux out of the written `phi` |
| a correction to the agent's habits | **`CORE.md`**, one line, paid for by deleting another | "a comment is not an instruction" |

The order matters. A rule that could be a fact is a rule the agent must remember to
apply; a skill that could be a rule is a paragraph the model may skip; a tool that
could be a rule is a round trip. When in doubt, move it one layer **down** (towards
files the agent reads anyway).

A tool is the most expensive home: it is always in the catalog, it can write, and it
must be maintained against two flavours. So the bar for a new tool is not "is it
useful" but:

> does it remove a bash call that the agent would otherwise get *wrong*, and can we
> show that with a reproduction?

`openfoam_flow_check` exists because a 2D case with the inlet along the empty axis
converges, reaches `End` and looks healthy. `openfoam_lts_report` exists because a
log can count 1000 s of clock time while the flame advanced 10 s. `openfoam_sample`
does **not** exist: a sample is a mode of `field_stats`, and most cases already write
it as a function object.

Corollary: when a tool is redundant, it is removed, and the removal is a feature
(v0.9.41 took the surface from 69 to 53 tools and dropped one skill for exactly this
reason). Growth by addition is how a catalog becomes unusable.

## 2a — how a skill gets discovered: the description is the router

There is no keyword matching, no tag and no embedding anywhere in the harness. The
skill tool renders a catalog of `- \`name\`: description` lines (each description
truncated at 500 characters) into the session prompt, and **the model decides** from
those lines whether to load a body. A skill whose body is perfect but whose
description is a topic list is a skill that never loads.

So a description is a contract with four parts, in this order:

| part | why it is there | example (`openfoam-amr`) |
|---|---|---|
| trigger — an observable sign, in the words a user would type | the model matches the task, not the field name | "Use when a case must refine its own mesh while it runs — a refiner in `constant/dynamicMeshDict`" |
| the payload — what the body actually contains | tells the model the load is worth it | "the keys each flavour reads with `lookup()`/`get()`, the `correctFluxes` table and the `pcorr` entry" |
| a verifiable promise | the body must honour it | "how to prove refinement happened" |
| boundaries — sibling skills by name | stops two skills competing, and routes the near-miss | "A static mesh is `openfoam-meshing`, a refinement study is `openfoam-mesh-independence`" |

Rules that follow from the mechanics:

- **Front-load.** The cut at 500 characters removes the tail, so the boundary
  sentences go before the long payload sentence, never after it.
- **Never promise what the body does not contain.** A description that oversells is
  worse than a short one: the model loads the skill, finds nothing, and falls back to
  bash with the trust already spent.
- **The trigger must be a symptom, not a topic.** "Adaptive mesh refinement" matches
  every request that mentions a mesh; "a refiner in `constant/dynamicMeshDict`"
  matches one.
- **Boundaries are written from the loser's point of view** in the sibling that is
  less likely to be chosen: the narrow skill names the general one, so the general
  one can stay readable.

`test/skills.test.mjs` enforces the mechanical half (40–500 characters, and two
descriptions that share three or more trigger words must name each other). The other
half — that the payload exists and the promise is true — is a review duty, not a test:
it is the first thing to check when a body is edited, and the description is edited in
the same commit.

### Two-level skills

There is no parent/child mechanism: the catalog is flat and `skill` loads exactly one
body per call (several may be loaded in sequence, and the harness asks for *all*
applicable skills). Hierarchy is therefore a **convention**, and there are two honest
ways to get it:

1. **Siblings with boundaries** (what this bundle does). Every skill is in the catalog;
   each names the neighbours it must not be confused with. Cost: one catalog line per
   skill (~120–330 bytes), no body until it is loaded.
2. **An umbrella skill that routes in its body**: the model loads the umbrella, reads
   a table, and loads the branch it needs. Cost: two loads instead of one, and the
   umbrella body must stay small enough to be worth it; benefit: the branches can be
   very narrow without competing for catalog space.

Prefer (1) while the number of skills is below ~25 and each description can state a
symptom. Prefer (2) when a family has one entry point ("combustion") and several
procedures that would otherwise dominate the catalog. Mixing them is fine: an umbrella
may be one of the siblings and name its branches as boundaries.

What does **not** work: a "mother" skill that contains the branches as sections. It
costs the whole body on every match, which is exactly what the catalog exists to avoid.

## 3. Principles

1. **Capabilities are data, not version tables.** `lib/versions.js` probes the
   installation (does it have `foamRun`, `createZones`, `surfaceFeatures`,
   `physicalProperties`, `postProcess`…) once per process and hands the rest of the
   code a set of booleans. A version number is a guess about a build; a probe is the
   build.
2. **Never invent a physical value.** `fields_from_template` refuses to carry a
   per-cell list from an old mesh by index: the cells moved. It reports `needsValue`
   and offers the most frequent old entry as an explicit suggestion. `fill in
   something reasonable` is how a case silently becomes the wrong case.
3. **Fail closed, and say which check refused.** A gate that cannot decide denies.
   An approval request without an answerer is a refusal. A tool that cannot read its
   input says so instead of returning an empty result.
4. **A check that cannot see the problem must say it could not look.** `openfoam_check`
   returns `skipped: [{rule, reason}]`; an empty findings list is not a green light
   when half the checks could not run (`docs/conventions.md` covers the 2D case that
   forced this).
5. **Evidence over agreement.** A report from a session is a set of claims: reproduce
   each one, then confirm, fix or refute it in writing. Three field reports produced
   more refutations than fixes, and that is the intended ratio.
6. **A comment is not an instruction.** Dictionaries travel between cases carrying
   notes about *another* case. When a note contradicts the user, the user wins; the
   tool reports the note and can `drop`/`append` it, and the agent does not re-derive
   a decision the user already made.
7. **Read-only must be read-only.** The inspection and post-processing tools parse
   field and log files in-process; they do not run a utility that writes
   `postProcessing/`. That is why they work on a read-only case, on a decomposed
   case, and on a reacting case whose physics the utility cannot construct.
8. **A run is a job, not a hope.** A long run is registered with the harness job
   registry, so its end wakes an idle session; a run that outlives a host restart is
   adopted and still settles (§6).
9. **The agent is steered, not trusted.** The write gates (`dict_set`, `clean`,
   `run`) and the routing guard exist because the cheapest wrong action is a `sed` on
   a dictionary that bypasses every check.
10. **Delete what is dead.** A dead export, a stale doc, a tool nothing calls: the
    guards (`scripts/check-dead-exports.mjs`, the number test, the rule-coverage
    test) exist so that "unused" is a failure rather than a discovery.

## 4. Limits, and why each exists

| what | limit | why this number |
|---|---|---|
| `CORE.md` | **8192 bytes** | it is rendered into *every* model step, so it is a permanent tax on context. It sat at 3072 until v0.9.44; the cap was raised once we had a routing line per tool family and could not pay for them. A new line is paid for by deleting or shortening another (the file is measured in bytes, not words). |
| skill description | **500 chars** | this is DSH's limit, not ours: `dsh-tool-skill` truncates a catalog description at 500 and appends `...`. An ownership boundary written at the end of a description is the first thing to go, so boundaries come **first**. |
| skill body | **8192 bytes** | the body is loaded into context only when the skill is activated, but it is then loaded whole. A body longer than this is a sign the material belongs in a doc page the skill points at. |
| skill catalog | **no byte cap** | the catalog is an index the model reads, not a prompt it must obey; our 14 descriptions cost ~3.9 KB against ~6.7 KB for a comparable public bundle with sixteen of them. The real risk is not size but **overlap**, which is guarded by a test on shared trigger words (§5). |
| doctor rules | **one fixture each** | `test/rule-coverage.test.mjs` fails if a rule in `lib/of-engine.js` has no case that makes it fire, and if a fixture stops firing. A rule nobody can trigger is a rule that lies. |
| tool count | **policy, not a number** | see §2. The count is a consequence of the split rule, not a target. It went 69 → 53 in one release and back up only with reproductions. |

## 5. The two guards that keep this honest

- **Number guard** (`test/release.test.mjs`): every tool-count and skill-count claim
  in `package.json`, `README.md`, `locale/*.json` and `docs/*.md` must match the tree;
  a **test**-count claim anywhere is itself a failure, because no test can verify it —
  the suite's own size is not knowable from inside the suite. Three such claims had
  already rotted before the guard existed (`package.json` advertised fewer skills than
  it shipped, the README fewer tests than the suite ran).
- **Ownership guard** (`test/skills.test.mjs`): two skills must not share a large set
  of significant trigger words unless one of them names the other in its description.
  Overlap between skills is not a style problem — it makes the model choose, and a
  model choosing between two procedures invents a third.

## 6. State, and what survives what

| state | where | survives |
|---|---|---|
| runs (id, pid, log, `jobId`, `owner`) | `<case>/.openfoam-runs/<id>.json` | a host restart (the job is adopted on mount), not a machine reboot |
| the job that streams a run | the DSH job registry (in-memory) | nothing: it is re-created by adoption |
| usage counters | `~/.dsh/storages/openfoam-workbench/usage.json` | restarts, because a decision to delete a tool needs history |
| experience cards | `~/.dsh/storages/openfoam-workbench/experience/` | updates of the package |
| the workspace layout, the mode and the research log | `<workspace>/JOURNAL.md` | a new session, a host restart, a package update |
| the case register (identity, edits, runs per case) | `<workspace>/cases/CASES.md` | a new session, a host restart, a package update |
| the package itself | `node_modules/<pkg>` | nothing: an update replaces the directory, which is why no state may live there |

The rule behind all of it: **state goes outside the package and outside the case,
except state about a run, which belongs to the case.** A run is a property of that
case, and a colleague who copies the case should see it.

## 7. Release, and the contract with a user

A release is the same eleven steps every time, and CI is the gate:

1. `package.json` version + `CHANGELOG.md` section + README status line;
2. `node --test` (all green) and `node scripts/check-dead-exports.mjs`;
3. regenerate `test/fixtures/inventory.json` with `node scripts/regen-inventory.mjs` if a
   description or parameter changed (the tool is in `scripts/`, not in a scratch dir);
4. `node scripts/make-market-index.mjs --out market/index.json --commit <40-char sha> --icon <raw icon url>`;
5. commit, then commit the index (the index commit is what gets tagged);
6. `git tag -a vX.Y.Z`, `gh release create`;
7. `npm_config_cache=/tmp/npm-cache bash scripts/release-upload.sh vX.Y.Z` — two
   assets: the versioned tarball and the **stable** name
   `dsh-openfoam-workbench.tgz`, which is what the one-line install uses;
8. CI: `tests` on node 20/22/24 and `golden` on both distributions;
9. install smoke from the stable URL into a throwaway profile, in one bash call;
10. if CI fails, the fix is a **new commit and a new tag** — never a moved tag;
11. never delete a release, a tag, or history: tag-pinned installs and the pinned
    commit in `market/index.json` depend on them.

The user-facing contract that follows: the documented install line always resolves to
the newest release, the versioned tarball for a pinned install is byte-identical to
its tag, and `CHANGELOG.md` names every behaviour change with the reproduction that
justified it.

## 7a. GitHub changes happen on request, not after every fix

A change stays in the working tree while the task is in progress, and the local
tests/checks are run against it. Changes accumulate between releases; one release
collects a batch of fixes rather than triggering a new version for every commit. A
passing check is not a release trigger: `git commit`, `git push`, tags, GitHub
releases and the `market/index.json` pin are done only when the user explicitly asks
for them. A bug fix is not published just because it is ready; its commit and release
are a separate, user-requested step.

## 8. How this codebase is audited

An audit is a session that runs things, not a reading exercise:

- baseline: `node --check` on every file, the full suite, the dead-export guard;
- **reproduce every claim** from the report under audit, with the command in the
  transcript;
- verify the read-only invariant by hashing the case before and after a batch of
  read-only tools;
- hunt for the failure that *cannot be seen*: a check whose `catch` swallows an error
  (the camera preset was dead for two releases because a temporal-dead-zone
  `ReferenceError` became `bounds = null`), a rule that fires only on the wrong
  dialect (`div(phi,e)` but not `div(phi,Yi_h)`), a message that prints the wrong
  path;
- finish with a written table: confirmed / already fixed / refuted, then fix only the
  confirmed ones.

Progress is judged by removals and by reproductions, not by tool count.

## 9. File layout

```text
lib/index.js        entry: mounts core + skills + tool groups, adopts live runs
lib/core.js         always-on prompt section, re-read from CORE.md
lib/runtime.js      process/paths/runs helpers + the environment (libPaths/env) gate
lib/discover.js     finds OpenFOAM/ParaView installs and probes capabilities
lib/versions.js     capability layer: feature detection, not version tables
lib/registry.js     registration choke point: render, schema, telemetry, safety
lib/presentation.js pvpython renders, inline images, cards, tables
lib/impact.js       write-impact classification for dict_set
lib/routing-guard.js  reads Bash calls that bypass the plugin's own tools
lib/escalations.js  short-lived audited exceptions to that policy
lib/of-engine.js    dict parser + 51 silent-failure rules, one fixture per rule
lib/of-case.js      multi-region model: regions, dict paths, whitelist, progress
lib/callgraph.js    static call graph over .C/.H: callers, calls, cycles, overloads
lib/dictblock.js    whole-block dictionary edits (functions, topoChanger)
lib/flowcheck.js    boundary flux read from the written phi files (flux check, empty axis)
lib/fields.js       field min/max read from the written field files (no utility)
lib/profile.js      a field binned along one axis (did the front move?)
lib/foio.js         postProcessing/<fn>/<start>/<file> time series, restarts merged
lib/fieldwrite.js   0/ rewritten for a new mesh, setFieldsDict text
lib/ltsreport.js    local time stepping: the effective flame time behind the clock
lib/jobs-bridge.js  a run registered as a harness job: log ring, notice, adoption
lib/scaffold*.js    dictionaries for incompressible / compressible / CHT cases
lib/meshlib.js      STL helpers + blockMesh/snappy plan writer
lib/caselib.js      four-step contract extraction, case facts, contract audit
lib/buildlib.js     Make/files parsing, first compiler error, .so verification
lib/knowledge.js    solver classification + error patterns + diagnosis
lib/paperlib.js     PDF/paper extraction helpers
lib/explib.js       experience cards + learned error patterns
lib/workspacelib.js the workspace skeleton: idempotent init + read-only drift audit
lib/settings-schema.js  native schemastery Config for Settings → Plugins
lib/tools/*.js      one factory per group
client.js           browser half: the mark on tool/skill rows, the Session-row run seat
skills/  test/  scripts/  locale/   SKILL.md × 14 · release+golden · en/ru
test/rule-coverage.test.mjs  every doctor rule must fire on its own fixture
scripts/check-dead-exports.mjs  fails on an export nothing else references (also a CI step)
```

`CORE.md`, `NOTICE`, `LICENSE` and `market/index.json` are covered in the README
(install/update) and in [`security.md`](./security.md) (what the gates are not).

## 10. Decision log

Short, dated, and honest about the reason — the reason is the part that cannot be
recovered from the diff.

- **2026-11-26 — capabilities as data.** Two flavours differ in dictionary names, not
  only in solver names; a version table would have been wrong for every custom build.
- **2026-11-27 — npm withdrawn.** 2FA/token policy made publishing a two-person
  operation, and a bypass-2FA token could not even unpublish. The plugin ships as a
  git tag and a stable tarball URL instead; `market/index.json` is our own index.
- **2026-11-27 — the routing guard defaults to strict, with audited exceptions.**
  Steering the agent onto the tools needed a gate; a gate with no escape hatch would
  have been bypassed silently. The exception carries evidence (a failed plugin call in
  the last 15 minutes) and a 10-minute single-use token.
- **2026-11-29 — a run is a harness job, not a `run_watch` mode.** A tool returns a
  value and cannot wake a session; only the inbox can. So the fix was registration,
  not a non-blocking variant.
- **2026-11-30 — no `openfoam_sample`.** A profile is a mode of `field_stats`; the
  real trap (`foamPostProcess -dict` re-reading `system/functions`) is knowledge for
  the `openfoam-stats` skill.
- **2026-12-01 — state moves to `~/.dsh/storages`.** The experience library used to
  live inside the package and was wiped by every update; usage counters were in memory
  and reset with the process.
- **2026-12-01 — a stalled run closes its own job after 30 minutes.** A referenced
  poll timer is what makes the wake-up work, so a hung run would otherwise hold a
  session's job list forever. `closeStalledAfterMinutes: 0` restores the old
  behaviour.
- **2026-12-02 — the skill catalog has no byte cap; descriptions do.** DSH truncates a
  description at 500 chars and imposes no total; capping the catalog punished the
  wrong thing, so the guard moved to overlap and ownership.
- **2026-12-02 — this document is tracked, and its numbers are guarded.** It was
  gitignored once, drifted and was deleted; the knowledge had to be rebuilt from the
  tests. Never again: a doc that governs development is reviewed as a diff.
- **2026-12-02 — AMR is its own skill, not a section of `openfoam-cht`.** The
  dictionaries, the flux table and the two flavours' different meaning for the same
  pair are a procedure of their own, and a reader looking for "how do I refine" should
  not have to read a conjugate-heat-transfer skill to find it. The doctor rules stay in
  `openfoam_check` because they are facts about files.
- **2026-12-02 — `patch_set_type` is a tool, not a `dict_set` path.** A patch type
  lives in `constant/polyMesh/boundary`, whose entries carry `nFaces`/`startFace` and
  a block per patch; `dict_set` edits single scalars by path and the routing guard
  blocks the `sed` this would otherwise take. Preview + `.bak` keeps it as safe as the
  dictionary editor.
- **2026-12-02 — the build remembers its recipe.** `wmake` compares source timestamps
  only, so a `Make/options` change silently produced a stale library. A marker file
  (`.dsh-build.json`) with a hash of `Make/options` + `Make/files` forces `wclean`
  instead of asking the user to know this.
- **2026-12-02 — radiation is a skill with four doctor rules, not a
  `radiation_setup` tool.** Every failure mode is silence (a dictionary without the
  fvModel solves nothing; a missing dictionary stops org but only warns com), and the
  model itself is a choice — which walls, what emissivity, a 2D `empty` set. A
  generator would encode one default and hide the differences between the flavours
  (`specularRadiation` exists in com only; `MarshakRadiation` is a `G` boundary).
- **2026-12-15 — GitHub changes are user-requested.** Every fix had been turned into
  a commit, tag and release as the closing step, which made the public history and
  the stable URL move for work the user had not asked to publish yet. Development
  stays in the working tree; commit, push, tag, release and the market-index pin
  happen only on an explicit request.
