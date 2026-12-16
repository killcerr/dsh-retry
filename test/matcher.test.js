import assert from 'node:assert/strict'
import test from 'node:test'
import { codeMatchesPattern, compileCodePattern, findMatchingRule } from '../index.js'

test('exact patterns match one error code only', () => {
  assert.equal(codeMatchesPattern('AUTH', 'AUTH'), true)
  assert.equal(codeMatchesPattern('AUTH', 'auth'), false)
  assert.equal(codeMatchesPattern('AUTH_FAILED', 'AUTH'), false)
  assert.equal(codeMatchesPattern('', 'AUTH'), false)
  assert.equal(codeMatchesPattern('AUTH', ''), false)
})

test('* matches every code, including custom codes and retry=false style codes', () => {
  for (const code of ['AUTH', 'QUOTA', 'HTTP_503', 'SOME_PROVIDER_CUSTOM_CODE', 'retry=false', '错误码']) {
    assert.equal(codeMatchesPattern(code, '*'), true, code)
  }
})

test('glob patterns match multiple codes with *, ?, and literal special characters', () => {
  assert.equal(codeMatchesPattern('HTTP_429', 'HTTP_*'), true)
  assert.equal(codeMatchesPattern('HTTP_503', 'HTTP_*'), true)
  assert.equal(codeMatchesPattern('HTTP_', 'HTTP_*'), true)
  assert.equal(codeMatchesPattern('XHTTP_429', 'HTTP_*'), false)
  assert.equal(codeMatchesPattern('READ_TIMEOUT', '*_TIMEOUT'), true)
  assert.equal(codeMatchesPattern('TIMEOUT', '*_TIMEOUT'), false)
  assert.equal(codeMatchesPattern('ERR_1', 'ERR_?'), true)
  assert.equal(codeMatchesPattern('ERR_12', 'ERR_?'), false)
  assert.equal(codeMatchesPattern('A.B+C(D)[E]', 'A.B+C(D)[E]'), true)
  assert.equal(codeMatchesPattern('A.B+C(D)[E]', 'A.B+C(D)[F]'), false)
  assert.equal(codeMatchesPattern('A.B+C(D)[E]', 'A.*'), true)
  assert.equal(codeMatchesPattern('AxB', 'A.B'), false)
  assert.equal(codeMatchesPattern('A(B', 'A(B'), true)
})

test('compiled patterns are anchored and cached', () => {
  const first = compileCodePattern('HTTP_*')
  assert.equal(compileCodePattern('HTTP_*'), first)
  assert.equal(first.test('prefix HTTP_503 suffix'), false)
  assert.equal(first.test('HTTP_503'), true)
  assert.throws(() => compileCodePattern(''))
})

test('findMatchingRule supports one code, several codes, and an all-code rule', () => {
  const rules = [
    { match: ['RATE_LIMIT'], retries: 5 },
    { match: ['SERVER', 'TIMEOUT', 'HTTP_*'], retries: 3 },
    { match: ['*'], retries: 1 },
  ]
  assert.equal(findMatchingRule(rules, 'RATE_LIMIT'), rules[0])
  assert.equal(findMatchingRule(rules, 'SERVER'), rules[1])
  assert.equal(findMatchingRule(rules, 'TIMEOUT'), rules[1])
  assert.equal(findMatchingRule(rules, 'HTTP_429'), rules[1])
  assert.equal(findMatchingRule(rules, 'QUOTA'), rules[2])
  assert.equal(findMatchingRule(rules, 'UNKNOWN_CUSTOM'), rules[2])
})

test('the first matching rule wins regardless of specificity', () => {
  const specificFirst = [
    { match: ['AUTH'], retries: 0 },
    { match: ['*'], retries: 4 },
  ]
  const wildcardFirst = [...specificFirst].reverse()
  assert.equal(findMatchingRule(specificFirst, 'AUTH').retries, 0)
  assert.equal(findMatchingRule(specificFirst, 'QUOTA').retries, 4)
  assert.equal(findMatchingRule(wildcardFirst, 'AUTH').retries, 4)
})

test('findMatchingRule returns undefined for unmatched or non-string codes', () => {
  const rules = [{ match: ['AUTH'], retries: 1 }]
  assert.equal(findMatchingRule(rules, 'QUOTA'), undefined)
  assert.equal(findMatchingRule(rules, ''), undefined)
  assert.equal(findMatchingRule(rules, undefined), undefined)
  assert.equal(findMatchingRule([], 'AUTH'), undefined)
  assert.equal(findMatchingRule(undefined, 'AUTH'), undefined)
})
