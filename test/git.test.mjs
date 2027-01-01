import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { classify, cleanupRows, dailyCommits, deleteBranch, scanRepo, worktreeDetail } from '../git.mjs'

const now = 1_800_000_000
const branch = {
  branch: 'feat/x', sha: 'a', committed: now - 5 * 86400, ahead: 2, behind: 0, upstream: 'origin/feat/x', gone: false,
  unpushed: 0, worktree: null, pr: null, prKnown: true, patchMerged: false,
}
const clean = { path: '/w', main: false, locked: false, prunable: false, dirty: 0 }
const merged = { ahead: 0 }
const pr = { number: 7, baseRefName: 'main', since: 0 }

for (const [name, facts, bucket, reason] of [
  ['merged, no worktree', merged, 'safe', /Merged into origin.main/],
  ['merged, folder gone', { ...merged, worktree: { ...clean, prunable: true } }, 'safe', /prunable/],
  ['rebase merged', { patchMerged: true }, 'safe', /Patch matches/],
  ['squash merged', { pr: { ...pr, state: 'MERGED' }, gone: true }, 'safe', /PR #7/],
  ['merged, clean worktree', { ...merged, worktree: clean }, 'check', /still there/],
  ['commits after the merge', { pr: { ...pr, state: 'MERGED', since: 1 } }, 'check', /1 commit since/],
  ['upstream gone', { gone: true }, 'check', /2 commits not in origin.main/],
  ['stale', { committed: now - 40 * 86400 }, 'check', /no PR found/],
  ['stale, GitHub unknown', { committed: now - 40 * 86400, prKnown: false }, 'check', /unknown/],
  ['active', {}, 'keep', /Active/],
  ['open PR', { committed: now - 40 * 86400, pr: { ...pr, state: 'OPEN' } }, 'keep', /open/],
  ['never pushed', { upstream: null, committed: 0 }, 'keep', /Never pushed/],
  ['unpushed beats merged PR', { unpushed: 1, pr: { ...pr, state: 'MERGED', since: 1 } }, 'keep', /Unpushed/],
  ['default branch', { ...merged, branch: 'main' }, 'keep', /Default/],
  ['develop', { ...merged, branch: 'develop' }, 'keep', /Long-lived/],
  ['dirty beats merged', { ...merged, worktree: { ...clean, dirty: 3 } }, 'keep', /3 uncommitted/],
  ['unreadable status beats merged', { ...merged, worktree: { ...clean, dirty: null } }, 'keep', /Could not read/],
  ['agent beats merged', { ...merged, worktree: clean, agents: 1, panes: 1 }, 'keep', /Agent/],
  ['open pane beats merged', { ...merged, worktree: clean, agents: 0, panes: 1 }, 'keep', /pane/],
  ['locked beats merged', { ...merged, worktree: { ...clean, prunable: true, locked: true } }, 'keep', /locked/],
  ['main folder', { ...merged, worktree: { ...clean, main: true } }, 'keep', /main folder/],
]) {
  test(`classify: ${name}`, () => {
    const r = classify({ ...branch, ...facts }, { base: 'refs/remotes/origin/main', stale: 30, now })
    assert.equal(r.bucket, bucket)
    assert.match(r.reason, reason)
  })
}

const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'herdit-')))
after(() => rmSync(dir, { recursive: true }))
const g = (...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', stdio: 'pipe' }).trim()
const commit = (file, message) => { writeFileSync(path.join(dir, file), message); g('add', file); g('commit', '-m', message) }

test('scan, classify and delete on a real repo', async () => {
  g('init', '-b', 'main')
  writeFileSync(path.join(dir, '.git/info/exclude'), 'wt-*\n')
  commit('a', 'first')
  g('checkout', '-b', 'picked'); commit('b', 'picked work')
  g('checkout', '-b', 'mine', 'main'); commit('c', 'mine only')
  g('checkout', 'main'); commit('d', 'main moves on'); g('cherry-pick', 'picked')
  for (const name of ['gone', 'clean', 'dirty']) g('worktree', 'add', '-b', name, path.join(dir, `wt-${name}`))
  rmSync(path.join(dir, 'wt-gone'), { recursive: true })
  writeFileSync(path.join(dir, 'wt-dirty/new file'), 'x')

  const read = async () => {
    const repo = await scanRepo(dir)
    return { repo, rows: await cleanupRows(repo, null, () => ({ agents: 0, panes: 0 }), 30) }
  }
  const { repo, rows } = await read()
  assert.deepEqual(Object.fromEntries(rows.map(r => [r.branch, r.bucket])),
    { main: 'keep', picked: 'safe', mine: 'keep', gone: 'safe', clean: 'check', dirty: 'keep' })

  const detail = await worktreeDetail(repo, repo.worktrees.find(t => t.branch === 'dirty'))
  assert.deepEqual(detail.files, [{ path: 'new file', untracked: true }])

  const sha = name => rows.find(r => r.branch === name).sha
  for (const name of ['picked', 'gone', 'clean']) {
    const r = await deleteBranch(repo, rows, { branch: name, sha: sha(name) })
    assert.equal(r.error, undefined)
    assert.ok(r.restore.endsWith(`${name} ${sha(name)}`))
  }
  assert.match((await deleteBranch(repo, rows, { branch: 'dirty', sha: sha('dirty') })).error, /Refused/)
  assert.match((await deleteBranch(repo, rows, { branch: 'mine', sha: 'old' })).error, /moved/)
  assert.ok(!existsSync(path.join(dir, 'wt-clean')))
  assert.ok(existsSync(path.join(dir, 'wt-dirty/new file')))
  assert.deepEqual((await read()).rows.map(r => r.branch).sort(), ['dirty', 'main', 'mine'])
})

test('git refuses a worktree that got dirty after the check', async () => {
  g('worktree', 'add', '-b', 'race', path.join(dir, 'wt-race'))
  const repo = await scanRepo(dir)
  const rows = await cleanupRows(repo, null, () => ({ agents: 0, panes: 0 }), 30)
  writeFileSync(path.join(dir, 'wt-race/late'), 'x')
  const row = rows.find(r => r.branch === 'race')
  assert.match((await deleteBranch(repo, rows, row)).error, /untracked/)
  assert.ok(existsSync(path.join(dir, 'wt-race/late')))
  assert.ok(g('branch', '--list', 'race'))
})

test('daily commits count only my own work, by local day', async () => {
  const before = Object.values(await dailyCommits(dir)).reduce((a, b) => a + b)
  assert.equal(before, 0) // no user.email in this repo matches
  g('config', 'user.email', 't@t')
  const days = await dailyCommits(dir)
  assert.equal(Object.keys(days).length, 14)
  const mine = Number(g('rev-list', '--count', '--branches', '--no-merges'))
  assert.ok(mine > 0)
  assert.equal(Object.values(days).at(-1), mine)
  assert.equal(Object.values(await dailyCommits(dir, 14, new Date(Date.now() + 20 * 86400e3))).at(-1), 0)
})
