import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

/**
 * Interaction coverage for the ghost overlay.
 *
 * The client half is one hand-written module bundle, so this test evaluates the
 * real file and then drives the registered component through a miniature DOM and
 * React hook runtime. It covers exactly the parts no unit test could reach and no
 * screenshot can prove: which key is intercepted, under which conditions, and
 * what the composer is asked to write.
 */

const clientPath = new URL('../lib/client.js', import.meta.url)

// ---------------------------------------------------------------------------
// Tiny DOM
// ---------------------------------------------------------------------------

const SELECTORS = [
  { test: (el) => el.attributes['data-composer-card'] !== undefined, key: 'data-composer-card' },
  { test: (el) => el.attributes['role'] === 'listbox', key: 'role' },
  { test: (el) => el.attributes['contenteditable'] === 'true', key: 'contenteditable', value: 'true' },
  { test: (el) => el.attributes['contenteditable'] !== undefined, key: 'contenteditable' },
]

/** The document the currently mounted component should focus into. */
let activeDocument = null

const kebab = (name) => name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)

/**
 * Match the small selector grammar the client uses: an optional tag name
 * followed by any number of `[attr]` / `[attr="value"]` terms, e.g.
 * `[contenteditable][data-placeholder]` or `style[data-plugin-css="x"]`.
 */
function matches(el, selector) {
  // Comma-separated selector lists are an OR for `closest`.
  if (selector.includes(',')) return selector.split(',').some((part) => matches(el, part.trim()))
  const parsed = /^([a-z]*)((?:\[[a-z-]+(?:="[^"]*")?\])*)$/.exec(selector)
  if (parsed === null) throw new Error(`harness does not understand selector ${selector}`)
  const [, tagName, terms] = parsed
  if (tagName !== '' && el.tagName !== tagName.toUpperCase()) return false
  for (const term of terms.match(/\[[^\]]+\]/g) ?? []) {
    const body = term.slice(1, -1)
    const equals = body.indexOf('=')
    if (equals === -1) {
      if (!(body in el.attributes)) return false
      continue
    }
    const name = body.slice(0, equals)
    const value = body.slice(equals + 1).replace(/^"|"$/g, '')
    if (el.attributes[name] !== value) return false
  }
  return true
}

function createElement(tag) {
  const element = {
    tagName: String(tag).toUpperCase(),
    ownerDocument: undefined,
    attributes: {},
    dataset: null,
    style: {},
    children: [],
    parent: null,
    listeners: {},
    rect: { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 },
    setAttribute(name, value) {
      element.attributes[name] = String(value)
    },
    getAttribute(name) {
      return name in element.attributes ? element.attributes[name] : null
    },
    hasAttribute(name) {
      return name in element.attributes
    },
    removeAttribute(name) {
      delete element.attributes[name]
    },
    appendChild(child) {
      child.parent = element
      element.children.push(child)
      return child
    },
    removeChild(child) {
      element.children = element.children.filter((item) => item !== child)
      child.parent = null
      return child
    },
    append(...nodes) {
      for (const node of nodes) element.appendChild(node)
    },
    addEventListener(type, handler) {
      ;(element.listeners[type] ??= []).push(handler)
    },
    removeEventListener(type, handler) {
      element.listeners[type] = (element.listeners[type] ?? []).filter((item) => item !== handler)
    },
    getBoundingClientRect() {
      return element.rect
    },
    focused: false,
    focus() {
      element.focused = true
      if (activeDocument !== null) activeDocument.activeElement = element
    },
    get firstElementChild() {
      return element.children[0] ?? null
    },
    closest(selector) {
      let node = element
      while (node !== null) {
        if (matches(node, selector)) return node
        node = node.parent
      }
      return null
    },
    querySelector(selector) {
      const queue = [...element.children]
      while (queue.length > 0) {
        const node = queue.shift()
        if (matches(node, selector)) return node
        queue.push(...node.children)
      }
      return null
    },
    querySelectorAll(selector) {
      const found = []
      const queue = [...element.children]
      while (queue.length > 0) {
        const node = queue.shift()
        if (matches(node, selector)) found.push(node)
        queue.push(...node.children)
      }
      return found
    },
    contains(node) {
      let current = node
      while (current !== null) {
        if (current === element) return true
        current = current.parent
      }
      return false
    },
  }
  // `dataset.fooBar = x` must behave like `data-foo-bar="x"`, which is what the
  // client's style-tag bookkeeping relies on.
  element.dataset = new Proxy(
    {},
    {
      get: (_target, key) => element.attributes[`data-${kebab(String(key))}`],
      set: (_target, key, value) => {
        element.attributes[`data-${kebab(String(key))}`] = String(value)
        return true
      },
      has: (_target, key) => `data-${kebab(String(key))}` in element.attributes,
    },
  )
  return element
}

// ---------------------------------------------------------------------------
// Tiny React hook runtime
// ---------------------------------------------------------------------------

function createReact() {
  const hooks = []
  let cursor = 0
  const pendingEffects = []
  let rerenderRequested = false
  let scheduler = null

  function slot(index) {
    hooks[index] ??= { value: undefined, deps: undefined, cleanup: undefined }
    return hooks[index]
  }

  const React = {
    createElement: (type, props, ...children) => ({
      type,
      props: { ...(props ?? {}), children: children.length > 1 ? children : children[0] },
    }),
    useState(initial) {
      const index = cursor
      cursor += 1
      const entry = slot(index)
      if (!('initialized' in entry)) {
        entry.value = typeof initial === 'function' ? initial() : initial
        entry.initialized = true
      }
      return [
        entry.value,
        (next) => {
          const value = typeof next === 'function' ? next(entry.value) : next
          if (Object.is(value, entry.value)) return
          entry.value = value
          rerenderRequested = true
          scheduler?.()
        },
      ]
    },
    useRef(initial) {
      const index = cursor
      cursor += 1
      const entry = slot(index)
      if (!('initialized' in entry)) {
        entry.value = { current: initial }
        entry.initialized = true
      }
      return entry.value
    },
    useCallback(fn, deps) {
      const index = cursor
      cursor += 1
      const entry = slot(index)
      const changed = entry.deps === undefined || !sameDeps(entry.deps, deps)
      if (changed) {
        entry.value = fn
        entry.deps = deps
      }
      return entry.value
    },
    useEffect(fn, deps) {
      const index = cursor
      cursor += 1
      const entry = slot(index)
      const changed = deps === undefined || entry.deps === undefined || !sameDeps(entry.deps, deps)
      if (changed) pendingEffects.push({ entry, fn })
      entry.deps = deps
    },
    useLayoutEffect(fn, deps) {
      React.useEffect(fn, deps)
    },
  }

  function sameDeps(left, right) {
    if (left === undefined || right === undefined) return false
    if (left.length !== right.length) return false
    return left.every((value, index) => Object.is(value, right[index]))
  }

  return {
    React,
    /** Render once, flushing layout effects, and report whether a re-render was queued. */
    render(component, props) {
      cursor = 0
      pendingEffects.length = 0
      rerenderRequested = false
      const element = component(props)
      return { element, queued: rerenderRequested, effects: pendingEffects.slice() }
    },
    flush(effects) {
      for (const { entry, fn } of effects) {
        if (entry.cleanup !== undefined) {
          entry.cleanup()
          entry.cleanup = undefined
        }
        entry.cleanup = fn()
      }
    },
    onRerender(handler) {
      scheduler = handler
    },
    cleanupAll() {
      for (const entry of hooks) {
        if (entry.cleanup !== undefined) {
          entry.cleanup()
          entry.cleanup = undefined
        }
      }
    },
  }
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

async function flushMicrotasks(times = 6) {
  for (let index = 0; index < times; index += 1) await Promise.resolve()
}

/**
 * Build a page: a composer card holding an overlay anchor, an editor, and an
 * optional open menu, then mount the real overlay component into it.
 */
async function mountOverlay({
  prediction = '跑一下测试吧',
  menuOpen = false,
  focusEditor = true,
  draft = '',
  firstLine = null,
  decoyEditor = false,
  staleMenu = false,
  sessionState = { running: false, openState: 'open' },
  planState = undefined,
  describedBy = null,
  anchorRect = null,
  inputPhase = 'plain',
  touch = false,
} = {}) {
  const source = readFileSync(clientPath, 'utf8')
  const head = createElement('head')
  const card = createElement('div')
  card.setAttribute('data-composer-card', '')

  const anchor = createElement('div')
  card.appendChild(anchor)
  if (decoyEditor) {
    // An accessory editable earlier in the card must not be mistaken for the
    // composer: only the composer carries data-placeholder.
    const decoy = createElement('div')
    decoy.setAttribute('contenteditable', 'true')
    decoy.setAttribute('data-placeholder', 'Accessory editor')
    decoy.rect = { left: 10, top: 20, width: 100, height: 20, right: 110, bottom: 40 }
    card.appendChild(decoy)
  }
  const editor = createElement('div')
  editor.setAttribute('contenteditable', 'true')
  editor.setAttribute('data-composer-input', '')
  editor.setAttribute('data-placeholder', '给 DeepSeek 发送消息')
  if (describedBy !== null) editor.setAttribute('aria-describedby', describedBy)
  editor.rect = { left: 435, top: 676, width: 686, height: 40, right: 1121, bottom: 716 }
  if (firstLine !== null) {
    const paragraph = createElement('p')
    paragraph.rect = { height: 22, ...firstLine }
    editor.appendChild(paragraph)
  }
  card.appendChild(editor)
  if (menuOpen || staleMenu) {
    const menu = createElement('div')
    menu.setAttribute('role', 'listbox')
    // A closed popover can stay mounted with zero height; an open one is laid out.
    menu.rect = menuOpen
      ? { left: 447, top: 600, width: 300, height: 120, right: 747, bottom: 720 }
      : { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 }
    card.appendChild(menu)
  }

  const documentSandbox = {
    documentElement: { lang: 'zh-CN' },
    head,
    activeElement: focusEditor ? editor : head,
    createElement,
    querySelector: (selector) => head.querySelector(selector),
    addEventListener() {},
    removeEventListener() {},
  }

  activeDocument = documentSandbox
  const feedback = []
  const insertions = []
  const timers = new Map()
  let nextTimer = 0
  const setTimer = (fn, delay) => {
    const id = ++nextTimer
    timers.set(id, { fn, delay })
    return id
  }
  const clearTimer = id => timers.delete(id)
  const stateResponse = {
    rev: 3,
    status: 'ready',
    turnSeq: 42,
    text: prediction,
    promptVersion: 'pp-1',
    usage: { inputTokens: 141, outputTokens: 16, cachedInputTokens: null },
  }

  const sandbox = {
    console,
    document: documentSandbox,
    navigator: { language: 'zh-CN' },
    localStorage: { store: new Map(), getItem(key) { return this.store.get(key) ?? null }, setItem(key, value) { this.store.set(key, String(value)) } },
    setTimeout: setTimer,
    clearTimeout: clearTimer,
    AbortController,
    URL,
    ResizeObserver: class {
      observe() {}
      disconnect() {}
    },
    fetch: async (url, init) => {
      if (String(url).includes('/state')) {
        return { ok: true, json: async () => stateResponse }
      }
      if (String(url).includes('/feedback')) {
        feedback.push(JSON.parse(init.body))
        return { ok: true, json: async () => ({ ok: true }) }
      }
      throw new Error(`unexpected fetch ${url}`)
    },
    window: {
      innerHeight: 798,
      matchMedia: (query) => ({ matches: touch === true && query === '(pointer: coarse)', media: query }),
      listeners: {},
      // Poll timers are recorded, never fired: one explicit poll per paint is
      // enough and a live interval would outlive the test.
      setTimeout: setTimer,
      clearTimeout: clearTimer,
      localStorage: null,
      addEventListener(type, handler) {
        ;(sandbox.window.listeners[type] ??= []).push(handler)
      },
      removeEventListener(type, handler) {
        sandbox.window.listeners[type] = (sandbox.window.listeners[type] ?? []).filter((item) => item !== handler)
      },
      getComputedStyle: () => ({
        paddingLeft: '12px',
        paddingRight: '12px',
        paddingTop: '10px',
        fontFamily: 'PingFang SC',
        fontSize: '14px',
        lineHeight: '22px',
        letterSpacing: 'normal',
        fontWeight: '400',
      }),
      __ModuleLoader__: { load: (registration) => sandbox.__registration = registration },
    },
    globalThis: null,
  }
  sandbox.window.localStorage = sandbox.localStorage
  sandbox.globalThis = sandbox
  vm.runInNewContext(source, sandbox, { filename: 'lib/client.js' })

  const runtime = createReact()
  const exportsObject = sandbox.__registration.factory((specifier) => {
    if (specifier === 'react') return runtime.React
    throw new Error(`unexpected require(${specifier})`)
  })

  let slotComponent = null
  exportsObject.apply({
    inject() {},
    slots: {
      inject: (_name, factory) => factory(),
      register: (_descriptor, component) => {
        slotComponent = component
      },
    },
  })

  const inputActions = {
    captureInsertion: () => ({ draftRev: 0, anchor: 0, focus: 0 }),
    insertText: (text, span) => {
      insertions.push({ text, span })
      return true
    },
  }
  const useInput = (selector) => selector({ draft, attachmentIds: [], draftRev: 0, phase: inputPhase, occurrences: [], queue: [] })

  let mounted = null

  /** One commit: render the slot component, render its element, then flush effects. */
  function paint() {
    const outer = runtime.render(slotComponent, { sessionId: 'session-test', useInput, inputActions, useSession: select => select(sessionState), useProjection: (_key, select) => select(planState) })
    const inner = runtime.render(outer.element.type, outer.element.props)
    if (mounted === null) {
      mounted = createElement('div')
      if (anchorRect !== null) mounted.rect = anchorRect
      anchor.appendChild(mounted)
      if (inner.element.props.ref !== null && typeof inner.element.props.ref === 'object') {
        inner.element.props.ref.current = mounted
      }
    }
    runtime.flush(inner.effects)
    return inner.element
  }

  // The poll is async: paint, let microtasks settle, paint again until the
  // suggestion is visible (bounded so a regression cannot hang the suite).
  for (let index = 0; index < 6; index += 1) {
    paint()
    await flushMicrotasks()
  }

  function pressTab({ shift = false, meta = false, target = editor, defaultPrevented = false } = {}) {
    const event = {
      key: 'Tab',
      keyCode: 9,
      shiftKey: shift,
      altKey: false,
      ctrlKey: false,
      metaKey: meta,
      repeat: false,
      isComposing: false,
      defaultPrevented,
      target,
      prevented: false,
      stopped: false,
      preventDefault() {
        event.prevented = true
      },
      stopImmediatePropagation() {
        event.stopped = true
      },
    }
    for (const handler of sandbox.window.listeners.keydown ?? []) handler(event)
    return event
  }

  function pressSpace({ shift = false, meta = false, alt = false, ctrl = false, key = ' ', keyCode = 32, target = editor, defaultPrevented = false } = {}) {
    const event = {
      key,
      keyCode,
      shiftKey: shift,
      altKey: alt,
      ctrlKey: ctrl,
      metaKey: meta,
      repeat: false,
      isComposing: false,
      defaultPrevented,
      target,
      prevented: false,
      stopped: false,
      preventDefault() {
        event.prevented = true
      },
      stopImmediatePropagation() {
        event.stopped = true
      },
    }
    for (const handler of sandbox.window.listeners.keydown ?? []) handler(event)
    return event
  }

  function pressKey(key, { keyCode = 0 } = {}) {
    const event = {
      key,
      keyCode,
      shiftKey: false,
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      repeat: false,
      isComposing: false,
      target: editor,
      prevented: false,
      stopped: false,
      preventDefault() {
        event.prevented = true
      },
      stopImmediatePropagation() {
        event.stopped = true
      },
    }
    for (const handler of sandbox.window.listeners.keydown ?? []) handler(event)
    return event
  }

  return {
    feedback,
    insertions,
    pressTab,
    pressSpace,
    pressKey,
    editor,
    card,
    runtime,
    sandbox,
    repaint: () => paint(),
    stateResponse,
    pendingTimers: () => [...timers.values()].map(timer => timer.delay),
    fireTimers: (delay) => {
      for (const [id, timer] of [...timers]) {
        if (delay !== undefined && timer.delay !== delay) continue
        timers.delete(id)
        timer.fn()
      }
    },
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test('Tab fills the draft with the prediction and reports acceptance', async () => {
  const harness = await mountOverlay()
  const event = harness.pressTab()

  assert.equal(harness.insertions.length, 1, 'the composer is asked for exactly one insertion')
  assert.equal(harness.insertions[0].text, '跑一下测试吧')
  assert.equal(event.prevented, true, 'the browser default is suppressed')
  assert.equal(event.stopped, true, 'the shell never sees the key')

  const accepted = harness.feedback.find((item) => item.action === 'accepted')
  assert.ok(accepted, 'acceptance is reported')
  assert.equal(accepted.text, '跑一下测试吧')
  assert.equal(accepted.turnSeq, 42)
})

for (const key of ['Tab', 'ArrowRight']) {
  test(`${key} previews the first line and accepts the complete multiline prediction`, async () => {
    const prediction = '先跑一遍完整测试。\n把失败的用例修掉后再提交。\n\n最后说明验证结果。'
    const harness = await mountOverlay({ prediction })
    try {
      const [ghost, announcement] = harness.repaint().props.children
      assert.equal(ghost.props.children[0].props.children, '先跑一遍完整测试。')
      assert.equal(ghost.props.children[1].props.children, 'Tab 填入 · 3 段')
      assert.equal(ghost.props.children[0].props.children.includes('\n'), false)
      assert.ok(announcement.props.children.includes(prediction), 'the accessible description retains every line')
      const event = key === 'Tab' ? harness.pressTab() : harness.pressKey(key)
      assert.equal(event.prevented, true)
      assert.equal(event.stopped, true, 'the key cannot reach composer submission handlers')
      assert.equal(harness.insertions.length, 1)
      assert.equal(harness.insertions[0].text, prediction, 'the insertion receives all lines and blank paragraphs')
      const accepted = harness.feedback.filter(item => item.action === 'accepted')
      assert.equal(accepted.length, 1)
      assert.equal(accepted[0].text, prediction)
      assert.equal(accepted[0].turnSeq, 42)
    } finally {
      harness.runtime.cleanupAll()
    }
  })
}

test('mounting reports a heartbeat so the host can see the bundle loaded', async () => {
  const harness = await mountOverlay()
  assert.ok(harness.feedback.some((item) => item.action === 'mounted'), 'a mounted overlay announces itself')
})

test('the ghost anchors on the editor first line box', async () => {
  // Lexical keeps the caret line inside a paragraph; its rect is the truth.
  const harness = await mountOverlay({ firstLine: { left: 460, top: 690, width: 640, right: 1100 } })
  const shown = harness.feedback.find((item) => item.action === 'shown')
  assert.ok(shown, 'a visible prediction reports itself once')
  assert.equal(shown.box.left, 460, 'left follows the paragraph, not the padding guess')
  assert.equal(shown.box.top, 690, 'top follows the paragraph line box')
  assert.equal(shown.box.width, 1121 - 12 - 460, 'width stops at the editor content edge')
  assert.equal(shown.box.viewportHeight, 798)
})

test('the ghost falls back to padding math when no line box exists', async () => {
  const harness = await mountOverlay()
  const shown = harness.feedback.find((item) => item.action === 'shown')
  assert.equal(shown.box.left, 435 + 12)
  assert.equal(shown.box.top, 676 + 10)
  assert.equal(shown.box.width, 686 - 24)
})

test('the ghost uses local coordinates inside a translated and scaled composer', async () => {
  const harness = await mountOverlay({
    firstLine: { left: 460, top: 690, width: 640, right: 1100 },
    anchorRect: { left: 420, top: 650, width: 0.8, height: 0.5 },
  })
  const ghost = harness.repaint().props.children[0]
  assert.equal(ghost.props.style.position, 'absolute')
  assert.equal(ghost.props.style.left, '50px')
  assert.equal(ghost.props.style.top, '80px')
  assert.equal(Number.parseFloat(ghost.props.style.width), (1121 - 12 * 0.8 - 460) / 0.8)
})

test('a prediction is reported once, not once per poll', async () => {
  const harness = await mountOverlay()
  // Extra paint cycles emulate the 700 ms poll returning the same revision.
  for (let index = 0; index < 4; index += 1) {
    harness.repaint()
    await flushMicrotasks()
  }
  assert.equal(harness.feedback.filter((item) => item.action === 'shown').length, 1)
  assert.equal(harness.feedback.filter((item) => item.action === 'dismissed').length, 0)
})

test('a composer menu keeps Tab for itself', async () => {
  const harness = await mountOverlay({ menuOpen: true })
  const event = harness.pressTab()
  assert.equal(harness.insertions.length, 0)
  assert.equal(event.prevented, false)
  assert.equal(harness.feedback.some((item) => item.action === 'shown'), false, 'menus hide the ghost as well as blocking acceptance')
  assert.equal(harness.card.hasAttribute('data-dsh-pp-active'), false)
})

test('a key another handler already claimed is respected', async () => {
  const harness = await mountOverlay()
  const event = harness.pressTab({ defaultPrevented: true })
  assert.equal(harness.insertions.length, 0)
  assert.equal(event.prevented, false)
})

test('a mounted but closed menu popover does not block Tab', async () => {
  const harness = await mountOverlay({ staleMenu: true })
  const event = harness.pressTab()
  assert.equal(harness.insertions.length, 1, 'zero-height menus do not own the keyboard')
  assert.equal(event.prevented, true)
})

test('the composer editor is preferred over another editable in the card', async () => {
  const harness = await mountOverlay({ decoyEditor: true, firstLine: { left: 460, top: 690, width: 640, right: 1100 } })
  const shown = harness.feedback.find((item) => item.action === 'shown')
  assert.equal(shown.box.left, 460, 'geometry follows the composer, not the decoy at left=10')
  assert.equal(harness.pressTab().prevented, true)
})

test('Tab on plain chrome preserves keyboard focus traversal', async () => {
  const harness = await mountOverlay({ focusEditor: false })
  const button = createElement('button')
  harness.card.appendChild(button)
  harness.sandbox.document.activeElement = button
  const event = harness.pressTab({ target: button })
  assert.equal(harness.insertions.length, 0)
  assert.equal(event.prevented, false)
})

test('Tab inside another text surface is left alone', async () => {
  const harness = await mountOverlay()
  const input = createElement('input')
  harness.card.appendChild(input)
  harness.sandbox.document.activeElement = input
  const event = harness.pressTab({ target: input })
  assert.equal(harness.insertions.length, 0)
  assert.equal(event.prevented, false)
  harness.sandbox.document.activeElement = harness.editor
})

test('Tab inside an open dialog keeps its own handling', async () => {
  const harness = await mountOverlay()
  const dialog = createElement('div')
  dialog.setAttribute('role', 'dialog')
  const button = createElement('button')
  dialog.appendChild(button)
  harness.card.appendChild(dialog)
  harness.sandbox.document.activeElement = button
  const event = harness.pressTab({ target: button })
  assert.equal(harness.insertions.length, 0)
  assert.equal(event.prevented, false)
  harness.sandbox.document.activeElement = harness.editor
})

test('modified Tab is never intercepted', async () => {
  const harness = await mountOverlay()
  const shifted = harness.pressTab({ shift: true })
  assert.equal(harness.insertions.length, 0)
  assert.equal(shifted.prevented, false)
  const meta = harness.pressTab({ meta: true })
  assert.equal(harness.insertions.length, 0)
  assert.equal(meta.prevented, false)
})

test('Space fills the draft on a touch keyboard', async () => {
  const harness = await mountOverlay({ touch: true })
  const event = harness.pressSpace()

  assert.equal(harness.insertions.length, 1, 'the composer is asked for exactly one insertion')
  assert.equal(harness.insertions[0].text, '跑一下测试吧')
  assert.equal(event.prevented, true, 'the space character itself is suppressed')
  assert.equal(event.stopped, true)

  const accepted = harness.feedback.find((item) => item.action === 'accepted')
  assert.ok(accepted, 'acceptance is reported')
  assert.equal(accepted.text, '跑一下测试吧')
  assert.equal(accepted.turnSeq, 42)
})

test('a soft keyboard shift on Space does not block acceptance', async () => {
  // Some soft keyboards report their own shift state on Space.
  const harness = await mountOverlay({ touch: true })
  const event = harness.pressSpace({ shift: true })

  assert.equal(harness.insertions.length, 1, 'shift reported by the soft keyboard is not a chord')
  assert.equal(event.prevented, true)
})

test('Shift+Space on a desktop keyboard still types a space', async () => {
  const harness = await mountOverlay()
  const event = harness.pressSpace({ shift: true })

  assert.equal(harness.insertions.length, 0)
  assert.equal(event.prevented, false)
})

test('Space on a desktop keyboard is left alone', async () => {
  const harness = await mountOverlay()
  const event = harness.pressSpace()

  assert.equal(harness.insertions.length, 0, 'the desktop keeps Tab and ArrowRight as its accept keys')
  assert.equal(event.prevented, false)
  assert.equal(harness.feedback.some((item) => item.action === 'blocked'), false)
})

test('the legacy Spacebar key name fills on touch', async () => {
  const harness = await mountOverlay({ touch: true })
  const event = harness.pressSpace({ key: 'Spacebar' })

  assert.equal(harness.insertions.length, 1)
  assert.equal(event.prevented, true)
})

test('Space is left to the composer while a draft exists', async () => {
  const harness = await mountOverlay({ draft: '我正在写', touch: true })
  const before = harness.feedback.length
  const event = harness.pressSpace()

  assert.equal(harness.insertions.length, 0)
  assert.equal(event.prevented, false)
  assert.equal(harness.feedback.length, before, 'typing stays out of the overlay audit')
})

test('a refused accept is still reported for Tab', async () => {
  const harness = await mountOverlay({ focusEditor: false })
  const button = createElement('button')
  harness.card.appendChild(button)
  harness.sandbox.document.activeElement = button
  harness.pressTab({ target: button })

  const blocked = harness.feedback.find((item) => item.action === 'blocked')
  assert.ok(blocked, 'Tab keeps its diagnostics')
  assert.equal(blocked.reason, 'focus-elsewhere')
})

test('Alt, Ctrl and Meta keep Space for themselves', async () => {
  for (const modifier of ['alt', 'ctrl', 'meta']) {
    const harness = await mountOverlay({ touch: true })
    const event = harness.pressSpace({ [modifier]: true })
    assert.equal(harness.insertions.length, 0, modifier)
    assert.equal(event.prevented, false, modifier)
    assert.equal(harness.feedback.some((item) => item.action === 'blocked'), false, modifier)
  }
})

test('Space outside the composer stays a normal keypress', async () => {
  const harness = await mountOverlay({ focusEditor: false, touch: true })
  const button = createElement('button')
  harness.card.appendChild(button)
  harness.sandbox.document.activeElement = button
  const event = harness.pressSpace({ target: button })

  assert.equal(harness.insertions.length, 0)
  assert.equal(event.prevented, false, 'page scrolling and focus traversal keep working')
  assert.equal(harness.feedback.some((item) => item.action === 'blocked'), false,
    'an ordinary space is not audited as a blocked accept')
})

test('a Space flagged as IME-handled still fills on touch', async () => {
  // iOS Chrome reports keyCode 229 for the first key after focus even with an
  // empty draft; the key event is a placeholder, not a composition.
  const harness = await mountOverlay({ touch: true })
  const event = harness.pressSpace({ keyCode: 229 })

  assert.equal(harness.insertions.length, 1)
  assert.equal(event.prevented, true)
  assert.equal(event.stopped, true)
})

test('the character of an IME-flagged Space is swallowed if it still arrives', async () => {
  const harness = await mountOverlay({ touch: true })
  harness.pressSpace({ keyCode: 229 })

  const beforeInput = {
    data: ' ',
    inputType: 'insertText',
    prevented: false,
    preventDefault() {
      beforeInput.prevented = true
    },
  }
  for (const handler of harness.editor.listeners.beforeinput ?? []) handler(beforeInput)
  assert.equal(beforeInput.prevented, true, 'the stray space must not land after the fill')
})

test('the IME guard swallows only one character', async () => {
  const harness = await mountOverlay({ touch: true })
  harness.pressSpace({ keyCode: 229 })

  const dispatch = () => {
    const event = {
      data: ' ',
      inputType: 'insertText',
      prevented: false,
      preventDefault() { event.prevented = true },
    }
    for (const handler of harness.editor.listeners.beforeinput ?? []) handler(event)
    return event
  }
  assert.equal(dispatch().prevented, true, 'the stray character is swallowed once')
  assert.equal(dispatch().prevented, false, 'the listener is gone after that one character')
})

test('the IME guard leaves other input alone', async () => {
  const harness = await mountOverlay({ touch: true })
  harness.pressSpace({ keyCode: 229 })

  const event = {
    data: 'a',
    inputType: 'insertText',
    prevented: false,
    preventDefault() { event.prevented = true },
  }
  for (const handler of harness.editor.listeners.beforeinput ?? []) handler(event)
  assert.equal(event.prevented, false, 'only the Space character is swallowed')
})

test('an IME-flagged Space on a desktop is ignored', async () => {
  const harness = await mountOverlay()
  const event = harness.pressSpace({ keyCode: 229 })

  assert.equal(harness.insertions.length, 0)
  assert.equal(event.prevented, false)
})

test('an IME-flagged Ctrl+Space is still a chord', async () => {
  const harness = await mountOverlay({ touch: true })
  const event = harness.pressSpace({ keyCode: 229, ctrl: true })

  assert.equal(harness.insertions.length, 0)
  assert.equal(event.prevented, false)
})

test('a composing Space is still left to the input method', async () => {
  const harness = await mountOverlay({ touch: true })
  const composing = {
    key: ' ',
    keyCode: 229,
    shiftKey: false,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    repeat: false,
    isComposing: true,
    target: harness.editor,
    prevented: false,
    stopped: false,
    preventDefault() { composing.prevented = true },
    stopImmediatePropagation() { composing.stopped = true },
  }
  for (const handler of harness.sandbox.window.listeners.keydown ?? []) handler(composing)

  assert.equal(harness.insertions.length, 0)
  assert.equal(composing.prevented, false)
})

test('an IME-flagged non-Space key is still ignored', async () => {
  const harness = await mountOverlay({ touch: true })
  const event = harness.pressKey('a', { keyCode: 229 })

  assert.equal(harness.insertions.length, 0)
  assert.equal(event.prevented, false)
})

test('the touch hint names Space instead of Tab', async () => {
  const harness = await mountOverlay({ touch: true })
  const [ghost, announcement] = harness.repaint().props.children
  assert.equal(ghost.props.children[1].props.children, '空格填入')
  assert.match(announcement.props.children, /按空格填入草稿/)
  assert.doesNotMatch(announcement.props.children, /Esc/, 'a soft keyboard has no Escape key')
})

test('other keys reach the composer untouched', async () => {
  const harness = await mountOverlay()
  for (const key of ['Enter', 'ArrowLeft', 'ArrowDown']) {
    const event = harness.pressKey(key)
    assert.equal(event.prevented, false, key)
    assert.equal(event.stopped, false, key)
  }
  assert.equal(harness.insertions.length, 0)
})

test('ArrowRight accepts like Codex does', async () => {
  const harness = await mountOverlay()
  const event = harness.pressKey('ArrowRight')
  assert.equal(harness.insertions.length, 1)
  assert.equal(event.prevented, true)
})

test('a non-empty draft keeps the ghost hidden and Tab alone', async () => {
  const harness = await mountOverlay({ draft: '我正在写' })
  const event = harness.pressTab()
  assert.equal(harness.insertions.length, 0)
  assert.equal(event.prevented, false)
  assert.equal(harness.feedback.filter((item) => item.action === 'shown').length, 0)
  assert.ok(harness.feedback.some((item) => item.action === 'mounted'), 'the overlay still announces itself')
})

test('the DSH sending phase keeps an empty draft locked against prediction acceptance', async () => {
  const harness = await mountOverlay({ inputPhase: 'sending' })
  assert.equal(harness.repaint().props.children[0], null)
  const event = harness.pressTab()
  assert.equal(event.prevented, false)
  assert.equal(harness.insertions.length, 0)
})

test('an inactive composer explains itself instead of staying silent', async () => {
  const harness = await mountOverlay({ draft: '我正在写' })
  // Fire the 5 s inactivity timer the client scheduled.
  harness.fireTimers()
  await flushMicrotasks()
  const report = harness.feedback.find((item) => item.action === 'inactive')
  assert.ok(report, 'an inactive composer reports why')
  assert.equal(report.draftChars, 4)
  assert.equal(report.phase, 'plain')
})

test('a running session hides the old guess before another host poll', async () => {
  const harness = await mountOverlay({ sessionState: { running: true, openState: 'open' } })
  assert.equal(harness.feedback.some(item => item.action === 'shown'), false)
  assert.equal(harness.pressTab().prevented, false)
})

test('plan mode suppresses predictions through the actual projection shape', async () => {
  const harness = await mountOverlay({ planState: { active: true, pending: false } })
  assert.equal(harness.feedback.some(item => item.action === 'shown'), false)
  assert.equal(harness.pressTab().prevented, false)
})

test('editability is rechecked synchronously, not just by the observer', async () => {
  const harness = await mountOverlay()
  harness.editor.setAttribute('contenteditable', 'false')
  harness.pressTab()
  assert.equal(harness.insertions.length, 0)
})

for (const stalledStage of ['fetch', 'body']) {
  test(`a stalled ${stalledStage} times out, clears the suggestion and recovers`, async () => {
    const harness = await mountOverlay()
    const originalFetch = harness.sandbox.fetch
    let signal
    harness.sandbox.fetch = (url, init) => {
      if (!String(url).includes('/state')) return originalFetch(url, init)
      signal = init.signal
      const stalled = new Promise(() => {})
      return stalledStage === 'fetch' ? stalled : Promise.resolve({ ok: true, json: () => stalled })
    }
    harness.fireTimers(700)
    await flushMicrotasks(20)
    assert.equal(signal.aborted, false)
    harness.fireTimers(5000)
    await flushMicrotasks(20)
    harness.repaint()
    assert.equal(signal.aborted, true)
    assert.equal(harness.pressTab().prevented, false)
    assert.ok(harness.pendingTimers().includes(1400))

    let revision
    harness.sandbox.fetch = (url, init) => {
      if (String(url).includes('/state')) revision = new URL(url, 'http://localhost').searchParams.get('rev')
      return originalFetch(url, init)
    }
    harness.fireTimers(1400)
    await flushMicrotasks(20)
    harness.repaint()
    harness.repaint()
    assert.equal(revision, '-1')
    assert.equal(harness.pressTab().prevented, true)
    assert.ok(harness.pendingTimers().includes(700))
    assert.ok(!harness.pendingTimers().includes(5000))
    harness.runtime.cleanupAll()
  })
}

test('unmount cancels the pending poll without scheduling another', async () => {
  const harness = await mountOverlay()
  const originalFetch = harness.sandbox.fetch
  let signal
  harness.sandbox.fetch = (url, init) => {
    if (!String(url).includes('/state')) return originalFetch(url, init)
    signal = init.signal
    return new Promise(() => {})
  }
  harness.fireTimers(700)
  harness.runtime.cleanupAll()
  await flushMicrotasks(20)
  assert.equal(signal.aborted, true)
  assert.deepEqual(harness.pendingTimers(), [])
})

test('suggestions have a persistent accessible description and Escape restores Tab navigation', async () => {
  const harness = await mountOverlay({ describedBy: 'existing-help' })
  const [ghost, announcement] = harness.repaint().props.children
  assert.equal(ghost.props['aria-hidden'], 'true')
  assert.equal(announcement.props.role, 'status')
  assert.equal(announcement.props['aria-live'], 'polite')
  assert.match(announcement.props.children, /跑一下测试吧/)
  assert.match(announcement.props.children, /Tab.*Esc/)
  assert.equal(harness.editor.getAttribute('aria-describedby'), `existing-help ${announcement.props.id}`)
  assert.equal(harness.repaint().props.children[1].props.children, announcement.props.children)

  assert.equal(harness.pressKey('Escape').prevented, true)
  harness.repaint()
  harness.repaint()
  assert.equal(harness.pressTab().prevented, false)
  assert.equal(harness.insertions.length, 0)
  assert.equal(harness.repaint().props.children[1].props.children, '')
  assert.equal(harness.editor.getAttribute('aria-describedby'), 'existing-help')

  harness.fireTimers(700)
  await flushMicrotasks(20)
  harness.repaint()
  assert.equal(harness.pressTab().prevented, false, 'same-turn polling must not revive a dismissed suggestion')
  harness.stateResponse.turnSeq++
  harness.stateResponse.rev++
  harness.fireTimers(700)
  await flushMicrotasks(20)
  harness.repaint()
  harness.repaint()
  assert.equal(harness.pressTab().prevented, true, 'a new turn may suggest again')
  harness.editor.setAttribute('aria-describedby', `${harness.editor.getAttribute('aria-describedby')} newer-help`)
  harness.runtime.cleanupAll()
  assert.equal(harness.editor.getAttribute('aria-describedby'), 'existing-help newer-help')
})
