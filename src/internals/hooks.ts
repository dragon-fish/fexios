import type {
  FexiosConfigs,
  FexiosContext,
  FexiosFinalContext,
  FexiosHookStore,
  FexiosLifecycleEventMap,
  FexiosLifecycleEvents,
} from '../types.js'
import {
  createFexiosResponse,
  FexiosError,
  FexiosErrorCodes,
  FexiosResponse,
} from '../models/index.js'
import { finalizeContext } from './context.js'
import { resolveRequestOption } from './request-helpers.js'

const FINAL_SYMBOL = Symbol('FEXIOS_FINAL_CONTEXT')

export interface ExecuteHooksOptions {
  /** Whether returning a raw Response should short-circuit into a finalized response. */
  shouldHandleShortCircuitResponse?: boolean
  /**
   * When true, short-circuiting with a Response/FexiosResponse populates
   * `ctx.response` without running `finalizeContext` or `afterResponse` yet.
   * Used by `afterRawResponse` so `afterResponse` runs outside the fetch timeout.
   */
  deferAfterResponse?: boolean
}

export interface ExecuteHooksParams<
  E extends FexiosLifecycleEvents,
  C = FexiosLifecycleEventMap[E],
> {
  hooks: FexiosHookStore[]
  thisArg: unknown
  event: E
  ctx: C
  baseConfigs: FexiosConfigs
  emit: (
    event: FexiosLifecycleEvents,
    ctx: any,
    opts?: ExecuteHooksOptions
  ) => Promise<any>
  options?: ExecuteHooksOptions
}

type HookOutcome =
  | { kind: 'abort' }
  | { kind: 'context'; ctx: any }
  | { kind: 'final-context'; ctx: any }
  | { kind: 'response'; response: Response | FexiosResponse<any> }
  | { kind: 'ignore' }

type TaggedObject = Record<PropertyKey, unknown>

/** Mark a context as short-circuited / finalized so later stages exit early. */
export function markFinalized<T>(ctx: T): T {
  ;(ctx as TaggedObject)[FINAL_SYMBOL] = true
  return ctx
}

/** Check whether a context was finalized by a short-circuiting hook. */
export function isFinalized<T = any>(
  ctx: unknown
): ctx is FexiosFinalContext<T> {
  return Boolean(
    ctx && typeof ctx === 'object' && (ctx as TaggedObject)[FINAL_SYMBOL]
  )
}

/** Duck-type check for an already-finalized FexiosFinalContext. */
export function isFinalContextLike(v: unknown): v is FexiosFinalContext<any> {
  if (!v || typeof v !== 'object') return false
  const { request, response, rawResponse } = v as Partial<
    FexiosFinalContext<any>
  >
  if (!request || !response || !rawResponse || typeof request.url !== 'string') {
    return false
  }
  return (
    rawResponse instanceof Response ||
    response.rawResponse instanceof Response ||
    response.rawResponse?.constructor?.name === 'Response'
  )
}

/** Classify a non-context hook return value into an explicit outcome. */
function classifyHookResult(result: unknown): HookOutcome {
  if (result === false) return { kind: 'abort' }
  if (isFinalContextLike(result)) return { kind: 'final-context', ctx: result }
  if (result instanceof FexiosResponse || result instanceof Response) {
    return { kind: 'response', response: result }
  }
  return { kind: 'ignore' }
}

/**
 * Invoke a single hook while temporarily tagging `ctx` with a private Symbol
 * so we can distinguish a returned context (or shallow/proxy copy of it) from
 * an arbitrary unrelated object that should be ignored.
 */
async function invokeHook(
  hook: FexiosHookStore,
  thisArg: unknown,
  ctx: any
): Promise<HookOutcome> {
  const marker = Symbol('FEXIOS_HOOK_CTX_MARK')
  try {
    ctx[marker] = marker
  } catch {}

  let result: unknown
  let isSameOrClone = false
  try {
    result = await hook.action.call(thisArg, ctx)
    isSameOrClone =
      result === ctx ||
      (Boolean(result) &&
        typeof result === 'object' &&
        (result as TaggedObject)[marker] === marker)
  } finally {
    try {
      delete ctx[marker]
    } catch {}
    if (result && result !== ctx && typeof result === 'object') {
      try {
        delete (result as TaggedObject)[marker]
      } catch {}
    }
  }

  return isSameOrClone
    ? { kind: 'context', ctx: result }
    : classifyHookResult(result)
}

/**
 * Populate `ctx` from a hook-returned Response or FexiosResponse, then
 * optionally finalize and run `afterResponse` hooks.
 */
async function resolveShortCircuitResponse(
  ctx: any,
  responseOrRaw: FexiosResponse<any> | Response,
  params: Pick<
    ExecuteHooksParams<any>,
    'event' | 'emit' | 'baseConfigs' | 'options'
  >
): Promise<any> {
  const { event, emit, baseConfigs, options } = params

  const response =
    responseOrRaw instanceof FexiosResponse
      ? responseOrRaw
      : await createFexiosResponse(
          responseOrRaw,
          resolveRequestOption(ctx.request, baseConfigs, 'responseType'),
          resolveRequestOption(ctx.request, baseConfigs, 'shouldThrow')
        )

  ctx.response = response
  // Maintain invariant: ctx.rawResponse === ctx.response.rawResponse
  ctx.rawResponse = response.rawResponse

  // Ensure rawRequest exists even when short-circuited before actual fetch
  if (ctx.request && !ctx.request.rawRequest) {
    try {
      ctx.request.rawRequest = new Request(ctx.request.url, {
        method: ctx.request.method || 'GET',
        headers: ctx.request.headers,
        body: ctx.request.body,
      })
    } catch {
      // ignore invalid synthetic Request
    }
  }

  if (options?.deferAfterResponse && event !== 'afterResponse') {
    return ctx
  }

  finalizeContext(ctx, response.rawResponse?.url || '')

  if (event === 'afterResponse') {
    return markFinalized(ctx)
  }
  return markFinalized(await emit('afterResponse', ctx))
}

/**
 * Execute all hooks registered for a lifecycle event in order.
 */
export async function executeHooks<
  E extends FexiosLifecycleEvents,
  C = FexiosLifecycleEventMap[E],
>(params: ExecuteHooksParams<E, C>): Promise<C> {
  const { hooks, thisArg, event, options = {} } = params
  const matching = hooks.filter((h) => h.event === event)
  if (matching.length === 0) return params.ctx

  let ctx = params.ctx
  for (let i = 0; i < matching.length; i++) {
    const hook = matching[i]
    const outcome = await invokeHook(hook, thisArg, ctx)

    switch (outcome.kind) {
      case 'abort': {
        const hookName = `${String(event)}#${hook.action.name || `anonymous#${i}`}`
        throw new FexiosError(
          FexiosErrorCodes.ABORTED_BY_HOOK,
          `Request aborted by hook "${hookName}"`,
          ctx as unknown as FexiosContext
        )
      }
      case 'context':
        ctx = outcome.ctx
        break
      case 'final-context':
        return markFinalized(outcome.ctx)
      case 'response':
        if (
          outcome.response instanceof Response &&
          options.shouldHandleShortCircuitResponse === false
        ) {
          ;(ctx as { rawResponse?: Response }).rawResponse = outcome.response
          break
        }
        return resolveShortCircuitResponse(ctx, outcome.response, params)
      case 'ignore':
        break
    }
  }

  return ctx
}
