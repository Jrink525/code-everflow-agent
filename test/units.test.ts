import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { ConfigSchema, jsonSchema, loadConfig, resolveTask } from '../src/config.ts'
import { inspect, linkCitations } from '../src/gate.ts'
import { run } from '../src/proc.ts'
import { toJUnit } from '../src/report.ts'
import { parseAgentOutput } from '../src/runner.ts'
import { Fixture } from './helpers.ts'

const gate = (g: object) => ConfigSchema.parse({ runners: { s: { type: 'shell' } }, extract: { runner: 's', run: 'x', gate: g } }).extract.gate

test('模板配置有效，且随包 schema 与代码同步', () => {
  const config = loadConfig('templates/everflow.config.json')
  for (const t of [config.extract, ...config.verticals]) assert.ok(resolveTask(config, t).text.length > 100)
  assert.deepEqual(JSON.parse(readFileSync('everflow.schema.json', 'utf8')), JSON.parse(JSON.stringify(jsonSchema())))
})

test('配置错误给出位置', () => {
  const r = ConfigSchema.safeParse({ runners: { d: { type: 'dsh' } }, extract: { runner: 'd', run: 'ls', gate: { require: ['('] } } })
  assert.ok(!r.success)
  assert.deepEqual(ConfigSchema.safeParse({ runners: { d: { type: 'dsh' } }, extract: { runner: 'd', run: 'ls' } }).error?.issues.map(i => i.path.join('.')), ['extract.prompt', 'extract.run'])
})

test('门禁：引用核验、越界、密钥、自定义命令', async t => {
  const f = new Fixture(t)
  const root = join(f.dir, 'r')
  mkdirSync(root)
  writeFileSync(join(root, 'a.ts'), 'one\ntwo\n')
  symlinkSync('/etc/passwd', join(root, 'evil'))
  const check = async (text: string, g: object) => (await inspect(text, gate(g), { root, artifact: join(f.dir, 'art.md'), env: {}, signal: new AbortController().signal }))
    .filter(c => c.problem)

  assert.deepEqual(await check('ok [src:a.ts#L1-L2] [src:a.ts]', { minCitations: 2 }), [])
  const bad = await check('[src:a.ts#L99] [src:no.ts] [src:../art.md] [src:evil#L1]', { minCitations: 1 })
  assert.deepEqual(bad.map(b => b.name), ['citations', 'citation-accuracy'])
  assert.match(bad[1]!.problem!, /L99\]（行号超出文件）.*no\.ts\]（文件不存在）.*evil#L1\]（路径越界）/)

  const token = 'glpat-' + 'a'.repeat(24)
  const leak = await check(`token ${token}`, {})
  assert.equal(leak[0]!.name, 'secrets')
  assert.ok(!leak[0]!.problem!.includes(token))
  assert.deepEqual(await check('postgres://user:<password>@host 与 https://user:****@host', {}), [])

  assert.match((await check('hello', { command: 'grep -q world "$EVERFLOW_ARTIFACT" || { echo 缺 world; exit 1; }' }))[0]!.problem!, /缺 world/)
  assert.deepEqual((await check('短', { minChars: 5, require: ['^## A'], forbid: ['短'] })).map(b => b.name), ['length', 'require ^## A', 'forbid 短'])
})

test('引用转成带 commit 的链接', () => {
  assert.equal(linkCitations('x [src:src/a b.ts] [src:src/a.ts#L1-L3]', (p, a) => `U/${p}${a}`), 'x [src:src/a b.ts] [src/a.ts#L1-3](U/src/a.ts#L1-3)')
})

test('解析 dsh / claude 事件流', () => {
  assert.deepEqual(parseAgentOutput('dsh', '{"type":"text"}\nnoise\n{"type":"final","reason":{"kind":"completed"},"text":"T"}\n'), { text: 'T' })
  assert.match((parseAgentOutput('dsh', '{"type":"final","reason":{"kind":"error","error":{"code":"MISSING_CREDENTIAL","message":"m"}},"text":""}') as { error: string }).error, /MISSING_CREDENTIAL/)
  assert.deepEqual(parseAgentOutput('claude', '{"type":"result","subtype":"success","is_error":false,"result":"R"}'), { text: 'R' })
  assert.deepEqual(parseAgentOutput('claude', '{"type":"result","subtype":"error_max_budget_usd","is_error":true}'), { error: 'error_max_budget_usd: ' })
  assert.equal(parseAgentOutput('claude', ''), undefined)
})

test('超时 / 卡死会终止整个进程组', async () => {
  const start = Date.now()
  assert.equal((await run(['bash', '-c', 'sleep 30 & sleep 30'], { timeoutMs: 200 })).killed, 'timeout')
  assert.equal((await run(['bash', '-c', 'echo hi; sleep 30'], { timeoutMs: 20_000, idleMs: 300 })).killed, 'idle')
  // 主进程退出但遗留后台进程占着管道，也不应挂住
  assert.equal((await run(['bash', '-c', 'sleep 30 & echo ok'], { timeoutMs: 20_000 })).stdout, 'ok\n')
  assert.ok(Date.now() - start < 5000)
})

test('JUnit 转义', () => {
  const out = toJUnit([{ id: 'a', kind: 'repo', name: 'g/<a>', status: 'dead', attempts: 1, infraFailures: 0, runs: 1, error: '"x" & \u0001y' }])
  assert.match(out, /name="g\/&lt;a&gt;" tests="1" failures="1"/)
  assert.match(out, /message="&quot;x&quot; &amp; y"/)
})
