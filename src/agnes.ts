/**
 * Agnes AI integration: image and video generation through Agnes's
 * OpenAI-compatible endpoints.
 *
 * ## Why a proxy and not a browser call
 *
 * The API key is a resource the host pays for, so it must never reach the
 * browser — the page is local, but every request it makes carries the
 * credential verbatim into the developer console and any XSS. All Agnes
 * calls therefore go through the market's own routes, which hold the key
 * server-side only.
 *
 * ## Where the key lives
 *
 * 1. the browser may hand one in per request (it posts it to the key route,
 *    which keeps it in THIS PROCESS's memory until it restarts — never on
 *    disk, never in browser storage);
 * 2. an operator can set `DSH_AGNES_API_KEY` on the host, which survives
 *    restarts without anyone re-typing it;
 * 3. otherwise the routes answer `configured: false` and generation is
 *    refused with a message that says exactly which door to open.
 *
 * Nothing here is ever written to a file, matching the market's standing
 * rule for credentials (see settings.ts / gist.ts).
 *
 * ## Generation kinds
 *
 * The low-level caller is deliberately path-based: `agnesPost(key, path,
 * payload)` with the endpoint path as data. Image generation calls
 * `/v1/images/generations`; video generation creates an async task on
 * `/v1/videos` and the client polls it through the market's own result
 * route, which proxies the documented `?video_id=` query.
 */

import { marketFetch } from './net.ts'

/** Agnes API base. */
export const AGNES_BASE = 'https://api.agnes-ai.cn'

/** Image generation endpoint path (against AGNES_BASE). */
export const AGNES_IMAGES_PATH = '/v1/images/generations'

/** Video task creation endpoint path (against AGNES_BASE). */
export const AGNES_VIDEO_PATH = '/v1/videos'

/** Video result query endpoint (against AGNES_BASE, via ?video_id=). */
export const AGNES_VIDEO_QUERY_PATH = '/agnesapi'

/** Env var an operator may set instead of typing the key each session. */
export const AGNES_API_KEY_ENV = 'DSH_AGNES_API_KEY'

/** The image model this integration targets. */
export const AGNES_IMAGE_MODEL = 'agnes-image-2.1-flash'

/** The video model this integration targets. */
export const AGNES_VIDEO_MODEL = 'agnes-video-v2.0'

/** Recommended size tiers (docs: "1K" | "2K" | "3K" | "4K"). */
export const AGNES_SIZES = ['1K', '2K', '3K', '4K'] as const

/** Supported aspect ratios (docs). */
export const AGNES_RATIOS = ['1:1', '3:4', '4:3', '16:9', '9:16', '2:3', '3:2', '21:9'] as const

/** Video frame budget: at most 441 frames, and always 8n + 1 (docs). */
export const MAX_AGNES_VIDEO_FRAMES = 441

/** Video frame rate range (docs: 1-60). */
export const MAX_AGNES_VIDEO_FRAME_RATE = 60

/** Keyframe animation: between 2 and 4 keyframe image URLs (docs). */
export const MIN_AGNES_KEYFRAMES = 2
export const MAX_AGNES_KEYFRAMES = 4

/** One video status poll is a cheap exchange; 60s is a generous window. */
export const AGNES_POLL_TIMEOUT_MS = 60_000

/**
 * Generation may take tens of seconds on the server's side; the docs
 * recommend a 60s-360s client timeout. The route answers within 300s or
 * gives a definite, structured timeout error.
 */
export const AGNES_TIMEOUT_MS = 300_000

/** Where the current process's API key came from. */
export type AgnesKeySource = 'env' | 'session' | 'none'

/** A key held in this process's memory until restart (never on disk). */
let sessionApiKey: string | null = null

/** Forget the in-memory key (used by the clear flow and tests). */
export function clearAgnesSessionKey(): void {
  sessionApiKey = null
}

/**
 * Remember a key the user typed in the settings tab. Memory only: restarting
 * the host forgets it, which is the price of never writing credentials to
 * disk.
 */
export function setAgnesSessionKey(apiKey: string): void {
  sessionApiKey = apiKey.trim() === '' ? null : apiKey.trim()
}

/**
 * The key the caller-provided one (empty = unset) may come from.
 *
 * Per-request precedence is deliberate: a browser that passes a key is
 * answering "this session's key", so it shadows the env var for that one
 * call without ever clearing the env-based setup.
 */
export function agnesApiKey(bodyKey: string | undefined): { key: string | null; source: AgnesKeySource } {
  if (bodyKey !== undefined && bodyKey.trim() !== '') return { key: bodyKey.trim(), source: 'session' }
  const envKey = process.env[AGNES_API_KEY_ENV]
  if (envKey !== undefined && envKey.trim() !== '') return { key: envKey.trim(), source: 'env' }
  if (sessionApiKey !== null) return { key: sessionApiKey, source: 'session' }
  return { key: null, source: 'none' }
}

/** Input of one image generation call, as the client sends it. */
export interface AgnesImageInput {
  prompt: string
  /** Size tier ("1K".."4K"); defaults to "1K" when absent. */
  size?: string
  /** Aspect ratio ("1:1" etc.); paired with the tier-style `size`. */
  ratio?: string
  /** Input images (URLs or Data URI base64) for image-to-image / multi-image. */
  images?: string[]
  /** Ask for the image as base64 rather than a URL. */
  returnBase64?: boolean
}

/** One generated image, as the Agnes API returns it. */
export interface AgnesImageOutput {
  url: string | null
  b64_json: string | null
  revised_prompt: string | null
}

/** A structured error whose message is safe to show in the UI. */
export class AgnesError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AgnesError'
  }
}

/** 4K PNG-ish data URIs: allow generous body sizes for multi-image input. */
export const MAX_AGNES_BODY_BYTES = 32 * 1024 * 1024

/** Max input images for one generation (multi-image composition). */
export const MAX_AGNES_IMAGES = 4

/** True when a string looks like an http(s) URL or a Data URI. */
export function isAgnesImageRef(value: string): boolean {
  return /^(https?:\/\/|data:image\/)/i.test(value)
}

/**
 * One raw Agnes API exchange, shared by every generation kind. Runs through
 * marketFetch so a host behind a proxy still reaches Agnes the same way it
 * reaches the registry. Never sends the key when it is absent, and maps
 * transport/HTTP/parse failures to a structured AgnesError whose message is
 * safe to show in the UI.
 *
 * @param apiKey - the key to present.
 * @param url - full URL (base + path, plus query for result polls).
 * @param init - method / headers / body / signal.
 * @returns the parsed JSON response body.
 */
async function agnesRequest(apiKey: string, url: string, init: {
  method?: string
  headers?: Record<string, string>
  body?: string
  signal?: AbortSignal
}): Promise<unknown> {
  let response: Response
  try {
    response = await marketFetch(url, {
      ...init,
      headers: {
        authorization: `Bearer ${apiKey}`,
        ...(init.headers ?? {}),
      },
    })
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') throw new AgnesError('generation timed out / 生成超时')
    throw new AgnesError('cannot reach the Agnes API — check your network or proxy / 无法连接 Agnes API，请检查网络或代理')
  }
  const text = await response.text().catch(() => '')
  if (!response.ok) {
    // The API's own error shape (OpenAI-style) carries the diagnosis.
    let detail = ''
    try {
      const parsed = JSON.parse(text) as { error?: { message?: unknown } }
      if (typeof parsed.error?.message === 'string') detail = parsed.error.message
    } catch { /* non-JSON failure body */ }
    throw new AgnesError(`Agnes API ${response.status}${detail === '' ? '' : `: ${detail}`}`)
  }
  try {
    return JSON.parse(text) as unknown
  } catch {
    throw new AgnesError('the Agnes API returned an unreadable response / Agnes API 返回了无法解析的响应')
  }
}

/**
 * Low-level POST against the Agnes API, shared by every generation kind.
 *
 * @param apiKey - the key to present.
 * @param path - endpoint path under AGNES_BASE.
 * @param payload - JSON body.
 * @param signal - caller-owned cancellation (route timeout).
 * @returns the parsed JSON response body.
 */
export async function agnesPost(
  apiKey: string,
  path: string,
  payload: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<unknown> {
  return agnesRequest(apiKey, `${AGNES_BASE}${path}`, {
    method: 'POST',
    signal,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  })
}

/** Validate + normalize one client image-generation request. */
export function normalizeAgnesImageInput(input: unknown): AgnesImageInput {
  if (input === null || typeof input !== 'object') throw new AgnesError('request body is required / 需要请求体')
  const body = input as Record<string, unknown>
  if (typeof body.prompt !== 'string' || body.prompt.trim() === '') {
    throw new AgnesError('prompt is required / 需要提示词')
  }
  const images = Array.isArray(body.images)
    ? body.images.filter((value): value is string => typeof value === 'string' && isAgnesImageRef(value))
    : undefined
  if (images !== undefined && images.length > MAX_AGNES_IMAGES) {
    throw new AgnesError(`at most ${MAX_AGNES_IMAGES} input images are supported / 最多支持 ${MAX_AGNES_IMAGES} 张输入图像`)
  }
  const size = typeof body.size === 'string' && body.size !== '' ? body.size : undefined
  const ratio = typeof body.ratio === 'string' && body.ratio !== '' ? body.ratio : undefined
  return {
    prompt: body.prompt.trim(),
    size,
    ratio,
    images,
    returnBase64: body.return_base64 === true,
  }
}

/**
 * Generate one (or compose several) image(s) with agnes-image-2.1-flash.
 *
 * Text-to-image when `images` is absent; image-to-image / multi-image
 * composition when one or more are given — they ride in `extra_body.image`
 * exactly as the API documents.
 *
 * @param apiKey - resolved server-side key.
 * @param input - normalized request.
 * @param signal - optional cancellation.
 * @returns the first image of the response.
 */
export async function generateAgnesImage(
  apiKey: string,
  input: AgnesImageInput,
  signal?: AbortSignal,
): Promise<AgnesImageOutput> {
  const extra: Record<string, unknown> = {}
  if (input.images !== undefined && input.images.length > 0) extra.image = input.images
  const payload: Record<string, unknown> = {
    model: AGNES_IMAGE_MODEL,
    prompt: input.prompt,
    size: input.size ?? '1K',
    ...(input.ratio !== undefined ? { ratio: input.ratio } : {}),
    extra_body: {
      ...extra,
      // Default is URL; the base64 form is requested by the client.
      response_format: input.returnBase64 ? 'b64_json' : 'url',
    },
  }
  const body = await agnesPost(apiKey, AGNES_IMAGES_PATH, payload, signal) as {
    data?: Array<{ url?: unknown; b64_json?: unknown; revised_prompt?: unknown }>
  }
  const first = body.data?.[0]
  if (first === undefined) throw new AgnesError('the Agnes API returned no image / Agnes API 未返回图像')
  return {
    url: typeof first.url === 'string' ? first.url : null,
    b64_json: typeof first.b64_json === 'string' ? first.b64_json : null,
    revised_prompt: typeof first.revised_prompt === 'string' ? first.revised_prompt : null,
  }
}

/** Input of one video-generation task, as the client sends it. */
export interface AgnesVideoInput {
  prompt: string
  /** Public image URL (image-to-video). */
  image?: string
  /** Public keyframe image URLs, 2-4 (keyframe animation). */
  keyframes?: string[]
  width?: number
  height?: number
  /** Frames; docs: ≤ 441 and always 8n + 1. */
  numFrames?: number
  /** Frames per second; docs: 1-60. */
  frameRate?: number
  /** What to avoid; docs: negative_prompt. */
  negativePrompt?: string
}

/** A video task as the Agnes API reports it, normalized for the UI. */
export interface AgnesVideoTask {
  id: string
  taskId: string
  videoId: string
  status: 'queued' | 'in_progress' | 'completed' | 'failed'
  progress: number
  seconds: string | null
  size: string | null
  error: string | null
}

/** True when a string looks like an http(s) URL. */
function isHttpUrl(value: string): boolean {
  return /^https?:\/\//i.test(value)
}

/** Normalize a video-task payload from the Agnes API (any response kind). */
export function readAgnesVideoTask(body: unknown): AgnesVideoTask {
  const task = (body ?? {}) as Record<string, unknown>
  const id = typeof task.id === 'string' ? task.id : ''
  const taskId = typeof task.task_id === 'string' ? task.task_id : id
  const rawStatus = typeof task.status === 'string' ? task.status : 'queued'
  const rawError = task.error
  return {
    id,
    taskId,
    videoId: typeof task.video_id === 'string' ? task.video_id : taskId,
    status: rawStatus === 'in_progress' || rawStatus === 'completed' || rawStatus === 'failed' ? rawStatus : 'queued',
    progress: typeof task.progress === 'number' && Number.isFinite(task.progress)
      ? Math.max(0, Math.min(100, Math.round(task.progress)))
      : 0,
    seconds: typeof task.seconds === 'string' ? task.seconds : null,
    size: typeof task.size === 'string' ? task.size : null,
    error: rawError === null || rawError === undefined ? null
      : typeof rawError === 'object' && typeof (rawError as { message?: unknown }).message === 'string'
        ? (rawError as { message: string }).message
        : String(rawError),
  }
}

/**
 * Validate + normalize one client video-generation request. Unlike the
 * image normalizer, invalid numeric parameters are rejected outright: the
 * docs are exact about them (8n + 1 frames, frame rate 1-60), and a silent
 * drop would send the user into an API-side 400 with a far less helpful
 * message.
 */
export function normalizeAgnesVideoInput(input: unknown): AgnesVideoInput {
  if (input === null || typeof input !== 'object') throw new AgnesError('request body is required / 需要请求体')
  const body = input as Record<string, unknown>
  if (typeof body.prompt !== 'string' || body.prompt.trim() === '') {
    throw new AgnesError('prompt is required / 需要提示词')
  }
  const image = typeof body.image === 'string' && body.image.trim() !== '' ? body.image.trim() : undefined
  if (image !== undefined && !isHttpUrl(image)) {
    throw new AgnesError('image must be a publicly accessible http(s) URL / 图像必须是可公开访问的 http(s) 链接')
  }
  let keyframes: string[] | undefined
  if (body.keyframes !== undefined) {
    if (!Array.isArray(body.keyframes)) throw new AgnesError('keyframes must be an array of URLs / keyframes 必须是 URL 数组')
    keyframes = body.keyframes.filter((value): value is string => typeof value === 'string' && isHttpUrl(value))
    if (keyframes.length < MIN_AGNES_KEYFRAMES) {
      throw new AgnesError(`at least ${MIN_AGNES_KEYFRAMES} keyframe images are required / 至少需要 ${MIN_AGNES_KEYFRAMES} 张关键帧图像`)
    }
    if (keyframes.length > MAX_AGNES_KEYFRAMES) {
      throw new AgnesError(`at most ${MAX_AGNES_KEYFRAMES} keyframe images are supported / 最多支持 ${MAX_AGNES_KEYFRAMES} 张关键帧图像`)
    }
  }
  const width = body.width
  if (width !== undefined && (typeof width !== 'number' || !Number.isInteger(width) || width < 1 || width > 4096)) {
    throw new AgnesError('width must be an integer between 1 and 4096 / width 必须是 1-4096 的整数')
  }
  const height = body.height
  if (height !== undefined && (typeof height !== 'number' || !Number.isInteger(height) || height < 1 || height > 4096)) {
    throw new AgnesError('height must be an integer between 1 and 4096 / height 必须是 1-4096 的整数')
  }
  const numFrames = body.numFrames
  if (numFrames !== undefined && (
    typeof numFrames !== 'number' || !Number.isInteger(numFrames)
    || numFrames < 1 || numFrames > MAX_AGNES_VIDEO_FRAMES || (numFrames - 1) % 8 !== 0
  )) {
    throw new AgnesError(`numFrames must be an 8n + 1 integer no larger than ${MAX_AGNES_VIDEO_FRAMES} / numFrames 必须是不超过 ${MAX_AGNES_VIDEO_FRAMES} 的 8n + 1 整数`)
  }
  const frameRate = body.frameRate
  if (frameRate !== undefined && (typeof frameRate !== 'number' || !Number.isFinite(frameRate) || frameRate < 1 || frameRate > MAX_AGNES_VIDEO_FRAME_RATE)) {
    throw new AgnesError(`frameRate must be a number between 1 and ${MAX_AGNES_VIDEO_FRAME_RATE} / frameRate 必须是 1-${MAX_AGNES_VIDEO_FRAME_RATE} 的数字`)
  }
  const negativePrompt = typeof body.negativePrompt === 'string' && body.negativePrompt.trim() !== ''
    ? body.negativePrompt.trim()
    : undefined
  return {
    prompt: body.prompt.trim(),
    image,
    keyframes,
    width,
    height,
    numFrames,
    frameRate,
    negativePrompt,
  }
}

/**
 * Create a video-generation task with agnes-video-v2.0. Video generation is
 * asynchronous: this call only creates the task (and returns its video_id);
 * the client then polls getAgnesVideo until the task completes.
 *
 * Image-to-video rides in the top-level `image` field; keyframe animation
 * rides in `extra_body.image` with `extra_body.mode: "keyframes"`, exactly
 * as the API documents.
 */
export async function createAgnesVideo(
  apiKey: string,
  input: AgnesVideoInput,
  signal?: AbortSignal,
): Promise<AgnesVideoTask> {
  const extra: Record<string, unknown> = {}
  if (input.keyframes !== undefined) {
    extra.image = input.keyframes
    extra.mode = 'keyframes'
  }
  const body = await agnesPost(apiKey, AGNES_VIDEO_PATH, {
    model: AGNES_VIDEO_MODEL,
    prompt: input.prompt,
    ...(input.image !== undefined ? { image: input.image } : {}),
    ...(input.width !== undefined ? { width: input.width } : {}),
    ...(input.height !== undefined ? { height: input.height } : {}),
    ...(input.numFrames !== undefined ? { num_frames: input.numFrames } : {}),
    ...(input.frameRate !== undefined ? { frame_rate: input.frameRate } : {}),
    ...(input.negativePrompt !== undefined ? { negative_prompt: input.negativePrompt } : {}),
    ...(Object.keys(extra).length > 0 ? { extra_body: extra } : {}),
  }, signal)
  return readAgnesVideoTask(body)
}

/** A video poll: the task snapshot plus the finished URL once completed. */
export interface AgnesVideoResult {
  task: AgnesVideoTask
  /** Final video URL; only set when the task completed. */
  url: string | null
}

/**
 * Poll the status of a video task (the recommended `?video_id=` query).
 * One call is a single cheap status exchange; the client is expected to
 * call this repeatedly while the task is queued / in progress.
 */
export async function getAgnesVideo(apiKey: string, videoId: string, signal?: AbortSignal): Promise<AgnesVideoResult> {
  const query = `${AGNES_BASE}${AGNES_VIDEO_QUERY_PATH}?video_id=${encodeURIComponent(videoId)}`
  const body = await agnesRequest(apiKey, query, { method: 'GET', signal })
  const metadata = (body as { metadata?: Record<string, unknown> }).metadata ?? {}
  return {
    task: readAgnesVideoTask(body),
    url: typeof metadata.url === 'string' ? metadata.url : null,
  }
}
