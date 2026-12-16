/**
 * Durable per-step, per-error-code retry counters.
 *
 * Counters are folded from this plugin's own llm/retry records, so they are
 * reconstructed from the Session log on resume or plugin reload. They reset
 * at every new step and when a turn closes, matching the scope of an
 * agent/request-error recovery chain.
 */

import { z as zod } from 'zod'
import { isOwnRetryEvent } from './retry.js'

/** Session projection key owned by this plugin. */
export const PROJECTION_KEY = 'dshRetryByCode'

const retryEntrySchema = zod.object({
  retry: zod.number().int().nonnegative(),
  retryId: zod.string().min(1),
})

/** Schema validating checkpointed state before it seeds a fold. */
export const retryStateSchema = zod.object({
  turn: zod.number().int().nonnegative().nullable(),
  step: zod.number().int().nonnegative().nullable(),
  codes: zod.record(zod.string(), retryEntrySchema),
})

/** State for an empty log or a closed turn. */
export function emptyRetryState() {
  return { turn: null, step: null, codes: {} }
}

/**
 * Pure fold over committed Session events.
 * @param {ReturnType<typeof emptyRetryState>} state
 * @param {{type:string,data:any}} event
 * @returns {ReturnType<typeof emptyRetryState>}
 */
export function applyRetryEvent(state, event) {
  if (event.type === 'step/start') {
    return { turn: event.data.turn, step: event.data.step, codes: {} }
  }
  if (event.type === 'turn/end') return emptyRetryState()
  if (event.type !== 'llm/retry' || !isOwnRetryEvent(event.data)) return state

  const data = event.data
  const code = data.failure.code
  const previous = state.codes[code]
  if (previous !== undefined && previous.retry === data.retry && previous.retryId === data.retryId) {
    return state
  }
  return {
    ...state,
    codes: {
      ...state.codes,
      [code]: { retry: data.retry, retryId: data.retryId },
    },
  }
}

/** Cordis SessionProjections registration definition for this plugin. */
export const retryProjection = Object.freeze({
  key: PROJECTION_KEY,
  stateVersion: 1,
  stateSchema: retryStateSchema,
  init: emptyRetryState,
  apply: applyRetryEvent,
})
