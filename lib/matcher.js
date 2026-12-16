/**
 * Error-code matcher for dsh-retry rules.
 *
 * A pattern is an exact code or a small glob: `*` matches any run of
 * characters (including none), and `?` matches one character. `"*"` therefore
 * matches every code. Matching deliberately inspects only the failure code:
 * provider retryability flags and retryPolicy.retryableCodes do not veto a
 * configured rule.
 */

const REGEX_SPECIAL = new Set(['\\', '^', '$', '.', '+', '(', ')', '[', ']', '{', '}', '|'])
const patternCache = new Map()

/**
 * Compile one glob pattern to an anchored RegExp.
 * @param {string} pattern
 * @returns {RegExp}
 */
export function compileCodePattern(pattern) {
  if (typeof pattern !== 'string' || pattern.length === 0) {
    throw new TypeError('dsh-retry code pattern must be a non-empty string')
  }
  const cached = patternCache.get(pattern)
  if (cached !== undefined) return cached

  let source = '^'
  for (const character of pattern) {
    if (character === '*') source += '.*'
    else if (character === '?') source += '.'
    else source += REGEX_SPECIAL.has(character) ? `\\${character}` : character
  }
  source += '$'
  const regex = new RegExp(source, 'su')
  if (patternCache.size >= 1024) patternCache.clear()
  patternCache.set(pattern, regex)
  return regex
}

/**
 * Whether an error code satisfies one exact/glob pattern.
 * @param {string} code
 * @param {string} pattern
 * @returns {boolean}
 */
export function codeMatchesPattern(code, pattern) {
  if (typeof code !== 'string' || code.length === 0 || typeof pattern !== 'string' || pattern.length === 0) return false
  if (pattern === '*') return true
  if (!pattern.includes('*') && !pattern.includes('?')) return code === pattern
  return compileCodePattern(pattern).test(code)
}

/**
 * Find the first rule matching an error code.
 * @param {readonly Readonly<{match: readonly string[], retries: number}>[]} rules
 * @param {string} code
 * @returns {Readonly<{match: readonly string[], retries: number}> | undefined}
 */
export function findMatchingRule(rules, code) {
  if (typeof code !== 'string' || code.length === 0 || !Array.isArray(rules)) return undefined
  for (const rule of rules) {
    if (rule.match.some(pattern => codeMatchesPattern(code, pattern))) return rule
  }
  return undefined
}
