// Turns terminal text with colour codes into safe HTML.
export const esc = s => String(s ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`)

// The 16 base colours of the default iTerm profile here. The rest of the 256 are standard.
export const BASE = ['#14191e', '#b43c2a', '#00c200', '#c7c400', '#2744c7', '#c040be', '#00c5c7', '#c7c7c7',
  '#686868', '#dd7975', '#58e790', '#ece100', '#a7abf2', '#e17ee1', '#60fdff', '#ffffff']
const rgb = (...c) => `rgb(${c.map(Number).join(',')})`
function color(n) {
  if (n < 16) return BASE[n]
  if (n > 231) return rgb(...Array(3).fill(8 + (n - 232) * 10))
  const level = i => i && 55 + i * 40
  n -= 16
  return rgb(level(Math.floor(n / 36)), level(Math.floor(n / 6) % 6), level(n % 6))
}

function apply(style, codes) {
  for (let i = 0; i < codes.length; i++) {
    const c = codes[i]
    if (c === 0) style = {}
    else if (c === 1) style.bold = true
    else if (c === 2) style.dim = true
    else if (c === 3) style.italic = true
    else if (c === 4) style.underline = true
    else if (c === 7) style.inverse = true
    else if (c === 22) style.bold = style.dim = false
    else if (c === 23) style.italic = false
    else if (c === 24) style.underline = false
    else if (c === 27) style.inverse = false
    else if (c === 38 || c === 48) {
      const key = c === 38 ? 'fg' : 'bg'
      if (codes[i + 1] === 5) { style[key] = color(codes[i + 2]); i += 2 }
      else if (codes[i + 1] === 2) { style[key] = rgb(...codes.slice(i + 2, i + 5)); i += 4 }
    }
    else if (c === 39) style.fg = null
    else if (c === 49) style.bg = null
    else if (c >= 30 && c <= 37) style.fg = color(c - 30)
    else if (c >= 40 && c <= 47) style.bg = color(c - 40)
    else if (c >= 90 && c <= 97) style.fg = color(c - 82)
    else if (c >= 100 && c <= 107) style.bg = color(c - 92)
  }
  return style
}

function css(s) {
  const [fg, bg] = s.inverse ? [s.bg ?? '#000', s.fg ?? '#c7c7c7'] : [s.fg, s.bg]
  return [fg && `color:${fg}`, bg && `background:${bg}`, s.bold && 'font-weight:700', s.dim && 'opacity:.6',
    s.italic && 'font-style:italic', s.underline && 'text-decoration:underline'].filter(Boolean).join(';')
}

export function ansiToHtml(text) {
  let style = {}
  // Odd parts are escape codes. Anything that is not a colour code is dropped.
  return text.replaceAll('\r\n', '\n').split(/(\x1b\[[\x20-\x3f]*[\x40-\x7e]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\))/).map((part, i) => {
    if (i % 2) {
      const codes = /^\x1b\[([\d;]*)m$/.exec(part)
      if (codes) style = apply(style, codes[1].split(';').map(Number))
      return ''
    }
    const look = part && css(style)
    return look ? `<span style="${look}">${esc(part)}</span>` : esc(part)
  }).join('')
}
