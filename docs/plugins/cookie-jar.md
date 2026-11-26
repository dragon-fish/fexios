# Cookie Jar Plugin

> [!IMPORTANT]
>
> This plugin is only available in **Node.js** environment.

The Cookie Jar plugin adds **automatic cookie persistence** for Fexios requests:

- It appends a `Cookie` header for outgoing requests (based on request URL).
- It parses `Set-Cookie` from responses and stores cookies in-memory.
- It exposes an instance at `fx.cookieJar` for manual access.

## Import

```ts
import { Fexios } from 'fexios'
import { pluginCookieJar } from 'fexios/plugins'
```

## Usage

```ts
const fx = new Fexios({ baseURL: 'https://example.com' }).plugin(
  pluginCookieJar
)

// The plugin exposes the jar:
fx.cookieJar?.setCookie({
  name: 'foo',
  value: 'bar',
  domain: 'example.com',
  path: '/',
})

// Requests will automatically include matching cookies
await fx.get('/profile')
```

## API

The plugin exposes a `CookieJar` instance at `fx.cookieJar`.

Common methods:

- `cookieJar.setCookie(cookie, domain?, path?)`
- `cookieJar.getCookie(name, domain?, path?)`
- `cookieJar.getCookies(domain?, path?)`
- `cookieJar.getCookieHeader(domain?, path?)`
- `cookieJar.toJSON()` / `CookieJar.fromJSON(data, defaultDomain?, defaultPath?)`
- `cookieJar.importCookies(cookies, defaultDomain?, defaultPath?)`
- `cookieJar.parseCookieHeader(cookieHeader, domain?, path?)`
- `cookieJar.clear()`
- `cookieJar.cleanExpiredCookies()`

## Persistence (Serialize / Restore)

```ts
// Export non-expired cookies as JSON
const serialized = JSON.stringify(fx.cookieJar)

// Restore into a new CookieJar (or an existing jar via importCookies)
fx.cookieJar = CookieJar.fromJSON(serialized)

// Or import a raw Cookie request header string
fx.cookieJar.parseCookieHeader('session=abc; user=demo', 'example.com')
```

## Notes

- **In-memory only**: cookies are stored in memory; persistence is up to your app.
- **Instance isolation on `extends()`**: calling `parent.extends(...)` reinstalls plugins on the child instance, so `child.cookieJar` starts as a fresh, isolated `CookieJar` by default. If you want `child` and `parent` to share the same cookies, assign `child.cookieJar = parent.cookieJar` explicitly.
- **Multiple Set-Cookie headers**:
  - If the runtime supports `headers.getSetCookie()` (e.g. undici), the plugin will read all values.
  - Otherwise it falls back to `headers.get('set-cookie')`, which may not preserve multiple cookies in some environments.
