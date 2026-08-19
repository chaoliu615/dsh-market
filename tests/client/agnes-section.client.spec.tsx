// @vitest-environment jsdom
/**
 * Agnes AI tab (layer-2 component spec): the REAL AgnesSection with the REAL
 * locale dicts and ui-primitives, against stubbed /dsh-market/agnes/* fetch
 * endpoints. Covers the key flow, mode switching, validation and the
 * generate → result round trip.
 */

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AgnesSection } from '../../src/client/AgnesSection.tsx'
import { en } from '../../src/client/locales.ts'

let fetchCalls: Array<{ path: string; method: string; body: unknown }> = []

function stubFetch(overrides: Record<string, unknown> = {}) {
  fetchCalls = []
  const mock = vi.fn((input: unknown, init?: RequestInit) => {
    const path = String(input)
    const method = (init?.method ?? 'GET').toUpperCase()
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    fetchCalls.push({ path, method, body })
    const payload =
      path === '/dsh-market/agnes/status' ? { configured: false, source: 'none' }
      : path === '/dsh-market/agnes/key' ? { ok: true, source: 'session' }
      : path === '/dsh-market/agnes/generate' ? { ok: true, source: 'session', url: 'https://storage.googleapis.com/agnes-aigc/out.png', b64_json: null, revised_prompt: null }
      : null
    const merged = overrides[path] ?? payload
    if (merged === null) return Promise.reject(new Error(`unstubbed fetch: ${String(input)}`))
    const result = typeof merged === 'function' ? (merged as (body?: unknown) => unknown)(body) : merged
    return Promise.resolve(new Response(JSON.stringify(result), { status: 200 }))
  })
  vi.stubGlobal('fetch', mock)
  return mock
}

const props = () => ({ t: (key: string) => (en as Record<string, string>)[key] ?? key })

beforeEach(() => { stubFetch() })
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('AgnesSection (jsdom)', () => {
  it('reports the key state from the status route', async () => {
    stubFetch({ '/dsh-market/agnes/status': { configured: true, source: 'env' } })
    render(<AgnesSection {...props()} />)
    expect(await screen.findByText(en.agnesKeyStateEnv)).toBeTruthy()
  })

  it('shows the generate button disabled without a configured key', async () => {
    render(<AgnesSection {...props()} />)
    await screen.findByText(en.agnesKeyStateNone)
    const button = screen.getByText(en.agnesGenerate) as HTMLButtonElement
    expect(button.disabled).toBe(true)
  })

  it('saves a typed key to the key route and enables generation', async () => {
    render(<AgnesSection {...props()} />)
    await screen.findByText(en.agnesKeyStateNone)
    const input = screen.getByPlaceholderText(en.agnesKeyPh) as HTMLInputElement
    fireEvent.change(input, { target: { value: 'sk-session' } })
    fireEvent.click(screen.getByText(en.agnesKeySave))
    await waitFor(() => {
      expect(fetchCalls).toContainEqual({ path: '/dsh-market/agnes/key', method: 'POST', body: { apiKey: 'sk-session' } })
    })
    expect(await screen.findByText(en.agnesKeyStateSession)).toBeTruthy()
    fireEvent.change(screen.getByPlaceholderText(en.agnesPromptPh), { target: { value: 'a cat' } })
    expect((screen.getByText(en.agnesGenerate) as HTMLButtonElement).disabled).toBe(false)
  })

  it('keeps the generate button disabled without a prompt', async () => {
    stubFetch({ '/dsh-market/agnes/status': { configured: true, source: 'env' } })
    render(<AgnesSection {...props()} />)
    await screen.findByText(en.agnesKeyStateEnv)
    fireEvent.click(screen.getByText(en.agnesGenerate))
    expect((screen.getByText(en.agnesGenerate) as HTMLButtonElement).disabled).toBe(true)
    expect(fetchCalls.some(call => call.path === '/dsh-market/agnes/generate')).toBe(false)
  })

  it('generates an image and renders the result', async () => {
    stubFetch({ '/dsh-market/agnes/status': { configured: true, source: 'env' } })
    render(<AgnesSection {...props()} />)
    await screen.findByText(en.agnesKeyStateEnv)
    fireEvent.change(screen.getByPlaceholderText(en.agnesPromptPh), { target: { value: 'a floating city' } })
    fireEvent.click(screen.getByText(en.agnesGenerate))
    expect(await screen.findByText(en.agnesOpenOriginal)).toBeTruthy()
    const generate = fetchCalls.find(call => call.path === '/dsh-market/agnes/generate')
    expect(generate?.body).toEqual({ prompt: 'a floating city', size: '1K', ratio: '1:1' })
  })

  it('requires an input image in image-to-image mode', async () => {
    stubFetch({ '/dsh-market/agnes/status': { configured: true, source: 'env' } })
    render(<AgnesSection {...props()} />)
    await screen.findByText(en.agnesKeyStateEnv)
    fireEvent.click(screen.getByText(en.agnesModeI2i))
    fireEvent.change(screen.getByPlaceholderText(en.agnesPromptPh), { target: { value: 'make it neon' } })
    fireEvent.click(screen.getByText(en.agnesGenerate))
    expect(await screen.findByText(en.agnesImageNeed)).toBeTruthy()
  })

  it('sends uploaded images along with the prompt', async () => {
    stubFetch({ '/dsh-market/agnes/status': { configured: true, source: 'env' } })
    render(<AgnesSection {...props()} />)
    await screen.findByText(en.agnesKeyStateEnv)
    fireEvent.click(screen.getByText(en.agnesModeI2i))
    const file = new File(['fake-png'], 'input.png', { type: 'image/png' })
    const input = document.querySelector('input[type="file"]') as HTMLInputElement
    fireEvent.change(input, { target: { files: [file] } })
    // The FileReader resolves asynchronously; wait for the thumbnail.
    await waitFor(() => {
      const thumb = document.querySelector('img[src^="data:image/png;base64,"]')
      expect(thumb).not.toBeNull()
    })
    fireEvent.change(screen.getByPlaceholderText(en.agnesPromptPh), { target: { value: 'make it neon' } })
    fireEvent.click(screen.getByText(en.agnesGenerate))
    await waitFor(() => {
      const generate = fetchCalls.find(call => call.path === '/dsh-market/agnes/generate')
      expect(generate).toBeDefined()
      const images = (generate?.body as { images?: string[] })?.images ?? []
      expect(images.length).toBe(1)
      expect(String(images[0]).startsWith('data:image/png;base64,')).toBe(true)
    })
  })

  it('renders the download link when the result is base64', async () => {
    stubFetch({
      '/dsh-market/agnes/status': { configured: true, source: 'env' },
      '/dsh-market/agnes/generate': { ok: true, source: 'session', url: null, b64_json: 'iVBORw0KGgo=', revised_prompt: null },
    })
    render(<AgnesSection {...props()} />)
    await screen.findByText(en.agnesKeyStateEnv)
    fireEvent.change(screen.getByPlaceholderText(en.agnesPromptPh), { target: { value: 'a cube' } })
    fireEvent.click(screen.getByText(en.agnesGenerate))
    expect(await screen.findByText(en.agnesDownload)).toBeTruthy()
    const link = screen.getByText(en.agnesDownload).closest('a') as HTMLAnchorElement
    expect(link.href).toBe('data:image/png;base64,iVBORw0KGgo=')
  })
})

describe('AgnesSection video (jsdom)', () => {
  const videoTask = (overrides: Record<string, unknown> = {}) => ({
    videoId: 'video_1',
    status: 'queued',
    progress: 0,
    seconds: null,
    size: null,
    error: null,
    ...overrides,
  })

  it('switches to text-to-video and shows its hint', async () => {
    stubFetch({ '/dsh-market/agnes/status': { configured: true, source: 'env' } })
    render(<AgnesSection {...props()} />)
    await screen.findByText(en.agnesKeyStateEnv)
    fireEvent.click(screen.getByText(en.agnesModeT2v))
    expect(screen.getByText(en.agnesModeT2vHint)).toBeTruthy()
    expect(screen.getByText(en.agnesVideoGenerate)).toBeTruthy()
  })

  it('requires an image URL in image-to-video mode', async () => {
    stubFetch({ '/dsh-market/agnes/status': { configured: true, source: 'env' } })
    render(<AgnesSection {...props()} />)
    await screen.findByText(en.agnesKeyStateEnv)
    fireEvent.click(screen.getByText(en.agnesModeI2v))
    fireEvent.change(screen.getByPlaceholderText(en.agnesPromptPh), { target: { value: 'animate her' } })
    fireEvent.click(screen.getByText(en.agnesVideoGenerate))
    expect(await screen.findByText(en.agnesVideoImageNeed)).toBeTruthy()
  })

  it('requires at least 2 keyframe URLs in keyframes mode', async () => {
    stubFetch({ '/dsh-market/agnes/status': { configured: true, source: 'env' } })
    render(<AgnesSection {...props()} />)
    await screen.findByText(en.agnesKeyStateEnv)
    fireEvent.click(screen.getByText(en.agnesModeKeyframes))
    fireEvent.change(screen.getByPlaceholderText(en.agnesPromptPh), { target: { value: 'transition' } })
    fireEvent.click(screen.getByText(en.agnesVideoGenerate))
    expect(await screen.findByText(en.agnesVideoKeyframesNeed)).toBeTruthy()
  })

  it('creates a video task and polls until completion, then renders the player', async () => {
    vi.useFakeTimers()
    try {
      let polls = 0
      stubFetch({
        '/dsh-market/agnes/status': { configured: true, source: 'env' },
        '/dsh-market/agnes/video': { ok: true, source: 'session', task: videoTask({ status: 'queued', seconds: '5.0', size: '1280x768' }) },
        '/dsh-market/agnes/video/result?videoId=video_1': () => {
          polls += 1
          if (polls === 1) return { ok: true, source: 'session', task: videoTask({ status: 'in_progress', progress: 50 }), url: null }
          return {
            ok: true,
            source: 'session',
            task: videoTask({ status: 'completed', progress: 100, seconds: '5.0', size: '832x448' }),
            url: 'https://platform-outputs.agnes-ai.space/videos/task_1.mp4',
          }
        },
      })
      render(<AgnesSection {...props()} />)
      await vi.waitFor(() => { screen.getByText(en.agnesKeyStateEnv) })
      fireEvent.click(screen.getByText(en.agnesModeT2v))
      fireEvent.change(screen.getByPlaceholderText(en.agnesPromptPh), { target: { value: 'a cat walking' } })
      fireEvent.click(screen.getByText(en.agnesVideoGenerate))
      // Creation round trip resolves on microtasks; the default preset is
      // 5s @24fps, 720p 16:9.
      await vi.waitFor(() => {
        const create = fetchCalls.find(call => call.path === '/dsh-market/agnes/video')
        expect(create?.body).toEqual({
          prompt: 'a cat walking',
          numFrames: 121,
          frameRate: 24,
          width: 1280,
          height: 720,
        })
        expect(screen.getByText(en.agnesVideoPolling.replace('{0}', '0'))).toBeTruthy()
      })
      await vi.advanceTimersByTimeAsync(4000)
      expect(screen.getByText(en.agnesVideoPolling.replace('{0}', '50'))).toBeTruthy()
      await vi.advanceTimersByTimeAsync(4000)
      expect(screen.getByText(en.agnesVideoOpen)).toBeTruthy()
      expect(screen.getByText(en.agnesVideoDownload)).toBeTruthy()
      const video = document.querySelector('video') as HTMLVideoElement
      expect(video).not.toBeNull()
      expect(video.src).toContain('task_1.mp4')
    } finally {
      vi.useRealTimers()
    }
  })

  it('sends the image URL in image-to-video and surfaces task failures', async () => {
    vi.useFakeTimers()
    try {
      stubFetch({
        '/dsh-market/agnes/status': { configured: true, source: 'env' },
        '/dsh-market/agnes/video': { ok: true, source: 'session', task: videoTask() },
        '/dsh-market/agnes/video/result?videoId=video_1': {
          ok: true,
          source: 'session',
          task: videoTask({ status: 'failed', progress: 100, error: 'content moderation' }),
          url: null,
        },
      })
      render(<AgnesSection {...props()} />)
      await vi.waitFor(() => { screen.getByText(en.agnesKeyStateEnv) })
      fireEvent.click(screen.getByText(en.agnesModeI2v))
      fireEvent.change(screen.getByPlaceholderText(en.agnesPromptPh), { target: { value: 'animate her' } })
      fireEvent.change(screen.getByPlaceholderText(en.agnesVideoImageUrlPh), { target: { value: 'https://example.com/her.png' } })
      fireEvent.click(screen.getByText(en.agnesVideoGenerate))
      await vi.waitFor(() => {
        const create = fetchCalls.find(call => call.path === '/dsh-market/agnes/video')
        expect(create?.body).toEqual({
          prompt: 'animate her',
          numFrames: 121,
          frameRate: 24,
          width: 1280,
          height: 720,
          image: 'https://example.com/her.png',
        })
      })
      await vi.advanceTimersByTimeAsync(4000)
      expect(screen.getByText('content moderation')).toBeTruthy()
    } finally {
      vi.useRealTimers()
    }
  })

  it('sends the keyframe URLs and supports adding rows', async () => {
    vi.useFakeTimers()
    try {
      stubFetch({
        '/dsh-market/agnes/status': { configured: true, source: 'env' },
        '/dsh-market/agnes/video': { ok: true, source: 'session', task: videoTask() },
        '/dsh-market/agnes/video/result?videoId=video_1': {
          ok: true,
          source: 'session',
          task: videoTask({ status: 'failed', progress: 100, error: 'boom' }),
          url: null,
        },
      })
      render(<AgnesSection {...props()} />)
      await vi.waitFor(() => { screen.getByText(en.agnesKeyStateEnv) })
      fireEvent.click(screen.getByText(en.agnesModeKeyframes))
      const inputs = screen.getAllByPlaceholderText(en.agnesVideoKeyframePh)
      expect(inputs.length).toBe(2)
      fireEvent.change(inputs[0]!, { target: { value: 'https://example.com/a.png' } })
      fireEvent.change(inputs[1]!, { target: { value: 'https://example.com/b.png' } })
      fireEvent.click(screen.getByText(en.agnesVideoAddKeyframe))
      expect(screen.getAllByPlaceholderText(en.agnesVideoKeyframePh).length).toBe(3)
      fireEvent.change(screen.getByPlaceholderText(en.agnesPromptPh), { target: { value: 'transition' } })
      fireEvent.click(screen.getByText(en.agnesVideoGenerate))
      await vi.waitFor(() => {
        const create = fetchCalls.find(call => call.path === '/dsh-market/agnes/video')
        // Empty rows are filtered out before the request is built.
        expect(create?.body).toEqual({
          prompt: 'transition',
          numFrames: 121,
          frameRate: 24,
          width: 1280,
          height: 720,
          keyframes: ['https://example.com/a.png', 'https://example.com/b.png'],
        })
      })
      await vi.advanceTimersByTimeAsync(4000)
      expect(screen.getByText('boom')).toBeTruthy()
    } finally {
      vi.useRealTimers()
    }
  })
})