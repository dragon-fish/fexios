import type {
  FexiosConfigs,
  FexiosContext,
  FexiosMethods,
  FexiosRequestContext,
} from '../types.js'
import { FexiosError, FexiosErrorCodes } from '../models/errors.js'
import { FexiosHeaderBuilder } from '../models/header-builder.js'
import { FexiosQueryBuilder } from '../models/query-builder.js'
import { deepMerge } from '../utils/deep-merge.js'
import { isPlainObject } from '../utils/isPlainObject.js'

/** Scalar options a request inherits from `baseConfigs` when it leaves them unset. */
export type FexiosInheritableOption =
  | 'timeout'
  | 'credentials'
  | 'cache'
  | 'mode'
  | 'shouldThrow'
  | 'responseType'
  | 'fetch'

/**
 * Effective value of a scalar option: the request value, else the instance
 * `baseConfigs` value. Every core read of these options MUST go through here —
 * reading `ctx.request[key]` directly silently drops instance-level configs.
 */
export function resolveRequestOption<K extends FexiosInheritableOption>(
  request: Partial<FexiosRequestContext> | undefined,
  baseConfigs: Partial<FexiosConfigs>,
  key: K
): FexiosConfigs[K] {
  return (request?.[key] ?? baseConfigs[key]) as FexiosConfigs[K]
}

/** Resolve the effective absolute base URL for a request. */
function resolveBaseURL(
  ctxBaseURL: string | URL | undefined,
  defaultBaseURL: string | URL
): URL {
  const fallback = globalThis.location?.href || 'http://localhost'
  return new URL(ctxBaseURL || defaultBaseURL || fallback, fallback)
}

/**
 * Recursively restore `null` deletion markers from `source` into `target`
 * so `ctx.query` can explicitly remove search params inherited from the URL.
 */
function restoreNulls(target: Record<string, any>, source: unknown): void {
  if (!source || typeof source !== 'object') return
  for (const [k, v] of Object.entries(source)) {
    if (v === null) {
      target[k] = null
    } else if (isPlainObject(v)) {
      if (!target[k] || typeof target[k] !== 'object') target[k] = {}
      restoreNulls(target[k], v)
    }
  }
}

/**
 * Apply default configs to request context: resolve URL against baseURL,
 * merge base search params into URL, and merge default + request query params.
 */
export function applyDefaults(requestCtx: any, baseConfigs: FexiosConfigs): any {
  const baseObj = resolveBaseURL(requestCtx.baseURL, baseConfigs.baseURL)

  // new URL(path, base) drops baseObj's search params, so merge them explicitly
  // Priority: request URL search params > baseURL search params
  const reqURL = new URL(requestCtx.url.toString(), baseObj)
  const mergedSearchParams = FexiosQueryBuilder.mergeQueries(
    FexiosQueryBuilder.toQueryRecord(baseObj.searchParams),
    FexiosQueryBuilder.toQueryRecord(reqURL.searchParams)
  )
  reqURL.search =
    FexiosQueryBuilder.makeSearchParams(mergedSearchParams).toString()
  requestCtx.url = reqURL.toString()

  // Priority: request query > baseConfigs.query (URL search params stay separate until buildFinalURL)
  const mergedQuery = FexiosQueryBuilder.mergeQueries(
    baseConfigs.query,
    requestCtx.query
  )
  if (requestCtx.query) restoreNulls(mergedQuery, requestCtx.query)
  requestCtx.query = mergedQuery

  return requestCtx
}

/**
 * Merge runtime & request defaults after `beforeInit`, then reject bodies on
 * HTTP methods that disallow them.
 */
export function prepareRequest(
  ctx: FexiosContext,
  baseConfigs: FexiosConfigs,
  methodsWithoutBody: readonly FexiosMethods[]
): void {
  if ('customEnv' in baseConfigs) {
    ctx.runtime.customEnv = deepMerge(
      {},
      (baseConfigs as FexiosConfigs & { customEnv?: unknown }).customEnv,
      ctx.runtime.customEnv
    )
  }

  ctx.request = applyDefaults(ctx.request, baseConfigs)

  const method = ctx.request.method?.toLocaleLowerCase?.() as FexiosMethods
  if (methodsWithoutBody.includes(method) && ctx.request.body) {
    throw new FexiosError(
      FexiosErrorCodes.BODY_NOT_ALLOWED,
      `Request method "${ctx.request.method}" does not allow body`
    )
  }
}

/**
 * Serialize plain object bodies to JSON and determine automatic Content-Type
 * header patches when the caller did not specify one.
 */
export function transformBody(
  req: any,
  mergeHeadersFn: typeof FexiosHeaderBuilder.mergeHeaders
): {
  body: string | FormData | URLSearchParams | Blob | undefined
  headerAutoPatch: Record<string, unknown>
} {
  let body: string | FormData | URLSearchParams | Blob | undefined
  const headerAutoPatch: Record<string, unknown> = {}

  if (req.body !== undefined && req.body !== null) {
    if (
      req.body instanceof Blob ||
      req.body instanceof FormData ||
      req.body instanceof URLSearchParams
    ) {
      body = req.body
    } else if (typeof req.body === 'object') {
      body = JSON.stringify(req.body)
      req.headers = mergeHeadersFn(req.headers, {
        'Content-Type': 'application/json',
      })
    } else {
      body = req.body
    }
  }

  // Only auto-patch Content-Type when user didn't provide one
  const hasContentType = FexiosHeaderBuilder.makeHeaders(req.headers || {}).get(
    'content-type'
  )
  if (!hasContentType && body) {
    if (body instanceof FormData || body instanceof URLSearchParams) {
      // Let the runtime set the multipart boundary / form Content-Type automatically
      headerAutoPatch['content-type'] = null
    } else if (body instanceof Blob) {
      headerAutoPatch['content-type'] = body.type || 'application/octet-stream'
    }
  }

  return { body, headerAutoPatch }
}

/**
 * Build the final URL string from `ctx.request` after all request hooks have run,
 * merging `ctx.request.query` on top of URL search params while preserving hash.
 */
export function buildFinalURL(
  ctx: FexiosContext,
  baseConfigs: FexiosConfigs
): string {
  const baseObj = resolveBaseURL(ctx.request.baseURL, baseConfigs.baseURL)
  const urlObj = new URL(ctx.request.url, baseObj)
  return FexiosQueryBuilder.makeURL(
    urlObj,
    ctx.request.query,
    urlObj.hash
  ).toString()
}

/** Construct the Fetch API `Request` for the current context. */
export function buildRawRequest(
  ctx: FexiosContext,
  finalURL: string,
  baseConfigs: FexiosConfigs,
  headerAutoPatch: Record<string, unknown>,
  signal?: AbortSignal
): Request {
  const req = ctx.request
  return new Request(finalURL, {
    method: req.method || 'GET',
    credentials: resolveRequestOption(req, baseConfigs, 'credentials'),
    cache: resolveRequestOption(req, baseConfigs, 'cache'),
    mode: resolveRequestOption(req, baseConfigs, 'mode'),
    headers: FexiosHeaderBuilder.mergeHeaders(
      baseConfigs.headers,
      req.headers || {},
      headerAutoPatch
    ),
    body: req.body as BodyInit | null | undefined,
    signal,
  })
}

/** Reject legacy WebSocket / SSE core options with a helpful plugin migration error. */
export function assertHttpRequest(ctx: FexiosContext): void {
  const responseType = ctx.request.responseType as string | undefined
  if (ctx.request.url.startsWith('ws') || responseType === 'ws') {
    throw new FexiosError(
      FexiosErrorCodes.FEATURE_MOVED_TO_PLUGIN,
      `WebSocket support has been moved to plugins. Use "fexios/plugins" and call fx.ws() instead.`,
      ctx
    )
  }
  if (responseType === 'stream') {
    throw new FexiosError(
      FexiosErrorCodes.FEATURE_MOVED_TO_PLUGIN,
      `SSE support has been moved to plugins. Use "fexios/plugins" and call fx.sse() instead.`,
      ctx
    )
  }
}
