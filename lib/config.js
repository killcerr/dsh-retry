/**
 * Configuration schema, defaults, and defensive normalization for dsh-retry.
 */

import z from '@deepseek-ai/schemastery'

/** Largest delay accepted by Node timers (a signed 32-bit millisecond count). */
export const MAX_TIMER_DELAY_MS = 2_147_483_647

/**
 * Default ordered rules: retry every failure code independently up to three
 * times. `match` is normalized to an array of exact codes or glob patterns.
 */
export const DEFAULT_RULES = Object.freeze([
  Object.freeze({ match: Object.freeze(['*']), retries: 3 }),
])

/** Default bounded exponential backoff shared by all configured codes. */
export const DEFAULT_BACKOFF = Object.freeze({
  initialDelayMs: 500,
  maxDelayMs: 10_000,
  jitterRatio: 0.1,
})

/** Default handling for a failure code that no rule matches. */
export const DEFAULT_FALLBACK = 'downstream'

const CONFIG_KEYS = new Set(['enabled', 'rules', 'backoff', 'fallback'])
const RULE_KEYS = new Set(['match', 'retries'])
const BACKOFF_KEYS = new Set(['initialDelayMs', 'maxDelayMs', 'jitterRatio'])
const FALLBACKS = new Set(['downstream', 'stop'])

const retryCountSchema = z.number()
  .step(1)
  .min(0)
  .max(Number.MAX_SAFE_INTEGER)
  .description('Automatic retries allowed for each matched error code after the first failed request; 0 disables retries.')

const matchSchema = z.union([
  z.string().min(1),
  z.array(z.string().min(1)).min(1),
]).description('One error code or glob pattern, or a non-empty list of them. Use "*" to match every code.')

const ruleSchema = z.object({
  match: matchSchema.required(),
  retries: retryCountSchema.required(),
})

const backoffSchema = z.object({
  initialDelayMs: z.number()
    .min(0)
    .max(MAX_TIMER_DELAY_MS)
    .default(DEFAULT_BACKOFF.initialDelayMs)
    .description('First local retry delay in milliseconds.'),
  maxDelayMs: z.number()
    .min(0)
    .max(MAX_TIMER_DELAY_MS)
    .default(DEFAULT_BACKOFF.maxDelayMs)
    .description('Upper bound for both local backoff and accepted provider Retry-After delays, in milliseconds.'),
  jitterRatio: z.number()
    .min(0)
    .max(1)
    .default(DEFAULT_BACKOFF.jitterRatio)
    .description('Symmetric jitter around the local exponential delay, from 0 to 1.'),
})

/** Runtime schema exported as the plugin Config. */
export const Config = z.object({
  enabled: z.boolean()
    .default(true)
    .description('When false, every failure is passed to downstream recovery unchanged.'),
  rules: z.array(ruleSchema)
    .default(DEFAULT_RULES.map(rule => ({ match: [...rule.match], retries: rule.retries })))
    .description('Ordered rules. The first rule whose match list contains the failure code or a matching glob wins.'),
  backoff: backoffSchema
    .default({ ...DEFAULT_BACKOFF })
    .description('Bounded exponential backoff used while waiting to retry.'),
  fallback: z.union([z.const('downstream'), z.const('stop')])
    .default(DEFAULT_FALLBACK)
    .description('For unmatched codes: delegate to downstream recovery, or stop immediately.'),
})

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function assertKnownKeys(value, allowed, path) {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) throw new TypeError(`${path} has unknown key "${key}"`)
  }
}

function normalizePattern(pattern, path) {
  if (typeof pattern !== 'string' || pattern.length === 0 || pattern.trim() !== pattern) {
    throw new TypeError(`${path} must contain only non-empty patterns without surrounding whitespace`)
  }
  return pattern
}

function normalizeRule(raw, index) {
  const path = `dsh-retry config rules[${index}]`
  if (!isPlainObject(raw)) throw new TypeError(`${path} must be an object`)
  assertKnownKeys(raw, RULE_KEYS, path)

  const rawMatch = raw.match
  let patterns
  if (typeof rawMatch === 'string') {
    patterns = [normalizePattern(rawMatch, `${path}.match`)]
  } else if (Array.isArray(rawMatch)) {
    if (rawMatch.length === 0) throw new TypeError(`${path}.match must not be an empty array`)
    patterns = rawMatch.map((pattern, patternIndex) => normalizePattern(pattern, `${path}.match[${patternIndex}]`))
  } else {
    throw new TypeError(`${path}.match must be a string or a non-empty array of strings`)
  }

  const retries = raw.retries
  if (typeof retries !== 'number' || !Number.isSafeInteger(retries) || retries < 0) {
    throw new TypeError(`${path}.retries must be a non-negative safe integer`)
  }
  return Object.freeze({ match: Object.freeze(patterns), retries })
}

function normalizeRules(raw) {
  if (!Array.isArray(raw)) throw new TypeError('dsh-retry config rules must be an array')
  return Object.freeze(raw.map((rule, index) => normalizeRule(rule, index)))
}

function normalizeBackoff(raw) {
  if (!isPlainObject(raw)) throw new TypeError('dsh-retry config backoff must be an object')
  assertKnownKeys(raw, BACKOFF_KEYS, 'dsh-retry config backoff')
  const initialDelayMs = raw.initialDelayMs === undefined ? DEFAULT_BACKOFF.initialDelayMs : raw.initialDelayMs
  const maxDelayMs = raw.maxDelayMs === undefined ? DEFAULT_BACKOFF.maxDelayMs : raw.maxDelayMs
  const jitterRatio = raw.jitterRatio === undefined ? DEFAULT_BACKOFF.jitterRatio : raw.jitterRatio

  if (typeof initialDelayMs !== 'number' || !Number.isFinite(initialDelayMs)
    || initialDelayMs < 0 || initialDelayMs > MAX_TIMER_DELAY_MS) {
    throw new TypeError(`dsh-retry config backoff.initialDelayMs must be a finite number from 0 to ${MAX_TIMER_DELAY_MS}`)
  }
  if (typeof maxDelayMs !== 'number' || !Number.isFinite(maxDelayMs)
    || maxDelayMs < 0 || maxDelayMs > MAX_TIMER_DELAY_MS) {
    throw new TypeError(`dsh-retry config backoff.maxDelayMs must be a finite number from 0 to ${MAX_TIMER_DELAY_MS}`)
  }
  if (initialDelayMs > maxDelayMs) {
    throw new TypeError('dsh-retry config backoff.initialDelayMs must not exceed backoff.maxDelayMs')
  }
  if (typeof jitterRatio !== 'number' || !Number.isFinite(jitterRatio)
    || jitterRatio < 0 || jitterRatio > 1) {
    throw new TypeError('dsh-retry config backoff.jitterRatio must be a finite number from 0 to 1')
  }
  return Object.freeze({ initialDelayMs, maxDelayMs, jitterRatio })
}

/**
 * Validate, default, and detach a raw plugin configuration.
 * `rules[i].match` is normalized to a frozen array of patterns.
 * @param {unknown} raw
 * @returns {{ enabled: boolean, rules: readonly Readonly<{match: readonly string[], retries: number}>[], backoff: Readonly<{initialDelayMs:number,maxDelayMs:number,jitterRatio:number}>, fallback: 'downstream'|'stop' }}
 */
export function normalizeConfig(raw = {}) {
  if (raw === undefined || raw === null) raw = {}
  if (!isPlainObject(raw)) throw new TypeError('dsh-retry config must be an object')
  assertKnownKeys(raw, CONFIG_KEYS, 'dsh-retry config')

  const enabled = raw.enabled ?? true
  if (typeof enabled !== 'boolean') throw new TypeError('dsh-retry config enabled must be a boolean')

  const rules = normalizeRules(raw.rules === undefined ? DEFAULT_RULES : raw.rules)
  const backoff = normalizeBackoff(raw.backoff === undefined ? DEFAULT_BACKOFF : raw.backoff)
  const fallback = raw.fallback === undefined ? DEFAULT_FALLBACK : raw.fallback
  if (typeof fallback !== 'string' || !FALLBACKS.has(fallback)) {
    throw new TypeError('dsh-retry config fallback must be "downstream" or "stop"')
  }

  return Object.freeze({ enabled, rules, backoff, fallback })
}
