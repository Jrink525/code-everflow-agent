import { createServer, type Server } from 'node:http'
import { Gauge, Registry, collectDefaultMetrics } from '@prometheus-io/client'
import { summarize } from './report.ts'
import type { Swarm } from './swarm.ts'

/** 主循环超过该时间没有活动即视为不健康（需大于 glab 列仓库的超时）。 */
const STALL_MS = 15 * 60_000

export function serve(swarm: Swarm, host: string, port: number): Promise<Server> {
  const registry = new Registry()
  collectDefaultMetrics({ register: registry })
  new Gauge({
    name: 'everflow_jobs', help: '各状态任务数', labelNames: ['kind', 'status'], registers: [registry],
    collect() {
      this.reset()
      for (const j of swarm.store.jobs.values()) this.inc({ kind: j.kind, status: j.status })
    },
  })
  new Gauge({
    name: 'everflow_breaker_open', help: '熔断器是否未闭合（1 = 基础设施故障）', registers: [registry],
    collect() { this.set(swarm.breakerState === 'Closed' ? 0 : 1) },
  })
  new Gauge({
    name: 'everflow_last_tick_timestamp_seconds', help: '主循环最近一次活动时间', registers: [registry],
    collect() { this.set(swarm.beat / 1000) },
  })
  const server = createServer(async (req, res) => {
    const send = (code: number, type: string, body: string) => { res.writeHead(code, { 'content-type': type }).end(body) }
    if (req.method !== 'GET') return send(405, 'text/plain', 'method not allowed\n')
    switch (req.url) {
      case '/healthz': {
        const ok = Date.now() - swarm.beat < STALL_MS
        return send(ok ? 200 : 503, 'application/json', JSON.stringify({ status: ok ? 'ok' : 'stalled', breaker: swarm.breakerState }))
      }
      case '/metrics': return send(200, registry.contentType, await registry.metrics())
      case '/status': return send(200, 'application/json', JSON.stringify(summarize(swarm.store)))
      default: return send(404, 'text/plain', 'not found\n')
    }
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, host, () => resolve(server))
  })
}
