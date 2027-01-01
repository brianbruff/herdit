// Reads git and GitHub facts, sorts branches into safe / check / keep, and deletes them.
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const DAY = 86400

// At most 8 child processes at once, so a big repo list does not swamp the machine.
let free = 8
const waiting = []
async function run(cmd, args, cwd) {
  if (free > 0) free--
  else await new Promise(resolve => waiting.push(resolve))
  try {
    const env = { ...process.env, LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1' }
    return (await exec(cmd, args, { cwd, env, maxBuffer: 1 << 26, timeout: 60_000 })).stdout
  } finally {
    const next = waiting.shift()
    if (next) next()
    else free++
  }
}
// --no-optional-locks: background reads must not take index.lock while an agent is working.
export const git = (cwd, ...args) => run('git', ['--no-optional-locks', '-C', cwd, ...args])
const gh = async (cwd, ...args) => JSON.parse(await run('gh', args, cwd))

export const shortRef = ref => ref.replace(/^refs\/(heads|remotes)\//, '')
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`

async function findBase(root) {
  const head = await git(root, 'symbolic-ref', '-q', 'refs/remotes/origin/HEAD').catch(() => '')
  const current = await git(root, 'symbolic-ref', '-q', 'HEAD').catch(() => '')
  const names = [head.trim(), 'refs/remotes/origin/main', 'refs/remotes/origin/master', 'refs/heads/main', 'refs/heads/master', current.trim()]
  for (const ref of names.filter(Boolean)) {
    if (await git(root, 'rev-parse', '-q', '--verify', `${ref}^{commit}`).catch(() => '')) return ref
  }
  return null
}

async function listWorktrees(root) {
  const out = await git(root, 'worktree', 'list', '--porcelain', '-z')
  const trees = out.split('\0\0').filter(Boolean).map((block, i) => {
    const f = Object.fromEntries(block.split('\0').filter(Boolean).map(line => {
      const at = line.indexOf(' ')
      return at < 0 ? [line, true] : [line.slice(0, at), line.slice(at + 1)]
    }))
    return {
      path: f.worktree, head: f.HEAD, branch: f.branch ? shortRef(f.branch) : null,
      main: i === 0, bare: !!f.bare, locked: !!f.locked, prunable: !!f.prunable,
    }
  })
  await Promise.all(trees.filter(t => !t.bare && !t.prunable).map(async t => {
    // null means "could not tell", which the cleanup rules treat as a reason to keep.
    t.dirty = await git(t.path, 'status', '--porcelain').then(s => s.split('\n').filter(Boolean).length, () => null)
    if (!t.branch) t.committed = Number(await git(t.path, 'log', '-1', '--format=%ct').catch(() => 0))
  }))
  return trees.filter(t => !t.bare)
}

async function listBranches(root, base) {
  if (!base) return []
  const fields = ['refname', 'objectname', 'committerdate:unix', 'upstream', 'upstream:track,nobracket', `ahead-behind:${base}`]
  const out = await git(root, 'for-each-ref', 'refs/heads', `--format=${fields.map(f => `%(${f})`).join('%00')}`)
  return out.split('\n').filter(Boolean).map(line => {
    const [ref, sha, committed, upstream, track, counts] = line.split('\0')
    const [ahead, behind] = counts.split(' ').map(Number)
    return {
      branch: shortRef(ref), sha, committed: Number(committed), ahead, behind,
      upstream: upstream ? shortRef(upstream) : null, gone: track === 'gone',
      unpushed: Number(/ahead (\d+)/.exec(track)?.[1] ?? 0),
    }
  })
}

export async function scanRepo(root) {
  const base = await findBase(root)
  const [worktrees, branches] = await Promise.all([listWorktrees(root), listBranches(root, base)])
  for (const t of worktrees) {
    const b = branches.find(b => b.branch === t.branch)
    if (b) Object.assign(t, { committed: b.committed, ahead: b.ahead, behind: b.behind })
  }
  return { root, base, worktrees, branches }
}

// Commits made on this machine per local day, oldest first. Going by committer leaves out GitHub's squash commits,
// which would count the same work twice.
export async function dailyCommits(root, days = 14, now = new Date()) {
  const name = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  const count = Object.fromEntries(Array.from({ length: days }, (_, i) =>
    [name(new Date(now.getFullYear(), now.getMonth(), now.getDate() - days + 1 + i)), 0]))
  const email = (await git(root, 'config', 'user.email').catch(() => '')).trim()
  if (!email) return count
  const out = await git(root, 'log', '--branches', '--no-merges', '--fixed-strings', `--committer=<${email}>`,
    `--since=${Object.keys(count)[0]} 00:00`, '--date=format-local:%Y-%m-%d', '--format=%cd')
  for (const day of out.split('\n')) if (day in count) count[day]++
  return count
}

// null means GitHub could not be asked (no remote, gh missing, offline).
// shortcut: only the newest 300 PRs, raise it if old squash merges show up as "check first".
export const listPrs = root => gh(root, 'pr', 'list', '--state', 'all', '--limit', '300', '--json',
  'number,state,headRefName,headRefOid,baseRefName,isCrossRepository')
  .then(prs => prs.filter(p => !p.isCrossRepository), () => null)

const cherryCache = new Map()
async function patchMerged(root, base, b) {
  const baseSha = (await git(root, 'rev-parse', base)).trim()
  const key = `${baseSha} ${b.sha}`
  if (!cherryCache.has(key)) {
    const lines = (await git(root, 'cherry', baseSha, b.sha)).split('\n').filter(Boolean)
    // git cherry leaves out merge commits, so the count must match too.
    cherryCache.set(key, lines.length === b.ahead && lines.every(l => l.startsWith('-')))
  }
  return cherryCache.get(key)
}

async function pickPr(root, b, prs) {
  const mine = (prs ?? []).filter(p => p.headRefName === b.branch)
  const exact = mine.find(p => p.state === 'MERGED' && p.headRefOid === b.sha)
  if (exact) return { ...exact, since: 0 }
  const open = mine.find(p => p.state === 'OPEN')
  if (open) return open
  for (const p of mine.filter(p => p.state === 'MERGED')) {
    // Fails when the name was reused for other work, or that commit is not here: then it is not our PR.
    const since = await git(root, 'merge-base', '--is-ancestor', p.headRefOid, b.sha)
      .then(() => git(root, 'rev-list', '--count', `${p.headRefOid}..${b.sha}`), () => null)
    if (since) return { ...p, since: Number(since) }
  }
  return mine.find(p => p.state === 'CLOSED') ?? null
}

// Keep rules come first and always win. Anything uncertain is never "safe".
export function classify(b, { base, stale, now = Date.now() / 1000 }) {
  const keep = (reason, merged = false) => ({ bucket: 'keep', reason, merged })
  const check = (reason, merged = false) => ({ bucket: 'check', reason, merged })
  const baseName = shortRef(base)
  const days = Math.floor((now - b.committed) / DAY)
  const live = b.worktree && !b.worktree.prunable
  const { pr } = b

  let merged = null
  if (pr?.state === 'MERGED' && pr.since === 0) merged = `Merged into ${pr.baseRefName} via PR #${pr.number}`
  else if (b.ahead === 0) merged = `Merged into ${baseName}; ${plural(days, 'day')} old`
  else if (b.patchMerged) merged = `Patch matches ${baseName} (rebase merge)`
  const isMerged = !!merged || pr?.state === 'MERGED'

  if (b.branch === baseName.replace(/^origin\//, '')) return keep('Default branch')
  if (['main', 'master', 'develop'].includes(b.branch)) return keep('Long-lived branch')
  if (live) {
    if (b.worktree.main) return keep('Checked out in the main folder', isMerged)
    if (b.agents) return keep('Agent running in this folder', isMerged)
    if (b.panes) return keep('Herdr pane open in this folder', isMerged)
    if (b.worktree.dirty === null) return keep('Could not read the worktree status', isMerged)
    if (b.worktree.dirty) return keep(`Dirty: ${plural(b.worktree.dirty, 'uncommitted file')}`, isMerged)
  }
  if (b.worktree?.locked) return keep('Worktree is locked', isMerged)

  if (merged) {
    if (live) return check(`${merged}. Clean worktree still there; its ignored files go too`, true)
    return { bucket: 'safe', merged: true, reason: merged + (b.worktree ? '; worktree folder is gone (prunable)' : '') }
  }
  if (b.unpushed) return keep(`Unpushed: ${plural(b.unpushed, 'commit')} ahead`, isMerged)
  if (pr?.state === 'OPEN') return keep(`PR #${pr.number} is open`)
  if (pr?.state === 'MERGED') return check(`Merged in PR #${pr.number}; ${plural(pr.since, 'commit')} since`, true)
  if (!b.upstream) return keep(`Never pushed: ${plural(b.ahead, 'commit')} only here`)
  if (b.gone) return check(`Upstream gone; ${plural(b.ahead, 'commit')} not in ${baseName}; ${plural(days, 'day')} old`)
  if (days >= stale) {
    const found = !b.prKnown ? 'PR status unknown' : pr ? `PR #${pr.number} was closed` : 'no PR found'
    return check(`Stale ${plural(days, 'day')}; ${found}`)
  }
  return keep(`Active: last commit ${plural(days, 'day')} ago`)
}

const quote = s => /^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replaceAll("'", `'\\''`)}'`
const shell = args => ['git', ...args].map(quote).join(' ')
const deleteSteps = (root, b) => [
  ...(b.worktree ? [['-C', root, 'worktree', 'remove', '--', b.worktree.path]] : []), // no --force: git refuses if dirty
  ['-C', root, 'branch', '-D', '--', b.branch],
]

// usage(path) -> { agents, panes } open in that worktree right now.
export async function cleanupRows(repo, prs, usage, stale) {
  if (!repo.base) return []
  return Promise.all(repo.branches.map(async b => {
    const worktree = repo.worktrees.find(t => t.branch === b.branch) ?? null
    const facts = {
      ...b, worktree, ...(worktree && usage(worktree.path)), prKnown: !!prs,
      pr: await pickPr(repo.root, b, prs),
      patchMerged: b.ahead > 0 && await patchMerged(repo.root, repo.base, b).catch(() => false),
    }
    return {
      root: repo.root, branch: b.branch, sha: b.sha, hasWorktree: !!worktree, liveWorktree: !!worktree && !worktree.prunable,
      ...classify(facts, { base: repo.base, stale }), commands: deleteSteps(repo.root, facts).map(shell),
    }
  }))
}

// rows must be freshly read. Every item is checked against them again before anything is removed.
export async function deleteBranch(repo, rows, { branch, sha }) {
  const row = rows.find(r => r.branch === branch)
  const result = { root: repo.root, branch }
  if (!row) return { ...result, error: 'Branch no longer exists' }
  if (row.sha !== sha) return { ...result, error: 'Branch moved since you looked. Nothing deleted' }
  if (row.bucket === 'keep') return { ...result, error: `Refused. ${row.reason}` }
  const worktree = repo.worktrees.find(t => t.branch === branch)
  try {
    for (const step of deleteSteps(repo.root, { branch, worktree })) await run('git', step)
    return { ...result, restore: shell(['-C', repo.root, 'branch', '--', branch, sha]) }
  } catch (e) {
    return { ...result, error: (e.stderr || e.message).trim() }
  }
}

export async function worktreeDetail(repo, tree) {
  const at = tree.path
  const [log, mergeBase] = await Promise.all([
    git(at, 'log', '--format=%h%x00%s%x00%ct', '-n', '50', `${repo.base}..HEAD`),
    git(at, 'merge-base', repo.base, 'HEAD').catch(() => 'HEAD'), // unrelated history: show only uncommitted changes
  ])
  const [diff, untracked] = await Promise.all([
    git(at, 'diff', '--numstat', '--no-renames', '--no-ext-diff', '--no-textconv', '-z', mergeBase.trim()),
    git(at, 'ls-files', '--others', '--exclude-standard', '-z'),
  ])
  return {
    commits: log.split('\n').filter(Boolean).map(l => {
      const [sha, subject, committed] = l.split('\0')
      return { sha, subject, committed: Number(committed) }
    }),
    files: [
      ...diff.split('\0').filter(Boolean).map(l => {
        const [added, removed, ...path] = l.split('\t')
        return { path: path.join('\t'), added, removed }
      }),
      ...untracked.split('\0').filter(Boolean).map(path => ({ path, untracked: true })),
    ],
  }
}

export async function pullRequest(root, branch) {
  const prs = await gh(root, 'pr', 'list', '--head', branch, '--state', 'all', '--limit', '1', '--json',
    'number,state,isDraft,url,reviewDecision,statusCheckRollup').catch(() => null)
  if (!prs) return { unknown: true }
  if (!prs.length) return null
  const { statusCheckRollup, ...pr } = prs[0]
  const outcomes = (statusCheckRollup ?? []).map(c => c.conclusion || c.state || 'PENDING')
  const count = names => outcomes.filter(o => names.includes(o)).length
  const passed = count(['SUCCESS', 'NEUTRAL', 'SKIPPED'])
  const pending = count(['PENDING', 'EXPECTED'])
  return { ...pr, checks: { total: outcomes.length, passed, pending, failed: outcomes.length - passed - pending } }
}
