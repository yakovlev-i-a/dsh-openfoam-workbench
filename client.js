// Browser half of the OpenFOAM Workbench.
//
// The Host half registers the tools; this half is pure presentation: every row
// that belongs to this package gets the same small mark in front of its name, so
// the CFD work stands out from bash/read/edit calls at a glance.
//
// The row contract comes from @deepseek-ai/dsh-client-ui-tool: the root of every
// atomic tool row carries data-tool="<wire name>" and data-state. The shipped UI
// already styles by that attribute prefix (`[data-tool^=cordis_]`), so tools need
// no slot registration and no per-tool view here.
//
// Skill rows come from @deepseek-ai/dsh-client-ui-skill and carry only
// data-tool="skill" plus data-state — the skill name lives in the summary text and
// in no attribute, so CSS alone cannot tell our skills from anyone else's. A tiny
// observer tags the rows whose summary is one of our `openfoam-*` skills with
// data-ofw-skill, and the stylesheet does the rest.
//
// Styles are package-owned: the tag carries data-plugin-css and is removed with
// the Client run through ctx.effect's cleanup.
window.__ModuleLoader__.load({
  id: '@yakovlev-i-a/dsh-openfoam-workbench',
  // `require` is the loader's module function: the tool accent needs nothing
  // from it, the row mark needs React.
  factory(require) {
    const TAG = '@yakovlev-i-a/dsh-openfoam-workbench/tool-accent.css'
    // The row shows `Tool call` (or `Skill`) as the title and the name in the
    // summary element (css-module local name `_summary`; its hash prefix changes
    // between builds).
    //
    // One presentation rule: a small mark in front of the name, and nothing else —
    // the row keeps whatever colour DSH gives it (label colour, red for an error,
    // the theme's own palette), so the mark inherits it through `currentColor`
    // instead of introducing a second identity colour.
    //
    // The mark is an SVG *mask*, not a background image, because only a mask can
    // be painted with `currentColor`; it costs ~900 bytes of drawing, inlined as a
    // data URI, so it needs no file, no package `assets/` export and no request.
    // Source: inline-icon.svg — `node scripts/make-icon-mask.mjs` regenerates the
    // constant below from it.
    const MARK_URL = 'url("data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCA0MDAgMjAwIj48cGF0aCBkPSJNIDAsNTMuMzA4NzE1IEMgOTkuODY3NjYzLDUzLjMwODcxNSAxMjQuMTU5MTQsNy41IDE4NC4xOTEzNCw3LjUgYyA2MC4wMzIyLDAgOTcuMDEyODksNDAuMDg1NTc1IDE1My45MDI5LDQwLjA4NTU3NSIgZmlsbD0ibm9uZSIgc3Ryb2tlPSIjMDAwIiBzdHJva2Utd2lkdGg9IjE1Ii8+PHBhdGggZD0ibSAzMzEuNTk1MDEsNzEuODQ2MzQ3IDYuNDk5MjMsLTI0LjI2MDc3MiAtNi40OTkyMywtMjQuMjU3NjU5IDQyLjAxNjE5LDI0LjI1NzY1OSB6IiBmaWxsPSIjMDAwIi8+PHBhdGggZD0iTSAzNTcuOTgzODEsMTI0LjI2MDc3IDM2NC40ODMwNCwxMDAgMzU3Ljk4MzgxLDc1Ljc0MjM0IDQwMCwxMDAgWiIgZmlsbD0iIzAwMCIvPjxjaXJjbGUgY3g9IjE4Ni43OTc1OSIgY3k9Ijk5Ljk5OTk5MiIgcj0iNTQuOTM2MTk5IiBmaWxsPSIjMDAwIi8+PHBhdGggZD0ibSAwLDEwMCAxMDQuMjA5NDIsLThlLTYgbSAxNjUuMTc2MzQsMCBoIDk5LjU4ODI1IiBmaWxsPSJub25lIiBzdHJva2U9IiMwMDAiIHN0cm9rZS13aWR0aD0iMjUiLz48cGF0aCBkPSJtIDAsMTQ2LjY5MTI4IGMgOTkuODY3NjYzLDAgMTI0LjE1OTE0LDQ1LjgwODcyIDE4NC4xOTEzNCw0NS44MDg3MiA2MC4wMzIyLDAgOTcuMDEyODksLTQwLjA4NTU4IDE1My45MDI5LC00MC4wODU1OCIgZmlsbD0ibm9uZSIgc3Ryb2tlPSIjMDAwIiBzdHJva2Utd2lkdGg9IjE1Ii8+PHBhdGggZD0ibSAzMzEuNTk1MDEsMTI4LjE1MzY1IDYuNDk5MjMsMjQuMjYwNzcgLTYuNDk5MjMsMjQuMjU3NjYgNDIuMDE2MTksLTI0LjI1NzY2IHoiIGZpbGw9IiMwMDAiLz48L3N2Zz4=")'
    // The mark geometry lives in one place; both selectors only decide who gets it.
    const MARK = [
      '  content: "";',
      '  display: inline-block;',
      '  width: 26px;',
      '  height: 13px;',
      '  margin-right: 7px;',
      '  vertical-align: -2px;',
      '  background-color: currentColor;',
      '  -webkit-mask-image: ' + MARK_URL + ';',
      '  mask-image: ' + MARK_URL + ';',
      '  -webkit-mask-repeat: no-repeat;',
      '  mask-repeat: no-repeat;',
      '  -webkit-mask-position: center;',
      '  mask-position: center;',
      '  -webkit-mask-size: contain;',
      '  mask-size: contain;',
    ].join('\n')
    const CSS = [
      '/* OpenFOAM Workbench: the mark on every openfoam_* tool row, and on the rows',
      '   of this package\'s own skills (tagged by the observer below — a skill row',
      '   carries no name attribute CSS could match on). */',
      '[data-tool^="openfoam_"] [class*="_summary"]::before,',
      '[data-ofw-skill] [class*="_summary"]::before {',
      MARK,
      '}',
    ].join('\n')

    // Skill rows expose no name attribute, so the name is read from the summary
    // text. `openfoam-` is this package's skill prefix (openfoam-case-builder,
    // openfoam-cht, ...); anything else keeps the plain row.
    const SKILL_PREFIX = 'openfoam-'
    const CARD = '[data-tool="skill"]'
    const SUMMARY = '[class*="_summary"]'
    const FLAG = 'data-ofw-skill'

    // ---------------------------------------------------------------------------
    // Session-row seat: one 16px cell in front of a Session's title says the
    // Session has a background run going — the thing that wakes the agent when
    // it ends. ui-workspace mounts the seat only while the row's own primary
    // state is idle, so it never fights the status dot that shares that cell;
    // ui-schedule uses the same seat for a scheduled task's clock.
    //
    // A Session row carries no job information (SessionNode knows running,
    // runningSubagentCount and a pending question, not jobs), so the mark
    // projects the shared `ctx.jobs` roster onto the row's Session. The watcher
    // is reference counted by the client service: one `job.list` stream per
    // Session that has a visible row, closed when the last row unmounts.
    // ---------------------------------------------------------------------------
    const MARK_SLOT = 'sidebar.session.row.leading'
    const MARK_ID = 'openfoam-run-mark'
    const MARK_NS = 'openfoam-workbench-mark'
    // Our runs are registered under this producer kind (the row chip in the
    // session header reads the same string); other plugins' jobs keep the cell.
    const MARK_KIND = 'openfoam'
    let markReact = null

    // A run on another machine is driven through the bash tool (ssh + mpirun),
    // so the producer kind cannot identify it: a job whose label names an
    // OpenFOAM command is this package's work even when `bash` started it.
    // Anything else — `npm test`, an ssh keepalive — keeps the cell empty.
    // `foam` covers OpenFOAM, foamRun, foamMultiRun, foamDictionary, …; the rest are
    // the utilities that carry no `foam` in their name.
    const RUN_COMMAND = /foam|blockmesh|snappyhexmesh|checkmesh|decomposepar|reconstructpar|setfields|mpirun/i

    // Only a running (or stopping) run is in flight; a settled one is a row in
    // the header list, not a reason to say "this Session is busy".
    function markLive(job) {
      if (!job) return false
      if (job.status !== 'running' && job.status !== 'stopping') return false
      return job.kind === MARK_KIND || RUN_COMMAND.test(String(job.label || ''))
    }

    // A bash job's label is the whole command line; the tooltip wants the head of
    // it, and the row never gets to reflow.
    function shortLabel(label, limit) {
      const text = String(label || '')
      return text.length > limit ? text.slice(0, limit - 1) + '…' : text
    }

    // The mark is the package's own icon — the same mask the openfoam_* tool rows
    // wear — so the cell says *which* producer woke the Session, not merely
    // "busy". A mask (not an <img>) so the glyph takes the row's colour.
    function markStyle() {
      return {
        display: 'block', width: 16, height: 16,
        backgroundColor: 'currentColor',
        WebkitMaskImage: MARK_URL, maskImage: MARK_URL,
        WebkitMaskRepeat: 'no-repeat', maskRepeat: 'no-repeat',
        WebkitMaskPosition: 'center', maskPosition: 'center',
        WebkitMaskSize: 'contain', maskSize: 'contain',
      }
    }

    function markGlyph(react) {
      return react.createElement('span', { 'aria-hidden': 'true', style: markStyle() })
    }

    function OpenFoamRunMark({ sessionId, useJobs, watchRows, t }) {
      const react = markReact
      // The roster is read through the shared snapshot; absence means "this
      // Session can see no job", never an empty sentinel.
      const rows = useJobs((state) => state.rows[sessionId])
      react.useEffect(() => watchRows(sessionId), [sessionId, watchRows])
      const live = (rows || []).filter(markLive)
      if (live.length === 0) return null
      const first = live[0]
      const say = (key, vars, english) => (typeof t === 'function' ? t(key, vars) : english)
      const label = shortLabel(first.label, 90)
      const title = live.length === 1
        ? say('row.one', { label }, 'OpenFOAM run in progress: ' + label)
        : say('row.many', { count: live.length }, 'OpenFOAM runs in progress: ' + live.length)
      // The progress line now names the destination (t=... / endTime), so the
      // hover text answers "how far along" without opening the header list.
      const detail = live.length === 1 && first.progress ? ' — ' + first.progress : ''
      return react.createElement('span', {
        role: 'img',
        title: title + detail,
        'aria-label': title,
        'data-ofw-run-mark': '',
        style: {
          display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
          width: 16, height: 20, flex: 'none',
          color: 'var(--dsw-alias-label-tertiary, currentColor)',
        },
      }, markGlyph(react))
    }

    // Best-effort wiring: a browser bundle without the jobs service, without the
    // slot registry or without React keeps the tool accent above and simply has
    // no row mark.
    function installRunMark(ctx) {
      // One line per page load, so "the mark is missing" is diagnosable from the
      // browser console instead of from a guess about which branch returned.
      const skip = (why) => {
        if (typeof console !== 'undefined' && typeof console.info === 'function') {
          console.info('[openfoam-workbench] session-row run mark not registered: ' + why)
        }
      }
      if (!ctx || !ctx.slots || typeof ctx.slots.register !== 'function' || typeof ctx.slots.inject !== 'function') return skip('no slot registry')
      const jobs = ctx.jobs
      if (!jobs || !jobs.state || typeof jobs.watchRows !== 'function') return skip('no jobs service')
      let react = null
      try {
        react = require('react')
      } catch {
        return skip('react is not resolvable')
      }
      if (!react || typeof react.createElement !== 'function' || typeof react.useEffect !== 'function') return skip('react is not a hook runtime')
      markReact = react
      // One identity for every render: a fresh closure per paint would restart
      // the roster watcher on each render.
      const watchRows = (sessionId) => jobs.watchRows(sessionId)
      const options = {
        name: MARK_SLOT,
        id: MARK_ID,
        order: 20,
        inject: () => ({ hooks: { jobs: jobs.state }, watchRows }),
      }
      // `ctx.get` reads a service without the inject guard: `ctx.locale` would
      // throw "cannot get property \"locale\" without inject" on a fiber whose
      // inject list does not name it, and a missing locale only costs the
      // tooltip its translation.
      const locale = typeof ctx.get === 'function' ? ctx.get('locale') : undefined
      if (locale && typeof locale.register === 'function') {
        const copy = {
          en: { 'row.one': 'OpenFOAM run in progress: {label}', 'row.many': 'OpenFOAM runs in progress: {count}' },
          ru: { 'row.one': 'Идёт расчёт OpenFOAM: {label}', 'row.many': 'Идут расчёты OpenFOAM: {count}' },
        }
        let registered = false
        for (const name of Object.keys(copy)) {
          try {
            if (typeof ctx.effect === 'function') {
              ctx.effect(() => locale.register(MARK_NS, name, copy[name]), 'openfoam row mark copy')
            } else {
              locale.register(MARK_NS, name, copy[name])
            }
            registered = true
          } catch {
            // A namespace another copy already occupies costs the tooltip its
            // translation; the mark itself still renders.
          }
        }
        if (registered) options.locale = MARK_NS
      }
      ctx.slots.inject(MARK_SLOT, () => ctx.slots.register(options, OpenFoamRunMark))
      if (typeof console !== 'undefined' && typeof console.info === 'function') {
        console.info('[openfoam-workbench] session-row run mark registered on ' + MARK_SLOT)
      }
    }

    // ---------------------------------------------------------------------
    // Settings card for the plugin's own configuration (Settings -> Plugins ->
    // OpenFOAM Workbench -> configure). DSH renders a plugin form only for the
    // volatile fields of its Config schema, and only when a client registers a
    // `plugins.row.config` occupant for the row key `<package>#<row id>`. The
    // Host half marks the fields volatile and reads them through references, so
    // a save takes effect without a restart (lib/settings-schema.js, lib/index.js).
    // ---------------------------------------------------------------------
    const CONFIG_SLOT = 'plugins.row.config'
    const CONFIG_KEY = '@yakovlev-i-a/dsh-openfoam-workbench#openfoam-workbench'
    // [key, label, kind, hint]; kind: text | list | number | bool | json |
    // choice:<a,b,c>. Every key must be a volatile field of the Config schema.
    const CONFIG_ROWS = [
      ['remoteHosts', 'Remote SSH hosts', 'list', 'Hosts allowed for the remote tools (exact host, user@host or site name). Empty = no remote SSH calls.'],
      ['remoteControl', 'Remote control', 'choice:off,ask,allow', 'Mutating SSH operations (sync, launch, stop): off, ask (approval per operation) or allow. The host must be in Remote SSH hosts.'],
      ['allowedReadRoots', 'Extra read roots', 'list', 'Extra directories the read-only source tools may look in besides the session workspace (absolute paths).'],
      ['language', 'Reply language', 'text', "Empty follows the OS locale; 'ru', 'en' or a language name forces one."],
      ['writeMode', 'Dictionary write mode', 'choice:impact,apply,preview', 'impact: output keys apply, physics keys preview; apply: always write; preview: preview only.'],
      ['enforceToolRouting', 'Tool routing guard', 'choice:off,warn,deny,strict', 'Watch direct edits of case dictionaries; strict refuses unless an escalation token covers the target.'],
      ['enforceWorkspaceLayout', 'Workspace layout guard', 'choice:off,warn,deny', 'Watch for cases or packages created outside the workspace skeleton.'],
      ['capacityGate', 'Capacity gate', 'choice:ask,warn,off', 'Ask before a solver run that requests more ranks than the host has free.'],
      ['escalationAuthority', 'Escalation authority', 'choice:auto,ask', 'Who issues openfoam_escalate tokens: auto = the plugin from verified evidence, ask = DSH approval.'],
      ['runsDir', 'Runs directory', 'text', 'Empty = <case>/.openfoam-runs next to the case.'],
      ['extraCommands', 'Extra allowed commands', 'list', 'Extra OpenFOAM commands whitelisted for openfoam_run.'],
      ['envAllow', 'Extra environment names', 'list', 'Extra environment names a run may pass: NAME, PREFIX_ or /regex/flags.'],
      ['foamRoots', 'OpenFOAM installations', 'json', 'Distribution -> root, e.g. {"org": "/opt/openfoam14"}. Empty = discover automatically.'],
      ['defaultDistribution', 'Default distribution', 'text', 'org | com; empty = org when present.'],
      ['paraviewPython', 'pvpython', 'text', 'Off-screen renders. Empty = discover in /opt and PATH.'],
      ['pythonPath', 'python3', 'text', 'PDF-text fallback. Empty = discover.'],
      ['scaleAskAbove', 'Scale gate (m)', 'number', 'Ask the human when the bounding box is larger. 0 = off.'],
      ['closeStalledAfterMinutes', 'Close stalled after (min)', 'number', 'A silent async run is closed as failed after this long. 0 keeps it open.'],
      ['logTailBytes', 'Log tail bytes', 'number', 'How much of a solver log the verifiers read. 0 = whole file.'],
      ['jobStopOnCancel', 'Stop solver on cancel', 'bool', "false = cancelling the run\'s job leaves the solver running."],
    ]

    function configDraft(value) {
      const v = value && typeof value === 'object' ? value : {}
      const out = {}
      for (const row of CONFIG_ROWS) {
        const key = row[0]
        const kind = row[2]
        const raw = v[key]
        if (kind === 'list') out[key] = Array.isArray(raw) ? raw.join('\n') : ''
        else if (kind === 'bool') out[key] = raw === true
        else if (kind === 'json') out[key] = JSON.stringify(raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {})
        else out[key] = raw === undefined || raw === null ? '' : String(raw)
      }
      return out
    }

    // Ops for the fields that changed; an error string when a typed value does
    // not parse. Unchanged fields are never written, so a save cannot clobber a
    // value the page did not show.
    function parseConfigField(kind, text, label) {
      if (kind === 'list') return { value: String(text || '').split(/[\n,]+/).map((entry) => entry.trim()).filter(Boolean) }
      if (kind === 'bool') return { value: text === true }
      if (kind === 'number') {
        const n = Number(String(text).trim())
        return Number.isFinite(n) ? { value: n } : { error: label + ': enter a number' }
      }
      if (kind === 'json') {
        try {
          const parsed = JSON.parse(String(text || '{}'))
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { error: label + ': expected a JSON object' }
          return { value: parsed }
        } catch {
          return { error: label + ': invalid JSON' }
        }
      }
      return { value: String(text === undefined || text === null ? '' : text).trim() }
    }

    function configOps(draft, value) {
      const base = configDraft(value)
      const ops = []
      for (const row of CONFIG_ROWS) {
        const key = row[0]
        const kind = row[2]
        const next = parseConfigField(kind, draft[key], row[1])
        if (next.error) return { error: next.error }
        const before = parseConfigField(kind, base[key], row[1])
        if (JSON.stringify(next.value) === JSON.stringify(before.value)) continue
        ops.push({ op: 'set', path: [key], value: next.value })
      }
      return { ops }
    }

    // A small form: one row per field, a Save button, and the Host's answer.
    // Plain elements and inline theme variables, so no UI primitive is imported.
    const CARD_STYLE = { display: 'flex', flexDirection: 'column', gap: '12px', maxWidth: '620px' }
    const ROW_STYLE = { display: 'flex', flexDirection: 'column', gap: '4px' }
    const LABEL_STYLE = { fontSize: '13px', fontWeight: 600 }
    const HINT_STYLE = { fontSize: '12px', opacity: 0.65 }
    const INPUT_STYLE = {
      font: 'inherit', fontSize: '13px', padding: '6px 8px',
      color: 'inherit', background: 'transparent',
      border: '1px solid var(--dsw-alias-border-l2, currentColor)', borderRadius: '6px',
    }

    function makeConfigCard(react) {
      return function OpenFoamConfigCard(props) {
        const page = !!(props && props.view === 'page')
        const form = props && props.form
        const state = (form && form.state) || {}
        const live = state.value && typeof state.value === 'object' ? state.value : {}
        const [draft, setDraft] = react.useState(() => configDraft(live))
        const [note, setNote] = react.useState('')
        const [busy, setBusy] = react.useState(false)
        react.useEffect(() => { setDraft(configDraft(live)) }, [state.revision])
        if (!page || !form || state.status === 'unavailable') return null
        if (state.status === 'loading' && !state.value) {
          return react.createElement('div', { style: CARD_STYLE }, 'Loading configuration…')
        }
        const field = (key) => (event) => {
          const target = event && event.target
          const next = target && target.type === 'checkbox' ? !!target.checked : (target ? target.value : '')
          setDraft((d) => ({ ...d, [key]: next }))
        }
        const save = () => {
          const built = configOps(draft, live)
          if (built.error) { setNote(built.error); return }
          if (!built.ops.length) { setNote('Nothing changed.'); return }
          setBusy(true)
          setNote('')
          Promise.resolve(form.mutate(built.ops, state.revision)).then((ok) => {
            setBusy(false)
            setNote(ok ? 'Saved.' : 'The host did not accept these values.')
          }).catch((error) => {
            setBusy(false)
            setNote('Save failed: ' + (error && error.message ? error.message : String(error)))
          })
        }
        const rows = CONFIG_ROWS.map(([key, label, kind, hint]) => {
          const id = 'ofw-' + key
          const value = draft[key]
          let input
          if (kind === 'bool') {
            input = react.createElement('input', { id, type: 'checkbox', checked: value === true, onChange: field(key) })
          } else if (kind.startsWith('choice:')) {
            input = react.createElement('select', { id, value: String(value), onChange: field(key), style: INPUT_STYLE },
              kind.slice(7).split(',').map((option) => react.createElement('option', { key: option, value: option }, option)))
          } else if (kind === 'list' || kind === 'json') {
            input = react.createElement('textarea', {
              id, rows: kind === 'json' ? 2 : 3, value: String(value),
              spellCheck: false, onChange: field(key), style: { ...INPUT_STYLE, resize: 'vertical' },
            })
          } else {
            input = react.createElement('input', {
              id, type: kind === 'number' ? 'number' : 'text', value: String(value),
              onChange: field(key), style: INPUT_STYLE,
            })
          }
          return react.createElement('div', { key, style: ROW_STYLE }, [
            react.createElement('label', { key: 'label', htmlFor: id, style: LABEL_STYLE }, label),
            input,
            react.createElement('div', { key: 'hint', style: HINT_STYLE }, hint),
          ])
        })
        return react.createElement('div', { style: CARD_STYLE, 'data-ofw-config': '' }, [
          ...rows,
          react.createElement('div', { key: 'actions', style: { display: 'flex', alignItems: 'center', gap: '10px' } }, [
            react.createElement('button', {
              key: 'save', type: 'button', disabled: busy || state.writable === false,
              onClick: save, style: INPUT_STYLE,
            }, busy ? 'Saving…' : 'Save'),
            note ? react.createElement('span', { key: 'note', role: 'status', style: HINT_STYLE }, note) : null,
          ]),
        ])
      }
    }

    // Best-effort, like the row mark: no React, no slot registry or a host that
    // rejects the registration leaves the rest of the bundle untouched.
    function installConfigCard(ctx) {
      if (!ctx || !ctx.slots || typeof ctx.slots.register !== 'function' || typeof ctx.slots.inject !== 'function') return
      let react = null
      try {
        react = require('react')
      } catch {
        return
      }
      if (!react || typeof react.createElement !== 'function' || typeof react.useState !== 'function') return
      const Card = makeConfigCard(react)
      try {
        ctx.slots.inject(CONFIG_SLOT, () => ctx.slots.register({ name: CONFIG_SLOT, key: CONFIG_KEY }, Card))
      } catch (error) {
        if (typeof console !== 'undefined') console.warn('[openfoam-workbench] settings card not registered:', error)
      }
    }

    // Tag stale rows and untag rows React may have reused for another skill: a
    // full re-scan of the (few) skill cards per mutation batch is cheaper and more
    // reliable than tracking individual nodes.
    function syncSkills(doc) {
      const cards = doc.querySelectorAll(CARD)
      for (const card of cards) {
        const summary = card.querySelector(SUMMARY)
        const name = (summary ? summary.textContent : '').trim()
        const mine = name.startsWith(SKILL_PREFIX)
        if (mine && !card.hasAttribute(FLAG)) card.setAttribute(FLAG, '')
        else if (!mine && card.hasAttribute(FLAG)) card.removeAttribute(FLAG)
      }
    }

    return {
      apply(ctx) {
        ctx.effect(() => {
          if (typeof document === 'undefined') return () => {}
          const selector = 'style[data-plugin-css=' + JSON.stringify(TAG) + ']'
          let tag = document.querySelector(selector)
          if (!tag) {
            tag = document.createElement('style')
            tag.setAttribute('data-plugin-css', TAG)
            tag.textContent = CSS
            document.head.appendChild(tag)
          }
          return () => {
            if (tag && typeof tag.remove === 'function') tag.remove()
          }
        }, 'openfoam tool accent')

        ctx.effect(() => {
          if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') {
            return () => {}
          }
          // Coalesce a burst of mutations into one scan of the next frame.
          let queued = false
          const run = () => {
            queued = false
            try {
              syncSkills(document)
            } catch {
              // A re-render mid-scan is not worth surfacing to the user; the next
              // batch tags whatever is on screen then.
            }
          }
          const schedule = () => {
            if (queued) return
            queued = true
            if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run)
            else setTimeout(run, 16)
          }
          const observer = new MutationObserver((records) => {
            // Our own setAttribute/removeAttribute are attribute records, which we
            // do not observe, so this cannot feed itself.
            for (const record of records) {
              if (record.type === 'childList' || record.type === 'characterData') {
                schedule()
                return
              }
            }
          })
          observer.observe(document.body, { childList: true, subtree: true, characterData: true })
          run()
          return () => {
            observer.disconnect()
            for (const card of document.querySelectorAll('[' + FLAG + ']')) {
              card.removeAttribute(FLAG)
            }
          }
        }, 'openfoam skill mark')

        // Optional surface: wait for the jobs service (it appears once the
        // remote gateway is up) instead of probing a single moment at mount.
        // Anything missing on the way — no React, no slot registry, no jobs —
        // drops the mark and leaves the accent above untouched.
        const install = (scope) => {
          try {
            installRunMark(scope || ctx)
          } catch (error) {
            if (typeof console !== 'undefined') {
              console.warn('[openfoam-workbench] session row mark not registered:', error)
            }
          }
        }
        if (typeof ctx.inject === 'function') ctx.inject(['slots', 'jobs'], install)
        else install(ctx)

        // The settings card needs only the slot registry (no jobs service).
        const installCard = (scope) => {
          try {
            installConfigCard(scope || ctx)
          } catch (error) {
            if (typeof console !== 'undefined') {
              console.warn('[openfoam-workbench] settings card not registered:', error)
            }
          }
        }
        if (typeof ctx.inject === 'function') ctx.inject(['slots'], installCard)
        else installCard(ctx)
      },
    }
  },
})
