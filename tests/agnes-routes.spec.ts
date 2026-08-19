/**
 * Route contract tests for the Agnes AI routes (/dsh-market/agnes/*) —
 * src/routes.ts. Same harness as routes.spec.ts: a stub host capturing
 * webServer.register, temp profile under $DSH_HOME, fake request/response
 * objects, no sockets. The outbound Agnes call is stubbed at global fetch.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { mountMarketRoutes, type MarketHost } from '../src/routes.ts'
import { clearAgnesSessionKey, AGNES_API_KEY_ENV } from '../src/agnes.ts'

type RouteHandler = (request: IncomingMessage, response: ServerResponse) => void | Promise<void>

const ORIGIN = 'http://127.0.0.1:3080'
const HOST = '127.0.0.1:3080'

function mount(): Map<string, RouteHandler> {
  const routes = new Map<string, RouteHandler>()
  const host: MarketHost = {
    webServer: {
      register(route) {
        routes.set(route.path, route.handler)
        return () => { routes.delete(route.path) }
      },
    },
    loader: { entries: () => [] },
    plugin: () => ({ await: async () => undefined, dispose: async () => undefined }),
  }
  mountMarketRoutes(host, { profile: 'web' })
  return routes
}

interface Captured {
  status: number
  json(): unknown
}

function makeResponse(): { response: ServerResponse; captured: () => Captured } {
  let status = 0
  let body = ''
  const response = {
    writeHead(s: number): unknown { status = s; return response },
    end(chunk?: unknown): void { if (typeof chunk === 'string') body = chunk },
  }
  return {
    response: response as unknown as ServerResponse,
    captured: () => ({
      status,
      json: () => (body === '' ? undefined : JSON.parse(body) as unknown),
    }),
  }
}

function makeRequest(opts: { method: string; url: string; origin?: string; host?: string; body?: unknown }): IncomingMessage {
  const headers: Record<string, string> = {}
  if (opts.origin !== undefined) headers.origin = opts.origin
  if (opts.host !== undefined) headers.host = opts.host
  const chunks = opts.body === undefined ? [] : [Buffer.from(JSON.stringify(opts.body))]
  const request = {
    method: opts.method,
    url: opts.url,
    headers,
    [Symbol.asyncIterator]() {
      let i = 0
      return {
        next: async (): Promise<IteratorResult<Buffer>> =>
          i < chunks.length ? { done: false, value: chunks[i++]! } : { done: true, value: undefined },
      }
    },
  } as unknown as IncomingMessage
  return request
}

async function hit(routes: Map<string, RouteHandler>, path: string, opts: Parameters<typeof makeRequest>[0]): Promise<Captured> {
  const handler = routes.get(path)
  if (handler === undefined) throw new Error(`route not mounted: ${path}`)
  const { response, captured } = makeResponse()
  await handler(makeRequest(opts), response)
  return captured()
}

const json = (res: Captured): Record<string, unknown> => res.json() as Record<string, unknown>

function post(path: string, body: unknown): Parameters<typeof makeRequest>[0] {
  return { method: 'POST', url: path, origin: ORIGIN, host: HOST, body }
}

let tmp: string
let routes: Map<string, RouteHandler>

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'dshm-agnes-'))
  process.env.DSH_HOME = tmp
  mkdirSync(join(tmp, 'profiles', 'web'), { recursive: true })
  routes = mount()
  clearAgnesSessionKey()
  delete process.env[AGNES_API_KEY_ENV]
})

afterEach(() => {
  delete process.env.DSH_HOME
  rmSync(tmp, { recursive: true, force: true })
  vi.unstubAllGlobals()
})

describe('/dsh-market/agnes/status', () => {
  it('answers GET with the configured state', async () => {
    const res = await hit(routes, '/dsh-market/agnes/status', { method: 'GET', url: '/dsh-market/agnes/status' })
    expect(res.status).toBe(200)
    expect(json(res)).toEqual({ configured: false, source: 'none' })
  })

  it('rejects POST with 405 + Allow', async () => {
    const res = await hit(routes, '/dsh-market/agnes/status', post('/dsh-market/agnes/status', {}))
    expect(res.status).toBe(405)
  })

  it('reports an env-configured key without ever revealing it', async () => {
    process.env[AGNES_API_KEY_ENV] = 'env-secret'
    const res = await hit(routes, '/dsh-market/agnes/status', { method: 'GET', url: '/dsh-market/agnes/status' })
    expect(json(res)).toEqual({ configured: true, source: 'env' })
    expect(JSON.stringify(res.json())).not.toContain('env-secret')
  })
})

describe('/dsh-market/agnes/key', () => {
  it('requires a same-origin POST', async () => {
    const res = await hit(routes, '/dsh-market/agnes/key', { method: 'POST', url: '/dsh-market/agnes/key', origin: 'http://evil.example', host: HOST, body: { apiKey: 'x' } })
    expect(res.status).toBe(403)
  })

  it('keeps a submitted key in session memory', async () => {
    const saved = await hit(routes, '/dsh-market/agnes/key', post('/dsh-market/agnes/key', { apiKey: 'session-secret' }))
    expect(saved.status).toBe(200)
    expect(json(saved)).toEqual({ ok: true, source: 'session' })
    const status = await hit(routes, '/dsh-market/agnes/status', { method: 'GET', url: '/dsh-market/agnes/status' })
    expect(json(status)).toEqual({ configured: true, source: 'session' })
  })

  it('clears the session key with an empty value, revealing the env key', async () => {
    process.env[AGNES_API_KEY_ENV] = 'env-secret'
    await hit(routes, '/dsh-market/agnes/key', post('/dsh-market/agnes/key', { apiKey: 'session-secret' }))
    const cleared = await hit(routes, '/dsh-market/agnes/key', post('/dsh-market/agnes/key', { apiKey: '   ' }))
    expect(json(cleared)).toEqual({ ok: true, source: 'env' })
  })
})

describe('/dsh-market/agnes/generate', () => {
  it('requires a same-origin POST', async () => {
    const res = await hit(routes, '/dsh-market/agnes/generate', { method: 'POST', url: '/dsh-market/agnes/generate', body: { prompt: 'x' } })
    expect(res.status).toBe(403)
  })

  it('refuses generation without any key, with a message naming the doors', async () => {
    const res = await hit(routes, '/dsh-market/agnes/generate', post('/dsh-market/agnes/generate', { prompt: 'a cat' }))
    expect(res.status).toBe(402)
    expect(String(json(res).error)).toMatch(/DSH_AGNES_API_KEY/)
  })

  it('proxies the documented payload and returns the generated image', async () => {
    let seenUrl = ''
    let seenInit: { headers?: Record<string, string>; body?: string } | null = null
    vi.stubGlobal('fetch', vi.fn(async (url: unknown, init?: { headers?: Record<string, string>; body?: string }) => {
      seenUrl = String(url)
      seenInit = init ?? null
      return new Response(JSON.stringify({
        created: 1,
        data: [{ url: 'https://storage.googleapis.com/agnes-aigc/out.png', b64_json: null, revised_prompt: null }],
      }), { status: 200 })
    }))
    await hit(routes, '/dsh-market/agnes/key', post('/dsh-market/agnes/key', { apiKey: 'session-secret' }))
    const res = await hit(routes, '/dsh-market/agnes/generate', post('/dsh-market/agnes/generate', {
      prompt: 'a cyberpunk city',
      size: '2K',
      ratio: '16:9',
    }))
    expect(res.status).toBe(200)
    expect(json(res)).toEqual({
      ok: true,
      source: 'session',
      url: 'https://storage.googleapis.com/agnes-aigc/out.png',
      b64_json: null,
      revised_prompt: null,
    })
    expect(seenUrl).toBe('https://api.agnes-ai.cn/v1/images/generations')
    expect(seenInit?.headers?.authorization).toBe('Bearer session-secret')
    expect(JSON.parse(seenInit?.body ?? '{}')).toEqual({
      model: 'agnes-image-2.1-flash',
      prompt: 'a cyberpunk city',
      size: '2K',
      ratio: '16:9',
      extra_body: { response_format: 'url' },
    })
  })

  it('passes input images through to extra_body.image', async () => {
    let seenBody: Record<string, unknown> = {}
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: { body?: string }) => {
      seenBody = JSON.parse(init?.body ?? '{}') as Record<string, unknown>
      return new Response(JSON.stringify({ data: [{ url: 'https://x/y.png', b64_json: null, revised_prompt: null }] }), { status: 200 })
    }))
    await hit(routes, '/dsh-market/agnes/key', post('/dsh-market/agnes/key', { apiKey: 'k' }))
    const res = await hit(routes, '/dsh-market/agnes/generate', post('/dsh-market/agnes/generate', {
      prompt: 'combine',
      images: ['https://example.com/a.png', 'data:image/png;base64,AAAA'],
    }))
    expect(res.status).toBe(200)
    expect((seenBody.extra_body as Record<string, unknown>).image).toEqual([
      'https://example.com/a.png',
      'data:image/png;base64,AAAA',
    ])
  })

  it('validates the body before calling out', async () => {
    await hit(routes, '/dsh-market/agnes/key', post('/dsh-market/agnes/key', { apiKey: 'k' }))
    const res = await hit(routes, '/dsh-market/agnes/generate', post('/dsh-market/agnes/generate', { size: '2K' }))
    expect(res.status).toBe(400)
    expect(String(json(res).error)).toMatch(/prompt is required/)
  })

  it('surfaces the Agnes API error message', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: { message: 'bad words' } }), { status: 400 })))
    await hit(routes, '/dsh-market/agnes/key', post('/dsh-market/agnes/key', { apiKey: 'k' }))
    const res = await hit(routes, '/dsh-market/agnes/generate', post('/dsh-market/agnes/generate', { prompt: 'x' }))
    expect(res.status).toBe(400)
    expect(json(res)).toEqual({ ok: false, error: 'Agnes API 400: bad words' })
  })
})

describe('/dsh-market/agnes/video', () => {
  it('requires a same-origin POST', async () => {
    const res = await hit(routes, '/dsh-market/agnes/video', { method: 'POST', url: '/dsh-market/agnes/video', body: { prompt: 'x' } })
    expect(res.status).toBe(403)
  })

  it('rejects GET with 405 + Allow', async () => {
    const res = await hit(routes, '/dsh-market/agnes/video', { method: 'GET', url: '/dsh-market/agnes/video' })
    expect(res.status).toBe(405)
  })

  it('refuses without a key', async () => {
    const res = await hit(routes, '/dsh-market/agnes/video', post('/dsh-market/agnes/video', { prompt: 'x' }))
    expect(res.status).toBe(402)
    expect(String(json(res).error)).toMatch(/DSH_AGNES_API_KEY/)
  })

  it('creates a video task and returns it with the session source', async () => {
    let seenUrl = ''
    let seenInit: { headers?: Record<string, string>; body?: string } | null = null
    vi.stubGlobal('fetch', vi.fn(async (url: unknown, init?: { headers?: Record<string, string>; body?: string }) => {
      seenUrl = String(url)
      seenInit = init ?? null
      return new Response(JSON.stringify({
        id: 'task_1',
        task_id: 'task_1',
        video_id: 'video_1',
        object: 'video',
        model: 'agnes-video-v2.0',
        status: 'queued',
        progress: 0,
        seconds: '5.0',
        size: '1280x768',
      }), { status: 200 })
    }))
    await hit(routes, '/dsh-market/agnes/key', post('/dsh-market/agnes/key', { apiKey: 'session-secret' }))
    const res = await hit(routes, '/dsh-market/agnes/video', post('/dsh-market/agnes/video', {
      prompt: 'a cat walking on the beach',
      numFrames: 121,
      frameRate: 24,
      width: 1280,
      height: 768,
    }))
    expect(res.status).toBe(200)
    expect(json(res)).toEqual({
      ok: true,
      source: 'session',
      task: {
        id: 'task_1',
        taskId: 'task_1',
        videoId: 'video_1',
        status: 'queued',
        progress: 0,
        seconds: '5.0',
        size: '1280x768',
        error: null,
      },
    })
    expect(seenUrl).toBe('https://api.agnes-ai.cn/v1/videos')
    expect(seenInit?.headers?.authorization).toBe('Bearer session-secret')
    expect(JSON.parse(seenInit?.body ?? '{}')).toEqual({
      model: 'agnes-video-v2.0',
      prompt: 'a cat walking on the beach',
      num_frames: 121,
      frame_rate: 24,
      width: 1280,
      height: 768,
    })
  })

  it('passes keyframes through to extra_body with the keyframes mode', async () => {
    let seenBody: Record<string, unknown> = {}
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init?: { body?: string }) => {
      seenBody = JSON.parse(init?.body ?? '{}') as Record<string, unknown>
      return new Response(JSON.stringify({ task_id: 't', status: 'queued' }), { status: 200 })
    }))
    await hit(routes, '/dsh-market/agnes/key', post('/dsh-market/agnes/key', { apiKey: 'k' }))
    const res = await hit(routes, '/dsh-market/agnes/video', post('/dsh-market/agnes/video', {
      prompt: 'transition',
      keyframes: ['https://example.com/a.png', 'https://example.com/b.png'],
    }))
    expect(res.status).toBe(200)
    expect(seenBody.extra_body).toEqual({ image: ['https://example.com/a.png', 'https://example.com/b.png'], mode: 'keyframes' })
  })

  it('validates the body before calling out', async () => {
    await hit(routes, '/dsh-market/agnes/key', post('/dsh-market/agnes/key', { apiKey: 'k' }))
    const res = await hit(routes, '/dsh-market/agnes/video', post('/dsh-market/agnes/video', { prompt: 'x', numFrames: 100 }))
    expect(res.status).toBe(400)
    expect(String(json(res).error)).toMatch(/8n \+ 1/)
  })
})

describe('/dsh-market/agnes/video/result', () => {
  it('rejects POST with 405 + Allow', async () => {
    const res = await hit(routes, '/dsh-market/agnes/video/result', post('/dsh-market/agnes/video/result', {}))
    expect(res.status).toBe(405)
  })

  it('requires a videoId query parameter', async () => {
    await hit(routes, '/dsh-market/agnes/key', post('/dsh-market/agnes/key', { apiKey: 'k' }))
    const res = await hit(routes, '/dsh-market/agnes/video/result', { method: 'GET', url: '/dsh-market/agnes/video/result' })
    expect(res.status).toBe(400)
    expect(String(json(res).error)).toMatch(/videoId/)
  })

  it('refuses without a key', async () => {
    const res = await hit(routes, '/dsh-market/agnes/video/result', { method: 'GET', url: '/dsh-market/agnes/video/result?videoId=video_1' })
    expect(res.status).toBe(402)
  })

  it('polls the video task and returns the finished URL on completion', async () => {
    let seenUrl = ''
    vi.stubGlobal('fetch', vi.fn(async (url: unknown) => {
      seenUrl = String(url)
      return new Response(JSON.stringify({
        id: 'task_1',
        video_id: 'video_1',
        status: 'completed',
        progress: 100,
        seconds: '5.0',
        size: '832x448',
        metadata: { url: 'https://platform-outputs.agnes-ai.space/videos/agnes-video-v2.0/task_1.mp4' },
      }), { status: 200 })
    }))
    await hit(routes, '/dsh-market/agnes/key', post('/dsh-market/agnes/key', { apiKey: 'k' }))
    const res = await hit(routes, '/dsh-market/agnes/video/result', { method: 'GET', url: '/dsh-market/agnes/video/result?videoId=video_1' })
    expect(res.status).toBe(200)
    expect(json(res)).toEqual({
      ok: true,
      source: 'session',
      task: {
        id: 'task_1',
        taskId: 'task_1',
        videoId: 'video_1',
        status: 'completed',
        progress: 100,
        seconds: '5.0',
        size: '832x448',
        error: null,
      },
      url: 'https://platform-outputs.agnes-ai.space/videos/agnes-video-v2.0/task_1.mp4',
    })
    expect(seenUrl).toBe('https://api.agnes-ai.cn/agnesapi?video_id=video_1')
  })

  it('returns in-progress snapshots without a URL', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      id: 'task_1',
      status: 'in_progress',
      progress: 55,
      metadata: {},
    }), { status: 200 })))
    await hit(routes, '/dsh-market/agnes/key', post('/dsh-market/agnes/key', { apiKey: 'k' }))
    const res = await hit(routes, '/dsh-market/agnes/video/result', { method: 'GET', url: '/dsh-market/agnes/video/result?videoId=video_1' })
    expect(res.status).toBe(200)
    expect(json(res)).toEqual({
      ok: true,
      source: 'session',
      task: {
        id: 'task_1',
        taskId: 'task_1',
        videoId: 'task_1',
        status: 'in_progress',
        progress: 55,
        seconds: null,
        size: null,
        error: null,
      },
      url: null,
    })
  })
})