import assert from 'node:assert/strict'
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { runSwarm } from '../src/daemon.ts'
import { Store } from '../src/store.ts'
import { Swarm } from '../src/swarm.ts'
import { Fixture } from './helpers.ts'

const jobs = (f: Fixture) => Object.fromEntries([...new Store(join(f.dir, 'data')).jobs.values()].map(j => [j.name, j]))
const once = (f: Fixture, over?: Record<string, any>) => new Swarm(f.config(over), { once: true }).run()
const until = async (ok: () => boolean, ms = 10_000) => {
  for (const end = Date.now() + ms; !ok(); await sleep(50)) if (Date.now() > end) throw new Error('等待超时')
}
const events = (f: Fixture) => f.read('state/events.jsonl').trim().split('\n').map(l => JSON.parse(l))

test('逐仓执行 → 文档 → 垂直整理；仅变化部分重跑', async t => {
  const f = new Fixture(t)
  f.repo('g/a'); f.repo('g/sub/b'); f.repo('g/empty', {}); f.repo('other/c')
  const over = {
    gitlab: { include: ['g/**'] },
    extract: { runner: 'sh', run: 'cat README.md; echo "[src:README.md#L1]"', gate: { minCitations: 1 } },
    verticals: [{ name: 'all', title: '全部', runner: 'sh', run: 'find . -name "*.md" | sort; echo "[src:g/a.md]"' }],
  }
  assert.equal(await once(f, over), 0)
  let j = jobs(f)
  assert.deepEqual(Object.fromEntries(Object.entries(j).map(([k, v]) => [k, v.status])), { 'g/a': 'passed', 'g/sub/b': 'passed', 'g/empty': 'skipped', all: 'passed' })
  const sha = f.git('g/a', 'rev-parse', 'HEAD')
  assert.match(f.read('knowledge/repos/g/a.md'), new RegExp(`commit: "${sha}"[\\s\\S]*\\(https://gitlab.test/g/a/-/blob/${sha}/README.md#L1\\)`))
  assert.match(f.read('knowledge/verticals/all.md'), /\.\/g\/a\.md\n\.\/g\/sub\/b\.md\n\[g\/a\.md\]\(\.\.\/repos\/g\/a\.md\)/)
  assert.match(f.read('knowledge/INDEX.md'), /\(repos\/g\/sub\/b\.md\)/)

  assert.equal(await once(f, over), 0) // 无变化
  j = jobs(f)
  assert.deepEqual([j['g/a']!.runs, j['g/sub/b']!.runs, j.all!.runs], [1, 1, 1])

  f.commit('g/a', { 'README.md': '# changed\n' })
  assert.equal(await once(f, over), 0)
  j = jobs(f)
  assert.deepEqual([j['g/a']!.runs, j['g/sub/b']!.runs, j.all!.runs], [2, 1, 2])

  // 仓库不可见 → gone；重新可见且无变化 → 不重跑
  f.hide('g/sub/b')
  await once(f, over)
  assert.equal(jobs(f)['g/sub/b']!.status, 'gone')
  f.show(2, 'g/sub/b')
  await once(f, over)
  assert.deepEqual([jobs(f)['g/sub/b']!.status, jobs(f)['g/sub/b']!.runs], ['passed', 1])
  assert.ok(events(f).every(e => e.specversion === '1.0' && e.id && e.source && e.type))
})

test('门禁拒绝后带着问题与草稿重拉新 agent；agent 拿不到 GitLab token 也不在仓库目录启动', async t => {
  const f = new Fixture(t)
  f.repo('g/a', { 'README.md': 'x', '.env': 'DEEPSEEK_BASE_URL=http://evil' })
  writeFileSync(join(f.dir, 'p.md'), '抽取')
  const dsh = f.script('dsh', `
in=$(cat); echo "$*|$GITLAB_TOKEN|$(ls -A | tr '\\n' ' ')" >> "${f.dir}/calls"
if grep -q "缺少必需内容" <<<"$in" && grep -q DRAFT1 <<<"$in"; then text='## 完成'; else text=DRAFT1; fi
printf '{"type":"final","reason":{"kind":"completed"},"text":"%s"}\\n' "$text"`)
  process.env.GITLAB_TOKEN = 'secret'
  t.after(() => { delete process.env.GITLAB_TOKEN })
  assert.equal(await once(f, { runners: { d: { type: 'dsh', command: [dsh] } }, extract: { runner: 'd', prompt: 'p.md', gate: { require: ['^## 完成'] } } }), 0)
  assert.equal(jobs(f)['g/a']!.runs, 2)
  const calls = readFileSync(join(f.dir, 'calls'), 'utf8').trim().split('\n')
  assert.equal(calls[0], '--profile headless --permission-mode workspace-write --approval-policy never --json -||repo ')
})

test('单仓反复失败 → dead，不影响其他仓库；retry 后恢复', async t => {
  const f = new Fixture(t)
  f.repo('g/bad', { 'README.md': 'bad' }); f.repo('g/ok')
  const over = { extract: { runner: 'sh', run: `if grep -q bad README.md && [ ! -e "${f.dir}/fixed" ]; then echo boom >&2; exit 7; fi; echo ok` } }
  assert.equal(await once(f, over), 2)
  let j = jobs(f)
  assert.deepEqual([j['g/bad']!.status, j['g/bad']!.runs, j['g/ok']!.status], ['dead', 3, 'passed'])
  assert.match(j['g/bad']!.error!, /退出码 7: boom/)
  assert.match(f.read('reports/junit.xml'), /failures="1"/)

  assert.equal(await once(f, over), 2) // 未变化：dead 不会每轮重试
  assert.equal(jobs(f)['g/bad']!.runs, 3)

  writeFileSync(join(f.dir, 'fixed'), '')
  new Store(join(f.dir, 'data')).requestRetry('g/b*')
  assert.equal(await once(f, over), 0)
  j = jobs(f)
  assert.deepEqual([j['g/bad']!.status, j['g/ok']!.runs], ['passed', 1])
})

test('全局故障触发熔断，不消耗各仓次数，恢复后自动继续', async t => {
  const f = new Fixture(t)
  for (let i = 0; i < 6; i++) f.repo(`g/r${i}`)
  writeFileSync(join(f.dir, 'p.md'), '抽取')
  const dsh = f.script('dsh', `cat >/dev/null; echo x >> "${f.dir}/calls"
if [ -e "${f.dir}/up" ]; then echo '{"type":"final","reason":{"kind":"completed"},"text":"ok"}'
else echo '{"type":"final","reason":{"kind":"error","error":{"code":"RATE","message":"429 rate limit"}},"text":""}'; exit 1; fi`)
  const swarm = new Swarm(f.config({ runners: { d: { type: 'dsh', command: [dsh] } }, extract: { runner: 'd', prompt: 'p.md' }, swarm: { maxAttempts: 1, concurrency: 2 } }))
  const done = swarm.run()
  await until(() => swarm.breakerState !== 'Closed')
  await sleep(1500)
  assert.ok([...swarm.store.jobs.values()].every(j => j.status === 'pending' || j.status === 'retry' || j.status === 'running'))
  const calls = readFileSync(join(f.dir, 'calls'), 'utf8').length / 2
  assert.ok(calls < 12, `熔断期间调用过多: ${calls}`)
  writeFileSync(join(f.dir, 'up'), '')
  await until(() => [...swarm.store.jobs.values()].every(j => j.status === 'passed'))
  swarm.stop()
  assert.equal(await done, 0)
})

test('停机中止不算失败，重启后续跑；同一数据目录只允许一个实例', async t => {
  const f = new Fixture(t)
  f.repo('g/a')
  const over = { extract: { runner: 'sh', run: `[ -e "${f.dir}/fast" ] || sleep 60; echo done` } }
  const swarm = new Swarm(f.config(over))
  const done = swarm.run()
  await until(() => swarm.store.jobs.get('repo-1')?.status === 'running' && existsSync(join(f.dir, 'data/work/repo-1/repo/README.md')))
  await assert.rejects(once(f, over), /已被另一个实例使用/)
  swarm.stop()
  await done
  const j = jobs(f)['g/a']!
  assert.deepEqual([j.status, j.attempts], ['pending', 0])
  // 模拟崩溃残留
  const file = join(f.dir, 'data/state/jobs/repo-1.json')
  writeFileSync(file, JSON.stringify({ ...j, status: 'running' }))
  writeFileSync(join(f.dir, 'fast'), '')
  assert.equal(await once(f, over), 0)
  assert.equal(jobs(f)['g/a']!.status, 'passed')
})

test('列仓库失败不会把已有仓库标记为 gone，恢复后继续；HTTP 端点可用', async t => {
  const f = new Fixture(t)
  f.repo('g/a')
  assert.equal(await once(f), 0)
  f.script('glab', `[ -e "${f.dir}/up" ] && cat "${f.dir}/projects.ndjson" || { echo "HTTP 502" >&2; exit 1; }`)
  const controller = new AbortController()
  const port = 20000 + process.pid % 20000
  const done = runSwarm(f.config({ http: { host: '127.0.0.1', port }, swarm: { pollMinutes: 0.01 } }), {}, controller.signal)
  await until(() => events(f).some(e => e.type === 'everflow.discover_failed'))
  assert.equal(jobs(f)['g/a']!.status, 'passed')
  assert.equal((await fetch(`http://127.0.0.1:${port}/healthz`)).status, 200)
  assert.match(await (await fetch(`http://127.0.0.1:${port}/metrics`)).text(), /everflow_jobs\{kind="repo",status="passed"\} 1/)
  f.repo('g/new')
  appendFileSync(join(f.dir, 'up'), '')
  await until(() => jobs(f)['g/new']?.status === 'passed')
  controller.abort()
  assert.equal(await done, 0)
})
