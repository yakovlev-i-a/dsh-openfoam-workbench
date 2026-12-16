// The browser half: it must register one package-owned stylesheet and clean it up.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

function fakeDom() {
  const head = { children: [], appendChild(el) { this.children.push(el); el.parentNode = this } }
  const makeEl = () => ({
    tagName: 'STYLE', attrs: {}, textContent: '', parentNode: null,
    setAttribute(k, v) { this.attrs[k] = v },
    remove() { if (this.parentNode) this.parentNode.children = this.parentNode.children.filter((c) => c !== this) },
  })
  const document = {
    querySelector: (sel) => head.children.find((el) => `style[data-plugin-css=${JSON.stringify(el.attrs['data-plugin-css'])}]` === sel) || null,
    createElement: () => makeEl(),
    head,
  }
  return { document, head }
}

test('client.js registers the openfoam accent stylesheet and removes it on cleanup', async () => {
  const { document, head } = fakeDom()
  const prevWindow = globalThis.window
  const prevDocument = globalThis.document
  let loaded = null
  globalThis.window = { __ModuleLoader__: { load: (spec) => { loaded = spec } } }
  globalThis.document = document
  try {
    await import('../client.js')
    assert.ok(loaded, 'the loader must be called')
    assert.equal(loaded.id, '@yakovlev-i-a/dsh-openfoam-workbench')
    const plugin = loaded.factory(() => ({}))
    assert.equal(typeof plugin.apply, 'function')

    const cleanups = []
    const ctx = { effect: (fn) => { cleanups.push(fn()) } }
    plugin.apply(ctx)
    assert.equal(head.children.length, 1)
    const style = head.children[0]
    assert.equal(style.attrs['data-plugin-css'], '@yakovlev-i-a/dsh-openfoam-workbench/tool-accent.css')
    assert.match(style.textContent, /\[data-tool\^="openfoam_"\]/)
    // `background-color: currentColor` is not a colour rule; a bare `color:` is.
    assert.doesNotMatch(style.textContent, /(?<![-\w])color:/u, 'the row keeps the DSH colour')
    // The mark: a masked pseudo-element before the tool name, and no DOM change.
    assert.match(style.textContent, /\[class\*="_summary"\]::before \{/, 'the mark is a pseudo-element')

    // The mark travels inside the stylesheet: no file, no assets export, no request.
    assert.match(style.textContent, /mask-image: url\("data:image\/svg\+xml;base64,/, 'the mark is an inline mask')
    assert.match(style.textContent, /-webkit-mask-image: url\("data:image\/svg\+xml;base64,/, 'the webkit prefix is present')
    assert.match(style.textContent, /background-color: currentColor/, 'the mark takes the text colour')
    assert.doesNotMatch(style.textContent, /content: "OFW"/u, 'the mark carries no letters')
    // One rule body, two selector lines (tool rows and this package's skill rows).
    assert.equal((style.textContent.match(/::before \{/g) || []).length, 1, 'one mark rule, coloured by currentColor')
    // The same rule covers this package's skills: their rows expose no name
    // attribute, so the observer tags them with data-ofw-skill.
    assert.match(style.textContent, /\[data-ofw-skill\] \[class\*="_summary"\]::before/, 'skill rows share the mark rule')
    const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')
    assert.match(source, /const SKILL_PREFIX = 'openfoam-'/, 'only this package\'s skills are tagged')
    assert.match(source, /name\.startsWith\(SKILL_PREFIX\)/, 'the tag follows the summary text')
    assert.match(source, /data-ofw-skill.*=.*FLAG|FLAG = 'data-ofw-skill'|const FLAG = 'data-ofw-skill'/, 'the tag attribute is named')
    assert.doesNotMatch(style.textContent, /box-shadow/, 'the ring was removed by request')
    assert.doesNotMatch(style.textContent, /data-ds-dark-theme/, 'no theme override: the row colour is the mark colour')
    assert.equal(cleanups.length, 2, 'one effect for the stylesheet, one for the skill observer')
    for (const cleanup of cleanups) assert.equal(typeof cleanup, 'function')
    for (const cleanup of cleanups) cleanup()
    assert.equal(head.children.length, 0, 'cleanup must remove the stylesheet')
  } finally {
    globalThis.window = prevWindow
    globalThis.document = prevDocument
  }
})

// The skill half is behavioural: a skill row carries no name attribute, so the
// observer must tag exactly this package's `openfoam-*` rows and untag a row that
// React reused for another skill.
test('client.js tags only openfoam-* skill rows', async () => {
  const el = (text, attrs = {}) => ({
    textContent: text,
    attrs: { ...attrs },
    hasAttribute(k) { return k in this.attrs },
    setAttribute(k, v) { this.attrs[k] = v },
    removeAttribute(k) { delete this.attrs[k] },
    querySelector(sel) {
      if (!sel.includes('_summary')) throw new Error('unexpected selector ' + sel)
      return this.children ? this.children[0] : null
    },
  })
  const card = (name, attrs = { 'data-tool': 'skill' }) => {
    const summary = el(name)
    const node = el(name, attrs)
    node.children = [summary]
    return node
  }
  const ours = card('openfoam-cht')
  const other = card('fluent-tui-knowledge')
  const tool = card('openfoam_run', { 'data-tool': 'openfoam_run' })
  const cards = [ours, other, tool]

  const body = { children: cards }
  let observed = null
  globalThis.document = {
    querySelector: () => null,
    querySelectorAll: (sel) => {
      if (sel === '[data-tool="skill"]') return cards.filter((c) => c.attrs['data-tool'] === 'skill')
      if (sel === '[data-ofw-skill]') return cards.filter((c) => 'data-ofw-skill' in c.attrs)
      return []
    },
    createElement: () => el('', {}),
    head: { children: [], appendChild() {} },
    body,
  }
  globalThis.MutationObserver = class { constructor(cb) { this.cb = cb; observed = this } observe() {} disconnect() { this.disconnected = true } }
  globalThis.requestAnimationFrame = (fn) => fn()

  const prevWindow = globalThis.window
  let loaded = null
  globalThis.window = { __ModuleLoader__: { load: (spec) => { loaded = spec } } }
  try {
    await import('../client.js?skills')
    const plugin = loaded.factory(() => ({}))
    const cleanups = []
    plugin.apply({ effect: (fn) => { cleanups.push(fn()) } })
    assert.equal(ours.attrs['data-ofw-skill'], '', 'our skill row is tagged on mount')
    assert.equal(other.attrs['data-ofw-skill'], undefined, 'another plugin\'s skill is left alone')
    assert.equal(tool.attrs['data-ofw-skill'], undefined, 'tool rows keep their own selector')

    // React reuses the node for a different skill: the next batch must untag it.
    ours.children[0].textContent = 'openfoam-case-builder'
    observed.cb([{ type: 'characterData' }])
    assert.equal(ours.attrs['data-ofw-skill'], '', 'still ours after the name change inside the family')
    other.children[0].textContent = 'openfoam-mesh-independence'
    observed.cb([{ type: 'childList' }])
    assert.equal(other.attrs['data-ofw-skill'], '', 'a renamed row is picked up')
    other.children[0].textContent = 'edit'
    observed.cb([{ type: 'childList' }])
    assert.equal(other.attrs['data-ofw-skill'], undefined, 'a row that stopped being ours is untagged')

    // Attribute records must never re-trigger a scan: the observer writes them itself.
    const before = other.children.length
    observed.cb([{ type: 'attributes' }])
    assert.equal(other.children.length, before)

    for (const cleanup of cleanups) cleanup()
    assert.equal(observed.disconnected, true, 'the observer stops with the Client run')
    assert.equal(ours.attrs['data-ofw-skill'], undefined, 'the tag is removed on cleanup')
  } finally {
    globalThis.window = prevWindow
    delete globalThis.MutationObserver
    delete globalThis.requestAnimationFrame
  }
})


// The sidebar seat: the tree itself has no "this Session has a job" bit
// (SessionNode knows running/subagents/questions, not jobs), so the mark projects
// the shared ctx.jobs roster onto the row. It must show a live run of THIS
// package only, say how far along it is, and release the roster watcher.
function markHarness() {
  const elementEffects = []
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useEffect: (fn) => { elementEffects.push(fn) },
  }
  const cleanups = []
  const watched = []
  const released = []
  const dicts = []
  const slots = []
  const state = {
    rows: {},
    getSnapshot() { return { rows: this.rows, observed: {} } },
    subscribe: () => () => {},
  }
  const ctx = {
    effect: (fn) => { cleanups.push(fn()) },
    inject: (deps, cb) => {
      assert.ok(deps.includes('slots'), 'the mark declares the services it reads')
      cb(ctx)
    },
    // cordis reads an undeclared service through get() without the inject guard.
    get: (name) => (name === 'locale' ? ctx.locale : undefined),
    slots: {
      inject: (name, fn) => { const seat = { name }; seats.push(seat); seat.dispose = fn() },
      register: (options, Component) => {
        Object.assign(seats[seats.length - 1], { options, Component })
        return () => { seats[seats.length - 1].disposed = true }
      },
    },
    jobs: {
      state,
      watchRows: (id) => { watched.push(id); return () => released.push(id) },
    },
    locale: {
      register: (ns, locale, dict) => { dicts.push({ ns, locale, dict }); return () => {} },
    },
  }
  const seats = []
  const requireStub = (id) => (id === 'react' ? react : {})
  return { ctx, react, elementEffects, cleanups, watched, released, dicts, seats, state, requireStub }
}

// Render one row occurrence the way the renderer does: the injected face becomes
// extra props, and `hooks.jobs` becomes the selector hook.
function renderMark(seat, sessionId, t) {
  const face = seat.options.inject()
  return seat.Component({
    sessionId,
    useJobs: (select) => select(face.hooks.jobs.getSnapshot()),
    watchRows: face.watchRows,
    t,
  })
}

async function loadClient(suffix) {
  let loaded = null
  const prevWindow = globalThis.window
  globalThis.window = { __ModuleLoader__: { load: (spec) => { loaded = spec } } }
  await import('../client.js' + suffix)
  assert.ok(loaded, 'the loader must be called')
  return { plugin: (stub) => loaded.factory(stub), restore: () => { globalThis.window = prevWindow } }
}

test('client.js marks a session row only while an OpenFOAM run is live', async () => {
  const h = markHarness()
  const loaded = await loadClient('?mark')
  try {
    loaded.plugin(h.requireStub).apply(h.ctx)
    assert.equal(h.seats.length, 1, 'one seat registration')
    const seat = h.seats[0]
    assert.equal(seat.name, 'sidebar.session.row.leading', 'the leading 16px cell')
    assert.equal(seat.options.id, 'openfoam-run-mark')
    assert.equal(seat.options.locale, 'openfoam-workbench-mark')
    assert.deepEqual(h.dicts.map((d) => d.locale).sort(), ['en', 'ru'], 'both baseline locales')
    assert.match(h.dicts.find((d) => d.locale === 'ru').dict['row.one'], /^Идёт расчёт OpenFOAM: \{label\}$/)

    // Nothing to say: no roster, then a foreign job, then our settled one.
    assert.equal(renderMark(seat, 's1'), null)
    h.state.rows = { s1: [{ kind: 'bash', status: 'running', label: 'npm test', id: 'bash-1' }] }
    assert.equal(renderMark(seat, 's1'), null, 'another producer keeps the cell')
    h.state.rows = { s1: [{ kind: 'openfoam', status: 'completed', label: 'foamRun in cavity', id: 'openfoam-1' }] }
    assert.equal(renderMark(seat, 's1'), null, 'a settled run is not a reason to mark the row')

    // A run on another machine arrives through the bash tool: the label names the
    // command, so the row is marked although the producer is not this plugin.
    h.state.rows = {
      s1: [{ kind: 'bash', status: 'running', id: 'bash-2', label: 'timeout 7200 ssh t6 "mpirun -np 6 foamRun -parallel"' }],
    }
    const remote = renderMark(seat, 's1', (key, vars) => key + ':' + JSON.stringify(vars))
    assert.equal(remote.props['data-ofw-run-mark'], '', 'a remote OpenFOAM command marks the row')
    assert.match(remote.props.title, /mpirun -np 6 foamRun -parallel/, 'the tooltip names the command')

    // ... and the vocabulary is not "any bash job": a keepalive keeps the cell.
    h.state.rows = { s1: [{ kind: 'bash', status: 'running', id: 'bash-3', label: 'ssh t6 while true; do sleep 30; done' }] }
    assert.equal(renderMark(seat, 's1'), null, 'an ssh keepalive is not a calculation')

    // A bash label is a whole command line, so the tooltip is clipped.
    h.state.rows = { s1: [{ kind: 'bash', status: 'running', id: 'bash-4', label: 'mpirun -np 6 foamRun -parallel ' + 'x'.repeat(120) }] }
    const clipped = renderMark(seat, 's1', (key, vars) => key + ':' + JSON.stringify(vars))
    assert.match(clipped.props.title, /…"\}$/, 'a long command line is clipped')

    // One live run: the mark names the case and carries the destination time.
    h.state.rows = {
      s1: [
        { kind: 'openfoam', status: 'running', label: 'foamRun in cavity', progress: 'running · t=0.05 / 0.1', id: 'openfoam-2' },
        { kind: 'bash', status: 'running', label: 'npm test', id: 'bash-1' },
      ],
    }
    const mark = renderMark(seat, 's1', (key, vars) => key + ':' + JSON.stringify(vars))
    assert.equal(mark.type, 'span')
    assert.equal(mark.props['data-ofw-run-mark'], '')
    assert.match(mark.props.title, /^row\.one:\{"label":"foamRun in cavity"\}/)
    assert.match(mark.props.title, /t=0\.05 \/ 0\.1$/, 'the tooltip carries progress and endTime')
    assert.equal(mark.props['aria-label'], mark.props.title.slice(0, mark.props.title.indexOf(' — ')))
    // The glyph is the package icon as a mask, so it takes the row colour and
    // cannot be mistaken for the schedule clock sharing the cell.
    const glyph = mark.children[0]
    assert.equal(glyph.type, 'span')
    assert.equal(glyph.props['aria-hidden'], 'true')
    assert.match(glyph.props.style.maskImage, /^url\("data:image\/svg\+xml;base64,/)
    assert.equal(glyph.props.style.WebkitMaskImage, glyph.props.style.maskImage, 'the prefixed twin')
    assert.equal(glyph.props.style.backgroundColor, 'currentColor')

    // Two live runs: the tooltip counts instead of naming one of them.
    h.state.rows.s1.push({ kind: 'openfoam', status: 'stopping', label: 'mpirun in duct', id: 'openfoam-3' })
    const both = renderMark(seat, 's1', (key) => key)
    assert.equal(both.props.title, 'row.many', 'no single progress line to quote')

    // The roster watcher opens on every render and is released with the row.
    const stops = h.elementEffects.map((effect) => effect())
    assert.deepEqual(h.watched, ['s1', 's1', 's1', 's1', 's1', 's1', 's1', 's1'], 'every render keeps the roster open')
    for (const stop of stops) stop()
    assert.deepEqual(h.released, ['s1', 's1', 's1', 's1', 's1', 's1', 's1', 's1'], 'unmounting the row releases it')

    // Disposal reaches the slot registry, and the dictionary effects live in the
    // plugin's own effect list.
    seat.dispose()
    assert.equal(seat.disposed, true)
    assert.equal(h.cleanups.length, 4, 'stylesheet, skill observer, two dictionaries')
  } finally {
    loaded.restore()
  }
})

test('client.js leaves the tool accent intact without the jobs service', async () => {
  const cleanups = []
  const loaded = await loadClient('?mark-absent')
  try {
    const plugin = loaded.plugin(() => ({ createElement() {}, useEffect() {} }))
    assert.equal(typeof plugin.apply, 'function')
    plugin.apply({ effect: (fn) => { cleanups.push(fn()) } })
    assert.equal(cleanups.length, 2, 'stylesheet + skill observer only')
    for (const cleanup of cleanups) assert.equal(typeof cleanup, 'function')
  } finally {
    loaded.restore()
  }
})


// Settings card: DSH renders a plugin form only for volatile schema fields and
// only when a client registers a `plugins.row.config` occupant for the row key
// `<package>#<row id>`; the card reads `form.state` and writes through
// `form.mutate`.
function configHarness() {
  const slots = []
  const states = []
  let hookIndex = 0
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useState: (init) => {
      const i = hookIndex++
      if (!(i in states)) states[i] = typeof init === 'function' ? init() : init
      return [states[i], (next) => { states[i] = typeof next === 'function' ? next(states[i]) : next }]
    },
    useEffect: () => {},
  }
  const cleanups = []
  const ctx = {
    effect: (fn) => { cleanups.push(fn()) },
    inject: (deps, cb) => { cb(ctx) },
    get: () => undefined,
    slots: {
      inject: (name, fn) => { const seat = { name }; slots.push(seat); seat.dispose = fn() },
      register: (options, Component) => {
        Object.assign(slots[slots.length - 1], { options, Component })
        return () => { slots[slots.length - 1].disposed = true }
      },
    },
  }
  const requireStub = (id) => (id === 'react' ? react : {})
  const render = (Component, props) => { hookIndex = 0; return Component(props) }
  // A real UI mounts the summary and the page as two separate instances; the
  // hook store here is shared, so the test resets it between the two views.
  const reset = () => { states.length = 0; hookIndex = 0 }
  return { ctx, slots, react, requireStub, render, reset, cleanups }
}

function findNode(node, predicate) {
  if (node === null || node === undefined || typeof node !== 'object') return null
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findNode(child, predicate)
      if (hit) return hit
    }
    return null
  }
  if (predicate(node)) return node
  return findNode(node.children, predicate)
}

test('client.js registers a settings card for the plugin configuration row', async () => {
  const h = configHarness()
  const loaded = await loadClient('?config')
  try {
    loaded.plugin(h.requireStub).apply(h.ctx)
    const seat = h.slots.find((s) => s.name === 'plugins.row.config')
    assert.ok(seat, 'a plugins.row.config occupant is registered')
    assert.equal(seat.options.key, '@yakovlev-i-a/dsh-openfoam-workbench#openfoam-workbench')
    // The row description is used for the one-liner, so summary renders nothing.
    assert.equal(h.render(seat.Component, { view: 'summary' }), null)
    h.reset()

    const calls = []
    const form = {
      state: {
        status: 'ready',
        value: { remoteHosts: ['amd2'], allowedReadRoots: ['/tmp/src'], language: 'ru', scaleAskAbove: 0.1 },
        revision: 7,
        writable: true,
      },
      mutate: (ops, revision) => { calls.push({ ops, revision }); return Promise.resolve(true) },
    }
    h.render(seat.Component, { view: 'page', form })
    // Nothing changed yet: Save reports that instead of writing.
    let tree = h.render(seat.Component, { view: 'page', form })
    const saveButton = findNode(tree, (n) => n.type === 'button' && n.props.type === 'button')
    assert.ok(saveButton, 'the card has a Save button')
    saveButton.props.onClick()
    await Promise.resolve()
    assert.equal(calls.length, 0, 'no write when nothing changed')

    // Edit the list field and a number field, then save.
    const hosts = findNode(tree, (n) => n.props && n.props.id === 'ofw-remoteHosts')
    assert.ok(hosts && hosts.type === 'textarea', 'list fields are textareas, one entry per line')
    hosts.props.onChange({ target: { value: 't6\namd2' } })
    const scale = findNode(tree, (n) => n.props && n.props.id === 'ofw-scaleAskAbove')
    assert.equal(scale.props.type, 'number')
    scale.props.onChange({ target: { value: '0.25' } })
    tree = h.render(seat.Component, { view: 'page', form })
    findNode(tree, (n) => n.type === 'button' && n.props.type === 'button').props.onClick()
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(calls.length, 1, 'one save, one mutation')
    assert.equal(calls[0].revision, 7, 'the write carries the revision the page read')
    assert.deepEqual(calls[0].ops, [
      { op: 'set', path: ['remoteHosts'], value: ['t6', 'amd2'] },
      { op: 'set', path: ['scaleAskAbove'], value: 0.25 },
    ])
    const status = findNode(h.render(seat.Component, { view: 'page', form }), (n) => n.props && n.props.role === 'status')
    assert.match(status.children.join(''), /Saved/)

    // A bad number is refused before any write.
    const bad = configHarness()
    const loadedBad = await loadClient('?config-bad')
    try {
      loadedBad.plugin(bad.requireStub).apply(bad.ctx)
      const badSeat = bad.slots.find((s) => s.name === 'plugins.row.config')
      const badCalls = []
      const badForm = {
        state: { status: 'ready', value: { scaleAskAbove: 0.1 }, revision: 1, writable: true },
        mutate: (ops) => { badCalls.push(ops); return Promise.resolve(true) },
      }
      bad.render(badSeat.Component, { view: 'page', form: badForm })
      let badTree = bad.render(badSeat.Component, { view: 'page', form: badForm })
      findNode(badTree, (n) => n.props && n.props.id === 'ofw-scaleAskAbove').props.onChange({ target: { value: 'abc' } })
      badTree = bad.render(badSeat.Component, { view: 'page', form: badForm })
      findNode(badTree, (n) => n.type === 'button' && n.props.type === 'button').props.onClick()
      await Promise.resolve()
      assert.equal(badCalls.length, 0, 'an invalid number never reaches the host')
      const note = findNode(bad.render(badSeat.Component, { view: 'page', form: badForm }), (n) => n.props && n.props.role === 'status')
      assert.match(note.children.join(''), /enter a number/)
    } finally {
      loadedBad.restore()
    }
  } finally {
    loaded.restore()
  }
})
