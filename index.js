/**
 * dsh-retry: per-error-code automatic retry for failed model requests.
 *
 * Recovery runs on the agent loop's `agent/request-error` waterfall. The
 * listener is prepended so configured codes claim recovery before DSH's
 * built-in `dsh-llm-retry` executor. Each scheduled attempt is written as a
 * standard durable `llm/retry` record before backoff and a matching
 * `llm/retry-started` record before the loop reissues the request.
 */

import { randomUUID } from 'node:crypto'
import { Config, normalizeConfig } from './lib/config.js'
import { findMatchingRule } from './lib/matcher.js'
import { retryProjection } from './lib/projection.js'
import { policyKeyForCode, scheduledDelayMs } from './lib/retry.js'

export { Config, normalizeConfig }
export { DEFAULT_BACKOFF, DEFAULT_FALLBACK, DEFAULT_RULES, MAX_TIMER_DELAY_MS } from './lib/config.js'
export { codeMatchesPattern, compileCodePattern, findMatchingRule } from './lib/matcher.js'
export { PROJECTION_KEY, applyRetryEvent, emptyRetryState, retryProjection, retryStateSchema } from './lib/projection.js'
export { RETRY_POLICY_PREFIX, isOwnRetryEvent, localDelayMs, policyKeyForCode, scheduledDelayMs } from './lib/retry.js'

export const name = 'dsh-retry'
export const inject = ['sessionProjections']

/**
 * Wait for a delay, resolving false when the fused turn/plugin signal aborts.
 * @param {number} delayMs
 * @param {AbortSignal} signal
 * @returns {Promise<boolean>}
 */
function cancellableDelay(delayMs, signal) {
  if (signal.aborted) return Promise.resolve(false)
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve(true)
    }, delayMs)
    function onAbort() {
      clearTimeout(timer)
      resolve(false)
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Install per-error-code request recovery.
 * @param {any} ctx - plugin context owning the listener, projection, and active waits.
 * @param {unknown} rawConfig - plugin row config; validated and defaulted here.
 * @param {{ random?: () => number, newRetryId?: () => string }} [internals] - deterministic hooks for tests.
 * @returns {Promise<void>} resolves when the durable projection is ready.
 */
export async function apply(ctx, rawConfig = {}, internals = {}) {
  const config = normalizeConfig(rawConfig)
  const random = internals.random ?? Math.random
  const newRetryId = internals.newRetryId ?? randomUUID

  const projectionReady = ctx.sessionProjections.register(retryProjection)
  const lifetime = new AbortController()
  const active = new Set()

  function track(operation) {
    const tracked = operation.finally(() => active.delete(tracked))
    active.add(tracked)
    return tracked
  }

  async function recoverMatched(payload, budget) {
    const { agent, turn, step, provider, failure, signal } = payload
    const code = failure.code
    const handle = await projectionReady
    if (signal.aborted || lifetime.signal.aborted || ctx.fiber?.uid === null) return undefined

    const state = handle.stateOf(agent.session)
    const previous = state.codes[code]
    const previousRetry = previous?.retry ?? 0
    // A matched code is owned exclusively by this policy, regardless of any
    // provider retryability flag or retryPolicy.retryableCodes. Exhaustion
    // never falls through to the built-in executor, even when fallback is downstream.
    if (previousRetry >= budget) return undefined

    const retry = previousRetry + 1
    const retryId = previous?.retryId ?? newRetryId()
    const delayMs = scheduledDelayMs(config.backoff, retry, failure.providerRetryAfterMs, random)
    const policyKey = policyKeyForCode(code)
    const eventData = {
      retryId,
      turn,
      step,
      provider,
      mode: 'normal',
      policyKey,
      retry,
      maxRetries: budget,
      delayMs,
      failure,
    }

    // Durable before wait: cancellation or a crash cannot leave an invisible pending retry.
    agent.session.append('llm/retry', eventData)
    const fusedSignal = AbortSignal.any([signal, lifetime.signal])
    if (!await cancellableDelay(delayMs, fusedSignal)) return undefined
    if (signal.aborted || lifetime.signal.aborted || ctx.fiber?.uid === null) return undefined

    agent.session.append('llm/retry-started', { retryId, turn, step, retry })
    return { kind: 'retry' }
  }

  // Prepend: this policy must see configured codes before the built-in
  // dsh-llm-retry listener, which is registered earlier from dsh-base.
  const disposeListener = ctx.on(
    'agent/request-error',
    (payload, next) => {
      if (!config.enabled) return next()
      const rule = findMatchingRule(config.rules, payload.failure?.code)
      if (rule === undefined) return config.fallback === 'downstream' ? next() : undefined
      // Only this plugin's own recovery waits belong to `active`. Delegated
      // downstream recovery owns its own cancellation and drain.
      return track(recoverMatched(payload, rule.retries))
    },
    { prepend: true },
  )

  ctx.effect(() => async () => {
    disposeListener()
    lifetime.abort(new Error('dsh-retry plugin disposed'))
    await Promise.allSettled([...active])
  }, 'dsh-retry: abort and drain active recovery')

  await projectionReady
}
