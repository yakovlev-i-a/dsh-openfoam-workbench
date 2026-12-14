// Payloads for the `needs_input` protocol.
//
// The payload is language-neutral on purpose: it carries the decision (a kind,
// numbers and stable option ids) and one English instruction for the model.
// The user-facing wording is the agent's job — CORE.md tells it to ask with
// ask_user_question in {{language}} and to translate the option labels. This
// keeps one gate implementation for every language and every future gate.
/**
 * Does the geometry-scale gate apply? A value exactly at the threshold must not
 * fire because of floating-point noise (0.1 > 0.1 is false, but 0.1000000000002
 * is not).
 */
export function scaleGateApplies(extent, askAbove) {
  const value = Number(extent)
  const above = Number(askAbove)
  if (!(above > 0) || !Number.isFinite(value)) return false
  return value > above * (1 + 1e-9)
}

/**
 * A case that lives inside an installation's `tutorials/` tree is a reference
 * case: its units are correct by construction, and asking "is this millimetres?"
 * there is the false positive a real session reported (damBreak is 0.584 m).
 */
export function inTutorialsTree(dir) {
  return /(^|[\\/])tutorials([\\/]|$)/i.test(String(dir || ''))
}

export function geometryScalePrompt({ extent, askAbove }) {
  const value = Number(extent)
  return {
    kind: 'geometry-scale',
    ask: `Confirm the model units before continuing: the geometry is ${value.toFixed(3)} m across, above the ${Number(askAbove)} m threshold.`,
    data: { extent_m: Number(value.toFixed(3)), askAbove_m: Number(askAbove) },
    options: [
      { id: 'metres-ok', label: 'metres are correct, continue' },
      { id: 'millimetres', label: 'millimetres: rescale by 1e-3' },
      { id: 'other', label: 'other (I will explain)' },
    ],
  }
}

/**
 * Ask before a launch that would oversubscribe the machine. The numbers come from
 * the caller (host capacity minus the ranks this plugin already holds); the wording
 * names the one thing the plugin cannot know — a cluster's queue.
 */
export function parallelCapacityPrompt({ verdict, app = null, command = null, freeMax = null } = {}) {
  const v = verdict || {}
  const reduceTo = Math.max(1, Number(freeMax) || Number(v.free) || 1)
  return {
    kind: 'parallel-capacity',
    ask:
      `This launch asks for ${v.requested} MPI rank(s); the host has ${v.cpus} CPU(s) and ${v.free} free ` +
      `(${v.busy || 0} held by runs this plugin started, 1-minute load ${v.load1}). ` +
      (v.pressured ? `The machine is already oversubscribed, so any step will be slower. ` : '') +
      'Starting anyway makes both this run and what is already running slower, with no error. ' +
      'If this run is meant for a cluster, this local number does not apply — check the cluster queue instead.',
    data: {
      requested_ranks: v.requested,
      cpu_count: v.cpus,
      busy_ranks: v.busy || 0,
      free_ranks: v.free,
      load_1min: v.load1,
      pressured: v.pressured === true,
      app,
      command: command ? String(command).slice(0, 200) : null,
    },
    options: [
      { id: 'run-anyway', label: `run anyway with ${v.requested} rank(s)` },
      { id: 'reduce', label: `run with ${reduceTo} rank(s), the free cores` },
      { id: 'wait', label: 'do not start now' },
    ],
  }
}
