import assert from 'node:assert/strict'
import test from 'node:test'
import { isOwnRetryEvent, localDelayMs, policyKeyForCode, scheduledDelayMs } from '../index.js'

const BACKOFF = Object.freeze({ initialDelayMs: 500, maxDelayMs: 10_000, jitterRatio: 0.1 })

test('localDelayMs grows exponentially per error-code retry and caps at maxDelayMs', () => {
  const half = () => 0.5
  assert.equal(localDelayMs(BACKOFF, 1, half), 500)
  assert.equal(localDelayMs(BACKOFF, 2, half), 1000)
  assert.equal(localDelayMs(BACKOFF, 3, half), 2000)
  assert.equal(localDelayMs(BACKOFF, 5, half), 8000)
  assert.equal(localDelayMs(BACKOFF, 6, half), 10_000)
  assert.equal(localDelayMs(BACKOFF, 10_000, half), 10_000)
})

test('localDelayMs applies symmetric jitter and never exceeds maxDelayMs', () => {
  assert.equal(localDelayMs(BACKOFF, 1, () => 0), 450)
  assert.equal(localDelayMs(BACKOFF, 1, () => 1), 550)
  assert.equal(localDelayMs(BACKOFF, 5, () => 1), 8800)
  assert.equal(localDelayMs(BACKOFF, 6, () => 1), 10_000)
  assert.equal(localDelayMs({ initialDelayMs: 100, maxDelayMs: 100, jitterRatio: 1 }, 1, () => 0), 0)
  assert.equal(localDelayMs({ initialDelayMs: 100, maxDelayMs: 100, jitterRatio: 1 }, 1, () => 1), 100)
  assert.equal(localDelayMs({ initialDelayMs: 0, maxDelayMs: 0, jitterRatio: 0.5 }, 4, () => 0.2), 0)
  assert.equal(localDelayMs({ initialDelayMs: 0, maxDelayMs: 100, jitterRatio: 0.5 }, 2000, () => 0.2), 0)
})

test('scheduledDelayMs honors only a positive provider Retry-After within maxDelayMs', () => {
  const half = () => 0.5
  assert.equal(scheduledDelayMs(BACKOFF, 1, 1234, half), 1234)
  assert.equal(scheduledDelayMs(BACKOFF, 1, 10_000, half), 10_000)
  assert.equal(scheduledDelayMs(BACKOFF, 1, 10_001, half), 500)
  assert.equal(scheduledDelayMs(BACKOFF, 1, 0, half), 500)
  assert.equal(scheduledDelayMs(BACKOFF, 1, -1, half), 500)
  assert.equal(scheduledDelayMs(BACKOFF, 1, Number.NaN, half), 500)
  assert.equal(scheduledDelayMs(BACKOFF, 1, Number.POSITIVE_INFINITY, half), 500)
  assert.equal(scheduledDelayMs(BACKOFF, 1, undefined, half), 500)
  assert.equal(scheduledDelayMs({ initialDelayMs: 0, maxDelayMs: 0, jitterRatio: 0 }, 1, 5, half), 0)
})

test('policy keys are code-specific and isOwnRetryEvent rejects foreign records', () => {
  const key = policyKeyForCode('HTTP_429')
  assert.notEqual(key, policyKeyForCode('RATE_LIMIT'))
  assert.equal(isOwnRetryEvent({ policyKey: key, failure: { code: 'HTTP_429' } }), true)
  assert.equal(isOwnRetryEvent({ policyKey: key, failure: { code: 'RATE_LIMIT' } }), false)
  assert.equal(isOwnRetryEvent({ policyKey: '["llm-retry",1]', failure: { code: 'HTTP_429' } }), false)
  assert.equal(isOwnRetryEvent({ failure: { code: 'HTTP_429' } }), false)
  assert.equal(isOwnRetryEvent(null), false)
  const oddCode = 'A", "B'
  assert.equal(isOwnRetryEvent({ policyKey: policyKeyForCode(oddCode), failure: { code: oddCode } }), true)
})
