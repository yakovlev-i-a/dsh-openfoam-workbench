# Security model

The plugin **runs local OpenFOAM programs with the privileges of your OS user** and
is **not a sandbox**: a solver or `wmake` call has the same access as a shell you
start yourself.

What it does anyway: only whitelisted applications run (`BASE_APPS` plus the
`extraCommands` config, plus any solver `openfoam_solver_build` compiled this
session — its EXE name is bounded by `Make/files`, so it cannot be an arbitrary
command), and a command containing shell metacharacters (`;`, `|`,
`$()`, backticks, newlines) is refused before anything is spawned; the shell is
always a **static script** — bashrc, working directory, log path and command
arrive as argv / positional parameters, never as text spliced into the script, so
a path with quotes or backticks cannot become shell code; children get `stdin:
ignore`; the source tools only read the OpenFOAM installation.

## Remote hosts

Two config keys decide what may happen over SSH:

- `remoteHosts` — an allowlist of exact host names (`amd2`, `user@host`). An
  empty list means no SSH call at all. Probes (`openfoam_remote_probe`) run only
  fixed read-only commands on an allowlisted host, with `BatchMode=yes` and a
  timeout, and every path is shell-quoted.
- `remoteControl` — `off` | `ask` (default) | `allow`. `ask` routes every
  mutating remote operation (`openfoam_remote_sync`, `openfoam_remote_run`,
  `openfoam_remote_stop`) through the DSH approval seam and **fails closed**
  when the approval service or the agent identity is missing; `allow` runs it
  without the prompt; `off` refuses. The host must still be in `remoteHosts`.
  `rsync` runs with an explicit `-e "ssh -o BatchMode=yes …"`; a launch command
  passes the same whitelist and shell-metacharacter gate as a local run and is
  wrapped in a static `setsid bash -lc` script; the launched process group id is
  the reported PID, so `openfoam_remote_stop` kills exactly that group.

Ownership of the remote machine — the user's SSH keys, scheduler quotas and
setup — stays with the user. `remoteControl: ask` is the default so a session
cannot change another machine without a human in the loop.

## What these gates do not cover

The write policy applies to *this plugin's tools*. An agent with generic
shell/file tools can change a case without them —
`bash -c 'echo … >> system/controlDict'` never reaches `dict_set`, its impact
classification or its approval request. So treat these gates as **defense in
depth**, not as the barrier:

- the effective boundary is the DSH sandbox and permission mode (for example
  `workspace-write`) plus the approval answerer for what you choose to review;
- `enforceToolRouting` (`off` / `warn` / `deny` / `strict`, default `warn`) watches
  DSH's `tools/pre-execute` seam: a `bash`/`write`/`edit` call that writes a case
  dictionary is recorded, refused (`deny`) or refused-unless-escalated (`strict`);
  the same seam flags two non-write bypasses — an OpenFOAM application started in
  the shell (`foamRun`, `mpirun … simpleFoam`, `blockMesh`, `checkMesh`, …), which
  would never enter the run registry and so would never produce a log tail, an ETA
  or a completion notice, and a hand-made `grep -r` over the installation
  (`$FOAM_SRC`, `$FOAM_APP`). Those two are refused in `deny`/`strict` with no
  escalation offered: a plugin tool exists for both, and an exception would not
  make a shell-launched solver visible to the registry;
- `enforceWorkspaceLayout` (`off` / `warn` / `deny`, default `warn`) rides the
  same seam for the workspace skeleton: a case-creating call (`clone_tutorial`,
  `case_clone`, `case_scaffold`) whose destination is outside `cases/`,
  `src/` attaches a `workspaceWarning` to its result (`warn`) or
  is refused with a redirect (`deny`); on a workspace without a skeleton the
  message asks for `openfoam_workspace_init` first. It is a layout gate, not a
  security boundary — see `docs/workspace-layout.md`;
- `strict` has an audited way out: `openfoam_escalate({target, toolsTried, why})`
  grants one single-use 10-minute token for that target, only when the named plugin
  tools really were called and failed within the last 15 minutes — the call history
  is the evidence. `escalationAuthority` decides who issues it: `auto` (the plugin,
  recorded in `openfoam_usage_report`) or `ask` (the DSH approval answerer,
  fail-closed without it). Text matching on shell commands is evadable, so the
  guard is a strong deterrent plus a signal, not a proof;
- when a case matters, review what the agent actually ran: `openfoam_run_list`, the
  change journal (`.openfoam-changes/`, `changeId`, `afterHash`) and `git diff`.

No credentials ship with this repo. Put API keys in DSH's `credentials` service,
never in `settings.json` or in the bundle.
