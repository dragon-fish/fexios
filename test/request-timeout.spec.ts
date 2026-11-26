import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Fexios, FexiosErrorCodes, FexiosResponse } from '../src/index'

const url = 'https://example.test/'

function createClient(
  fetchRequest: (request: Request) => Promise<Response>,
  timeout = 0
) {
  const fetch = vi.fn(fetchRequest)
  const fx = new Fexios({
    timeout,
    fetch(input) {
      if (!(input instanceof Request)) throw new TypeError('Expected a Request')
      return fetch(input)
    },
  })
  return { fx, fetch }
}

describe('HTTP request cancellation', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('preserves the reason for a pre-aborted request and skips fetch', async () => {
    const { fx, fetch } = createClient(async () => new Response('ok'), 100)
    const abortController = new AbortController()
    const reason = new Error('Already cancelled')
    abortController.abort(reason)

    await expect(fx.get(url, { abortController })).rejects.toMatchObject({
      code: FexiosErrorCodes.ABORTED,
      cause: reason,
    })
    expect(fetch).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([0, -10, Infinity])(
    'disables timeout for non-positive or non-finite value (%s) while honoring manual abort',
    async (timeout) => {
      const { fx, fetch } = createClient(
        (request) =>
          new Promise<Response>((_, reject) => {
            request.signal.addEventListener(
              'abort',
              () => reject(request.signal.reason),
              { once: true }
            )
          }),
        100
      )
      const abortController = new AbortController()
      const reason = new Error('Cancelled by caller')
      const result = expect(
        fx.get(url, { abortController, timeout })
      ).rejects.toMatchObject({
        code: FexiosErrorCodes.ABORTED,
        cause: reason,
      })

      await vi.advanceTimersByTimeAsync(200)
      const [[request]] = fetch.mock.calls
      expect(request.signal.aborted).toBe(false)
      expect(vi.getTimerCount()).toBe(0)

      abortController.abort(reason)
      await result
      expect(request.signal.aborted).toBe(true)
      expect(vi.getTimerCount()).toBe(0)
    }
  )

  it('aborts a group of concurrent requests sharing one caller controller', async () => {
    const { fx, fetch } = createClient(
      (request) =>
        new Promise<Response>((_, reject) => {
          request.signal.addEventListener(
            'abort',
            () => reject(request.signal.reason),
            { once: true }
          )
        }),
      100
    )
    const abortController = new AbortController()
    const reason = new Error('Batch cancelled')

    const first = expect(fx.get(url, { abortController })).rejects.toMatchObject({
      code: FexiosErrorCodes.ABORTED,
      cause: reason,
    })
    const second = expect(
      fx.get(`${url}second`, { abortController })
    ).rejects.toMatchObject({
      code: FexiosErrorCodes.ABORTED,
      cause: reason,
    })

    await vi.advanceTimersByTimeAsync(0)
    abortController.abort(reason)

    await Promise.all([first, second])
    expect(fetch.mock.calls[0][0].signal.aborted).toBe(true)
    expect(fetch.mock.calls[1][0].signal.aborted).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('times out only the affected request with a shared caller controller', async () => {
    const { fx, fetch } = createClient(
      (request) =>
        new Promise<Response>((resolve, reject) => {
          const timer = setTimeout(() => resolve(new Response('ok')), 100)
          request.signal.addEventListener(
            'abort',
            () => {
              clearTimeout(timer)
              reject(request.signal.reason)
            },
            { once: true }
          )
        })
    )
    const abortController = new AbortController()
    const first = expect(
      fx.get(url, { abortController, timeout: 25 })
    ).rejects.toMatchObject({ code: FexiosErrorCodes.TIMEOUT })
    const second = fx.get(url, { abortController })

    await vi.advanceTimersByTimeAsync(25)
    await first
    expect(abortController.signal.aborted).toBe(false)
    expect(fetch.mock.calls[0][0].signal.aborted).toBe(true)
    expect(fetch.mock.calls[1][0].signal.aborted).toBe(false)

    await vi.advanceTimersByTimeAsync(75)
    await expect(second).resolves.toMatchObject({ data: 'ok' })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('uses the first cancellation signal to determine the error code', async () => {
    // 1) Caller aborts before timeout
    {
      const { fx } = createClient(() => new Promise<Response>(() => {}), 50)
      const abortController = new AbortController()
      const reason = new Error('Manual first')
      const req = expect(fx.get(url, { abortController })).rejects.toMatchObject({
        code: FexiosErrorCodes.ABORTED,
        cause: reason,
      })

      await vi.advanceTimersByTimeAsync(10)
      abortController.abort(reason)
      await vi.advanceTimersByTimeAsync(100)
      await req
      expect(vi.getTimerCount()).toBe(0)
    }

    // 2) Timeout fires before caller aborts
    {
      const { fx } = createClient(() => new Promise<Response>(() => {}), 25)
      const abortController = new AbortController()
      const req = expect(fx.get(url, { abortController })).rejects.toMatchObject({
        code: FexiosErrorCodes.TIMEOUT,
      })

      await vi.advanceTimersByTimeAsync(25)
      abortController.abort(new Error('Too late'))
      await req
      expect(vi.getTimerCount()).toBe(0)
    }
  })

  it('times out a response with headers and a body still being read', async () => {
    const receivedHeaders = vi.fn()
    const { fx, fetch } = createClient(async (request) => {
      const body = new ReadableStream({
        start(stream) {
          stream.enqueue(new TextEncoder().encode('partial body'))
          request.signal.addEventListener(
            'abort',
            () => stream.error(request.signal.reason),
            { once: true }
          )
        },
      })
      return new Response(body, { headers: { 'content-type': 'text/plain' } })
    }, 25)
    fx.on('afterRawResponse', () => {
      receivedHeaders()
    })
    const result = expect(fx.get(url)).rejects.toMatchObject({
      code: FexiosErrorCodes.TIMEOUT,
    })

    await vi.advanceTimersByTimeAsync(0)
    expect(receivedHeaders).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(25)
    await result
    expect(fetch.mock.calls[0][0].signal.aborted).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('isolates rawRequest.signal and honors abortController changes in beforeActualFetch', async () => {
    const callerController = new AbortController()
    const hookController = new AbortController()
    const reason = new Error('Hook abortController')
    let seenSignal: AbortSignal | undefined
    const hookSignalAborted = vi.fn()

    const { fx, fetch } = createClient(() => new Promise(() => {}), 100)
    fx.on('beforeActualFetch', (ctx) => {
      seenSignal = ctx.request.rawRequest?.signal
      seenSignal?.addEventListener('abort', hookSignalAborted, { once: true })
      ctx.runtime.abortController = hookController
    })

    const result = expect(
      fx.get(url, { abortController: callerController })
    ).rejects.toMatchObject({
      code: FexiosErrorCodes.ABORTED,
      cause: reason,
    })

    await vi.advanceTimersByTimeAsync(0)
    expect(seenSignal).toBeDefined()
    expect(seenSignal).not.toBe(callerController.signal)
    expect(seenSignal).toBe(fetch.mock.calls[0][0].signal)

    hookController.abort(reason)
    await result
    expect(hookSignalAborted).toHaveBeenCalledOnce()
    expect(callerController.signal.aborted).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('honors the signal on a Request supplied by beforeActualFetch', async () => {
    const abortController = new AbortController()
    const reason = new Error('Cancelled by hook')
    const { fx, fetch } = createClient(() => new Promise(() => {}), 100)
    fx.on('beforeActualFetch', (ctx) => {
      ctx.request.rawRequest = new Request(url, {
        signal: abortController.signal,
      })
    })
    const result = expect(fx.get(url)).rejects.toMatchObject({
      code: FexiosErrorCodes.ABORTED,
      cause: reason,
    })

    await vi.advanceTimersByTimeAsync(0)
    abortController.abort(reason)

    await result
    expect(fetch.mock.calls[0][0].signal.aborted).toBe(true)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('clears the timeout before running afterResponse hooks', async () => {
    const { fx, fetch } = createClient(async () => new Response('ok'), 25)
    fx.on('afterResponse', async () => {
      expect(vi.getTimerCount()).toBe(0)
      await vi.advanceTimersByTimeAsync(50)
    })

    await expect(fx.get(url)).resolves.toMatchObject({ data: 'ok' })
    expect(fetch.mock.calls[0][0].signal.aborted).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(['Response', 'FexiosResponse'] as const)(
    'clears the timeout before afterResponse when afterRawResponse short-circuits with %s',
    async (kind) => {
      const { fx, fetch } = createClient(
        async () => new Response('original'),
        25
      )
      fx.on('afterRawResponse', () => {
        if (kind === 'Response') {
          return new Response('replaced')
        }
        return new FexiosResponse(new Response('replaced'), 'replaced', 'text')
      })
      fx.on('afterResponse', async () => {
        expect(vi.getTimerCount()).toBe(0)
        await vi.advanceTimersByTimeAsync(50)
      })

      await expect(fx.get(url)).resolves.toMatchObject({ data: 'replaced' })
      expect(fetch.mock.calls[0][0].signal.aborted).toBe(false)
      expect(vi.getTimerCount()).toBe(0)
    }
  )
})
