import { isPlainObject } from '../utils/index.js'

type HeaderInput =
  | Record<string, unknown>
  | Headers
  | Map<string, unknown>
  | ReadonlyMap<string, unknown>

function entriesOf(
  input:
    | Record<string, unknown>
    | Map<string, unknown>
    | ReadonlyMap<string, unknown>
): Iterable<[string, unknown]> {
  return input instanceof Map ? input.entries() : Object.entries(input)
}

function appendValues(headers: Headers, key: string, value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) {
      if (item != null) headers.append(key, String(item))
    }
  } else {
    headers.append(key, String(value))
  }
}

/**
 * Static utility namespace for building and merging HTTP Headers.
 *
 * Notes:
 * - Conversions are not guaranteed to be reversible.
 * - Header names are treated case-insensitively by `Headers`.
 * - Only top-level keys are considered when building from a record or Map.
 */
export namespace FexiosHeaderBuilder {
  /**
   * Build a fresh `Headers` from a plain object, Map/ReadonlyMap, or existing `Headers`.
   * `null` and `undefined` values are ignored; array elements are appended.
   */
  export const makeHeaders = (input?: HeaderInput): Headers => {
    if (!input) return new Headers()
    if (input instanceof Headers) return new Headers(input)
    if (!(input instanceof Map) && !isPlainObject(input)) {
      throw new TypeError(
        'only plain object, Map/ReadonlyMap, or Headers is supported'
      )
    }

    const headers = new Headers()
    for (const [k, v] of entriesOf(input)) {
      if (v != null) appendValues(headers, k, v)
    }
    return headers
  }

  /**
   * Convert `Headers` or a `Map` into `Record<string, string[]>`.
   * Platform-joined `Headers` values are kept as-is without comma splitting.
   */
  export const toHeaderRecord = (
    input: Headers | Map<string, unknown> | ReadonlyMap<string, unknown>
  ): Record<string, string[]> => {
    const output: Record<string, string[]> = {}

    if (input instanceof Headers) {
      input.forEach((value, key) => {
        output[key] = output[key] ? [...output[key], value] : [value]
      })
      return output
    }

    if (input instanceof Map) {
      for (const [key, raw] of input.entries()) {
        if (raw == null) continue
        const values = Array.isArray(raw)
          ? raw.filter((v) => v != null).map(String)
          : [String(raw)]
        if (values.length) {
          output[key] = output[key] ? [...output[key], ...values] : values
        }
      }
      return output
    }

    throw new TypeError(
      `unsupported type transformation, got: ${Object.prototype.toString.call(input)}`
    )
  }

  /**
   * Merge multiple header sources left-to-right into a fresh `Headers` instance.
   *
   * Semantics:
   * - `undefined` => keep existing value
   * - `null`      => delete key
   * - Array       => reset key then append non-nullish items
   * - Other       => overwrite key with single value
   */
  export const mergeHeaders = (
    ...incomes: Array<HeaderInput | null | undefined>
  ): Headers => {
    const output = new Headers()

    for (const input of incomes) {
      if (input == null) continue

      if (input instanceof Headers) {
        input.forEach((value, key) => output.set(key, value))
        continue
      }

      if (!(input instanceof Map) && !isPlainObject(input)) {
        throw new TypeError(
          `unsupported type transformation, got: ${Object.prototype.toString.call(input)}`
        )
      }

      for (const [k, v] of entriesOf(input)) {
        if (v === undefined) continue
        if (v === null) {
          output.delete(k)
        } else if (Array.isArray(v)) {
          output.delete(k)
          appendValues(output, k, v)
        } else {
          output.set(k, String(v))
        }
      }
    }

    return output
  }
}
