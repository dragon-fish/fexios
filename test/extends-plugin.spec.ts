import { describe, expect, it, vi } from 'vitest'
import { Fexios, type FexiosPlugin } from '../src/index'
import {
  CookieJar,
  pluginCookieJar,
  pluginPostForm,
  pluginSSE,
  pluginWebSocket,
} from '../src/plugins/index'
import { mockFetch, MOCK_FETCH_BASE_URL, type EchoResponse } from './mockFetch'

describe('Fexios#extends plugin reload and lifecycle', () => {
  it('reinstalls method-attaching built-in plugins synchronously on extended instances', async () => {
    const parent = new Fexios({
      baseURL: MOCK_FETCH_BASE_URL,
      fetch: mockFetch,
    })
      .plugin(pluginPostForm)
      .plugin(pluginSSE)
      .plugin(pluginWebSocket)

    const child = parent.extends({
      headers: { 'x-child': 'yes' },
    })

    expect(typeof child.postForm).toBe('function')
    expect(typeof child.sse).toBe('function')
    expect(typeof child.ws).toBe('function')

    const res = await child.postForm<EchoResponse>('/post', { name: 'fexios' })
    expect(res.data.headers['x-child']).toBe('yes')
    expect(res.data.formData).toEqual({ name: 'fexios' })

    // Parent remains unaffected
    const parentRes = await parent.postForm<EchoResponse>('/post', {
      name: 'parent',
    })
    expect(parentRes.data.headers['x-child']).toBeUndefined()
  })

  it('supports calling extends() with no arguments', async () => {
    const parent = new Fexios({
      baseURL: MOCK_FETCH_BASE_URL,
      fetch: mockFetch,
    }).plugin(pluginPostForm)

    const child = parent.extends()
    expect(typeof child.postForm).toBe('function')
    const res = await child.postForm<EchoResponse>('/post', { a: '1' })
    expect(res.data.formData).toEqual({ a: '1' })
  })

  it('isolates pluginCookieJar state across extends() without duplicating hooks', async () => {
    const parent = new Fexios({
      baseURL: MOCK_FETCH_BASE_URL,
      fetch: mockFetch,
    }).plugin(pluginCookieJar)

    const hostname = new URL(MOCK_FETCH_BASE_URL).hostname
    parent.cookieJar!.setCookie({
      name: 'session',
      value: 'parent-session',
      domain: hostname,
      path: '/',
    })

    const child = parent.extends()
    expect(child.cookieJar).toBeInstanceOf(CookieJar)
    expect(child.cookieJar).not.toBe(parent.cookieJar)

    // Child should NOT inherit or send parent's cookies
    const childGet = await child.get<EchoResponse>('/get')
    expect(childGet.data.headers.cookie).toBeUndefined()

    // Child receiving Set-Cookie writes ONLY to child.cookieJar
    await child.get('/set-cookie?cookieName=childOnly&cookieValue=123')
    expect(child.cookieJar!.getCookie('childOnly', hostname, '/')?.value).toBe(
      '123'
    )
    expect(
      parent.cookieJar!.getCookie('childOnly', hostname, '/')
    ).toBeUndefined()

    // Parent still sends only its own cookie
    const parentGet = await parent.get<EchoResponse>('/get')
    expect(parentGet.data.headers.cookie).toBe('session=parent-session')

    // Child sends only its own cookie
    const childGet2 = await child.get<EchoResponse>('/get')
    expect(childGet2.data.headers.cookie).toBe('childOnly=123')

    // Uninstalling on child completely removes child's hooks without touching parent
    child.uninstall(pluginCookieJar)
    expect(child.cookieJar).toBeUndefined()
    const childAfterUninstall = await child.get<EchoResponse>('/get')
    expect(childAfterUninstall.data.headers.cookie).toBeUndefined()

    const parentStillWorks = await parent.get<EchoResponse>('/get')
    expect(parentStillWorks.data.headers.cookie).toBe('session=parent-session')
  })

  it('allows explicit CookieJar sharing via child.cookieJar = parent.cookieJar', async () => {
    const parent = new Fexios({
      baseURL: MOCK_FETCH_BASE_URL,
      fetch: mockFetch,
    }).plugin(pluginCookieJar)

    const child = parent.extends({ headers: { 'x-sub': '1' } })
    child.cookieJar = parent.cookieJar

    await child.get('/set-cookie?cookieName=shared&cookieValue=ok')

    const parentGet = await parent.get<EchoResponse>('/get')
    expect(parentGet.data.headers.cookie).toBe('shared=ok')
  })

  it('preserves relative hook order across user hooks, plugins, prepend, and multi-level extends', async () => {
    const order: string[] = []

    const pluginAppend: FexiosPlugin = {
      name: 'plugin-append',
      install(fx) {
        fx.on('beforeRequest', (ctx) => {
          order.push(`append:${ctx.app === fx ? 'own' : 'leaked'}`)
          return ctx
        })
      },
    }

    const pluginPrepend: FexiosPlugin = {
      name: 'plugin-prepend',
      install(fx) {
        fx.on(
          'beforeRequest',
          (ctx) => {
            order.push(`prepend:${ctx.app === fx ? 'own' : 'leaked'}`)
            return ctx
          },
          true
        )
      },
    }

    const parent = new Fexios({
      baseURL: MOCK_FETCH_BASE_URL,
      fetch: mockFetch,
    })
      .on('beforeRequest', (ctx) => {
        order.push('user-before')
        return ctx
      })
      .plugin(pluginAppend)
      .on('beforeRequest', (ctx) => {
        order.push('user-after')
        return ctx
      })
      .plugin(pluginPrepend)

    const child = parent.extends()
    const grandchild = child.extends()

    order.length = 0
    await parent.get('/get')
    expect(order).toEqual([
      'prepend:own',
      'user-before',
      'append:own',
      'user-after',
    ])

    order.length = 0
    await child.get('/get')
    expect(order).toEqual([
      'prepend:own',
      'user-before',
      'append:own',
      'user-after',
    ])

    order.length = 0
    await grandchild.get('/get')
    expect(order).toEqual([
      'prepend:own',
      'user-before',
      'append:own',
      'user-after',
    ])
  })

  it('handles nested and recursive plugin installation cleanly across extends()', async () => {
    const calls: string[] = []

    const pluginInner: FexiosPlugin = {
      name: 'plugin-inner',
      install(fx) {
        fx.on('beforeRequest', (ctx) => {
          calls.push(`inner:${ctx.app === fx ? 'own' : 'leaked'}`)
          return ctx
        })
      },
    }

    const pluginOuter: FexiosPlugin = {
      name: 'plugin-outer',
      install(fx) {
        fx.on('beforeRequest', (ctx) => {
          calls.push(`outer-1:${ctx.app === fx ? 'own' : 'leaked'}`)
          return ctx
        })
        fx.plugin(pluginInner)
        // Recursive self-install should be a safe no-op
        fx.plugin(pluginOuter)
        fx.on('beforeRequest', (ctx) => {
          calls.push(`outer-2:${ctx.app === fx ? 'own' : 'leaked'}`)
          return ctx
        })
      },
    }

    const parent = new Fexios({
      baseURL: MOCK_FETCH_BASE_URL,
      fetch: mockFetch,
    }).plugin(pluginOuter)

    const child = parent.extends()

    calls.length = 0
    await child.get('/get')
    expect(calls).toEqual(['outer-1:own', 'inner:own', 'outer-2:own'])
  })

  it('propagates synchronous install errors and cleans up partial hooks', async () => {
    const partialHook = vi.fn((ctx) => ctx)
    let shouldFail = false

    const flakyPlugin: FexiosPlugin = {
      name: 'flaky-plugin',
      install(fx) {
        fx.on('beforeRequest', partialHook)
        if (shouldFail) {
          throw new Error('install boom')
        }
      },
    }

    // 1) Failure during direct plugin() cleans up partial hook
    shouldFail = true
    const fx = new Fexios({ baseURL: MOCK_FETCH_BASE_URL, fetch: mockFetch })
    expect(() => fx.plugin(flakyPlugin)).toThrow('install boom')
    await fx.get('/get')
    expect(partialHook).not.toHaveBeenCalled()

    // 2) Failure during extends() throws synchronously
    shouldFail = false
    const parent = new Fexios({
      baseURL: MOCK_FETCH_BASE_URL,
      fetch: mockFetch,
    }).plugin(flakyPlugin)

    shouldFail = true
    expect(() => parent.extends()).toThrow('install boom')
  })

  it('honors a replacement Fexios instance returned by plugin.install()', async () => {
    const wrappingPlugin: FexiosPlugin = {
      name: 'wrapping-plugin',
      install(fx) {
        return fx.extends({ headers: { 'x-wrapped': 'true' } })
      },
    }

    const parent = new Fexios({
      baseURL: MOCK_FETCH_BASE_URL,
      fetch: mockFetch,
    }).plugin(wrappingPlugin)

    const child = parent.extends({ headers: { 'x-child': '1' } })
    const res = await child.get<EchoResponse>('/get')
    expect(res.data.headers['x-wrapped']).toBe('true')
    expect(res.data.headers['x-child']).toBe('1')
  })

  it('guards uninstall() against uninstalled plugins and removes hooks for plugins without uninstall()', async () => {
    const uninstallSpy = vi.fn()
    const notInstalledPlugin: FexiosPlugin = {
      name: 'not-installed',
      install() {},
      uninstall: uninstallSpy,
    }

    const hookSpy = vi.fn((ctx) => ctx)
    const hookOnlyPlugin: FexiosPlugin = {
      name: 'hook-only',
      install(fx) {
        fx.on('beforeRequest', hookSpy)
      },
    }

    const fx = new Fexios({
      baseURL: MOCK_FETCH_BASE_URL,
      fetch: mockFetch,
    }).plugin(hookOnlyPlugin)

    // Uninstalling a plugin that was never installed must NOT run its uninstall callback
    fx.uninstall(notInstalledPlugin)
    expect(uninstallSpy).not.toHaveBeenCalled()

    await fx.get('/get')
    expect(hookSpy).toHaveBeenCalledTimes(1)

    // Uninstalling a plugin without uninstall() still removes its registered hooks
    fx.uninstall(hookOnlyPlugin)
    await fx.get('/get')
    expect(hookSpy).toHaveBeenCalledTimes(1)

    // Reinstalling works cleanly without duplicating hooks
    fx.plugin(hookOnlyPlugin)
    await fx.get('/get')
    expect(hookSpy).toHaveBeenCalledTimes(2)
  })
})
