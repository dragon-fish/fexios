import type { Fexios } from '../fexios.js'
import type { FexiosContext, FexiosRequestOptions } from '../types.js'

const REQUEST_ALIAS_KEYS = [
  'method',
  'headers',
  'query',
  'body',
  'baseURL',
  'timeout',
  'credentials',
  'cache',
  'mode',
  'fetch',
  'shouldThrow',
  'responseType',
  'rawRequest',
] as const

const RUNTIME_ALIAS_KEYS = ['abortController', 'customEnv'] as const

/**
 * Normalize request arguments and create the initial three-layer FexiosContext
 * with v5 legacy flat aliases attached.
 */
export function createRequestContext(
  app: Fexios,
  urlOrOptions:
    | string
    | URL
    | (Partial<FexiosRequestOptions> & { url: string | URL }),
  options?: Partial<FexiosRequestOptions>
): FexiosContext {
  const reqInit: Partial<FexiosRequestOptions> =
    typeof urlOrOptions === 'string' || urlOrOptions instanceof URL
      ? { ...(options || {}), url: urlOrOptions }
      : urlOrOptions && typeof urlOrOptions === 'object'
        ? urlOrOptions
        : options || {}

  const { abortController, customEnv, ...requestOnly } = reqInit

  const ctx: FexiosContext = {
    get app() {
      return app
    },
    request: {
      ...requestOnly,
      url: reqInit.url?.toString?.() ?? String(reqInit.url),
    } as FexiosContext['request'],
    runtime: {
      abortController,
      customEnv,
    },
    response: undefined,
    rawResponse: undefined,
    url: '',
    headers: {},
    query: {},
  }

  attachLegacyAliases(ctx)
  return ctx
}

/**
 * Attach v5-compatible property aliases on a FexiosContext so legacy code
 * reading/writing `ctx.url`, `ctx.headers`, etc. delegates to `ctx.request` / `ctx.runtime`.
 */
export function attachLegacyAliases(ctx: FexiosContext): void {
  const define = (key: string, desc: PropertyDescriptor) => {
    try {
      Object.defineProperty(ctx, key, { configurable: true, ...desc })
    } catch {
      // ignore non-configurable targets
    }
  }

  const req = () => ctx.request as unknown as Record<string, unknown>
  const rt = () => ctx.runtime as unknown as Record<string, unknown>

  for (const key of REQUEST_ALIAS_KEYS) {
    define(key, {
      get: () => req()[key],
      set: (v) => (req()[key] = v),
    })
  }

  for (const key of RUNTIME_ALIAS_KEYS) {
    define(key, {
      get: () => rt()[key],
      set: (v) => (rt()[key] = v),
    })
  }

  define('url', {
    get: () => ctx.request.url,
    set: (v) => {
      ctx.request.url = v?.toString?.() ?? String(v)
    },
  })

  define('data', {
    get: () => ctx.response?.data,
    set: (v) => {
      // Allow legacy hooks to mutate ctx.data in afterResponse
      if (ctx.response) (ctx.response as { data: unknown }).data = v
    },
  })
}

/**
 * Rewrite context property descriptors so the returned context matches
 * FexiosFinalContext (readonly url, data, headers, responseType, rawRequest).
 */
export function finalizeContext<T = any>(
  ctx: FexiosContext<T>,
  fallbackURL: string
): void {
  const response = ctx.response!
  const rawResponse = response?.rawResponse ?? ctx.rawResponse!

  Object.defineProperties(ctx, {
    url: { get: () => rawResponse?.url || fallbackURL },
    data: { get: () => response.data },
    headers: { get: () => rawResponse.headers },
    responseType: { get: () => response.responseType },
    rawRequest: { get: () => ctx.request.rawRequest },
  })
}
