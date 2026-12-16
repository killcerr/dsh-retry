import assert from 'node:assert/strict'
import test from 'node:test'
import {
  Config,
  DEFAULT_BACKOFF,
  DEFAULT_FALLBACK,
  DEFAULT_RULES,
  MAX_TIMER_DELAY_MS,
  normalizeConfig,
} from '../index.js'

test('Config schema fills defaults for an omitted or empty config', () => {
  assert.deepEqual(DEFAULT_RULES, [{ match: ['*'], retries: 3 }])
  const expected = {
    enabled: true,
    rules: DEFAULT_RULES.map(rule => ({ match: [...rule.match], retries: rule.retries })),
    backoff: { ...DEFAULT_BACKOFF },
    fallback: DEFAULT_FALLBACK,
  }
  assert.deepEqual(Config(undefined), expected)
  assert.deepEqual(Config({}), expected)
  assert.deepEqual(normalizeConfig(), {
    enabled: true,
    rules: DEFAULT_RULES,
    backoff: DEFAULT_BACKOFF,
    fallback: 'downstream',
  })
})

test('Config schema accepts single, multiple, and all-code rules', () => {
  const config = Config({
    enabled: true,
    rules: [
      { match: 'AUTH', retries: 2 },
      { match: ['HTTP_429', 'HTTP_503', 'HTTP_*'], retries: 1 },
      { match: '*', retries: 0 },
    ],
    backoff: { initialDelayMs: 25 },
    fallback: 'stop',
  })
  assert.equal(config.rules.length, 3)
  assert.equal(config.rules[0].match, 'AUTH')
  assert.deepEqual(config.rules[1].match, ['HTTP_429', 'HTTP_503', 'HTTP_*'])
  assert.equal(config.rules[2].match, '*')
  assert.deepEqual(config.backoff, { initialDelayMs: 25, maxDelayMs: 10_000, jitterRatio: 0.1 })
  assert.equal(config.fallback, 'stop')
})

test('Config schema rejects invalid rule counts, matches, and fallback values', () => {
  assert.throws(() => Config({ rules: [{ match: 'AUTH', retries: -1 }] }))
  assert.throws(() => Config({ rules: [{ match: 'AUTH', retries: 1.5 }] }))
  assert.throws(() => Config({ rules: [{ match: 'AUTH' }] }))
  assert.throws(() => Config({ rules: [{ match: [], retries: 1 }] }))
  assert.throws(() => Config({ rules: [{ match: '', retries: 1 }] }))
  assert.throws(() => Config({ fallback: 'retry' }))
  assert.throws(() => Config({ backoff: { initialDelayMs: -1 } }))
})

test('normalizeConfig normalizes rules and freezes the result', () => {
  const config = normalizeConfig({
    enabled: false,
    rules: [
      { match: 'RATE_LIMIT', retries: 0 },
      { match: ['SERVER', 'HTTP_*'], retries: 2 },
      { match: '*', retries: 1 },
    ],
    backoff: { initialDelayMs: 0, maxDelayMs: 0, jitterRatio: 0 },
    fallback: 'stop',
  })
  assert.equal(config.enabled, false)
  assert.equal(config.fallback, 'stop')
  assert.deepEqual(config.rules[0], { match: ['RATE_LIMIT'], retries: 0 })
  assert.deepEqual(config.rules[1], { match: ['SERVER', 'HTTP_*'], retries: 2 })
  assert.deepEqual(config.rules[2], { match: ['*'], retries: 1 })
  assert.deepEqual(config.backoff, { initialDelayMs: 0, maxDelayMs: 0, jitterRatio: 0 })
  assert.equal(Object.isFrozen(config), true)
  assert.equal(Object.isFrozen(config.rules), true)
  for (const rule of config.rules) {
    assert.equal(Object.isFrozen(rule), true)
    assert.equal(Object.isFrozen(rule.match), true)
  }
  assert.equal(Object.isFrozen(config.backoff), true)
})

test('normalizeConfig accepts an empty rule list and maximum numeric boundaries', () => {
  const empty = normalizeConfig({ rules: [] })
  assert.deepEqual(empty.rules, [])
  const max = normalizeConfig({
    rules: [{ match: '*', retries: Number.MAX_SAFE_INTEGER }],
    backoff: { initialDelayMs: 0, maxDelayMs: MAX_TIMER_DELAY_MS, jitterRatio: 1 },
  })
  assert.equal(max.rules[0].retries, Number.MAX_SAFE_INTEGER)
  assert.equal(max.backoff.maxDelayMs, MAX_TIMER_DELAY_MS)
  assert.equal(max.backoff.jitterRatio, 1)
})

test('normalizeConfig rejects malformed top-level config', () => {
  for (const raw of [[], 'x', 1, true]) {
    assert.throws(() => normalizeConfig(raw), /must be an object/)
  }
  assert.throws(() => normalizeConfig({ enabled: 'yes' }), /enabled/)
  assert.throws(() => normalizeConfig({ unknown: true }), /unknown key/)
  assert.throws(() => normalizeConfig({ fallback: 'builtin' }), /fallback/)
  assert.throws(() => normalizeConfig({ rules: null }), /rules must be an array/)
  assert.throws(() => normalizeConfig({ rules: {} }), /rules must be an array/)
})

test('normalizeConfig rejects malformed rules', () => {
  const invalidRules = [
    null,
    [],
    'AUTH',
    {},
    { match: 'AUTH', retries: 1, extra: true },
    { match: 'AUTH' },
    { retries: 1 },
    { match: '', retries: 1 },
    { match: ' AUTH', retries: 1 },
    { match: 'AUTH ', retries: 1 },
    { match: '   ', retries: 1 },
    { match: [], retries: 1 },
    { match: ['AUTH', ''], retries: 1 },
    { match: ['AUTH', 1], retries: 1 },
    { match: 1, retries: 1 },
    { match: null, retries: 1 },
    { match: 'AUTH', retries: -1 },
    { match: 'AUTH', retries: 1.5 },
    { match: 'AUTH', retries: Number.NaN },
    { match: 'AUTH', retries: Number.POSITIVE_INFINITY },
    { match: 'AUTH', retries: Number.MAX_SAFE_INTEGER + 1 },
    { match: 'AUTH', retries: '2' },
  ]
  for (const rule of invalidRules) {
    assert.throws(() => normalizeConfig({ rules: [rule] }), TypeError, JSON.stringify(rule))
  }
})

test('normalizeConfig rejects malformed backoff', () => {
  const invalid = [
    null,
    [],
    'fast',
    { unknown: 1 },
    { initialDelayMs: -1 },
    { initialDelayMs: Number.NaN },
    { initialDelayMs: Number.POSITIVE_INFINITY },
    { initialDelayMs: MAX_TIMER_DELAY_MS + 1 },
    { maxDelayMs: -1 },
    { maxDelayMs: MAX_TIMER_DELAY_MS + 1 },
    { initialDelayMs: 20, maxDelayMs: 10 },
    { jitterRatio: -0.01 },
    { jitterRatio: 1.01 },
    { jitterRatio: Number.NaN },
    { initialDelayMs: '5' },
  ]
  for (const backoff of invalid) {
    assert.throws(() => normalizeConfig({ backoff }), TypeError, JSON.stringify(backoff))
  }
})
