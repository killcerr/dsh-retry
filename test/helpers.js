import assert from 'node:assert/strict'

export const ZERO_BACKOFF = Object.freeze({ initialDelayMs: 0, maxDelayMs: 0, jitterRatio: 0 })

export class FakeSession {
  constructor() {
    this.events = []
  }

  append(type, data) {
    const event = { type, data, seq: this.events.length }
    this.events.push(event)
    return { seq: event.seq }
  }
}

export class FakeProjectionRegistry {
  constructor() {
    this.definition = undefined
    this.registrations = 0
    this.handle = undefined
  }

  register(definition) {
    this.definition = definition
    this.registrations += 1
    const handle = {
      stateOf: (session) => {
        let state = definition.init()
        for (const event of session.events) state = definition.apply(state, event)
        return state
      },
      dispose: async () => {},
    }
    this.handle = handle
    return Promise.resolve(handle)
  }
}

/**
 * Minimal Cordis-shaped host for exercising the real plugin `apply()`.
 * Listeners follow Cordis waterfall order: prepended hooks are outermost and
 * the first registered hook runs first otherwise.
 */
export class FakeContext {
  constructor() {
    this.sessionProjections = new FakeProjectionRegistry()
    this.handlers = []
    this.cleanups = []
    this.fiber = { uid: 1 }
    this.logger = { info() {}, warn() {}, error() {}, debug() {} }
  }

  registerDownstream(listener) {
    const hook = { listener, removed: false }
    this.handlers.push(hook)
    return hook
  }

  on(name, listener, options = {}) {
    assert.equal(name, 'agent/request-error')
    const hook = { listener, removed: false }
    if (options?.prepend) this.handlers.unshift(hook)
    else this.handlers.push(hook)
    return () => {
      if (hook.removed) return false
      hook.removed = true
      const index = this.handlers.indexOf(hook)
      if (index >= 0) this.handlers.splice(index, 1)
      return true
    }
  }

  effect(executor, label) {
    const cleanup = executor()
    if (typeof cleanup === 'function') this.cleanups.push({ cleanup, label })
    return cleanup
  }

  async waterfall(payload, innermost = async () => undefined) {
    const hooks = [...this.handlers]
    let index = 0
    const dispatch = () => {
      while (hooks[index]?.removed) index += 1
      const hook = hooks[index]
      index += 1
      if (hook === undefined) return innermost(payload)
      let called = false
      const next = () => {
        if (called) throw new Error('next() called multiple times')
        called = true
        return dispatch()
      }
      return hook.listener(payload, next)
    }
    return await dispatch()
  }

  async dispose() {
    this.fiber.uid = null
    for (const entry of this.cleanups.splice(0).reverse()) await entry.cleanup()
  }
}

export function payloadFor(session, code, options = {}) {
  const turn = options.turn ?? 1
  const step = options.step ?? 1
  const failure = {
    message: `failed with ${code}`,
    code,
    ...options.failure,
  }
  return {
    agent: { id: session.id ?? 'session-1', session },
    turn,
    step,
    provider: options.provider ?? 'test-provider',
    failure,
    retryPolicy: options.retryPolicy,
    signal: options.signal ?? new AbortController().signal,
  }
}

export function retryEvents(session, type = 'llm/retry') {
  return session.events.filter(event => event.type === type).map(event => event.data)
}

export async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out')
    await new Promise(resolve => setTimeout(resolve, 1))
  }
}
