import assert from 'node:assert/strict'
import test from 'node:test'
import { apply, policyKeyForCode } from '../index.js'
import {
  FakeContext,
  FakeSession,
  ZERO_BACKOFF,
  payloadFor,
  retryEvents,
  waitFor,
} from './helpers.js'

function startStep(session, turn = 1, step = 1) {
  session.append('step/start', { turn, step })
}

test('a single matched code is claimed before an earlier downstream retry listener', async () => {
  const session = new FakeSession()
  const ctx = new FakeContext()
  let downstreamCalls = 0
  ctx.registerDownstream(async () => {
    downstreamCalls += 1
    return { kind: 'retry', source: 'downstream' }
  })
  let id = 0
  await apply(ctx, {
    rules: [{ match: 'RATE_LIMIT', retries: 1 }],
    backoff: ZERO_BACKOFF,
  }, {
    random: () => 0.5,
    newRetryId: () => `retry-${++id}`,
  })
  startStep(session)

  const action = await ctx.waterfall(payloadFor(session, 'RATE_LIMIT'))
  assert.deepEqual(action, { kind: 'retry' })
  assert.equal(downstreamCalls, 0)
  assert.deepEqual(retryEvents(session), [{
    retryId: 'retry-1',
    turn: 1,
    step: 1,
    provider: 'test-provider',
    mode: 'normal',
    policyKey: policyKeyForCode('RATE_LIMIT'),
    retry: 1,
    maxRetries: 1,
    delayMs: 0,
    failure: { message: 'failed with RATE_LIMIT', code: 'RATE_LIMIT' },
  }])
  assert.deepEqual(retryEvents(session, 'llm/retry-started'), [
    { retryId: 'retry-1', turn: 1, step: 1, retry: 1 },
  ])
  await ctx.dispose()
})

test('a multi-code rule counts each matched code independently and resets on a new step', async () => {
  const session = new FakeSession()
  const ctx = new FakeContext()
  let downstreamCalls = 0
  ctx.registerDownstream(async () => {
    downstreamCalls += 1
    return { kind: 'retry', source: 'downstream' }
  })
  let id = 0
  await apply(ctx, {
    rules: [
      { match: 'RATE_LIMIT', retries: 2 },
      { match: ['SERVER', 'TIMEOUT'], retries: 1 },
    ],
    fallback: 'downstream',
    backoff: ZERO_BACKOFF,
  }, {
    random: () => 0.5,
    newRetryId: () => `id-${++id}`,
  })
  startStep(session)
  const fail = code => ctx.waterfall(payloadFor(session, code))

  assert.deepEqual(await fail('RATE_LIMIT'), { kind: 'retry' })
  assert.deepEqual(await fail('SERVER'), { kind: 'retry' })
  assert.deepEqual(await fail('RATE_LIMIT'), { kind: 'retry' })
  assert.equal(await fail('SERVER'), undefined)
  assert.deepEqual(await fail('TIMEOUT'), { kind: 'retry' })
  assert.equal(await fail('TIMEOUT'), undefined)
  assert.equal(await fail('RATE_LIMIT'), undefined)
  assert.equal(downstreamCalls, 0)

  assert.deepEqual(retryEvents(session).map(({ failure, retry, maxRetries, retryId }) => ({
    code: failure.code, retry, maxRetries, retryId,
  })), [
    { code: 'RATE_LIMIT', retry: 1, maxRetries: 2, retryId: 'id-1' },
    { code: 'SERVER', retry: 1, maxRetries: 1, retryId: 'id-2' },
    { code: 'RATE_LIMIT', retry: 2, maxRetries: 2, retryId: 'id-1' },
    { code: 'TIMEOUT', retry: 1, maxRetries: 1, retryId: 'id-3' },
  ])
  assert.equal(retryEvents(session, 'llm/retry-started').length, 4)

  startStep(session, 1, 2)
  assert.deepEqual(await fail('RATE_LIMIT'), { kind: 'retry' })
  const afterReset = retryEvents(session).at(-1)
  assert.equal(afterReset.retry, 1)
  assert.equal(afterReset.maxRetries, 2)
  assert.equal(afterReset.retryId, 'id-4')
  assert.equal(downstreamCalls, 0)
  await ctx.dispose()
})

test('match "*" retries every code independently, including retry=false failures and non-retryable policies', async () => {
  const session = new FakeSession()
  const ctx = new FakeContext()
  let downstreamCalls = 0
  ctx.registerDownstream(async () => {
    downstreamCalls += 1
    return { kind: 'retry', source: 'downstream' }
  })
  let id = 0
  await apply(ctx, {
    rules: [{ match: '*', retries: 1 }],
    fallback: 'stop',
    backoff: ZERO_BACKOFF,
  }, {
    random: () => 0.5,
    newRetryId: () => `all-${++id}`,
  })
  startStep(session)
  const codes = ['AUTH', 'QUOTA', 'HTTP_418', 'SOME_CUSTOM_CODE', 'retry=false']
  const options = {
    failure: { retry: false, retryable: false },
    retryPolicy: { mode: 'normal', maxRetries: 0, retryableCodes: [] },
  }

  for (const code of codes) {
    assert.deepEqual(await ctx.waterfall(payloadFor(session, code, options)), { kind: 'retry' }, code)
  }
  assert.equal(downstreamCalls, 0)
  const events = retryEvents(session)
  assert.deepEqual(events.map(event => event.failure.code), codes)
  assert.deepEqual(events.map(event => event.retry), [1, 1, 1, 1, 1])
  assert.deepEqual(events.map(event => event.maxRetries), [1, 1, 1, 1, 1])
  assert.equal(new Set(events.map(event => event.retryId)).size, codes.length)
  for (const event of events) {
    assert.equal(event.failure.retry, false)
    assert.equal(event.failure.retryable, false)
  }

  for (const code of codes) {
    assert.equal(await ctx.waterfall(payloadFor(session, code, options)), undefined, code)
  }
  assert.equal(downstreamCalls, 0)
  assert.equal(retryEvents(session).length, codes.length)
  await ctx.dispose()
})

test('multiple patterns select several codes and the first matching rule keeps ownership after exhaustion', async () => {
  const session = new FakeSession()
  const ctx = new FakeContext()
  let downstreamCalls = 0
  ctx.registerDownstream(async () => {
    downstreamCalls += 1
    return { kind: 'retry', source: 'downstream' }
  })
  let id = 0
  await apply(ctx, {
    rules: [
      { match: ['AUTH', 'HTTP_*'], retries: 1 },
      { match: '*', retries: 2 },
    ],
    fallback: 'downstream',
    backoff: ZERO_BACKOFF,
  }, {
    random: () => 0.5,
    newRetryId: () => `r-${++id}`,
  })
  startStep(session)
  const fail = code => ctx.waterfall(payloadFor(session, code))

  assert.deepEqual(await fail('AUTH'), { kind: 'retry' })
  assert.equal(await fail('AUTH'), undefined)
  assert.deepEqual(await fail('HTTP_503'), { kind: 'retry' })
  assert.deepEqual(await fail('HTTP_429'), { kind: 'retry' })
  assert.equal(await fail('HTTP_503'), undefined)
  assert.deepEqual(await fail('QUOTA'), { kind: 'retry' })
  assert.deepEqual(await fail('QUOTA'), { kind: 'retry' })
  assert.equal(await fail('QUOTA'), undefined)
  assert.equal(downstreamCalls, 0)
  assert.deepEqual(retryEvents(session).map(({ failure, retry, maxRetries }) => ({
    code: failure.code, retry, maxRetries,
  })), [
    { code: 'AUTH', retry: 1, maxRetries: 1 },
    { code: 'HTTP_503', retry: 1, maxRetries: 1 },
    { code: 'HTTP_429', retry: 1, maxRetries: 1 },
    { code: 'QUOTA', retry: 1, maxRetries: 2 },
    { code: 'QUOTA', retry: 2, maxRetries: 2 },
  ])
  await ctx.dispose()
})

test('fallback downstream delegates unmatched codes but never an exhausted matched code', async () => {
  const session = new FakeSession()
  const ctx = new FakeContext()
  let downstreamCalls = 0
  ctx.registerDownstream(async () => {
    downstreamCalls += 1
    return { kind: 'retry', source: 'downstream' }
  })
  await apply(ctx, {
    rules: [{ match: 'RATE_LIMIT', retries: 1 }],
    fallback: 'downstream',
    backoff: ZERO_BACKOFF,
  }, { random: () => 0.5 })
  startStep(session)

  assert.deepEqual(
    await ctx.waterfall(payloadFor(session, 'AUTH', { failure: { retry: false } })),
    { kind: 'retry', source: 'downstream' },
  )
  assert.equal(downstreamCalls, 1)
  assert.deepEqual(await ctx.waterfall(payloadFor(session, 'RATE_LIMIT')), { kind: 'retry' })
  assert.equal(downstreamCalls, 1)
  assert.equal(await ctx.waterfall(payloadFor(session, 'RATE_LIMIT')), undefined)
  assert.equal(downstreamCalls, 1)
  assert.deepEqual(retryEvents(session).map(event => event.failure.code), ['RATE_LIMIT'])
  await ctx.dispose()
})

test('fallback stop ends unmatched codes without consulting downstream listeners', async () => {
  const session = new FakeSession()
  const ctx = new FakeContext()
  let downstreamCalls = 0
  ctx.registerDownstream(async () => {
    downstreamCalls += 1
    return { kind: 'retry', source: 'downstream' }
  })
  await apply(ctx, {
    rules: [{ match: 'RATE_LIMIT', retries: 1 }],
    fallback: 'stop',
    backoff: ZERO_BACKOFF,
  }, { random: () => 0.5 })
  startStep(session)

  assert.equal(await ctx.waterfall(payloadFor(session, 'AUTH', { failure: { retry: false } })), undefined)
  assert.equal(downstreamCalls, 0)
  assert.deepEqual(await ctx.waterfall(payloadFor(session, 'RATE_LIMIT')), { kind: 'retry' })
  assert.equal(downstreamCalls, 0)
  await ctx.dispose()
})

test('enabled=false passes every failure downstream unchanged', async () => {
  const session = new FakeSession()
  const ctx = new FakeContext()
  let downstreamCalls = 0
  ctx.registerDownstream(async () => {
    downstreamCalls += 1
    return { kind: 'retry', source: 'downstream' }
  })
  await apply(ctx, {
    enabled: false,
    rules: [{ match: '*', retries: 5 }],
    backoff: ZERO_BACKOFF,
  }, { random: () => 0.5 })
  startStep(session)
  assert.deepEqual(await ctx.waterfall(payloadFor(session, 'RATE_LIMIT')), {
    kind: 'retry', source: 'downstream',
  })
  assert.equal(downstreamCalls, 1)
  assert.deepEqual(retryEvents(session), [])
  await ctx.dispose()
})

test('delay uses bounded backoff and honors only a provider Retry-After within maxDelayMs', async () => {
  const session = new FakeSession()
  const ctx = new FakeContext()
  await apply(ctx, {
    rules: [{ match: 'RATE_LIMIT', retries: 3 }],
    backoff: { initialDelayMs: 1, maxDelayMs: 3, jitterRatio: 0 },
  }, { random: () => 0.5 })
  startStep(session)
  const fail = providerRetryAfterMs => ctx.waterfall(payloadFor(session, 'RATE_LIMIT', {
    failure: providerRetryAfterMs === undefined ? {} : { providerRetryAfterMs },
  }))

  assert.deepEqual(await fail(2), { kind: 'retry' })
  assert.deepEqual(await fail(4), { kind: 'retry' })
  assert.deepEqual(await fail(undefined), { kind: 'retry' })
  assert.deepEqual(retryEvents(session).map(event => event.delayMs), [2, 2, 3])
  assert.equal(await fail(1), undefined)
  await ctx.dispose()
})

test('cancellation during backoff stops before llm/retry-started and does not retry', async () => {
  const session = new FakeSession()
  const ctx = new FakeContext()
  let downstreamCalls = 0
  ctx.registerDownstream(async () => {
    downstreamCalls += 1
    return { kind: 'retry', source: 'downstream' }
  })
  await apply(ctx, {
    rules: [{ match: 'RATE_LIMIT', retries: 2 }],
    backoff: { initialDelayMs: 5000, maxDelayMs: 5000, jitterRatio: 0 },
  }, { random: () => 0.5 })
  startStep(session)
  const controller = new AbortController()
  const pending = ctx.waterfall(payloadFor(session, 'RATE_LIMIT', { signal: controller.signal }))
  await waitFor(() => retryEvents(session).length === 1)
  assert.equal(retryEvents(session, 'llm/retry-started').length, 0)

  controller.abort(new Error('cancelled by test'))
  assert.equal(await pending, undefined)
  assert.equal(retryEvents(session).length, 1)
  assert.equal(retryEvents(session, 'llm/retry-started').length, 0)
  assert.equal(downstreamCalls, 0)
  await ctx.dispose()
})

test('an already-aborted turn signal schedules no retry record', async () => {
  const session = new FakeSession()
  const ctx = new FakeContext()
  await apply(ctx, {
    rules: [{ match: '*', retries: 2 }],
    backoff: ZERO_BACKOFF,
  }, { random: () => 0.5 })
  startStep(session)
  const controller = new AbortController()
  controller.abort(new Error('already aborted'))
  assert.equal(await ctx.waterfall(payloadFor(session, 'RATE_LIMIT', { signal: controller.signal })), undefined)
  assert.deepEqual(retryEvents(session), [])
  await ctx.dispose()
})

test('plugin disposal aborts an active backoff, drains it, and removes the listener', async () => {
  const session = new FakeSession()
  const ctx = new FakeContext()
  await apply(ctx, {
    rules: [{ match: '*', retries: 2 }],
    backoff: { initialDelayMs: 5000, maxDelayMs: 5000, jitterRatio: 0 },
  }, { random: () => 0.5 })
  startStep(session)
  const pending = ctx.waterfall(payloadFor(session, 'SERVER'))
  await waitFor(() => retryEvents(session).length === 1)

  const disposing = ctx.dispose()
  assert.equal(await pending, undefined)
  await disposing
  assert.equal(retryEvents(session, 'llm/retry-started').length, 0)
  assert.equal(ctx.handlers.length, 0)
})

test('disposal does not wait for recovery delegated to a downstream listener', async () => {
  const session = new FakeSession()
  const ctx = new FakeContext()
  let releaseDownstream
  ctx.registerDownstream(() => new Promise((resolve) => {
    releaseDownstream = resolve
  }))
  await apply(ctx, {
    rules: [{ match: 'RATE_LIMIT', retries: 1 }],
    fallback: 'downstream',
    backoff: ZERO_BACKOFF,
  }, { random: () => 0.5 })
  startStep(session)
  const delegated = ctx.waterfall(payloadFor(session, 'AUTH'))
  await waitFor(() => typeof releaseDownstream === 'function')

  await ctx.dispose()
  // Only the downstream listener remains; the plugin removed its own hook
  // without waiting for the delegated promise to settle.
  assert.equal(ctx.handlers.length, 1)
  releaseDownstream({ kind: 'retry', source: 'downstream' })
  assert.deepEqual(await delegated, { kind: 'retry', source: 'downstream' })
})

test('a reloaded plugin reconstructs spent per-code budget from durable retry records', async () => {
  const session = new FakeSession()
  const first = new FakeContext()
  let firstId = 0
  await apply(first, {
    rules: [{ match: 'RATE_LIMIT', retries: 2 }],
    backoff: ZERO_BACKOFF,
  }, {
    random: () => 0.5,
    newRetryId: () => `chain-${++firstId}`,
  })
  startStep(session)
  assert.deepEqual(await first.waterfall(payloadFor(session, 'RATE_LIMIT')), { kind: 'retry' })
  await first.dispose()

  const second = new FakeContext()
  let downstreamCalls = 0
  second.registerDownstream(async () => {
    downstreamCalls += 1
    return { kind: 'retry', source: 'downstream' }
  })
  await apply(second, {
    rules: [{ match: 'RATE_LIMIT', retries: 2 }],
    backoff: ZERO_BACKOFF,
  }, {
    random: () => 0.5,
    newRetryId: () => 'must-not-be-used',
  })

  assert.deepEqual(await second.waterfall(payloadFor(session, 'RATE_LIMIT')), { kind: 'retry' })
  assert.equal(await second.waterfall(payloadFor(session, 'RATE_LIMIT')), undefined)
  assert.equal(downstreamCalls, 0)
  assert.deepEqual(retryEvents(session).map(({ retry, retryId }) => ({ retry, retryId })), [
    { retry: 1, retryId: 'chain-1' },
    { retry: 2, retryId: 'chain-1' },
  ])
  await second.dispose()
})
