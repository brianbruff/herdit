// A second, live view of a Herdr pane. Watching never resizes or takes over the real one.
import { Terminal } from './xterm/xterm.mjs'
import { BASE } from './ansi.js'
import { keyToInput } from './keys.js'

const NAMES = ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white']
const theme = {
  background: '#000000', foreground: '#c7c7c7', cursor: '#c7c7c7', selectionBackground: '#5AA9FF66',
  ...Object.fromEntries(BASE.map((c, i) => [i < 8 ? NAMES[i] : `bright${NAMES[i - 8][0].toUpperCase()}${NAMES[i - 8].slice(1)}`, c])),
}
const FONT = 12

let live = null

function open(pane, send) {
  const host = document.createElement('div')
  host.className = 'terminal'
  host.innerHTML = `<div class="head"><h2>Terminal</h2><span class="mono muted"></span><span class="small muted" role="status"></span>
    <button type="button" class="chip right" data-full>Fill window</button></div><div class="screen"></div>`
  const [label, status] = host.querySelectorAll('.head span')
  const screen = host.querySelector('.screen')
  label.textContent = `· ${pane.id}`

  const term = new Terminal({
    cols: pane.cols, rows: pane.rows, scrollback: 0, fontSize: FONT, theme, cursorBlink: true,
    fontFamily: '"MesloLGS NF", "JetBrains Mono", ui-monospace, monospace',
  })
  const source = new EventSource(`/api/terminal?${new URLSearchParams({ pane: pane.id, cols: pane.cols, rows: pane.rows })}`)
  const typing = () => host.contains(document.activeElement)
  const say = problem => { status.textContent = problem ?? (typing() ? 'typing goes to this pane' : 'click to type') }

  // One request at a time, so keys arrive in order.
  let queue = [], busy = false
  async function type(item) {
    queue.push(item)
    if (busy) return
    busy = true
    while (queue.length) {
      const input = queue
      queue = []
      if (!await send({ pane: pane.id, input })) queue = [] // do not replay keys after a failure
    }
    busy = false
  }

  // Keep the cursor in sight, but only when it moves, so you can still look around.
  // The 7 rows leave room for the status lines agents draw under their prompt.
  let last = ''
  function follow() {
    const { cursorX, cursorY } = term.buffer.active
    if (last === `${cursorX},${cursorY}`) return
    last = `${cursorX},${cursorY}`
    const grid = host.querySelector('.xterm-screen')
    const w = grid.offsetWidth / term.cols, h = grid.offsetHeight / term.rows
    const x = cursorX * w, y = cursorY * h
    if (y < screen.scrollTop || y + 7 * h > screen.scrollTop + screen.clientHeight) screen.scrollTop = y + 7 * h - screen.clientHeight
    if (x < screen.scrollLeft || x + 4 * w > screen.scrollLeft + screen.clientWidth) screen.scrollLeft = x + 4 * w < screen.clientWidth ? 0 : x - screen.clientWidth / 2
  }

  source.onmessage = ({ data }) => {
    const frame = JSON.parse(data)
    if (frame.type === 'terminal.closed') { source.close(); say('this pane closed'); return }
    if (frame.type !== 'terminal.frame') return
    term.write(Uint8Array.from(atob(frame.bytes), c => c.charCodeAt(0)), follow)
  }
  source.onopen = () => say()
  source.onerror = () => say('lost the pane, trying again…')

  term.attachCustomKeyEventHandler(e => {
    const input = keyToInput(e)
    if (!input) return true
    e.preventDefault()
    e.stopPropagation() // Ctrl+K belongs to the pane here, not to search
    if (e.type === 'keydown') type(input)
    return false
  })
  term.onData(text => { if (typing()) type({ text }) })
  // Ours instead of xterm's, because only Herdr knows if the app in the pane understands pasted blocks.
  host.addEventListener('paste', e => {
    e.preventDefault()
    e.stopPropagation()
    const paste = e.clipboardData.getData('text/plain')
    if (paste) type({ paste })
  }, true)
  host.addEventListener('focusin', () => say())
  host.addEventListener('focusout', () => setTimeout(say))

  const full = host.querySelector('[data-full]')
  const fit = () => {
    const on = host.classList.contains('full')
    full.textContent = on ? 'Back to page' : 'Fill window'
    // A character is about 0.6 of the font size wide. Below 8px is not readable, so scroll instead.
    term.options.fontSize = on ? Math.max(8, Math.min(14, Math.floor((innerWidth - 40) / term.cols / 0.602 * 2) / 2)) : FONT
    last = ''
    setTimeout(follow, 50)
  }
  full.onclick = () => { host.classList.toggle('full'); fit(); term.focus() }
  const resized = new ResizeObserver(fit)
  resized.observe(screen)

  return {
    host, screen, term, typing, pane, opened: false,
    close() { source.close(); resized.disconnect(); term.dispose(); host.remove() },
  }
}

// Redrawing the page lifts the terminal out for a moment. This puts focus and scroll back.
export function holdTerminal() {
  if (!live) return () => {}
  const { screen, term, typing } = live
  const was = { typing: typing(), x: screen.scrollLeft, y: screen.scrollTop, live }
  return () => {
    if (was.live !== live) return
    if (was.typing && !typing()) term.focus()
    screen.scrollTo(was.x, was.y)
  }
}

export function showTerminal(slot, pane, send) {
  const same = live && pane && live.pane.id === pane.id && live.pane.cols === pane.cols && live.pane.rows === pane.rows
  const full = live?.host.classList.contains('full') && live.pane.id === pane?.id
  if (live && !same) { live.close(); live = null }
  if (!slot || !pane) return
  live ??= open(pane, send)
  if (live.host.parentNode !== slot) slot.append(live.host)
  if (!live.opened) {
    live.opened = true
    live.term.open(live.screen)
    if (full) live.host.querySelector('[data-full]').click()
  }
}
