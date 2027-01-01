import { ansiToHtml, esc } from './ansi.js'
import { holdTerminal, showTerminal } from './terminal.js'

const $ = id => document.getElementById(id)
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`
const now = () => Date.now() / 1000
const DAY = 86400

const STATUS = {
  blocked: { icon: '▲', color: 'amber', label: 'waiting', fill: '--amber' },
  working: { icon: '●', color: 'blue', label: 'working', fill: '--blue' },
  done: { icon: '✓', color: 'green', label: 'done', fill: '--green' },
  idle: { icon: '○', color: 'muted', label: 'idle', fill: '--muted' },
  unknown: { icon: '?', color: 'muted', label: 'unknown', fill: '--muted' },
  none: { icon: '■', color: 'muted', label: 'no agent', fill: '--none' },
}
const RANK = Object.keys(STATUS)
const KINDS = ['claude', 'codex', 'opencode', 'gemini', 'cursor', 'copilot', 'pi', 'amp']

function ago(t) {
  if (!t) return '—'
  const s = now() - t
  return s < 60 ? 'now' : s < 3600 ? `${Math.floor(s / 60)} min` : s < DAY ? `${Math.floor(s / 3600)} h` : `${Math.floor(s / DAY)} d`
}
// Without an exact start we only know it has been at least this long.
const waited = p => p.since ? (ago(p.since) + (p.exact ? '' : '+')).replace('now+', 'now') : '—'
const badge = (s, text = STATUS[s].label) => `<span class="${STATUS[s].color}">${STATUS[s].icon} ${esc(text)}</span>`
const button = (act, label, data = {}, cls = '') => `<button type="button" class="chip ${cls}" data-act="${act}" ${
  Object.entries(data).map(([k, v]) => `data-${k}="${esc(v)}"`).join(' ')}>${label}</button>`

// ---- Data ----

let state, cleanup, detail
const selected = new Map() // "root\nbranch" -> row
const toggled = new Map() // project root -> open or closed by hand

async function api(path, body) {
  const res = await fetch(`/api/${path}`, body && {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
  const data = await res.json()
  if (!res.ok) throw new Error(data.error)
  return data
}

// The address holds the view and the filters, so links and Bookmarks can open any view.
function route() {
  const [view, query] = location.hash.replace(/^#\/?/, '').split('?')
  return { view: TITLES[view] ? view : 'overview', f: Object.fromEntries(new URLSearchParams(query)) }
}
const link = (view, f = {}) => {
  const q = new URLSearchParams(Object.entries(f).filter(([, v]) => v)).toString()
  return `#/${view}${q ? `?${q}` : ''}`
}
const TITLES = {
  overview: 'Overview', projects: 'Projects & worktrees', agents: 'Agents', waiting: 'Waiting queue',
  cleanup: 'Branch cleanup', worktree: 'Worktree',
}

let problem = {}
function report(source, error) {
  problem[source] = error?.message
  const text = Object.values(problem).filter(Boolean)[0]
  $('problem').hidden = !text
  $('problem').textContent = text ? `${text}. Showing the last good data, trying again…` : ''
}
const load = (source, path, store) => api(path).then(d => { store(d); report(source) }, e => report(source, e))

const loadState = () => load('state', 'state', d => { state = d })
function loadDetail() {
  const { view, f } = route()
  if (view !== 'worktree') { report('detail'); return }
  return load('detail', `worktree?path=${encodeURIComponent(f.path)}`, d => { if (route().f.path === f.path) detail = { ...d, path: f.path } })
}
function loadCleanup() {
  const stale = route().f.stale || 30
  return load('cleanup', `cleanup?stale=${stale}`, d => {
    cleanup = d
    // Forget ticks for branches that moved or may no longer be deleted.
    for (const [key, old] of selected) {
      const row = d.find(r => keyOf(r) === key)
      if (row?.sha === old.sha && row.bucket !== 'keep') selected.set(key, row)
      else selected.delete(key)
    }
  })
}
const keyOf = r => `${r.root}\n${r.branch}`

// A hidden tab rests, but still gets its first load.
const refresh = async () => { await Promise.all([loadState(), loadDetail()]); render() }
async function poll() {
  if (!document.hidden || !state) await refresh()
  setTimeout(poll, 3000)
}
async function pollCleanup() {
  if (!document.hidden || !cleanup) { await loadCleanup(); render() }
  setTimeout(pollCleanup, 60_000)
}

// ---- Filters ----

const agents = () => state.panes.filter(p => p.agent)
const treeStatus = t => RANK.find(s => agents().some(p => p.path === t.path && p.status === s)) ?? 'none'
const projectName = root => state.projects.find(p => p.root === root)?.name
const allTrees = () => state.projects.flatMap(p => p.worktrees.map(t => ({ ...t, root: p.root, project: p.name, status: treeStatus(t) })))
const agentName = p => p.path ? `${projectName(p.root)} · ${p.branch ?? 'detached'}` : p.dir

const has = (q, ...text) => !q || text.join(' ').toLowerCase().includes(q.toLowerCase())
function keepTree(t, f, skipStatus) {
  const days = (now() - t.committed) / DAY
  return (!f.project || t.root === f.project)
    && (skipStatus || !f.status || t.status === f.status)
    && (!f.age || (f.age === 'day' ? days < 1 : f.age === 'week' ? days < 7 : days >= 30))
    && (!f.branch || (f.branch === 'dirty' ? t.dirty > 0 : f.branch === 'ahead' ? t.ahead > 0 : t.behind > 0))
    && (skipStatus || has(f.q, t.project, t.branch, t.path))
}
function keepAgent(p, f) {
  const t = p.path && allTrees().find(t => t.path === p.path)
  const status = !f.status || p.status === f.status || (f.status === 'needs' && ['blocked', 'done'].includes(p.status))
  return status && has(f.q, agentName(p), p.agent, p.note) && (t ? keepTree(t, f, true) : !f.project && !f.age && !f.branch)
}

const FILTERS = {
  project: ['Project: All', () => state.projects.map(p => [p.root, p.name])],
  status: ['Status: All', () => [...(route().view === 'agents' ? [['needs', 'needs me']] : []), ...RANK.map(s => [s, STATUS[s].label])]],
  age: ['Age: Any', () => [['day', 'under 1 day'], ['week', 'under 7 days'], ['month', '30 days or more']]],
  branch: ['Branch: Any', () => [['dirty', 'uncommitted changes'], ['ahead', 'ahead of base'], ['behind', 'behind base']]],
  stale: ['Stale after: 30 days', () => [['60', '60 days'], ['90', '90 days']]],
}
const VIEW_FILTERS = {
  overview: ['project', 'status', 'age', 'branch'], projects: ['project', 'status', 'age', 'branch'],
  agents: ['project', 'status', 'age', 'branch'], waiting: ['project'], cleanup: ['project', 'stale'], worktree: [],
}

// ---- Views ----

function agentRow(p) {
  const s = STATUS[p.status]
  const name = `<div class="name cut">${esc(agentName(p))}</div>`
  return `<div class="row">
    <div class="${s.color}" title="${s.label}">${s.icon}</div>
    <div class="cut">${p.path ? `<a href="${esc(link('worktree', { path: p.path }))}">${name}</a>` : name}
      <div class="muted small cut" title="${esc(p.note)}">${esc(p.agent)} · ${s.label}${p.note ? `: ${esc(p.note)}` : ''}</div></div>
    <div class="mono muted">${waited(p)}</div>
    ${p.status === 'blocked' ? button('reply', 'Reply', { pane: p.id }, 'amber') : button('focus', 'Open pane', { pane: p.id })}
  </div>`
}
const bySince = (a, b) => (a.since ?? 0) - (b.since ?? 0)
const queue = list => list.sort((a, b) => {
  const order = ['blocked', 'done', 'working', 'idle', 'unknown']
  return order.indexOf(a.status) - order.indexOf(b.status) || bySince(a, b)
})

const views = {
  overview(f) {
    const list = queue(agents().filter(p => keepAgent(p, f)))
    const trees = allTrees().filter(t => keepTree(t, f))
    const count = s => list.filter(p => p.status === s).length
    const oldest = list.find(p => p.status === 'blocked')
    const safe = cleanup?.filter(r => r.bucket === 'safe' && (!f.project || r.root === f.project)).length
    const card = (label, n, color, note, href) => `<a class="card pad" href="${esc(href)}" ${color === 'amber' && n ? 'style="border-color:var(--amber)"' : ''}>
      <div class="lbl">${label}</div><div class="mono big ${color}">${n}</div><div class="muted small">${note}</div></a>`
    const needs = list.filter(p => !['idle', 'unknown'].includes(p.status))
    const projects = state.projects.map(p => ({ ...p, trees: trees.filter(t => t.root === p.root) })).filter(p => p.trees.length)
    return `<div class="title"><h1>Overview</h1><span class="muted">${plural(state.projects.length, 'project')} · ${
      plural(allTrees().length, 'worktree')} · ${plural(agents().length, 'agent')}</span></div>
    <div class="cards">
      ${card('▲ Waiting on me', count('blocked'), 'amber', oldest ? `oldest ${waited(oldest)}` : 'nobody is stuck', link('waiting', { project: f.project }))}
      ${card('● Working', count('working'), 'blue', 'agents running', link('agents', { ...f, status: 'working' }))}
      ${card('✓ Done, unseen', count('done'), 'green', 'finished since you looked', link('agents', { ...f, status: 'done' }))}
      ${card('○ Idle', count('idle'), 'muted', 'ready for work', link('agents', { ...f, status: 'idle' }))}
      ${card('Safe to delete', safe ?? '…', '', 'merged, no worktree', link('cleanup', { project: f.project }))}
    </div>
    <div class="two">
      <section class="card"><div class="head"><h2>Needs you</h2><span class="muted small right">oldest wait first</span></div>
        ${needs.map(agentRow).join('') || '<div class="row"><span></span><span class="muted">Nothing needs you right now.</span></div>'}</section>
      <section class="card pad"><div class="title" style="margin-bottom:14px"><h2>Worktrees by project</h2></div>
        ${projects.map(p => {
          const parts = RANK.map(s => [s, p.trees.filter(t => t.status === s).length]).filter(([, n]) => n)
          const text = parts.map(([s, n]) => `${n} ${STATUS[s].label}`).join(', ')
          return `<a href="${esc(link('projects', { project: p.root }))}"><div style="display:flex" class="small"><span class="name">${esc(p.name)}</span>
            <span class="mono muted right">${p.trees.length}</span></div>
            <div class="bar" role="img" aria-label="${text}" title="${text}">${parts.map(([s, n]) => `<div style="flex:${n};background:var(${STATUS[s].fill})"></div>`).join('')}</div></a>`
        }).join('') || '<p class="muted">No worktrees match.</p>'}
        <div class="legend">${['blocked', 'working', 'done', 'idle', 'none'].map(s => badge(s)).join('')}</div></section>
    </div>`
  },

  projects(f) {
    const filtered = Object.values(f).some(Boolean)
    const all = allTrees()
    const shown = all.filter(t => keepTree(t, f))
    const rows = state.projects.filter(p => !filtered || shown.some(t => t.root === p.root)).map(p => {
      const trees = shown.filter(t => t.root === p.root)
      const open = toggled.get(p.root) ?? (filtered || trees.some(t => t.status !== 'none'))
      const counts = RANK.filter(s => s !== 'none').map(s => [s, trees.filter(t => t.status === s).length]).filter(([, n]) => n)
      return `<div class="tr project">
        <button type="button" class="twist" data-act="toggle" data-root="${esc(p.root)}" aria-expanded="${open}"><span class="muted">${open ? '▾' : '▸'}</span>
          <strong>${esc(p.name)}</strong> <span class="mono muted">· ${plural(trees.length, 'worktree')}</span></button>
        <div class="mono muted">${esc(p.base)}</div><div class="muted">—</div>
        <div>${p.error ? `<span class="red" title="${esc(p.error)}">git error: ${esc(p.error)}</span>` : counts.map(([s, n]) => badge(s, `${n} ${STATUS[s].label}`)).join(' ') || '<span class="muted">—</span>'}</div>
        <div class="mono muted">${ago(Math.max(0, ...trees.map(t => t.committed || 0)))}</div></div>
      ${!open ? '' : trees.map(t => {
        const here = agents().filter(a => a.path === t.path)
        return `<a class="tr sub" href="${esc(link('worktree', { path: t.path }))}">
          <div>${esc(t.path.split('/').pop())}${t.prunable ? ' <span class="muted">· folder gone</span>' : t.dirty ? ` <span class="muted">· ${t.dirty} uncommitted</span>` : ''}</div>
          <div class="mono">${esc(t.branch ?? 'detached')}</div>
          <div>${here.map(a => `${esc(a.agent)} · ${esc(a.id)}`).join(', ') || '<span class="muted">none</span>'}</div>
          <div>${badge(t.status)}</div><div class="mono muted">${ago(t.committed)}</div></a>`
      }).join('')}`
    }).join('')
    return `<div class="title"><h1>Projects &amp; worktrees</h1><span class="muted">Every git repo with an open Herdr pane</span></div>
      <div class="card" style="overflow:hidden"><div class="tr hd lbl"><div>Project / worktree</div><div>Branch</div><div>Agent</div><div>State</div><div>Last commit</div></div>${
        rows || '<div class="tr"><span class="muted">Nothing matches.</span></div>'}</div>
      <div class="muted small" style="display:flex"><span>Showing ${shown.length} of ${plural(all.length, 'worktree')}</span>${
        filtered ? '<a class="right blue" href="#/projects">Clear filters</a>' : ''}</div>`
  },

  agents(f) {
    const list = queue(agents().filter(p => keepAgent(p, f)))
    return `<div class="title"><h1>Agents</h1><span class="muted">${list.length} of ${agents().length}</span></div>
      <div class="card">${list.map(agentRow).join('') || '<div class="row"><span></span><span class="muted">No agents match.</span></div>'}</div>`
  },

  waiting(f) {
    const list = agents().filter(p => keepAgent(p, { ...f, status: 'blocked' })).sort(bySince)
    return `<div class="title"><h1>Waiting queue</h1><span class="muted">Agents stuck until you answer. Oldest first.</span></div>
      <div class="card">${list.map(agentRow).join('') || '<div class="row"><span></span><span class="muted">Nobody is waiting on you.</span></div>'}</div>`
  },

  cleanup(f) {
    if (!cleanup) return '<h1>Branch cleanup</h1><p class="muted">Reading branches and pull requests…</p>'
    const rows = cleanup.filter(r => (!f.project || r.root === f.project) && has(f.q, r.branch, projectName(r.root), r.reason))
    const merged = rows.filter(r => r.merged)
    const step = (label, n, cls = '') => `<div><div class="lbl ${cls}">${label}</div><div class="mono ${cls}">${n}</div></div>`
    const column = (bucket, icon, color, title) => {
      const list = rows.filter(r => r.bucket === bucket)
      return `<section class="card"><div class="head"><span class="${color}">${icon}</span><h2>${title}</h2><span class="mono muted right">${list.length}</span>${
        bucket === 'safe' && list.length ? button('all', 'Select all') : ''}</div>
        ${list.map(r => `<label class="item"><input type="checkbox" data-act="tick" data-key="${esc(keyOf(r))}" ${
          selected.has(keyOf(r)) ? 'checked' : ''} ${bucket === 'keep' ? 'disabled' : ''}>
          <span><span class="mono">${esc(r.branch)}</span><br><span class="muted">${f.project ? '' : `${esc(projectName(r.root))} · `}${esc(r.reason)}</span></span></label>`).join('')}</section>`
    }
    const picks = [...selected.values()]
    return `<div class="title"><h1>Branch cleanup</h1><span class="muted">Keep rules win over safe rules. Nothing is deleted until you confirm. Local branches only.</span></div>
      <div class="card pad funnel">${step('All branches', rows.length)}<span class="muted">→</span>${step('Merged', merged.length)}<span class="muted">→</span>${
        step('No worktree', merged.filter(r => !r.liveWorktree).length)}<span class="muted">→</span>${step('Safe', rows.filter(r => r.bucket === 'safe').length, 'green')}</div>
      <div class="three">${column('safe', '✓', 'green', 'Safe')}${column('check', '▲', 'amber', 'Check first')}${column('keep', '■', 'red', 'Keep')}</div>
      <div class="card pad actions"><span><span class="mono">${picks.length}</span> selected · ${plural(picks.filter(r => r.hasWorktree).length, 'worktree')}, ${
        picks.length === 1 ? '1 branch' : `${picks.length} branches`}</span>
        <span class="muted small">Removing a worktree with uncommitted work is refused.</span><span class="right"></span>
        <button type="button" class="chip red" data-act="confirm-delete" ${picks.length ? '' : 'disabled'}>Preview and delete…</button></div>`
  },

  worktree(f) {
    const t = allTrees().find(t => t.path === f.path)
    if (!t) return '<h1>Worktree not found</h1><p class="muted">It was removed, or its project has no open Herdr pane.</p>'
    const base = state.projects.find(p => p.root === t.root).base
    const panes = state.panes.filter(p => p.path === t.path)
    const d = detail?.path === t.path ? detail : null
    const wait = '<div class="ln muted">Reading…</div>'
    const target = panes.find(p => p.agent) ?? panes[0]
    const pr = d?.pr
    const checks = pr?.checks
    return `<section class="card pad" style="display:flex;align-items:center;gap:12px;flex-wrap:wrap">
        <div style="flex:1;min-width:260px"><h1 class="mono" style="font-size:18px;font-weight:500">${esc(t.branch ?? 'detached')}</h1>
          <div class="muted mono" style="margin-top:4px;overflow-wrap:anywhere">${esc(t.path)}${base ? ` · from ${esc(base)}` : ''}</div></div>
        <span class="chip ${STATUS[t.status].color}">${badge(t.status)}</span>
        ${t.ahead == null ? '' : `<span class="chip">↑ ${t.ahead} ahead</span><span class="chip">↓ ${t.behind} behind</span>`}
        ${t.prunable ? '<span class="chip red">Folder gone</span>' : t.dirty === null ? '<span class="chip red">Status unknown</span>'
          : t.dirty ? `<span class="chip amber">${t.dirty} uncommitted</span>` : '<span class="chip green">✓ Clean</span>'}
      </section>
      ${target ? `<section class="card" data-terminal="${esc(target.id)}"></section>` : ''}
      <div class="two"><div class="stack">
        <section class="card"><div class="head"><h2>Agent &amp; panes here</h2></div>
          ${panes.map(p => `<div class="ln"><span class="mono muted">${esc(p.id)}</span><span class="cut">${p.agent ? `${esc(p.agent)} · ${badge(p.status)}` : 'shell'}</span>
            <span class="buttons">${p.status === 'blocked' ? button('reply', 'Reply', { pane: p.id }, 'amber') : ''}${button('focus', 'Focus', { pane: p.id })}</span></div>`).join('')
            || '<div class="ln"><span class="muted" style="grid-column:span 3">No open panes.</span></div>'}</section>
        <section class="card"><div class="head"><h2>Commits not in ${esc(base)}</h2><span class="mono muted">· ${t.ahead ?? d?.commits.length ?? '…'}</span></div>
          ${d ? d.commits.map(c => `<div class="ln"><span class="mono muted">${esc(c.sha)}</span><span>${esc(c.subject)}</span><span class="mono muted">${ago(c.committed)}</span></div>`).join('') : wait}</section>
        <section class="card pad" style="display:flex;gap:24px;flex-wrap:wrap">
          ${!d ? 'Reading…' : !pr ? '<span class="muted">No pull request</span>' : pr.unknown ? '<span class="muted">Could not ask GitHub about pull requests</span>' : `
          <div><div class="lbl">Pull request</div><a class="name" href="${esc(pr.url)}" target="_blank" rel="noreferrer">#${pr.number} · ${esc(pr.state.toLowerCase())}${pr.isDraft ? ' · draft' : ''}</a></div>
          <div><div class="lbl">Review</div>${esc((pr.reviewDecision || 'none yet').toLowerCase().replaceAll('_', ' '))}</div>
          <div><div class="lbl">CI</div>${!checks.total ? '<span class="muted">no checks</span>' : checks.failed ? `<span class="red">✕ ${checks.failed} of ${checks.total} failed</span>`
            : checks.pending ? `<span class="blue">● ${checks.pending} of ${checks.total} running</span>` : `<span class="green">✓ ${checks.passed} of ${checks.total} passed</span>`}</div>`}</section>
      </div><div class="stack">
        <section class="card"><div class="head"><h2>Changed files</h2><span class="mono muted">· ${d?.files.length ?? '…'}</span></div>
          ${d ? d.files.slice(0, 100).map(c => `<div class="ln file"><span class="mono" style="overflow-wrap:anywhere">${esc(c.path)}</span>
            <span class="mono">${c.untracked ? '<span class="muted">untracked</span>' : `<span class="green">+${esc(c.added)}</span> <span class="red">−${esc(c.removed)}</span>`}</span></div>`).join('')
            + (d.files.length > 100 ? `<div class="ln file muted">and ${d.files.length - 100} more</div>` : '') : wait}</section>
        ${t.prunable ? '' : `<section class="card pad stack"><div class="lbl">Actions</div>
          <div class="buttons">${target ? button('focus', 'Focus pane', { pane: target.id }) : ''}${button('tab', 'Open tab', { path: t.path })}${
            target ? button('split', 'Split pane', { pane: target.id }) : ''}${button('ask-start', 'Start agent…', { path: t.path })}</div>
          ${target ? `<div class="buttons">${button('reply', `Send text to ${esc(target.id)}…`, { pane: target.id }, 'amber')}<span class="muted small">Shows target and text before sending</span></div>` : ''}</section>`}
      </div></div>`
  },
}

// ---- Drawing ----

const drawn = {}
// Only touches the page when something changed, so focus and scroll survive polling.
function draw(id, html) {
  if (drawn[id] === html) return
  drawn[id] = html
  const box = $(id)
  const active = box.contains(document.activeElement) && !document.activeElement.closest('.terminal') && JSON.stringify({ ...document.activeElement.dataset, href: document.activeElement.getAttribute('href') })
  box.innerHTML = html
  if (active) {
    [...box.querySelectorAll('a,button,input,select')].find(e => JSON.stringify({ ...e.dataset, href: e.getAttribute('href') }) === active)?.focus()
  }
  for (const pre of box.querySelectorAll('[data-tail]')) pre.scrollTop = pre.scrollHeight
}

function render() {
  if (!state) return
  const { view, f } = route()
  const waiting = agents().filter(p => p.status === 'blocked').length
  const safe = cleanup?.filter(r => r.bucket === 'safe').length ?? '…'
  const nav = (v, extra = '') => `<a href="#/${v}" ${v === view || (v === 'projects' && view === 'worktree') ? 'aria-current="page"' : ''}>${esc(TITLES[v])}${extra}</a>`
  draw('rail', `${nav('overview')}${nav('projects')}${nav('agents')}${nav('waiting', `<span class="mono amber right">${waiting || ''}</span>`)}${
    nav('cleanup', `<span class="mono muted right">${safe}</span>`)}
    <div class="lbl">Bookmarks</div><a href="#/agents?status=needs">Needs me</a><a href="#/cleanup">Cleanup</a>
    <footer class="muted mono">herdr ${esc(state.version)} · localhost</footer>`)
  const tree = view === 'worktree' && allTrees().find(t => t.path === f.path)
  draw('crumbs', tree ? `<a href="#/projects">Projects</a> › <a href="${esc(link('projects', { project: tree.root }))}">${esc(tree.project)}</a> › <span aria-current="page">${esc(tree.branch ?? 'detached')}</span>`
    : `This machine › <span aria-current="page">${esc(TITLES[view])}</span>`)
  draw('filters', VIEW_FILTERS[view].map(name => {
    const [any, options] = FILTERS[name]
    return `<select class="chip ${f[name] ? 'blue' : ''}" data-filter="${name}" aria-label="${name}"><option value="">${any}</option>${
      options().map(([v, label]) => `<option value="${esc(v)}" ${f[name] === v ? 'selected' : ''}>${any.split(':')[0]}: ${esc(label)}</option>`).join('')}</select>`
  }).join(''))
  if (document.activeElement !== $('q')) $('q').value = f.q ?? ''
  document.title = `${waiting ? `(${waiting}) ` : ''}herdr/ops · ${TITLES[view]}`
  const restore = holdTerminal()
  draw('main', views[view](f))
  const slot = $('main').querySelector('[data-terminal]')
  showTerminal(slot, slot && state.panes.find(p => p.id === slot.dataset.terminal), input => act('type', input))
  restore()
}

let toastTimer
function toast(message, bad) {
  $('toast').textContent = message
  $('toast').className = bad ? 'bad' : ''
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => { $('toast').textContent = '' }, bad ? 10_000 : 4000)
}
async function act(name, body) {
  try {
    const r = await api(name, body)
    if (r.message) toast(r.message)
    if (name !== 'type') refresh()
    return r
  } catch (e) {
    toast(e.message, true)
  }
}

function openDialog(html, onSubmit) {
  $('dialog').innerHTML = `<form method="dialog">${html}</form>`
  $('dialog').querySelector('form').onsubmit = async e => {
    if (e.submitter?.value === 'cancel') return
    e.preventDefault()
    e.submitter && (e.submitter.disabled = true)
    await onSubmit(new FormData(e.target))
    e.submitter && (e.submitter.disabled = false)
  }
  if (!$('dialog').open) $('dialog').showModal()
  for (const pre of $('dialog').querySelectorAll('[data-tail]')) pre.scrollTop = pre.scrollHeight
}
// Not a submit button, so Enter in a text field never lands on it.
const cancel = '<button type="button" class="chip" data-act="close">Cancel</button>'

const handlers = {
  close: () => $('dialog').close(),
  focus: d => act('focus', { pane: d.pane }),
  tab: d => act('tab', { path: d.path }),
  split: d => act('split', { pane: d.pane }),
  toggle: (d, el) => { toggled.set(d.root, el.getAttribute('aria-expanded') !== 'true'); render() },
  tick: d => { selected.delete(d.key) || selected.set(d.key, cleanup.find(r => keyOf(r) === d.key)); render() },
  all: () => {
    const { f } = route()
    for (const r of cleanup) {
      if (r.bucket === 'safe' && (!f.project || r.root === f.project) && has(f.q, r.branch, projectName(r.root), r.reason)) selected.set(keyOf(r), r)
    }
    render()
  },
  'ask-start': d => openDialog(`<h2>Start an agent</h2><p class="muted mono" style="margin:0">${esc(d.path)}</p>
    <label>Agent <select class="chip" name="kind">${KINDS.map(k => `<option>${k}</option>`).join('')}</select></label>
    <p class="muted small" style="margin:0">Opens a new tab in Herdr and starts it there. This can take up to 30 seconds.</p>
    <div class="buttons">${cancel}<button class="chip blue">Start</button></div>`,
  async form => { if (await act('start', { path: d.path, kind: form.get('kind') })) $('dialog').close() }),

  async reply(d) {
    const p = state.panes.find(p => p.id === d.pane)
    if (!p) return toast('That pane is gone', true)
    const { output } = await api(`output?pane=${encodeURIComponent(p.id)}`).catch(e => ({ output: e.message }))
    const blocked = p.status === 'blocked'
    const prompt = p.agent && !blocked
    openDialog(`<h2>Send text to ${esc(p.id)}</h2>
      <div>${p.agent ? `${esc(p.agent)} · ${badge(p.status)}` : 'shell'} · ${esc(agentName(p))}</div>
      <pre class="mono term" tabindex="0" data-tail>${ansiToHtml(output)}</pre>
      <label>Text to send${prompt ? '<textarea name="text" rows="4" autofocus></textarea>' : '<input type="text" name="text" autocomplete="off" autofocus>'}</label>
      <label><input type="checkbox" name="enter" ${blocked ? '' : 'checked'}> Press Enter after the text</label>
      ${blocked ? '<p class="muted small" style="margin:0">Menus often act on a single key, and an extra Enter could approve the next question. Tick Enter only if the prompt needs it.</p>' : ''}
      <div class="buttons">${cancel}<button class="chip amber">Send to ${esc(p.id)}</button></div>`,
    async form => {
      if (await act('send', { pane: p.id, text: form.get('text'), enter: form.has('enter'), status: p.status })) $('dialog').close()
    })
  },

  'confirm-delete'() {
    const picks = [...selected.values()]
    const risky = picks.filter(r => r.bucket === 'check')
    const stale = Number(route().f.stale) || 30
    openDialog(`<h2>Delete ${picks.length === 1 ? '1 branch' : `${picks.length} branches`}?</h2>
      ${risky.length ? `<div class="amber">▲ ${plural(risky.length, 'pick')} from “Check first”:<br>${risky.map(r => `${esc(r.branch)}: ${esc(r.reason)}`).join('<br>')}</div>` : ''}
      <div class="lbl">These commands will run</div><pre class="mono" tabindex="0">${esc(picks.flatMap(r => r.commands).join('\n'))}</pre>
      <p class="muted small" style="margin:0">Each branch is checked again first. One that changed is skipped.</p>
      <div class="buttons">${cancel}<button class="chip red">Delete ${picks.length}</button></div>`,
    async () => {
      const r = await act('delete', { stale, items: picks.map(({ root, branch, sha }) => ({ root, branch, sha })) })
      if (!r) return
      selected.clear()
      const ok = r.results.filter(x => !x.error), bad = r.results.filter(x => x.error)
      openDialog(`<h2>${ok.length} deleted${bad.length ? `, ${bad.length} not deleted` : ''}</h2>
        ${bad.map(x => `<div class="red">${esc(x.branch)}: ${esc(x.error)}</div>`).join('')}
        ${ok.length ? `<div class="lbl">To bring a branch back</div><pre class="mono" tabindex="0">${esc(ok.map(x => x.restore).join('\n'))}</pre>` : ''}
        <div class="buttons"><button type="button" class="chip" data-act="close">Close</button></div>`, () => $('dialog').close())
      await loadCleanup()
      render()
    })
  },
}

document.addEventListener('click', e => {
  const el = e.target.closest('[data-act]')
  if (el) handlers[el.dataset.act](el.dataset, el)
})
const setFilter = (name, value) => {
  const { view, f } = route()
  const next = view === 'worktree' ? { [name]: value } : { ...f, [name]: value }
  history.replaceState(null, '', link(view === 'worktree' ? 'projects' : view, next))
  render()
}
$('filters').addEventListener('change', async e => {
  setFilter(e.target.dataset.filter, e.target.value)
  if (e.target.dataset.filter === 'stale') { await loadCleanup(); render() }
})
$('q').addEventListener('input', e => setFilter('q', e.target.value))
addEventListener('keydown', e => {
  if ((e.metaKey || e.ctrlKey) && e.key === 'k') { e.preventDefault(); $('q').focus() }
})
addEventListener('hashchange', async () => {
  render()
  $('main').scrollTop = 0
  const { view } = route()
  if (view === 'worktree') await loadDetail()
  if (view === 'cleanup') await loadCleanup()
  render()
})
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh() })
poll()
pollCleanup()
