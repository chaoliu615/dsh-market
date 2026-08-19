/**
 * Agnes AI integration unit tests: key resolution (env / session / none),
 * request normalization, the proxy payload the module builds, and error
 * mapping from the Agnes API. No network: global fetch is stubbed.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  AGNES_API_KEY_ENV, AGNES_BASE, AGNES_IMAGE_MODEL, AGNES_IMAGES_PATH,
  AGNES_VIDEO_MODEL, AGNES_VIDEO_PATH, AGNES_VIDEO_QUERY_PATH,
  agnesApiKey, clearAgnesSessionKey, createAgnesVideo, generateAgnesImage,
  getAgnesVideo, normalizeAgnesImageInput, normalizeAgnesVideoInput,
  setAgnesSessionKey, AgnesError, MAX_AGNES_IMAGES,
} from '../src/agnes.ts'

function stubFetch(handler: (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => unknown) {
  const mock = vi.fn(handler)
  vi.stubGlobal('fetch', mock)
  return mock
}

const okBody = (overrides: Record<string, unknown> = {}) =>
  JSON.stringify({ created: 1780000000, data: [{ url: 'https://storage.googleapis.com/agnes-aigc/out.png', b64_json: null, revised_prompt: null }], ...overrides })

afterEach(() => {
  vi.unstubAllGlobals()
  clearAgnesSessionKey()
  delete process.env[AGNES_API_KEY_ENV]
})

describe('agnesApiKey', () => {
  it('prefers a key passed per request', () => {
    process.env[AGNES_API_KEY_ENV] = 'env-key'
    setAgnesSessionKey('session-key')
    expect(agnesApiKey('body-key')).toEqual({ key: 'body-key', source: 'session' })
  })

  it('falls back to the environment variable', () => {
    process.env[AGNES_API_KEY_ENV] = 'env-key'
    expect(agnesApiKey(undefined)).toEqual({ key: 'env-key', source: 'env' })
  })

  it('falls back to the session key held in memory', () => {
    setAgnesSessionKey('session-key')
    expect(agnesApiKey(undefined)).toEqual({ key: 'session-key', source: 'session' })
  })

  it('reports none when nothing is configured', () => {
    expect(agnesApiKey(undefined)).toEqual({ key: null, source: 'none' })
  })

  it('treats a blank body key as unset', () => {
    process.env[AGNES_API_KEY_ENV] = 'env-key'
    expect(agnesApiKey('   ')).toEqual({ key: 'env-key', source: 'env' })
  })
})

describe('session key lifecycle', () => {
  it('keeps the key in memory and clears on demand', () => {
    setAgnesSessionKey('  secret-key  ')
    expect(agnesApiKey(undefined).key).toBe('secret-key')
    clearAgnesSessionKey()
    expect(agnesApiKey(undefined).key).toBeNull()
  })
})

describe('normalizeAgnesImageInput', () => {
  it('requires a prompt', () => {
    expect(() => normalizeAgnesImageInput({})).toThrow(AgnesError)
    expect(() => normalizeAgnesImageInput({ prompt: '   ' })).toThrow(/prompt is required/)
  })

  it('passes through size and ratio', () => {
    const input = normalizeAgnesImageInput({ prompt: 'a cat', size: '2K', ratio: '16:9' })
    expect(input.size).toBe('2K')
    expect(input.ratio).toBe('16:9')
  })

  it('drops non-image entries and caps the count', () => {
    const input = normalizeAgnesImageInput({
      prompt: 'x',
      images: ['data:image/png;base64,AAAA', 'https://example.com/a.png', 42, 'not-an-image'],
    })
    expect(input.images).toEqual(['data:image/png;base64,AAAA', 'https://example.com/a.png'])
  })

  it('refuses more than the documented image count', () => {
    const images = Array.from({ length: MAX_AGNES_IMAGES + 1 }, (_, i) => `https://example.com/${i}.png`)
    expect(() => normalizeAgnesImageInput({ prompt: 'x', images })).toThrow(/at most/)
  })
})

describe('generateAgnesImage', () => {
  it('posts the documented payload for text-to-image', async () => {
    let seenUrl = ''
    let seenBody: { model?: unknown; prompt?: unknown; size?: unknown; ratio?: unknown; extra_body?: unknown } | null = null
    stubFetch((url, init) => {
      seenUrl = url
      seenBody = JSON.parse(init?.body ?? '{}') as typeof seenBody
      return new Response(okBody(), { status: 200 })
    })
    const output = await generateAgnesImage('key', { prompt: 'a floating city', size: '2K', ratio: '16:9' })
    expect(seenUrl).toBe(`${AGNES_BASE}${AGNES_IMAGES_PATH}`)
    expect(seenBody).toEqual({
      model: AGNES_IMAGE_MODEL,
      prompt: 'a floating city',
      size: '2K',
      ratio: '16:9',
      extra_body: { response_format: 'url' },
    })
    expect(output.url).toBe('https://storage.googleapis.com/agnes-aigc/out.png')
  })

  it('rides input images in extra_body.image with base64 requested', async () => {
    let seenBody: { extra_body?: Record<string, unknown> } | null = null
    stubFetch((_url, init) => {
      seenBody = JSON.parse(init?.body ?? '{}') as typeof seenBody
      return new Response(okBody({ data: [{ url: null, b64_json: 'iVBORw0KGgo=', revised_prompt: null }] }), { status: 200 })
    })
    const output = await generateAgnesImage('key', {
      prompt: 'combine these',
      images: ['https://example.com/a.png', 'data:image/png;base64,BBBB'],
      returnBase64: true,
    })
    expect(seenBody?.extra_body).toEqual({
      image: ['https://example.com/a.png', 'data:image/png;base64,BBBB'],
      response_format: 'b64_json',
    })
    expect(output.b64_json).toBe('iVBORw0KGgo=')
  })

  it('sends the Authorization header with the key', async () => {
    let seenHeaders: Record<string, string> = {}
    stubFetch((_url, init) => {
      seenHeaders = init?.headers ?? {}
      return new Response(okBody(), { status: 200 })
    })
    await generateAgnesImage('secret', { prompt: 'x' })
    expect(seenHeaders.authorization).toBe('Bearer secret')
  })

  it('maps a non-OK answer to a structured error carrying the API detail', async () => {
    stubFetch(() => new Response(JSON.stringify({ error: { message: 'invalid prompt' } }), { status: 400 }))
    await expect(generateAgnesImage('key', { prompt: 'x' })).rejects.toThrow(/Agnes API 400: invalid prompt/)
  })

  it('maps a network failure to a clear message', async () => {
    stubFetch(() => { throw new TypeError('fetch failed') })
    await expect(generateAgnesImage('key', { prompt: 'x' })).rejects.toThrow(/cannot reach the Agnes API/)
  })

  it('maps an aborted request to a timeout message', async () => {
    const controller = new AbortController()
    stubFetch((_url, init) => new Promise((_resolve, reject) => {
      const signal = init?.signal
      if (signal?.aborted === true) {
        reject(new DOMException('The operation was aborted.', 'AbortError'))
        return
      }
      signal?.addEventListener('abort', () => {
        reject(new DOMException('The operation was aborted.', 'AbortError'))
      })
    }))
    controller.abort()
    await expect(generateAgnesImage('key', { prompt: 'x' }, controller.signal)).rejects.toThrow(/timed out/)
  })

  it('complains when the API returns no images', async () => {
    stubFetch(() => new Response(JSON.stringify({ created: 1, data: [] }), { status: 200 }))
    await expect(generateAgnesImage('key', { prompt: 'x' })).rejects.toThrow(/no image/)
  })
})

describe('normalizeAgnesVideoInput', () => {
  it('requires a prompt', () => {
    expect(() => normalizeAgnesVideoInput({})).toThrow(AgnesError)
    expect(() => normalizeAgnesVideoInput({ prompt: '   ' })).toThrow(/prompt is required/)
  })

  it('passes through the documented fields in camelCase', () => {
    const input = normalizeAgnesVideoInput({
      prompt: 'a cat walking',
      image: 'https://example.com/frame.png',
      width: 1280,
      height: 720,
      numFrames: 121,
      frameRate: 24,
      negativePrompt: 'blurry',
    })
    expect(input).toEqual({
      prompt: 'a cat walking',
      image: 'https://example.com/frame.png',
      width: 1280,
      height: 720,
      numFrames: 121,
      frameRate: 24,
      negativePrompt: 'blurry',
    })
  })

  it('accepts 2-4 http(s) keyframe URLs', () => {
    const input = normalizeAgnesVideoInput({
      prompt: 'transition',
      keyframes: ['https://example.com/a.png', 'https://example.com/b.png', 'https://example.com/c.png'],
    })
    expect(input.keyframes).toEqual(['https://example.com/a.png', 'https://example.com/b.png', 'https://example.com/c.png'])
  })

  it('rejects a non-URL image', () => {
    expect(() => normalizeAgnesVideoInput({ prompt: 'x', image: 'not a url' })).toThrow(/http\(s\) URL/)
  })

  it('rejects fewer than 2 or more than 4 keyframes', () => {
    expect(() => normalizeAgnesVideoInput({ prompt: 'x', keyframes: ['https://example.com/a.png'] })).toThrow(/at least 2/)
    const tooMany = Array.from({ length: 5 }, (_, i) => `https://example.com/${i}.png`)
    expect(() => normalizeAgnesVideoInput({ prompt: 'x', keyframes: tooMany })).toThrow(/at most 4/)
  })

  it('rejects frame counts that break the 8n + 1 rule or exceed 441', () => {
    expect(() => normalizeAgnesVideoInput({ prompt: 'x', numFrames: 100 })).toThrow(/8n \+ 1/)
    expect(() => normalizeAgnesVideoInput({ prompt: 'x', numFrames: 449 })).toThrow(/8n \+ 1/)
    expect(() => normalizeAgnesVideoInput({ prompt: 'x', numFrames: 441 })).not.toThrow()
    expect(() => normalizeAgnesVideoInput({ prompt: 'x', numFrames: 1 })).not.toThrow()
  })

  it('rejects frame rates outside 1-60', () => {
    expect(() => normalizeAgnesVideoInput({ prompt: 'x', frameRate: 0 })).toThrow(/frameRate/)
    expect(() => normalizeAgnesVideoInput({ prompt: 'x', frameRate: 61 })).toThrow(/frameRate/)
    expect(() => normalizeAgnesVideoInput({ prompt: 'x', frameRate: 24 })).not.toThrow()
  })
})

describe('createAgnesVideo', () => {
  it('creates a text-to-video task with the documented payload', async () => {
    let seenUrl = ''
    let seenBody: Record<string, unknown> = {}
    stubFetch((url, init) => {
      seenUrl = url
      seenBody = JSON.parse(init?.body ?? '{}') as Record<string, unknown>
      return new Response(JSON.stringify({
        id: 'task_1',
        task_id: 'task_1',
        video_id: 'video_1',
        object: 'video',
        model: 'agnes-video-v2.0',
        status: 'queued',
        progress: 0,
        created_at: 1780457477,
        seconds: '5.0',
        size: '1280x768',
      }), { status: 200 })
    })
    const task = await createAgnesVideo('key', {
      prompt: 'a cat walking on the beach',
      numFrames: 121,
      frameRate: 24,
      width: 1280,
      height: 768,
    })
    expect(seenUrl).toBe(`${AGNES_BASE}${AGNES_VIDEO_PATH}`)
    expect(seenBody).toEqual({
      model: AGNES_VIDEO_MODEL,
      prompt: 'a cat walking on the beach',
      num_frames: 121,
      frame_rate: 24,
      width: 1280,
      height: 768,
    })
    expect(task).toMatchObject({
      id: 'task_1',
      taskId: 'task_1',
      videoId: 'video_1',
      status: 'queued',
      progress: 0,
      seconds: '5.0',
      size: '1280x768',
    })
  })

  it('rides the input image in the top-level image field', async () => {
    let seenBody: { image?: unknown } = {}
    stubFetch((_url, init) => {
      seenBody = JSON.parse(init?.body ?? '{}') as typeof seenBody
      return new Response(JSON.stringify({ task_id: 't', status: 'queued' }), { status: 200 })
    })
    await createAgnesVideo('key', { prompt: 'animate her', image: 'https://example.com/her.png' })
    expect(seenBody.image).toBe('https://example.com/her.png')
    expect((seenBody as Record<string, unknown>).extra_body).toBeUndefined()
  })

  it('rides keyframes in extra_body.image with mode keyframes', async () => {
    let seenBody: { extra_body?: Record<string, unknown> } = {}
    stubFetch((_url, init) => {
      seenBody = JSON.parse(init?.body ?? '{}') as typeof seenBody
      return new Response(JSON.stringify({ task_id: 't', status: 'in_progress', progress: 42 }), { status: 200 })
    })
    const task = await createAgnesVideo('key', {
      prompt: 'transition',
      keyframes: ['https://example.com/a.png', 'https://example.com/b.png'],
      negativePrompt: 'flicker',
    })
    expect(seenBody.extra_body).toEqual({ image: ['https://example.com/a.png', 'https://example.com/b.png'], mode: 'keyframes' })
    expect((seenBody as { negative_prompt?: unknown }).negative_prompt).toBe('flicker')
    expect(task.status).toBe('in_progress')
    expect(task.progress).toBe(42)
  })

  it('reads the error object of a failed task', async () => {
    stubFetch(() => new Response(JSON.stringify({
      task_id: 't',
      status: 'failed',
      progress: 100,
      error: { message: 'content moderation' },
    }), { status: 200 }))
    const task = await createAgnesVideo('key', { prompt: 'x' })
    expect(task.status).toBe('failed')
    expect(task.error).toBe('content moderation')
  })
})

describe('getAgnesVideo', () => {
  it('polls the recommended ?video_id= query and returns the URL on completion', async () => {
    let seenUrl = ''
    stubFetch((url) => {
      seenUrl = url
      return new Response(JSON.stringify({
        id: 'task_1',
        video_id: 'video_1',
        status: 'completed',
        progress: 100,
        seconds: '5.0',
        size: '832x448',
        metadata: {
          size_mapping: { adjusted: true },
          url: 'https://platform-outputs.agnes-ai.space/videos/agnes-video-v2.0/task_1.mp4',
        },
      }), { status: 200 })
    })
    const result = await getAgnesVideo('key', 'video_1')
    expect(seenUrl).toBe(`${AGNES_BASE}${AGNES_VIDEO_QUERY_PATH}?video_id=video_1`)
    expect(result.task.status).toBe('completed')
    expect(result.url).toBe('https://platform-outputs.agnes-ai.space/videos/agnes-video-v2.0/task_1.mp4')
  })

  it('carries no URL while the task is still running', async () => {
    stubFetch(() => new Response(JSON.stringify({
      id: 'task_1',
      status: 'in_progress',
      progress: 55,
      metadata: {},
    }), { status: 200 }))
    const result = await getAgnesVideo('key', 'video_1')
    expect(result.task.status).toBe('in_progress')
    expect(result.task.progress).toBe(55)
    expect(result.url).toBeNull()
  })

  it('maps an HTTP failure to a structured error', async () => {
    stubFetch(() => new Response(JSON.stringify({ error: { message: 'video not found' } }), { status: 404 }))
    await expect(getAgnesVideo('key', 'nope')).rejects.toThrow(/Agnes API 404: video not found/)
  })
})