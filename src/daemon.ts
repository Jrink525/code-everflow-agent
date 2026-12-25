import type { Config } from './config.ts'
import { serve } from './http.ts'
import { Swarm, type SwarmOptions } from './swarm.ts'

/** 运行 swarm（及可选的 HTTP 端点），signal 触发后优雅停止。 */
export async function runSwarm(config: Config & { baseDir: string }, options: SwarmOptions, signal: AbortSignal): Promise<number> {
  const swarm = new Swarm(config, options)
  const stop = () => swarm.stop()
  if (signal.aborted) stop()
  signal.addEventListener('abort', stop, { once: true })
  const server = config.http && !options.once ? await serve(swarm, config.http.host, config.http.port) : undefined
  try {
    return await swarm.run()
  } finally {
    signal.removeEventListener('abort', stop)
    server?.close()
    server?.closeAllConnections()
  }
}
