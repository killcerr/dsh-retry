import assert from 'node:assert/strict'
import test from 'node:test'
import {
  PROJECTION_KEY,
  applyRetryEvent,
  emptyRetryState,
  policyKeyForCode,
  retryProjection,
  retryStateSchema,
} from '../index.js'

function ownRetry(code, retry, retryId, seq = 0) {
  return {
    type: 'llm/retry',
    seq,
    data: {
      retryId,
      turn: 1,
      step: 1,
      provider: 'test-provider',
      mode: 'normal',
      policyKey: policyKeyForCode(code),
      retry,
      maxRetries: 3,
      delayMs: 500,
      failure: { code, message: 'failed' },
    },
  }
}

test('retryProjection exposes the expected durable unit contract', () => {
  assert.equal(retryProjection.key, PROJECTION_KEY)
  assert.equal(retryProjection.stateVersion, 1)
  assert.equal(retryProjection.stateSchema, retryStateSchema)
  assert.deepEqual(retryProjection.init(), { turn: null, step: null, codes: {} })
})

test('unrelated events preserve the exact state reference', () => {
  const state = emptyRetryState()
  for (const event of [
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'assistant/attempt', data: {} },
    { type: 'llm/retry-started', data: {} },
    { type: 'llm/retry', data: { policyKey: '["other",1]', failure: { code: 'RATE_LIMIT' }, retry: 1, retryId: 'x' } },
  ]) {
    assert.equal(applyRetryEvent(state, event), state)
  }
})

test('own retries are counted independently per code and retain their chain ids', () => {
  let state = applyRetryEvent(emptyRetryState(), { type: 'step/start', data: { turn: 2, step: 3 } })
  assert.deepEqual(state, { turn: 2, step: 3, codes: {} })

  state = applyRetryEvent(state, ownRetry('RATE_LIMIT', 1, 'rate-1'))
  state = applyRetryEvent(state, ownRetry('SERVER', 1, 'server-1'))
  state = applyRetryEvent(state, ownRetry('RATE_LIMIT', 2, 'rate-1'))
  assert.deepEqual(state.codes, {
    RATE_LIMIT: { retry: 2, retryId: 'rate-1' },
    SERVER: { retry: 1, retryId: 'server-1' },
  })
})

test('reapplying the same retry record is idempotent', () => {
  const event = ownRetry('RATE_LIMIT', 1, 'rate-1')
  const first = applyRetryEvent(emptyRetryState(), event)
  const duplicate = applyRetryEvent(first, event)
  assert.equal(duplicate, first)
})

test('step/start and turn/end reset all per-code counters', () => {
  let state = applyRetryEvent(emptyRetryState(), { type: 'step/start', data: { turn: 1, step: 1 } })
  state = applyRetryEvent(state, ownRetry('RATE_LIMIT', 1, 'rate-1'))
  const nextStep = applyRetryEvent(state, { type: 'step/start', data: { turn: 1, step: 2 } })
  assert.deepEqual(nextStep, { turn: 1, step: 2, codes: {} })
  const closed = applyRetryEvent(state, { type: 'turn/end', data: { turn: 1, reason: { kind: 'error' } } })
  assert.deepEqual(closed, { turn: null, step: null, codes: {} })
})

test('checkpoint state round-trips through JSON and validates against the schema', () => {
  let state = applyRetryEvent(emptyRetryState(), { type: 'step/start', data: { turn: 1, step: 1 } })
  state = applyRetryEvent(state, ownRetry('HTTP_429', 1, 'id-1'))
  const restored = retryStateSchema.parse(JSON.parse(JSON.stringify(state)))
  assert.deepEqual(restored, state)
  assert.throws(() => retryStateSchema.parse({ turn: 1, step: 1, codes: { X: { retry: -1, retryId: 'x' } } }))
  assert.throws(() => retryStateSchema.parse({ turn: 1, step: 1, codes: { X: { retry: 1, retryId: '' } } }))
})
