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
      },
    }
  },
})
