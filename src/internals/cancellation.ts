import type { FexiosContext } from '../types.js'
import { FexiosError, FexiosErrorCodes } from '../models/index.js'

export interface RequestCancellationRunParams {
  ctx: FexiosContext
  initialRequest: Request
  timeout: number
}

export type CancellationGuard = <T>(promise: Promise<T>) => Promise<T>

export interface RequestCancellation {
  /** Signal scoped exclusively to this request (never shared across requests). */
  readonly signal?: AbortSignal
  /**
   * Bind caller / hook abort sources and timeout, then race the async task
   * against cancellation while always cleaning up timers and listeners.
   */
  run<T>(
    params: RequestCancellationRunParams,
    task: (request: Request, guard: CancellationGuard) => Promise<T>
  ): Promise<T>
}

/**
 * Create per-request cancellation & timeout orchestration.
 *
 * Keeps an isolated AbortController for a single request so a timeout only
 * aborts that request while still forwarding caller or hook-supplied abort signals.
 */
export function createRequestCancellation(): RequestCancellation {
  const controller = globalThis.AbortController
    ? new AbortController()
    : undefined

  return {
    signal: controller?.signal,

    async run<T>(
      params: RequestCancellationRunParams,
      task: (request: Request, guard: CancellationGuard) => Promise<T>
    ): Promise<T> {
      const { ctx, initialRequest, timeout } = params
      let request = ctx.request.rawRequest!
      const sources = new Set<AbortSignal>()

      const callerSignal = ctx.runtime.abortController?.signal
      if (callerSignal && callerSignal !== controller?.signal) {
        sources.add(callerSignal)
      }

      // A beforeActualFetch hook can replace rawRequest with one carrying its own signal.
      if (
        request !== initialRequest &&
        request.signal &&
        request.signal !== controller?.signal
      ) {
        sources.add(request.signal)
        if (controller) {
          request = new Request(request, { signal: controller.signal })
          ctx.request.rawRequest = request
        }
      }

      let cancellationError: FexiosError | undefined
      let timer: ReturnType<typeof setTimeout> | undefined
      const unsubscribe: (() => void)[] = []

      const guard: CancellationGuard = async (promise) => {
        try {
          const value = await promise
          if (cancellationError) throw cancellationError
          return value
        } catch (error) {
          if (cancellationError) throw cancellationError
          throw error
        }
      }

      const cancellation = new Promise<never>((_, reject) => {
        const cancel = (error: FexiosError) => {
          if (cancellationError) return
          cancellationError = error
          reject(error)
          controller?.abort(error)
        }

        for (const source of sources) {
          const onAbort = () =>
            cancel(
              new FexiosError(
                FexiosErrorCodes.ABORTED,
                'Request aborted',
                ctx,
                { cause: source.reason }
              )
            )
          if (source.aborted) {
            onAbort()
            return
          }
          source.addEventListener('abort', onAbort, { once: true })
          unsubscribe.push(() => source.removeEventListener('abort', onAbort))
        }

        if (Number.isFinite(timeout) && timeout > 0) {
          timer = setTimeout(() => {
            cancel(
              new FexiosError(
                FexiosErrorCodes.TIMEOUT,
                `Request timed out after ${timeout}ms`,
                ctx
              )
            )
          }, timeout)
        }
      })

      try {
        if (cancellationError) {
          cancellation.catch(() => {})
          throw cancellationError
        }
        // Custom fetch functions and response streams may ignore the request signal.
        return await Promise.race([cancellation, task(request, guard)])
      } finally {
        clearTimeout(timer)
        unsubscribe.forEach((remove) => remove())
      }
    },
  }
}
