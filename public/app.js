import { ansiToHtml, esc } from './ansi.js'
import { bars, ring, track, trend } from './charts.js'
import { holdTerminal, showTerminal } from './terminal.js'

const $ = id => document.getElementById(id)
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`
const now = () => Date.now() / 1000
const DAY = 86400

const STATUS = {
  blocked: { icon: '▲', color: 'amber', label: 'waiting', fill: '--amber' },
  working: { icon: '●', color: 'blue', label: 'working', fill: '--blue' },
  done: { icon: '✓', color: 'green', label: 'done', fill: '--green' },
  idle: { icon: '○', color: 'muted', label: 'idle', fill: '--idle' },
  unknown: { icon: '?', color: 'muted', label: 'unknown', fill: '--idle' },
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
const badge = (s, text = STATUS[s].label) => `<span class="pill ${STATUS[s].color}">${esc(text)}</span>`
const button = (act, label, data = {}, cls = '') => `<button type="button" class="chip ${cls}" data-act="${act}" ${
  Object.entries(data).map(([k, v]) => `data-${k}="${esc(v)}"`).join(' ')}>${label}</button>`

// ---- Data ----

let state, cleanup, detail, activity = {}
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
const ICONS = {
  overview: '<path d="M4 20v-7M12 20V4M20 20v-10"/>',
  projects: '<circle cx="6" cy="5" r="2"/><circle cx="6" cy="19" r="2"/><circle cx="18" cy="8" r="2"/><path d="M6 7v10M18 10c0 4-12 2-12 7"/>',
  agents: '<rect x="3" y="4" width="18" height="16" rx="1"/><path d="M7 9l3 3-3 3M13 15h4"/>',
  waiting: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  cleanup: '<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/>',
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
  if (!document.hidden || !cleanup) { await Promise.all([loadCleanup(), load('activity', 'activity', d => { activity = d })]); render() }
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

// With "longest", a bar shows this wait next to the longest one.
function agentRow(p, longest) {
  const s = STATUS[p.status]
  const name = `<div class="name cut">${esc(agentName(p))}</div>`
  return `<div class="row">
    <div class="icon ${s.color}" title="${s.label}">${s.icon}</div>
    <div class="cut">${p.path ? `<a href="${esc(link('worktree', { path: p.path }))}">${name}</a>` : name}
      <div class="muted small cut" title="${esc(p.note)}">${esc(p.agent)} · ${s.label}${p.note ? `: ${esc(p.note)}` : ''}</div></div>
    <div class="muted small">${waited(p)}</div>
    ${p.status === 'blocked' ? button('reply', 'Reply', { pane: p.id }, 'primary') : button('focus', 'Open pane', { pane: p.id })}
    ${longest ? track([[Math.max(1, Math.round((now() - p.since) / longest * 100)), s.fill]], 100) : ''}
  </div>`
}
const head = (title, sub, extra = '') => `<div class="head"><div><h2>${title}</h2>${sub ? `<p>${sub}</p>` : ''}</div>${extra}</div>`
const empty = text => `<div class="empty">${text}</div>`
const more = (n, href) => n > TOP ? `<a class="more" href="${esc(href)}">View all ${n}</a>` : ''
const TOP = 6 // rows shown per panel on the overview

function funnel(rows) {
  const merged = rows.filter(r => r.merged)
  const step = (label, n, color = '--blue') => ({ label, value: n, parts: [[n, color]] })
  return bars([step('All branches', rows.length), step('Merged', merged.length), step('Merged, no worktree', merged.filter(r => !r.liveWorktree).length),
    step('Safe to delete', rows.filter(r => r.bucket === 'safe').length, '--green')])
}

// The line under each page title.
const SUBTITLE = {
  overview: () => `${plural(state.projects.length, 'project')}, ${plural(allTrees().length, 'worktree')}, ${plural(agents().length, 'agent')}`,
  projects: () => 'Every git repo with an open Herdr pane',
  agents: f => `${agents().filter(p => keepAgent(p, f)).length} of ${agents().length} shown`,
  waiting: () => 'Agents stuck until you answer, longest wait first',
  cleanup: () => 'Local branches only. Nothing is deleted until you confirm.',
  worktree: () => '',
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
    const branches = cleanup?.filter(r => !f.project || r.root === f.project)
    const safe = branches?.filter(r => r.bucket === 'safe').length
    const card = (label, n, total, fill, color, note, whole, href) => `<a class="card kpi" href="${esc(href)}">
      <div class="lbl">${label}</div>${ring(n ?? 0, total, fill)}<div><div class="big">${n ?? '…'}</div>
      ${n ? `<div class="note ${color}">${note}</div>` : ''}<div class="muted small">of ${whole}</div></div></a>`
    const kpi = (label, s, note, href) => card(label, count(s), list.length, STATUS[s].fill, STATUS[s].color, note, plural(list.length, 'agent'), href)
    const projects = state.projects.map(p => ({ ...p, trees: trees.filter(t => t.root === p.root) })).filter(p => p.trees.length)
      .sort((a, b) => b.trees.length - a.trees.length)
    const dirty = trees.filter(t => t.dirty).sort((a, b) => b.dirty - a.dirty)
    const days = {}
    for (const [root, counts] of Object.entries(activity)) {
      if (!f.project || root === f.project) for (const [day, n] of Object.entries(counts)) days[day] = (days[day] ?? 0) + n
    }
    const commits = Object.values(days).reduce((a, b) => a + b, 0)
    return `<div class="cards">
      ${kpi('Waiting on me', 'blocked', oldest && `for ${waited(oldest)}`, link('waiting', { project: f.project }))}
      ${kpi('Working', 'working', 'running', link('agents', { ...f, status: 'working' }))}
      ${kpi('Done', 'done', 'not seen', link('agents', { ...f, status: 'done' }))}
      ${kpi('Idle', 'idle', 'free', link('agents', { ...f, status: 'idle' }))}
      ${card('Safe to delete', safe, branches?.length, '--orange', '', 'merged', branches?.length ?? '…', link('cleanup', { project: f.project }))}
    </div>
    <div class="two fill">
      <section class="card chart">${head('Agents', 'The ones that need you come first')}
        <div class="scroll list" data-scroll style="min-height:${Math.min(list.length, TOP) * 57}px">${list.map(p => agentRow(p)).join('') || empty('No agents match.')}</div></section>
      <section class="card chart">${head('Your commits', `${commits} on this Mac in the last 14 days`)}
        ${Object.keys(days).length ? trend(Object.entries(days), 'commit') : empty('Reading commits…')}</section>
    </div>
    <div class="three">
      <section class="card chart">${head('Worktrees by project', 'Split by what their agents are doing', more(projects.length, link('projects', f)))}
        <div class="meters">${bars(projects.slice(0, TOP).map(p => {
          const parts = RANK.map(s => [p.trees.filter(t => t.status === s).length, STATUS[s].fill, STATUS[s].label]).filter(([n]) => n)
          return { label: p.name, value: p.trees.length, parts, title: parts.map(([n, , label]) => `${n} ${label}`).join(', '), href: link('projects', { project: p.root }) }
        })) || '<span class="muted">No worktrees match.</span>'}</div>
        <div class="legend">${['blocked', 'working', 'done', 'idle', 'none'].map(s => `<span class="dot" style="color:var(${STATUS[s].fill})"><span>${STATUS[s].label}</span></span>`).join('')}</div></section>
      <section class="card chart">${head('Uncommitted files', 'Most unsaved work first', more(dirty.length, link('projects', { ...f, branch: 'dirty' })))}
        <div class="meters">${bars(dirty.slice(0, TOP).map(t => ({
          label: `${t.project} · ${t.branch ?? 'detached'}`, value: t.dirty, parts: [[t.dirty, '--orange']], title: t.path, href: link('worktree', { path: t.path }),
        }))) || '<span class="muted">Everything is committed.</span>'}</div></section>
      <section class="card chart">${head('Branch cleanup', 'How many branches pass each check', `<a class="more" href="${esc(link('cleanup', { project: f.project }))}">Review</a>`)}
        <div class="meters">${branches ? funnel(branches) : '<span class="muted">Reading branches…</span>'}</div></section>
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
          <strong>${esc(p.name)}</strong> <span class="muted">${trees.length}</span></button>
        <div class="mono muted">${esc(p.base)}</div><div></div>
        <div>${trees.reduce((sum, t) => sum + (t.dirty || 0), 0) || ''}</div>
        <div>${p.error ? `<span class="red" title="${esc(p.error)}">git error: ${esc(p.error)}</span>` : counts.map(([s, n]) => badge(s, `${n} ${STATUS[s].label}`)).join(' ')}</div>
        <div class="muted">${ago(Math.max(0, ...trees.map(t => t.committed || 0)))}</div></div>
      ${!open ? '' : trees.map(t => {
        const here = agents().filter(a => a.path === t.path)
        return `<a class="tr sub" href="${esc(link('worktree', { path: t.path }))}">
          <div>${esc(t.path.split('/').pop())}${t.prunable ? ' <span class="red small">folder gone</span>' : ''}</div>
          <div class="mono">${esc(t.branch ?? 'detached')}</div>
          <div>${here.map(a => `${esc(a.agent)} <span class="muted">${esc(a.id)}</span>`).join(', ')}</div>
          <div>${t.dirty || ''}</div>
          <div>${t.status === 'none' ? '' : badge(t.status)}</div><div class="muted">${ago(t.committed)}</div></a>`
      }).join('')}`
    }).join('')
    return `<div class="card fill scroll" data-scroll><div class="tr hd lbl"><div>Project / worktree</div><div>Branch</div><div>Agent</div><div>Uncommitted</div><div>State</div><div>Last commit</div></div>${
        rows || '<div class="tr"><span class="muted">Nothing matches.</span></div>'}</div>
      <div class="muted small" style="display:flex"><span>Showing ${shown.length} of ${plural(all.length, 'worktree')}</span>${
        filtered ? '<a class="more" href="#/projects">Clear filters</a>' : ''}</div>`
  },

  agents(f) {
    const list = queue(agents().filter(p => keepAgent(p, f)))
    return `<div class="card fill scroll" data-scroll>${list.map(p => agentRow(p)).join('') || empty('No agents match.')}</div>`
  },

  waiting(f) {
    const list = agents().filter(p => keepAgent(p, { ...f, status: 'blocked' })).sort(bySince)
    const longest = list.length > 1 && now() - list[0].since
    return `<div class="card fill scroll" data-scroll>${list.map(p => agentRow(p, longest)).join('') || empty('Nobody is waiting on you.')}</div>`
  },

  cleanup(f) {
    if (!cleanup) return '<p class="muted">Reading branches and pull requests…</p>'
    const rows = cleanup.filter(r => (!f.project || r.root === f.project) && has(f.q, r.branch, projectName(r.root), r.reason))
    const column = (bucket, color, title, sub) => {
      const list = rows.filter(r => r.bucket === bucket)
      return `<section class="card">${head(`${title} <span class="${color}">${list.length}</span>`, sub, bucket === 'safe' && list.length ? button('all', 'Select all', {}, 'right') : '')}
        <div class="scroll" data-scroll>${list.map(r => `<label class="item"><input type="checkbox" data-act="tick" data-key="${esc(keyOf(r))}" ${
          selected.has(keyOf(r)) ? 'checked' : ''} ${bucket === 'keep' ? 'disabled' : ''}>
          <span><span class="mono">${esc(r.branch)}</span><br><span class="muted">${f.project ? '' : `${esc(projectName(r.root))} · `}${esc(r.reason)}</span></span></label>`).join('')}</div></section>`
    }
    const picks = [...selected.values()]
    return `<div class="card meters across">${funnel(rows)}</div>
      <div class="three fill columns">${column('safe', 'green', 'Safe', 'Merged, no worktree left')}${column('check', 'amber', 'Check first', 'Probably done, take a look')}${column('keep', 'red', 'Keep', 'In use, so it cannot be picked')}</div>
      <div class="card pad actions"><span><strong>${picks.length} selected</strong>, ${plural(picks.filter(r => r.hasWorktree).length, 'worktree')} and ${
        picks.length === 1 ? '1 branch' : `${picks.length} branches`}</span>
        <span class="muted small">Removing a worktree with uncommitted work is refused.</span><span class="right"></span>
        <button type="button" class="chip danger" data-act="confirm-delete" ${picks.length ? '' : 'disabled'}>Preview and delete…</button></div>`
  },

  worktree(f) {
    const t = allTrees().find(t => t.path === f.path)
    if (!t) return '<p class="muted">This worktree is gone. It was removed, or its project has no open Herdr pane.</p>'
    const base = state.projects.find(p => p.root === t.root).base
    const panes = state.panes.filter(p => p.path === t.path)
    const d = detail?.path === t.path ? detail : null
    const wait = '<div class="ln muted">Reading…</div>'
    const target = panes.find(p => p.agent) ?? panes[0]
    const pr = d?.pr
    const checks = pr?.checks
    const size = c => (Number(c.added) || 0) + (Number(c.removed) || 0) // git says "-" for binary files
    const largest = Math.max(1, ...(d?.files ?? []).map(size))
    return `<section class="card strip">
        <div><div class="lbl">Agent</div>${badge(t.status)}</div>
        ${t.ahead == null ? '' : `<div><div class="lbl">Ahead</div><strong>${t.ahead}</strong></div><div><div class="lbl">Behind</div><strong>${t.behind}</strong></div>`}
        <div><div class="lbl">Uncommitted</div>${t.prunable ? '<strong class="red">folder gone</strong>' : t.dirty === null ? '<strong class="red">unknown</strong>'
          : t.dirty ? `<strong class="amber">${plural(t.dirty, 'file')}</strong>` : '<strong class="green">clean</strong>'}</div>
        <div class="grow"><div class="lbl">Folder</div><div class="cut" title="${esc(t.path)}">${esc(t.path)}</div></div>
      </section>
      ${target ? `<section class="card" data-terminal="${esc(target.id)}"></section>` : ''}
      <div class="two start"><div class="stack">
        <section class="card">${head('Agent &amp; panes')}
          ${panes.map(p => `<div class="ln"><span class="mono muted">${esc(p.id)}</span><span class="cut">${p.agent ? `${esc(p.agent)} ${badge(p.status)}` : 'shell'}</span>
            <span class="buttons">${p.status === 'blocked' ? button('reply', 'Reply', { pane: p.id }, 'primary') : ''}${button('focus', 'Focus', { pane: p.id })}</span></div>`).join('')
            || empty('No open panes.')}</section>
        <section class="card">${head('Commits', `${t.ahead ?? d?.commits.length ?? '…'} not in ${esc(base)}`)}
          ${d ? d.commits.map(c => `<div class="ln"><span class="mono muted">${esc(c.sha)}</span><span>${esc(c.subject)}</span><span class="mono muted">${ago(c.committed)}</span></div>`).join('') : wait}</section>
        <section class="card pad pr">
          ${!d ? 'Reading…' : !pr ? '<span class="muted">No pull request</span>' : pr.unknown ? '<span class="muted">Could not ask GitHub about pull requests</span>' : `
          <div><div class="lbl">Pull request</div><a class="name" href="${esc(pr.url)}" target="_blank" rel="noreferrer">#${pr.number} ${esc(pr.state.toLowerCase())}${pr.isDraft ? ', draft' : ''}</a></div>
          <div><div class="lbl">Review</div>${esc((pr.reviewDecision || 'none yet').toLowerCase().replaceAll('_', ' '))}</div>
          ${checks.total ? ring(checks.passed, checks.total, checks.failed ? '--red' : checks.pending ? '--blue' : '--green', 56) : ''}
          <div><div class="lbl">Checks</div>${!checks.total ? '<span class="muted">no checks</span>' : checks.failed ? `<span class="red">${checks.failed} of ${checks.total} failed</span>`
            : checks.pending ? `<span class="blue">${checks.pending} of ${checks.total} running</span>` : `<span class="green">${checks.passed} of ${checks.total} passed</span>`}</div>`}</section>
      </div><div class="stack">
        <section class="card">${head('Changed files', `${d?.files.length ?? '…'} since ${esc(base)}, lines added and removed`)}
          ${d ? d.files.slice(0, 100).map(c => `<div class="ln file"><span class="mono" style="overflow-wrap:anywhere">${esc(c.path)}</span>
            <span class="mono">${c.untracked || c.added === '-' ? `<span class="muted">${c.untracked ? 'untracked' : 'binary'}</span>` : `<span class="green">+${esc(c.added)}</span> <span class="red">−${esc(c.removed)}</span>`}</span>
            ${c.untracked || c.added === '-' ? '<span></span>' : track([[Number(c.added) || 0, '--green'], [Number(c.removed) || 0, '--red']], largest)}</div>`).join('')
            + (d.files.length > 100 ? `<div class="ln file muted">and ${d.files.length - 100} more</div>` : '') : wait}</section>
        ${t.prunable ? '' : `<section class="card pad stack"><h2>Actions</h2>
          <div class="buttons">${target ? button('focus', 'Focus pane', { pane: target.id }) : ''}${button('tab', 'Open tab', { path: t.path })}${
            target ? button('split', 'Split pane', { pane: target.id }) : ''}${button('ask-start', 'Start agent…', { path: t.path })}</div>
          ${target ? `<div class="buttons">${button('reply', `Send text to ${esc(target.id)}…`, { pane: target.id }, 'primary')}<span class="muted small">You see the pane before it is sent</span></div>` : ''}</section>`}
      </div></div>`
  },
}

// ---- Drawing ----

const drawn = {}
let scrolled // the address the scroll places belong to
// Only touches the page when something changed, so focus and scroll survive polling.
function draw(id, html) {
  if (drawn[id] === html) return
  drawn[id] = html
  const box = $(id)
  const places = scrolled === location.hash ? [...box.querySelectorAll('[data-scroll]')].map(e => e.scrollTop) : []
  if (id === 'main') scrolled = location.hash
  const active = box.contains(document.activeElement) && !document.activeElement.closest('.terminal') && JSON.stringify({ ...document.activeElement.dataset, href: document.activeElement.getAttribute('href') })
  box.innerHTML = html
  box.querySelectorAll('[data-scroll]').forEach((e, i) => { e.scrollTop = places[i] ?? 0 })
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
  const nav = (v, n, color = '') => `<a href="#/${v}" ${v === view || (v === 'projects' && view === 'worktree') ? 'aria-current="page"' : ''}>
    <svg viewBox="0 0 24 24" aria-hidden="true">${ICONS[v]}</svg>${esc(TITLES[v])}${n ? `<span class="count ${color}">${n}</span>` : ''}</a>`
  draw('rail', nav('overview') + nav('projects') + nav('agents') + nav('waiting', waiting, 'amber') + nav('cleanup', safe))
  const all = agents().length, working = agents().filter(p => p.status === 'working').length
  draw('busy', `<div class="card pad"><div class="lbl">Agents working</div><strong>${working} of ${all}</strong>${track([[working, '--orange']], all || 1)}
    <div class="live small ${problem.state ? 'red' : 'green'}">${problem.state ? 'Herdr is not answering' : `Herdr ${esc(state.version)} connected`}</div></div>`)
  const tree = view === 'worktree' && allTrees().find(t => t.path === f.path)
  draw('title', tree ? `<h1 class="cut">${esc(tree.branch ?? 'detached')}</h1><div class="muted small"><a href="#/projects">Projects</a> / <a href="${esc(link('projects', { project: tree.root }))}">${esc(tree.project)}</a></div>`
    : `<h1 class="up">${esc(TITLES[view])}</h1><div class="muted small">${SUBTITLE[view](f)}</div>`)
  draw('filters', VIEW_FILTERS[view].map(name => {
    const [any, options] = FILTERS[name]
    return `<select class="chip ${f[name] ? 'on' : ''}" data-filter="${name}" aria-label="${name}"><option value="">${any}</option>${
      options().map(([v, label]) => `<option value="${esc(v)}" ${f[name] === v ? 'selected' : ''}>${any.split(':')[0]}: ${esc(label)}</option>`).join('')}</select>`
  }).join(''))
  if (document.activeElement !== $('q')) $('q').value = f.q ?? ''
  document.title = `${waiting ? `(${waiting}) ` : ''}herdit · ${TITLES[view]}`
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
  'ask-start': d => openDialog(`<h2>Start an agent</h2><p class="muted mono">${esc(d.path)}</p>
    <label>Agent <select class="chip" name="kind">${KINDS.map(k => `<option>${k}</option>`).join('')}</select></label>
    <p class="muted small">Opens a new tab in Herdr and starts it there. This can take up to 30 seconds.</p>
    <div class="buttons">${cancel}<button class="chip primary">Start</button></div>`,
  async form => { if (await act('start', { path: d.path, kind: form.get('kind') })) $('dialog').close() }),

  async reply(d) {
    const p = state.panes.find(p => p.id === d.pane)
    if (!p) return toast('That pane is gone', true)
    const { output } = await api(`output?pane=${encodeURIComponent(p.id)}`).catch(e => ({ output: e.message }))
    const blocked = p.status === 'blocked'
    const prompt = p.agent && !blocked
    openDialog(`<h2>Send text to ${esc(p.id)}</h2>
      <div>${p.agent ? `${esc(p.agent)} ${badge(p.status)}` : 'shell'} in ${esc(agentName(p))}</div>
      <pre class="mono term" tabindex="0" data-tail>${ansiToHtml(output)}</pre>
      <label>Text to send${prompt ? '<textarea name="text" rows="4" autofocus></textarea>' : '<input type="text" name="text" autocomplete="off" autofocus>'}</label>
      <label><input type="checkbox" name="enter" ${blocked ? '' : 'checked'}> Press Enter after the text</label>
      ${blocked ? '<p class="muted small">Menus often act on a single key, and an extra Enter could approve the next question. Tick Enter only if the prompt needs it.</p>' : ''}
      <div class="buttons">${cancel}<button class="chip primary">Send to ${esc(p.id)}</button></div>`,
    async form => {
      if (await act('send', { pane: p.id, text: form.get('text'), enter: form.has('enter'), status: p.status })) $('dialog').close()
    })
  },

  'confirm-delete'() {
    const picks = [...selected.values()]
    const risky = picks.filter(r => r.bucket === 'check')
    const stale = Number(route().f.stale) || 30
    openDialog(`<h2>Delete ${picks.length === 1 ? '1 branch' : `${picks.length} branches`}?</h2>
      ${risky.length ? `<div class="amber">${plural(risky.length, 'pick')} from “Check first”:<br>${risky.map(r => `${esc(r.branch)}: ${esc(r.reason)}`).join('<br>')}</div>` : ''}
      <div class="lbl">These commands will run</div><pre class="mono" tabindex="0">${esc(picks.flatMap(r => r.commands).join('\n'))}</pre>
      <p class="muted small">Each branch is checked again first. One that changed is skipped.</p>
      <div class="buttons">${cancel}<button class="chip danger">Delete ${picks.length}</button></div>`,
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
