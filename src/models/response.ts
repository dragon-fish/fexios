import type { FexiosConfigs, IFexiosResponse } from '../types.js'
import { FexiosError, FexiosErrorCodes, FexiosResponseError } from './errors.js'

const PROXIED_RESPONSE_KEYS = [
  'ok',
  'status',
  'statusText',
  'headers',
  'url',
  'redirected',
] as const

const BINARY_CONTENT_TYPES = [
  'application/octet-stream',
  'application/zip',
  'application/x-tar',
  'application/x-7z-compressed',
  'application/x-gzip',
]

/**
 * Fexios response wrapper class
 * @param data Transformed response body
 * @param responseType Guessed or requested response type
 */
export class FexiosResponse<T = unknown> implements IFexiosResponse<T> {
  constructor(
    readonly rawResponse: IFexiosResponse['rawResponse'],
    readonly data: T,
    readonly responseType: IFexiosResponse['responseType']
  ) {
    for (const key of PROXIED_RESPONSE_KEYS) {
      Reflect.defineProperty(this, key, {
        get: () => rawResponse[key],
      })
    }
  }
  readonly ok!: boolean
  readonly status!: number
  readonly statusText!: string
  readonly headers!: Headers
  readonly url!: string
  readonly redirected!: boolean
}

function guessResponseType(
  contentType: string
): IFexiosResponse['responseType'] {
  if (!contentType) return undefined
  if (contentType.includes('application/json') || contentType.endsWith('+json'))
    return 'json'
  if (contentType.startsWith('text/')) return 'text'
  if (
    contentType.includes('multipart/form-data') ||
    contentType.includes('application/x-www-form-urlencoded')
  ) {
    return 'form'
  }
  if (
    /^(image|video|audio)\//.test(contentType) ||
    contentType.includes('application/pdf')
  ) {
    return 'blob'
  }
  if (BINARY_CONTENT_TYPES.some((t) => contentType.includes(t))) {
    return 'arrayBuffer'
  }
  return undefined
}

/** Reject legacy WebSocket / SSE responses with a helpful plugin migration error. */
function assertHttpResponse(
  rawResponse: Response,
  expectedType?: FexiosConfigs['responseType']
): void {
  const type = expectedType as string | undefined
  if (type === 'ws' || type === 'stream') {
    throw new FexiosError(
      FexiosErrorCodes.FEATURE_MOVED_TO_PLUGIN,
      `responseType "${String(
        expectedType
      )}" has been moved to plugins. Use "fexios/plugins" (fx.plugin(pluginWebSocket) / fx.plugin(pluginSSE)) and call fx.ws()/fx.sse() instead.`
    )
  }

  const upgrade = rawResponse.headers.get('upgrade')?.toLowerCase()
  const connection = rawResponse.headers.get('connection')?.toLowerCase()
  if (upgrade === 'websocket' && connection === 'upgrade') {
    throw new FexiosError(
      FexiosErrorCodes.FEATURE_MOVED_TO_PLUGIN,
      `WebSocket upgrade response detected. WebSocket support has been moved to plugins. Please use "fexios/plugins" and call fx.ws().`
    )
  }

  const contentType =
    rawResponse.headers.get('content-type')?.toLowerCase() ?? ''
  if (contentType.includes('text/event-stream')) {
    throw new FexiosError(
      FexiosErrorCodes.FEATURE_MOVED_TO_PLUGIN,
      `SSE (text/event-stream) response detected. SSE support has been moved to plugins. Please use "fexios/plugins" and call fx.sse().`
    )
  }
}

/** Decode a cloned Response body into the resolved representation. */
async function decodeResponseBody(
  decodeResponse: Response,
  expectedType: FexiosConfigs['responseType'],
  initialType: IFexiosResponse['responseType']
): Promise<{ data: any; responseType: IFexiosResponse['responseType'] }> {
  let resolvedType = initialType

  try {
    switch (resolvedType) {
      case 'form':
        return { data: await decodeResponse.formData(), responseType: 'form' }
      case 'arrayBuffer':
        return {
          data: await decodeResponse.arrayBuffer(),
          responseType: 'arrayBuffer',
        }
      case 'blob':
        return { data: await decodeResponse.blob(), responseType: 'blob' }
      case 'json': {
        const text = await decodeResponse.text()
        return { data: text ? JSON.parse(text) : null, responseType: 'json' }
      }
      case 'text': {
        const text = await decodeResponse.text()
        // Auto-detect JSON payload when responseType was not explicitly pinned
        if (!expectedType) {
          const trimmed = text.trim()
          if (
            (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
            (trimmed.startsWith('[') && trimmed.endsWith(']'))
          ) {
            try {
              return { data: JSON.parse(trimmed), responseType: 'json' }
            } catch {
              // fall through to plain text
            }
          }
        }
        return { data: text, responseType: 'text' }
      }
      default: {
        const ab = await decodeResponse.arrayBuffer()
        return { data: new Uint8Array(ab), responseType: resolvedType }
      }
    }
  } catch (e) {
    if (!(e instanceof Error)) throw e
    // Last-resort fallback to plain text if decoding failed
    try {
      return { data: await decodeResponse.text(), responseType: 'text' }
    } catch {
      throw new FexiosError(
        FexiosErrorCodes.BODY_TRANSFORM_ERROR,
        `Failed to transform response body to ${resolvedType}`,
        undefined,
        { cause: e }
      )
    }
  }
}

/**
 * Decode a Fetch `Response` into a `FexiosResponse`, keeping `rawResponse` unread
 * by decoding from a clone, and optionally throwing `FexiosResponseError`.
 */
export async function createFexiosResponse<T = any>(
  rawResponse: Response,
  expectedType?: FexiosConfigs['responseType'],
  shouldThrow?: (response: FexiosResponse<any>) => boolean | void,
  /** @deprecated Timeout is managed by the request cancellation layer. */
  _timeout?: number
): Promise<FexiosResponse<T>> {
  // Decode from a clone so the original rawResponse stays unread for callers
  const decodeResponse = rawResponse.clone()
  assertHttpResponse(rawResponse, expectedType)

  const contentType =
    rawResponse.headers.get('content-type')?.toLowerCase() ?? ''
  const initialType = expectedType ?? guessResponseType(contentType) ?? 'text'

  const { data, responseType } = await decodeResponseBody(
    decodeResponse,
    expectedType,
    initialType
  )

  const response = new FexiosResponse<T>(
    rawResponse,
    data as T,
    responseType
  )

  const decision = shouldThrow?.(response)
  if (typeof decision === 'boolean' ? decision : !response.ok) {
    throw new FexiosResponseError(response.statusText, response)
  }

  return response
}
