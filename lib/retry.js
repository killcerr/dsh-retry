/**
 * Pure retry scheduling helpers and the durable-event policy key namespace.
 */

/** Versioned prefix stored in llm/retry.policyKey so this plugin's records are distinguishable. */
export const RETRY_POLICY_PREFIX = 'dsh-retry:v1'

/**
 * Policy key for one error-code chain. DSH's built-in retry projection keys its
 * state by provider plus policyKey, so including the code keeps separate
 * per-code chains separate there as well.
 * @param {string} code
 * @returns {string}
 */
export function policyKeyForCode(code) {
  return JSON.stringify([RETRY_POLICY_PREFIX, code])
}

/**
 * Whether an llm/retry record was produced by this plugin.
 * @param {unknown} data
 * @returns {boolean}
 */
export function isOwnRetryEvent(data) {
  if (data === null || typeof data !== 'object') return false
  const code = data.failure?.code
  return typeof code === 'string' && data.policyKey === policyKeyForCode(code)
}

/**
 * Bounded exponential backoff with symmetric jitter.
 * @param {{initialDelayMs:number,maxDelayMs:number,jitterRatio:number}} backoff
 * @param {number} retry - One-based retry number within this error-code chain.
 * @param {() => number} random - Sample in [0, 1].
 * @returns {number} delay in milliseconds.
 */
export function localDelayMs(backoff, retry, random = Math.random) {
  if (backoff.initialDelayMs === 0 || backoff.maxDelayMs === 0) return 0
  const exponent = Math.min(Math.max(retry - 1, 0), 1024)
  const exponential = Math.min(backoff.initialDelayMs * 2 ** exponent, backoff.maxDelayMs)
  const sample = Math.min(1, Math.max(0, random()))
  const jitter = 1 - backoff.jitterRatio + 2 * backoff.jitterRatio * sample
  return Math.max(0, Math.min(exponential * jitter, backoff.maxDelayMs))
}

/**
 * Choose the scheduled delay: a positive provider Retry-After hint is honored
 * only when it fits within maxDelayMs; otherwise local bounded backoff wins.
 * @param {{initialDelayMs:number,maxDelayMs:number,jitterRatio:number}} backoff
 * @param {number} retry - One-based retry number within this error-code chain.
 * @param {number|undefined} providerRetryAfterMs
 * @param {() => number} random
 * @returns {number} delay in milliseconds.
 */
export function scheduledDelayMs(backoff, retry, providerRetryAfterMs, random = Math.random) {
  if (typeof providerRetryAfterMs === 'number'
    && Number.isFinite(providerRetryAfterMs)
    && providerRetryAfterMs > 0
    && providerRetryAfterMs <= backoff.maxDelayMs) {
    return providerRetryAfterMs
  }
  return localDelayMs(backoff, retry, random)
}
