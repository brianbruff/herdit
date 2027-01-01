#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process'
import { readFile, realpath } from 'node:fs/promises'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { cleanupRows, dailyCommits, deleteBranch, git, listPrs, pullRequest, scanRepo, shortRef, worktreeDetail } from './git.mjs'

// The Mac app holds our stdin open. When it quits or crashes, stdin ends and so do we.
if (process.env.HERDIT_APP) process.stdin.resume().on('end', () => process.exit())

// ---- Herdr socket ----

let socketPath
const findSocket = () => JSON.parse(execFileSync('herdr', ['status', 'server', '--json'], { encoding: 'utf8' })).socket

function herdr(method, params = {}, timeout = 10_000) {
  return new Promise((resolve, reject) => {
    socketPath ??= findSocket()
    const sock = net.connect(socketPath)
    let data = ''
    sock.setEncoding('utf8').setTimeout(timeout, () => sock.destroy(new Error('Herdr did not answer in time')))
    sock.on('connect', () => sock.write(JSON.stringify({ id: 'herdit', method, params }) + '\n'))
    sock.on('error', e => reject(new Error(`Can't reach Herdr: ${e.message}`)))
    sock.on('close', () => reject(new Error('Herdr closed the connection')))
    sock.on('data', chunk => {
      data += chunk
      if (!data.includes('\n')) return
      const reply = JSON.parse(data.slice(0, data.indexOf('\n')))
      if (reply.error) reject(new Error(reply.error.message))
      else resolve(reply.result)
      sock.destroy()
    })
  })
}

// Herdr gives no timestamps, so we note when we first saw each state.
// shortcut: in memory only, so a restart shows "5 min+". Save it to disk if that gets annoying.
const since = new Map()
let firstLook = true
async function snapshot() {
  const { snapshot: snap } = await herdr('session.snapshot')
  for (const a of snap.agents) {
    const seen = since.get(a.terminal_id)
    if (seen?.seq !== a.state_change_seq || seen.status !== a.agent_status) {
      since.set(a.terminal_id, { seq: a.state_change_seq, status: a.agent_status, at: Date.now() / 1000, exact: !firstLook })
    }
  }
  firstLook = false
  return snap
}
setInterval(() => snapshot().catch(() => {}), 5000).unref()

const readPane = (pane_id, source, lines, format = 'text') => herdr('pane.read', { pane_id, source, lines, format, strip_ansi: format === 'text' }).then(r => r.read.text, () => '')

// ---- State ----

// Serves the old value while it refreshes, so polling stays fast.
// Gives a promise the first time and a plain value after that: always await it, never chain .then or .catch.
const cache = new Map()
function cached(key, ttl, load) {
  let e = cache.get(key)
  if (!e) cache.set(key, e = { at: 0 })
  if (Date.now() - e.at > ttl && !e.pending) {
    e.pending = load().then(v => { e.value = v; e.at = Date.now() }).finally(() => { e.pending = null })
    e.pending.catch(() => {})
  }
  return e.at ? e.value : e.pending.then(() => e.value)
}

const repoRoot = cwd => cached(`root ${cwd}`, 60_000, async () => {
  const out = await git(cwd, 'worktree', 'list', '--porcelain', '-z').catch(() => '')
  return out ? out.split('\0')[0].slice('worktree '.length) : null
})
const inside = (dir, parent) => dir === parent || dir.startsWith(parent + path.sep)

// Projects are the git repos that any open Herdr pane sits in.
async function readState({ fresh = false } = {}) {
  const snap = await snapshot()
  const panes = await Promise.all(snap.panes.map(async p => {
    const cwd = p.foreground_cwd || p.cwd || ''
    return { ...p, dir: await realpath(cwd).catch(() => cwd) }
  }))
  const roots = [...new Set(await Promise.all([...new Set(panes.map(p => p.dir).filter(Boolean))].map(repoRoot)))].filter(Boolean)
  const repos = await Promise.all(roots.map(async root => {
    try {
      return await (fresh ? scanRepo(root) : cached(`repo ${root}`, 15_000, () => scanRepo(root)))
    } catch (e) {
      return { root, base: null, worktrees: [], branches: [], error: (e.stderr || e.message).trim() }
    }
  }))
  const trees = repos.flatMap(r => r.worktrees.map(t => ({ root: r.root, path: t.path, branch: t.branch })))
  for (const p of panes) {
    p.tree = trees.filter(t => inside(p.dir, t.path)).sort((a, b) => b.path.length - a.path.length)[0]
  }
  return { snap, panes, repos }
}

const usageOf = panes => dir => {
  const here = panes.filter(p => p.tree?.path === dir)
  return { panes: here.length, agents: here.filter(p => p.agent).length }
}

async function apiState() {
  const { snap, panes, repos } = await readState()
  return {
    version: snap.version,
    projects: repos.map(r => ({
      root: r.root, name: path.basename(r.root), base: r.base && shortRef(r.base), error: r.error, worktrees: r.worktrees,
    })).sort((a, b) => a.name.localeCompare(b.name)),
    panes: await Promise.all(panes.map(async p => {
      const seen = p.agent && since.get(p.terminal_id)
      let note = p.title || p.terminal_title_stripped || ''
      if (p.agent_status === 'blocked') {
        const lines = (await readPane(p.pane_id, 'detection', 40)).split('\n').map(l => l.replace(/[│┃]/g, '').trim()).filter(Boolean)
        note = lines.findLast(l => l.includes('?')) ?? note
      }
      const layout = snap.layouts.find(l => l.tab_id === p.tab_id)
      const box = layout?.zoomed ? layout.area : layout?.panes.find(l => l.pane_id === p.pane_id)?.rect
      return {
        cols: box?.width || 120, rows: p.scroll?.viewport_rows || 40,
        id: p.pane_id, agent: p.agent && (p.display_agent || p.agent), status: p.agent ? p.agent_status : null,
        dir: p.dir, root: p.tree?.root, path: p.tree?.path, branch: p.tree?.branch, note, since: seen?.at, exact: seen?.exact,
      }
    })),
  }
}

async function apiCleanup(stale) {
  const { panes, repos } = await readState()
  const rows = await Promise.all(repos.map(async repo => {
    const prs = await cached(`prs ${repo.root}`, 300_000, () => listPrs(repo.root))
    return cleanupRows(repo, prs, usageOf(panes), stale)
  }))
  return rows.flat()
}

async function apiActivity() {
  const { repos } = await readState()
  return Object.fromEntries(await Promise.all(repos.map(async ({ root }) =>
    [root, await cached(`days ${root}`, 60_000, () => dailyCommits(root).catch(() => ({})))])))
}

async function findTree(dir) {
  const state = await readState()
  for (const repo of state.repos) {
    const tree = repo.worktrees.find(t => t.path === dir)
    if (tree) return { ...state, repo, tree, here: state.panes.filter(p => p.tree?.path === dir) }
  }
  throw new Error('That worktree is not in an open Herdr project')
}

async function apiWorktree(dir) {
  const { repo, tree } = await findTree(dir)
  const [detail, pr] = await Promise.all([
    tree.prunable || !repo.base ? { commits: [], files: [] } : cached(`detail ${dir}`, 10_000, () => worktreeDetail(repo, tree)),
    tree.branch ? cached(`pr ${repo.root} ${tree.branch}`, 60_000, () => pullRequest(repo.root, tree.branch)) : null,
  ])
  return { ...detail, pr }
}

// ---- Actions ----

// Opens a shell in the worktree: a new tab if its workspace is open, else a new workspace.
async function openTab(dir) {
  const { repo, tree, here, snap } = await findTree(dir)
  const workspace_id = snap.workspaces.find(w => w.worktree?.checkout_path === dir)?.workspace_id ?? here[0]?.workspace_id
  if (workspace_id) return { tree, ...await herdr('tab.create', { workspace_id, cwd: dir, focus: true }) }
  if (tree.main) return { tree, ...await herdr('workspace.create', { cwd: dir, focus: true }) }
  return { tree, ...await herdr('worktree.open', { path: dir, cwd: repo.root, focus: true }) }
}

const actions = {
  async focus({ pane }) {
    await herdr('pane.focus', { pane_id: pane })
    return { message: `Focused ${pane} in Herdr` }
  },
  async tab({ path: dir }) {
    const { root_pane } = await openTab(dir)
    return { message: `Opened ${root_pane.pane_id} in Herdr` }
  },
  async split({ pane }) {
    const target = (await snapshot()).panes.find(p => p.pane_id === pane)
    if (!target) throw new Error('That pane is gone')
    const r = await herdr('pane.split', { target_pane_id: pane, direction: 'right', cwd: target.foreground_cwd || target.cwd, focus: true })
    return { message: `Opened ${r.pane.pane_id} in Herdr` }
  },
  async start({ path: dir, kind }) {
    const { tree, root_pane } = await openTab(dir)
    const id = root_pane.pane_id
    // Herdr wants [a-z][a-z0-9_-]{0,31}, unique among live agents. The pane id makes it unique.
    const slug = (tree.branch ?? 'agent').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^[^a-z]+/, '').slice(0, 20) || 'agent'
    await herdr('agent.start', { name: `${slug}-${id.replace(/\W/g, '')}`.slice(0, 32), kind, pane_id: id, timeout_ms: 30_000 }, 35_000)
    return { message: `Started ${kind} in ${id}` }
  },
  async send({ pane, text, enter, status }) {
    const target = (await snapshot()).panes.find(p => p.pane_id === pane)
    if (!target) throw new Error('That pane is gone')
    if ((target.agent ? target.agent_status : null) !== status) throw new Error(`The agent is now ${target.agent_status}. Look again before you send`)
    if (!text && !enter) throw new Error('Nothing to send')
    if (target.agent && status !== 'blocked' && text && enter) {
      await herdr('agent.prompt', { target: pane, text })
    } else {
      if (/[\x00-\x1f\x7f]/.test(text)) throw new Error('One line only here: a line break would act as Enter')
      await herdr('pane.send_input', { pane_id: pane, text, keys: enter ? ['enter'] : [] })
    }
    return { message: `Sent to ${pane}` }
  },
  async type({ pane, input }) {
    for (const { text, key, paste } of input) {
      if (key) await herdr('pane.send_keys', { pane_id: pane, keys: [key] })
      // Herdr marks this as a paste when the app supports it. An escape inside could end that early and run the rest.
      else if (paste) await herdr('pane.send_input', { pane_id: pane, text: paste.replaceAll('\x1b', '').replace(/\r?\n/g, '\r') })
      else await herdr('pane.send_text', { pane_id: pane, text })
    }
    return {}
  },
  async delete({ items, stale }) {
    const { panes, repos } = await readState({ fresh: true })
    const results = []
    for (const repo of repos) {
      const mine = items.filter(i => i.root === repo.root)
      if (!mine.length) continue
      const rows = await cleanupRows(repo, await listPrs(repo.root), usageOf(panes), stale)
      for (const item of mine) results.push(await deleteBranch(repo, rows, item))
    }
    cache.clear()
    return { results }
  },
}

// ---- Live terminal ----

const watchers = new Set()
process.on('exit', () => { for (const child of watchers) child.kill() })

// "observe" is read only: it does not resize the pane or take it from your Herdr window.
function watchPane(res, query) {
  const pane = query.get('pane'), cols = Number(query.get('cols')), rows = Number(query.get('rows'))
  const ok = n => Number.isInteger(n) && n > 0 && n <= 1000
  if (!/^[\w:]+$/.test(pane) || !ok(cols) || !ok(rows)) throw new Error('Bad terminal request')
  const child = spawn('herdr', ['terminal', 'session', 'observe', pane, '--cols', cols, '--rows', rows], { stdio: ['ignore', 'pipe', 'ignore'] })
  watchers.add(child)
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' }).flushHeaders()
  createInterface({ input: child.stdout }).on('line', line => res.write(`data: ${line}\n\n`))
  child.on('error', () => res.end())
  child.on('close', () => { watchers.delete(child); res.end() })
  res.on('close', () => child.kill())
}

// ---- HTTP ----

const files = {
  '/': ['index.html', 'text/html'],
  ...Object.fromEntries(['app.js', 'ansi.js', 'charts.js', 'keys.js', 'terminal.js', 'xterm/xterm.mjs'].map(f => [`/${f}`, [f, 'text/javascript']])),
  ...Object.fromEntries(['style.css', 'xterm/xterm.css'].map(f => [`/${f}`, [f, 'text/css']])),
}

async function readJson(req) {
  let body = ''
  for await (const chunk of req.setEncoding('utf8')) {
    body += chunk
    if (body.length > 1e6) throw new Error('Request too large')
  }
  return JSON.parse(body)
}

const server = http.createServer(async (req, res) => {
  const send = (code, body, type = 'application/json') => res.writeHead(code, {
    'content-type': `${type}; charset=utf-8`, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'self'; img-src data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'",
  }).end(type === 'application/json' ? JSON.stringify(body) : body)
  try {
    // This server can type into your terminals, so other websites must not be able to reach it.
    if (req.headers.host !== `localhost:${server.address().port}`) return send(403, { error: 'Bad host' })
    const url = new URL(req.url, `http://${req.headers.host}`)
    if (req.method === 'POST') {
      const ok = req.headers.origin === url.origin && req.headers['content-type'] === 'application/json'
      if (!ok) return send(403, { error: 'Bad origin' })
      const name = url.pathname.replace('/api/', '')
      if (!Object.hasOwn(actions, name)) return send(404, { error: 'Not found' })
      return send(200, await actions[name](await readJson(req)))
    }
    if (files[url.pathname]) {
      const [file, type] = files[url.pathname]
      return send(200, await readFile(new URL(`public/${file}`, import.meta.url)), type)
    }
    if (url.pathname === '/api/state') return send(200, await apiState())
    if (url.pathname === '/api/cleanup') return send(200, await apiCleanup(Number(url.searchParams.get('stale')) || 30))
    if (url.pathname === '/api/activity') return send(200, await apiActivity())
    if (url.pathname === '/api/worktree') return send(200, await apiWorktree(url.searchParams.get('path')))
    if (url.pathname === '/api/terminal') return watchPane(res, url.searchParams)
    if (url.pathname === '/api/output') return send(200, { output: (await readPane(url.searchParams.get('pane'), 'recent', 40, 'ansi')).trimEnd() })
    send(404, { error: 'Not found' })
  } catch (e) {
    send(500, { error: (e.stderr || e.message).trim() })
  }
})
// Port 0 picks any free port.
server.listen(Number(process.env.PORT || 0), '127.0.0.1', () => console.log(`http://localhost:${server.address().port}/`))
