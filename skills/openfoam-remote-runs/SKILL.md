---
name: openfoam-remote-runs
description: Use when an OpenFOAM job executes on another machine or cluster over SSH — launch it detached with setsid/nohup or a scheduler, register via openfoam_run_attach, and confirm state and log with openfoam_remote_probe using configured remoteHosts; local execution and CHT dictionaries belong elsewhere.
---

# openfoam-remote-runs

## When to use
- the case and its log live on a remote host (`amd2`, `t6`, a cluster login node);
- a run was launched by hand with `ssh + mpirun` (or through a scheduler) and the
  local `openfoam_run_list` does not see it;
- you need a verified remote status and the log tail without copying the whole
  case back first.

## 1. Prepare the host and allowlist
1. Check passwordless SSH from the plugin host: `ssh <host> true` must work in
   `BatchMode=yes` (key in agent/config, host key already accepted).
2. Put the exact name in the plugin config: `remoteHosts: [amd2, user@t6]`.
   `openfoam_remote_probe` refuses any host not in this list, and an empty list
   allows nothing.
3. Put the case in a path visible on the remote host. If the remote filesystem is
   not shared, copy it first (`rsync -a --exclude '.openfoam-runs' ...`) and use
   the remote path in the commands below. Never point two writers at one case.

## 2. Launch on the remote host
Start `mpirun` detached, redirecting stdout/stderr to a log, and record the
leader PID (and normally its process group, which equals its PID when started
with `setsid`):

```bash
ssh <host> "cd /remote/case && \
  setsid nohup bash -lc 'source /opt/openfoam14/etc/bashrc && \
    mpirun -np 8 foamMultiRun -parallel' > log.run 2>&1 < /dev/null & \
  echo \$!"
```

Use `-isolated` or a scheduler launcher when the remote MPI stack requires it.
For Slurm, submit with `sbatch` and keep the batch/task PID visible in the log
(or attach the job's main PID); the probe checks the host PID/process group, not
the scheduler queue.
Return to the plugin host and register the run:

```text
openfoam_run_attach(casePath=<local case>, site="amd2", host="amd2",
  pid=<remote pid>, pgid=<remote pgid>, log="/remote/case/log.run",
  command="mpirun -np 8 foamMultiRun -parallel",
  remoteCasePath="/remote/case")
```

The record starts as `unverified` (declared). `openfoam_run_list` and
`openfoam_solver_status` show it without pretending a local PID check happened.
The reply carries `probeAllowed` — when it is `false` the host is not in
`remoteHosts` (often the list is still empty) and `openfoam_remote_probe` will
refuse it; the warning names the host and where to add it.

## 3. Probe over SSH
If `remoteHosts` does not list the host, the probe refuses before touching ssh:
`remote host "<host>" is not in remoteHosts`, with `allowed` and
`remoteHostsEmpty` in the reply. Do not retry: ask the user to add the host in
Settings → Plugins → OpenFOAM Workbench → configure (plugin config `remoteHosts`), and
meanwhile keep the run registered (`unverified`) and check liveness with plain
`ssh <host>` — the registry record is already there and `openfoam_run_record`
can still close the case journal.

```text
openfoam_remote_probe(run_id=<id>, log_lines=40)
```
It runs only fixed read-only probes on the allowlisted host: `kill -0` for the
PID, a `ps` check for the process group, and `tail -c 262144 -- <remoteLog>`.
It updates the run record to `verified` with `statusSource: ssh-probe` and
returns:
- `alive`, `pidAlive`, `groupAlive` — remote process liveness;
- `logState`, `lastTime`, `endTime`, `progress` — parsed from the log tail;
- `status`: `running`, `success` (log says `End`), `failed` (fatal error) or
  `interrupted` (no live process and no `End`).

A verified terminal state is also appended to the case journal as a `run ...`
line (when the case is in a workspace `cases/` tree); `openfoam_run_record` can
still record a terminal line manually if you stop the run outside the tool.
`openfoam_solver_status` then reports the verified status and timestamp; without
a probe it stays `unverified`.

## 4. Stop or finish
- Stop a remote run on its host with `ssh <host> 'kill -TERM -<pgid>'` (or the
  scheduler's `scancel`), then probe again to confirm `interrupted`/`stopped`.
- The local `openfoam_solver_stop` never signals a remote PID; `openfoam_run_watch`
  never reads a remote log. Use `openfoam_remote_probe` for both the status and
  the log tail.
- To judge the full run, bring the log down (`scp <host>:/remote/case/log.run
  <local case>/log.run`), pass it to `openfoam_solve_verify`, then reconstruct
  or fetch only the needed fields.

## Pitfalls
- **Wrong PID**: the recorded `pid` belongs to the remote host. A local PID with
  the same number is unrelated; the probe never touches it.
- **Detached shell exits without `setsid`/`nohup`**: `mpirun` dies when the SSH
  session closes and the probe reports `interrupted`. Always launch detached and
  capture `$!`.
- **No log path or non-absolute log path**: `tail` runs in the remote login
  directory. Use the absolute path on the remote host, not the local case path.
- **Missing bashrc**: a non-login remote shell often has no OpenFOAM on `PATH`.
  Source the installation's `etc/bashrc` inside the launched command and verify
  with a tiny `mpirun -np 1 foamVersion` first.
- **Local case vs remote case**: a local `0/` or `constant/` edit is not on the
  remote host unless the filesystem is shared or you synced it. Keep
  `remoteCasePath` truthful.
- **`BatchMode=yes` fails on a new host**: accept the host key once interactively
  (`ssh <host> true`), then re-run the probe; the plugin will not prompt.
