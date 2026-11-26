import { clone } from '../utils/clone.js'
import { isPlainObject } from '../utils/isPlainObject.js'

/**
 * Static utility namespace for building, parsing, and merging URL search parameters.
 *
 * @example
 * { foo: 'bar', baz: ['qux', 'quux'] } // ?foo=bar&baz=qux&baz=quux
 * { 'foo[]': 'bar', 'baz[]': ['qux', 'quux'] } // ?foo[]=bar&baz[]=qux&baz[]=quux
 */
export namespace FexiosQueryBuilder {
  /**
   * Transform a plain object into a `URLSearchParams` instance.
   * Nested plain objects use bracket notation (`a[b]=1`); arrays append repeated keys;
   * `null` and `undefined` values are ignored.
   */
  export const makeSearchParams = (
    params?: Record<string, any> | URLSearchParams
  ): URLSearchParams => {
    if (!params) return new URLSearchParams()
    if (params instanceof URLSearchParams) return params
    if (!isPlainObject(params)) {
      throw new TypeError('only plain object is supported')
    }

    const sp = new URLSearchParams()
    const appendValue = (k: string, v: unknown) => {
      if (v != null) sp.append(k, String(v))
    }
    const setValue = (k: string, v: unknown) => {
      if (v != null) sp.set(k, String(v))
    }

    const handleNested = (prefix: string, val: unknown) => {
      if (val == null) return

      if (Array.isArray(val)) {
        for (const item of val) appendValue(prefix, item)
        return
      }

      if (isPlainObject(val)) {
        for (const [k, v] of Object.entries(val)) {
          if (v == null) continue
          const isBracket = k.endsWith('[]')
          const nextPrefix = isBracket
            ? `${prefix}[${k.slice(0, -2)}][]`
            : `${prefix}[${k}]`

          if (Array.isArray(v)) {
            for (const item of v) appendValue(nextPrefix, item)
          } else if (isPlainObject(v)) {
            handleNested(nextPrefix, v)
          } else if (isBracket) {
            appendValue(nextPrefix, v)
          } else {
            setValue(nextPrefix, v)
          }
        }
        return
      }

      setValue(prefix, val)
    }

    for (const [key, value] of Object.entries(params)) {
      handleNested(key, value)
    }

    return sp
  }

  /** Build a URL-encoded query string from a plain object. */
  export const makeQueryString = (query: Record<string, any>): string => {
    return makeSearchParams(query).toString()
  }

  /**
   * Create a `URL` with `params` merged onto existing search parameters.
   */
  export const makeURL = (
    url: string | URL,
    params?: Record<string, any>,
    hash?: string,
    /** Fallback base URL for SSR / non-browser environments */
    base?: string | URL
  ): URL => {
    const fallbackBase =
      (typeof window !== 'undefined' && window.location?.origin) ||
      'http://localhost'
    const u =
      typeof url === 'string'
        ? new URL(url, base ?? fallbackBase)
        : new URL(url)

    const mergedRecord = mergeQueries(
      toQueryRecord(u.searchParams),
      params || {}
    )
    u.search = makeSearchParams(mergedRecord).toString()
    if (hash !== undefined) u.hash = hash
    return u
  }

  const DEEP_KEY_RE = /\[([^\]]*)\]/g

  function parseKey(key: string): { path: string[]; forceArray: boolean } {
    if (!key.includes('[')) return { path: [key], forceArray: false }

    const parts: string[] = [key.slice(0, key.indexOf('['))]
    DEEP_KEY_RE.lastIndex = 0
    let match: RegExpExecArray | null
    let forceArray = false
    let lastWasEmpty = false

    while ((match = DEEP_KEY_RE.exec(key))) {
      if (match[1] === '') {
        forceArray = true
        lastWasEmpty = true
      } else {
        parts.push(match[1])
        lastWasEmpty = false
      }
    }

    if (forceArray && lastWasEmpty) {
      parts[parts.length - 1] += '[]'
    }

    return { path: parts, forceArray }
  }

  function setDeep(
    obj: Record<string, any>,
    path: string[],
    value: string,
    forceArray: boolean
  ) {
    let cur = obj
    for (let i = 0; i < path.length - 1; i++) {
      const k = path[i]
      if (
        cur[k] === undefined ||
        typeof cur[k] !== 'object' ||
        Array.isArray(cur[k])
      ) {
        cur[k] = {}
      }
      cur = cur[k]
    }

    const k = path[path.length - 1]
    if (cur[k] === undefined) {
      cur[k] = forceArray ? [value] : value
    } else if (Array.isArray(cur[k])) {
      cur[k].push(value)
    } else {
      cur[k] = [cur[k], value]
    }
  }

  /**
   * Convert URLSearchParams / query string / FormData / Map back to a plain object.
   * All leaf values are strings; repeated keys and `[]` suffixes become arrays;
   * bracketed keys (`a[b]=1`) reconstruct nested objects.
   */
  export const toQueryRecord = <T = Record<string, unknown>>(
    input:
      | string
      | URLSearchParams
      | FormData
      | Map<string, any>
      | ReadonlyMap<string, any>
  ): T => {
    const source = typeof input === 'string' ? fromString(input) : input
    const output: Record<string, any> = {}

    for (const [rawKey, val] of source.entries()) {
      const { path, forceArray } = parseKey(String(rawKey))
      setDeep(output, path, val?.toString(), forceArray)
    }

    return output as T
  }

  /** Parse a query string or full URL into a `URLSearchParams` instance. */
  export const fromString = (s: string): URLSearchParams => {
    const t = s.trim()
    if (!t) return new URLSearchParams()
    if (t.startsWith('?')) return new URLSearchParams(t.slice(1))

    const qIndex = t.indexOf('?')
    if (qIndex >= 0) {
      const hashIndex = t.indexOf('#', qIndex + 1)
      return new URLSearchParams(
        t.slice(qIndex + 1, hashIndex >= 0 ? hashIndex : undefined)
      )
    }
    return new URLSearchParams(t)
  }

  /**
   * Merge multiple query representations left-to-right into a plain object.
   * `undefined` leaves a key unchanged; `null` deletes the key.
   */
  export const mergeQueries = <T = any>(
    ...incomes: Array<
      | Record<string, any>
      | URLSearchParams
      | FormData
      | Map<string, any>
      | ReadonlyMap<string, any>
      | string
      | null
      | undefined
    >
  ): T => {
    const output: Record<string, any> = {}
    for (const input of incomes) {
      if (input != null) mergeOne(output, toPlain(input))
    }
    return output as T
  }

  function toPlain(src: any): Record<string, any> {
    if (!src) return {}
    if (
      src instanceof URLSearchParams ||
      src instanceof FormData ||
      src instanceof Map ||
      typeof src === 'string'
    ) {
      return toQueryRecord(src)
    }
    if (isPlainObject(src)) return src
    throw new TypeError(
      `unsupported type transformation, got: ${Object.prototype.toString.call(src)}`
    )
  }

  function mergeOne(target: Record<string, any>, patch: Record<string, any>) {
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) continue
      if (v === null) {
        delete target[k]
        continue
      }
      const cur = target[k]
      if (isPlainObject(cur) && isPlainObject(v)) {
        mergeOne(cur, v)
      } else {
        target[k] = clone(v)
      }
    }
  }
}
