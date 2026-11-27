import type {
  FexiosConfigs,
  FexiosContext,
  FexiosFinalContext,
  FexiosHook,
  FexiosHookStore,
  FexiosInterceptor,
  FexiosInterceptors,
  FexiosLifecycleEventMap,
  FexiosLifecycleEvents,
  FexiosMethods,
  FexiosPlugin,
  FexiosRequestOptions,
  FexiosRequestShortcut,
  FetchLike,
} from './types.js'
import {
  createFexiosResponse,
  FexiosError,
  FexiosErrorCodes,
  FexiosHeaderBuilder,
  FexiosQueryBuilder,
} from './models/index.js'
import { CallableInstance, deepMerge } from './utils/index.js'
import {
  createRequestCancellation,
  type RequestCancellation,
} from './internals/cancellation.js'
import { createRequestContext, finalizeContext } from './internals/context.js'
import {
  executeHooks,
  isFinalized,
  type ExecuteHooksOptions,
} from './internals/hooks.js'
import {
  getHookPlugin,
  mergeExtendedHooks,
  setHookPlugin,
} from './internals/plugins.js'
import {
  assertHttpRequest,
  buildFinalURL,
  buildRawRequest,
  prepareRequest,
  resolveRequestOption,
  transformBody,
} from './internals/request-helpers.js'

/**
 * Fexios
 * @desc Fetch based HTTP client with similar API to axios for browser and Node.js
 */
export class Fexios extends CallableInstance<
  [
    string | URL | (Partial<FexiosRequestOptions> & { url: string | URL }),
    Partial<FexiosRequestOptions>?,
  ],
  Promise<FexiosFinalContext<any>>
> {
  static readonly version = import.meta.env.__VERSION__

  public baseConfigs: FexiosConfigs
  protected hooks: FexiosHookStore[] = []
  private _plugins = new Map<string, FexiosPlugin>()
  private _installingPlugins: string[] = []

  // Axios compatibility alias
  get defaults() {
    return this.baseConfigs
  }
  set defaults(configs: FexiosConfigs) {
    this.baseConfigs = configs
  }

  static readonly DEFAULT_CONFIGS: FexiosConfigs = {
    baseURL: '',
    timeout: 0,
    credentials: undefined,
    headers: {},
    query: {},
    responseType: undefined,
    shouldThrow(response) {
      return !response.ok
    },
    fetch: globalThis.fetch,
  }

  static readonly ALL_METHODS: FexiosMethods[] = [
    'get',
    'post',
    'put',
    'patch',
    'delete',
    'head',
    'options',
    'trace',
  ]

  static readonly METHODS_WITHOUT_BODY: FexiosMethods[] = [
    'get',
    'head',
    'options',
    'trace',
  ]

  constructor(baseConfigs: Partial<FexiosConfigs> = {}) {
    super('request')
    this.baseConfigs = deepMerge(Fexios.DEFAULT_CONFIGS, baseConfigs)
    for (const method of Fexios.ALL_METHODS) {
      this.createMethodShortcut(
        method.toLowerCase() as Lowercase<FexiosMethods>
      )
    }
  }

  // --- Request Lifecycle ---

  async request<T = any>(
    url: string | URL,
    options?: Partial<FexiosRequestOptions>
  ): Promise<FexiosFinalContext<T>>
  async request<T = any>(
    options: Partial<FexiosRequestOptions> & { url: string | URL }
  ): Promise<FexiosFinalContext<T>>
  async request<T = any>(
    urlOrOptions:
      | string
      | URL
      | (Partial<FexiosRequestOptions> & { url: string | URL }),
    options?: Partial<FexiosRequestOptions>
  ): Promise<FexiosFinalContext<T>> {
    let ctx = createRequestContext(this, urlOrOptions, options)

    ctx = await this.emit('beforeInit', ctx)
    if (isFinalized<T>(ctx)) return ctx

    prepareRequest(ctx, this.baseConfigs, Fexios.METHODS_WITHOUT_BODY)

    ctx = await this.emit('beforeRequest', ctx)
    if (isFinalized<T>(ctx)) return ctx

    const { body, headerAutoPatch } = transformBody(
      ctx.request,
      this.mergeHeaders
    )
    ctx.request.body = body

    ctx = await this.emit('afterBodyTransformed', ctx)
    if (isFinalized<T>(ctx)) return ctx

    const cancellation = createRequestCancellation()
    const finalURL = buildFinalURL(ctx, this.baseConfigs)
    const initialRequest = buildRawRequest(
      ctx,
      finalURL,
      this.baseConfigs,
      headerAutoPatch,
      cancellation.signal
    )
    ctx.request.rawRequest = initialRequest

    ctx = await this.emit('beforeActualFetch', ctx)
    if (isFinalized<T>(ctx)) return ctx

    assertHttpRequest(ctx)

    ctx = await this.executeFetch(ctx, initialRequest, cancellation)
    if (isFinalized<T>(ctx)) return ctx

    finalizeContext(ctx, finalURL)
    return this.emit('afterResponse', ctx as FexiosFinalContext<T>)
  }

  private async executeFetch(
    ctx: FexiosContext,
    initialRequest: Request,
    cancellation: RequestCancellation
  ): Promise<FexiosContext> {
    const base = this.baseConfigs
    const timeout =
      resolveRequestOption(ctx.request, base, 'timeout') ?? 60 * 1000
    const shouldThrow = resolveRequestOption(ctx.request, base, 'shouldThrow')

    await cancellation.run(
      { ctx, initialRequest, timeout },
      async (request, guard) => {
        const fetchFn: FetchLike =
          resolveRequestOption(ctx.request, base, 'fetch') || globalThis.fetch

        const rawResponse = await guard(
          fetchFn(request).catch((error: Error) => {
            throw new FexiosError(
              FexiosErrorCodes.NETWORK_ERROR,
              error.message,
              ctx
            )
          })
        )

        ctx.rawResponse = rawResponse
        ctx = await guard(
          this.emit('afterRawResponse', ctx, { deferAfterResponse: true })
        )
        if (isFinalized(ctx) || ctx.response) return

        const response = await guard(
          createFexiosResponse(
            rawResponse,
            // Read after afterRawResponse: hooks may still change it
            resolveRequestOption(ctx.request, base, 'responseType'),
            shouldThrow
          )
        )
        ctx.response = response
        ctx.rawResponse = response.rawResponse
      }
    )

    return ctx
  }

  // --- Hooks & Interceptors ---

  async emit<E extends FexiosLifecycleEvents, C = FexiosLifecycleEventMap[E]>(
    event: E,
    ctx: C,
    opts: ExecuteHooksOptions = { shouldHandleShortCircuitResponse: true }
  ): Promise<C> {
    return executeHooks({
      hooks: this.hooks,
      thisArg: this,
      event,
      ctx,
      baseConfigs: this.baseConfigs,
      emit: this.emit.bind(this),
      options: opts,
    })
  }

  on<E extends FexiosLifecycleEvents, C = FexiosLifecycleEventMap[E]>(
    event: E,
    action: FexiosHook<C>,
    prepend = false
  ) {
    if (typeof action !== 'function') {
      throw new FexiosError(
        FexiosErrorCodes.INVALID_HOOK_CALLBACK,
        `Hook should be a function, but got "${typeof action}"`
      )
    }
    const entry: FexiosHookStore = {
      event,
      action: action as FexiosHook,
    }
    const currentPlugin =
      this._installingPlugins[this._installingPlugins.length - 1]
    if (currentPlugin) {
      setHookPlugin(entry, currentPlugin)
    }
    this.hooks[prepend ? 'unshift' : 'push'](entry)
    return this
  }

  off<E extends FexiosLifecycleEvents>(
    event: E,
    action: FexiosHook<FexiosLifecycleEventMap[E]>
  ): this
  off(event: '*' | null, action: FexiosHook<any>): this
  off(event: FexiosLifecycleEvents | '*' | null, action: FexiosHook<any>) {
    this.hooks =
      event === '*' || !event
        ? this.hooks.filter((hook) => hook.action !== action)
        : this.hooks.filter(
            (hook) => hook.event !== event || hook.action !== action
          )
    return this
  }

  private createInterceptor<T extends FexiosLifecycleEvents>(
    event: T
  ): FexiosInterceptor<T> {
    return {
      handlers: () =>
        this.hooks
          .filter((hook) => hook.event === event)
          .map((hook) => hook.action),
      use: (hook, prepend = false) => this.on(event, hook, prepend),
      clear: () => {
        this.hooks = this.hooks.filter((hook) => hook.event !== event)
      },
    }
  }

  readonly interceptors: FexiosInterceptors = {
    request: this.createInterceptor('beforeRequest'),
    response: this.createInterceptor('afterResponse'),
  }

  // --- Instance Creation & Plugins ---

  extends(configs: Partial<FexiosConfigs> = {}) {
    let fexios = new Fexios(deepMerge(this.baseConfigs, configs))
    for (const plugin of this._plugins.values()) {
      fexios = fexios.plugin(plugin)
    }
    fexios.hooks = mergeExtendedHooks(
      this.hooks,
      fexios.hooks,
      fexios._plugins
    )
    return fexios
  }

  readonly create = Fexios.create
  static create(configs?: Partial<FexiosConfigs>) {
    return new Fexios(configs)
  }

  plugin(plugin: FexiosPlugin): Fexios {
    if (
      typeof plugin?.name !== 'string' ||
      typeof plugin?.install !== 'function'
    ) {
      return this
    }
    if (
      this._plugins.has(plugin.name) ||
      this._installingPlugins.includes(plugin.name)
    ) {
      return this
    }

    this._installingPlugins.push(plugin.name)
    let fx: Fexios | void
    try {
      fx = plugin.install(this)
    } catch (error) {
      this.hooks = this.hooks.filter(
        (hook) => getHookPlugin(hook) !== plugin.name
      )
      throw error
    } finally {
      this._installingPlugins.pop()
    }

    const target = fx instanceof Fexios ? fx : this
    target._plugins.set(plugin.name, plugin)
    return target
  }

  uninstall(plugin: FexiosPlugin | string) {
    const name = typeof plugin === 'string' ? plugin : plugin?.name
    if (!name) return this
    const installed = this._plugins.get(name)
    if (!installed) return this

    installed.uninstall?.(this)
    this._plugins.delete(name)
    this.hooks = this.hooks.filter((hook) => getHookPlugin(hook) !== name)
    return this
  }

  // --- Method Shortcuts & Utilities ---

  mergeQueries = FexiosQueryBuilder.mergeQueries
  mergeHeaders = FexiosHeaderBuilder.mergeHeaders
  /** @deprecated Use `mergeQueries` instead */
  readonly mergeQuery = this.mergeQueries

  private createMethodShortcut<T extends Lowercase<FexiosMethods>>(method: T) {
    const hasNoBody = Fexios.METHODS_WITHOUT_BODY.includes(
      method as FexiosMethods
    )
    Reflect.defineProperty(this, method, {
      get: () => {
        return (
          url: string | URL,
          bodyOrQuery?: Record<string, any> | string | URLSearchParams,
          options?: Partial<FexiosRequestOptions>
        ) => {
          const reqOptions = hasNoBody
            ? (bodyOrQuery as Partial<FexiosRequestOptions> | undefined)
            : { ...options, body: bodyOrQuery }
          return this.request(url, {
            ...reqOptions,
            method: method as FexiosMethods,
          })
        }
      },
    })
    return this
  }
}

// Callable instance overload signatures
export interface Fexios {
  <T = any>(
    url: string | URL,
    options?: Partial<FexiosRequestOptions>
  ): Promise<FexiosFinalContext<T>>
  <T = any>(
    options: Partial<FexiosRequestOptions> & { url: string | URL }
  ): Promise<FexiosFinalContext<T>>
}

// HTTP method shortcut declarations
export interface Fexios {
  get: FexiosRequestShortcut<'get'>
  post: FexiosRequestShortcut<'post'>
  put: FexiosRequestShortcut<'put'>
  patch: FexiosRequestShortcut<'patch'>
  delete: FexiosRequestShortcut<'delete'>
  head: FexiosRequestShortcut<'head'>
  options: FexiosRequestShortcut<'options'>
  trace: FexiosRequestShortcut<'trace'>
}
