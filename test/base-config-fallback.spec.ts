import { describe, expect, it } from 'vitest'
import { Fexios } from '../src/index'

const capture = () => {
  const seen: Request[] = []
  const fetch = async (req: Request) => {
    seen.push(req)
    return new Response('{"ok":true}', {
      headers: { 'Content-Type': 'text/plain' },
    })
  }
  return { seen, fetch }
}

describe('baseConfigs fallback for scalar request options', () => {
  it('applies instance credentials/cache/mode when the request omits them', async () => {
    const { seen, fetch } = capture()
    const fx = new Fexios({
      baseURL: 'https://example.test',
      credentials: 'include',
      cache: 'no-store',
      mode: 'cors',
      fetch,
    })
    await fx.get('/a')
    expect(seen[0].credentials).to.equal('include')
    expect(seen[0].cache).to.equal('no-store')
    expect(seen[0].mode).to.equal('cors')
  })

  it('lets request-level values override instance values', async () => {
    const { seen, fetch } = capture()
    const fx = new Fexios({
      baseURL: 'https://example.test',
      credentials: 'include',
      fetch,
    })
    await fx.get('/a', { credentials: 'omit' })
    expect(seen[0].credentials).to.equal('omit')
  })

  it('applies instance responseType', async () => {
    const { fetch } = capture()
    const fx = new Fexios({
      baseURL: 'https://example.test',
      responseType: 'text',
      fetch,
    })
    const res = await fx.get('/a')
    expect(res.data).to.equal('{"ok":true}')
  })

  it('applies instance responseType to hook short-circuit responses', async () => {
    const fx = new Fexios({
      baseURL: 'https://example.test',
      responseType: 'text',
    })
    fx.on('beforeInit', () => new Response('{"ok":true}'))
    const res = await fx.get('/a')
    expect(res.data).to.equal('{"ok":true}')
  })
})
