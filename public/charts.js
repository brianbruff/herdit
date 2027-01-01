// Small charts as HTML strings. Hover uses CSS only, so charts survive a redraw.
import { esc } from './ansi.js'

// Share of a whole. Draws nothing for zero, because a round cap would leave a dot.
export function ring(n, total, color, size = 76) {
  const pct = total ? Math.round(n / total * 100) : 0
  return `<svg class="ring" width="${size}" height="${size}" viewBox="0 0 76 76" role="img" aria-label="${pct}%">
    <circle cx="38" cy="38" r="32" stroke="var(--track)"/>
    ${n ? `<circle cx="38" cy="38" r="32" stroke="var(${color})" pathLength="100" stroke-dasharray="${pct} 100" transform="rotate(-90 38 38)"/>` : ''}
    <text x="38" y="43">${pct}%</text></svg>`
}

// parts: [[count, color, name]], drawn against max.
export const track = (parts, max) => `<div class="track">${parts.filter(([n]) => n > 0).map(([n, color]) =>
  `<i style="width:${Math.round(n / max * 1000) / 10}%;background:var(${color})"></i>`).join('')}</div>`

// rows: { label, value, note, href, title, parts }
export function bars(rows, max = Math.max(1, ...rows.map(r => r.parts.reduce((sum, [n]) => sum + n, 0)))) {
  return rows.map(r => {
    const tag = r.href ? 'a' : 'div'
    return `<${tag} class="meter" ${r.href ? `href="${esc(r.href)}"` : ''} title="${esc(r.title ?? '')}">
      <div class="top"><span class="name cut">${esc(r.label)}</span><strong>${esc(r.value)}</strong></div>
      ${track(r.parts, max)}${r.note ? `<div class="muted small cut">${esc(r.note)}</div>` : ''}</${tag}>`
  }).join('')
}

// Whole, round steps with the top at or above the highest value.
export function ticks(max) {
  const step = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000].find(s => s * 4 >= max) ?? Math.ceil(max / 4)
  const top = Math.max(1, Math.ceil(max / step))
  return Array.from({ length: top + 1 }, (_, i) => i * step)
}

// days: [['2027-01-01', 3], …]
export function trend(days, unit) {
  const marks = ticks(Math.max(...days.map(([, n]) => n)))
  const top = marks.at(-1)
  const x = i => i / (days.length - 1) * 100
  const y = n => 100 - n / top * 100
  const peak = days.findIndex(([, n]) => n && n === Math.max(...days.map(([, m]) => m)))
  const line = days.map(([, n], i) => `${x(i).toFixed(2)},${y(n).toFixed(2)}`).join(' ')
  const name = day => new Date(`${day}T12:00`).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
  const count = n => `${n} ${unit}${n === 1 ? '' : 's'}`
  return `<div class="trend" role="img" aria-label="${esc(days.map(([d, n]) => `${name(d)}: ${n}`).join(', '))}">
    ${marks.map(n => `<div class="grid" style="top:${y(n)}%"><span>${n}</span></div>`).join('')}
    <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
      <polygon points="0,100 ${line} 100,100"/><polyline points="${line}"/></svg>
    ${days.map(([d, n], i) => `<div class="day ${i === peak ? 'peak' : ''}" style="left:${x(i)}%;width:${100 / (days.length - 1)}%">
      <b style="top:${y(n)}%"></b><em class="${i > days.length / 2 ? 'left' : ''}" style="top:${y(n)}%"><strong>${count(n)}</strong> ${name(d)}</em>
      ${(days.length - 1 - i) % 3 ? '' : `<span>${name(d)}</span>`}</div>`).join('')}</div>`
}
