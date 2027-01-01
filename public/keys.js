// Key names that Herdr encodes for whatever app runs in the pane.
const NAMED = {
  Enter: 'enter', Escape: 'esc', Tab: 'tab', Backspace: 'backspace',
  ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down', ' ': 'space', '+': 'plus',
}
// Herdr has no names for these, so send what a terminal would.
const RAW = { Home: '\x1b[H', End: '\x1b[F', Delete: '\x1b[3~', PageUp: '\x1b[5~', PageDown: '\x1b[6~' }

// Returns null for plain text and ⌘ shortcuts. Those are left to xterm and the app.
export function keyToInput(e) {
  if (e.metaKey || e.isComposing || e.keyCode === 229) return null
  if (RAW[e.key]) return { text: RAW[e.key] }
  const printable = e.key.length === 1
  if (printable ? !e.ctrlKey : !NAMED[e.key] && !/^F\d+$/.test(e.key)) return null
  const mods = [e.ctrlKey && 'ctrl', e.altKey && 'alt', e.shiftKey && 'shift'].filter(Boolean)
  return { key: [...mods, NAMED[e.key] ?? e.key.toLowerCase()].join('+') }
}
