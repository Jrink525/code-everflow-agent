/** 环境问题（凭证、限流、网络、命令缺失）：计入熔断器，尽量不消耗仓库自己的重试次数。 */
export class InfraError extends Error {}
/** 单个仓库的执行失败（崩溃、超时、无权限）。 */
export class RunError extends Error {}
/** 因停机被中止，不算失败。 */
export class AbortedError extends Error {}
