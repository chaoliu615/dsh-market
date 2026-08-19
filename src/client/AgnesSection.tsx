/**
 * The Agnes AI settings tab (dsh-market client).
 *
 * A self-contained generation studio over the /dsh-market/agnes/* routes:
 * API key management, image generation (text-to-image / image-to-image /
 * multi-image composition) and video generation (text-to-video /
 * image-to-video / keyframe animation) with async task polling.
 *
 * The API key never appears in the browser's network traffic to Agnes — the
 * routes hold it server-side. What the page sends is only the prompt, the
 * size/ratio (or duration/resolution), the input images (data URIs) or
 * public image URLs for video; what it receives is the finished image URL
 * or the video URL.
 */

import { createElement as h, useCallback, useEffect, useRef, useState } from 'react'
import type { ChangeEvent, ReactElement } from 'react'
import {
  Button,
  IconLoadingOutline16,
  Input,
} from '@deepseek-ai/dsh-client-ui-primitives'
import css from './Market.module.css'
import type { Translate } from './market-data.ts'

export interface AgnesSectionProps {
  t: Translate
}

/** Generation modes: image kinds and video kinds. */
type Mode = 't2i' | 'i2i' | 'multi' | 't2v' | 'i2v' | 'keyframes'

/** What /dsh-market/agnes/status reports about the key. */
interface AgnesKeyStatus {
  configured: boolean
  source: 'env' | 'session' | 'none'
}

/** What /dsh-market/agnes/generate returns on success. */
interface AgnesResult {
  ok: boolean
  url?: string
  b64_json?: string
  source?: 'env' | 'session'
  error?: string
}

/** A video task as the routes report it (camelCase, normalized). */
interface AgnesVideoTask {
  videoId: string
  status: 'queued' | 'in_progress' | 'completed' | 'failed'
  progress: number
  seconds: string | null
  size: string | null
  error: string | null
}

type Phase = 'idle' | 'working' | 'polling' | 'done' | 'failed'

const SIZES = ['1K', '2K', '3K', '4K']
const RATIOS = ['1:1', '3:4', '4:3', '16:9', '9:16', '2:3', '3:2', '21:9']

/** Video duration presets → frame counts (docs: 8n + 1, ≤ 441, @24fps). */
const DURATIONS = ['3s', '5s', '10s', '18s']
const DURATION_FRAMES: Record<string, number> = { '3s': 81, '5s': 121, '10s': 241, '18s': 441 }
const VIDEO_FRAME_RATE = 24

const VIDEO_RESOLUTIONS = ['480p', '720p', '1080p']
const VIDEO_RATIOS = ['16:9', '9:16', '1:1', '4:3', '3:4']

/** Resolution + ratio → width/height; the API maps to the nearest tier. */
const VIDEO_SIZES: Record<string, Record<string, [number, number]>> = {
  '480p': { '16:9': [832, 448], '9:16': [448, 832], '1:1': [512, 512], '4:3': [640, 480], '3:4': [480, 640] },
  '720p': { '16:9': [1280, 720], '9:16': [720, 1280], '1:1': [720, 720], '4:3': [960, 720], '3:4': [720, 960] },
  '1080p': { '16:9': [1920, 1080], '9:16': [1080, 1920], '1:1': [1080, 1080], '4:3': [1440, 1080], '3:4': [1080, 1440] },
}

const MAX_IMAGES = 4
const MAX_FILE_BYTES = 8 * 1024 * 1024
const MIN_KEYFRAMES = 2
const MAX_KEYFRAMES = 4

const POLL_INTERVAL_MS = 4_000
const POLL_DEADLINE_MS = 30 * 60 * 1_000

const IMAGE_MODES: Mode[] = ['t2i', 'i2i', 'multi']
const VIDEO_MODES: Mode[] = ['t2v', 'i2v', 'keyframes']

const MODE_HINTS: Record<Mode, string> = {
  t2i: 'agnesModeT2iHint',
  i2i: 'agnesModeI2iHint',
  multi: 'agnesModeMultiHint',
  t2v: 'agnesModeT2vHint',
  i2v: 'agnesModeI2vHint',
  keyframes: 'agnesModeKeyframesHint',
}

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

/** True when a status payload carries a key source the UI understands. */
function readKeyStatus(body: { configured?: unknown; source?: unknown }): AgnesKeyStatus {
  return {
    configured: body.configured === true,
    source: body.source === 'env' || body.source === 'session' ? body.source : 'none',
  }
}

function readResult(body: unknown): AgnesResult {
  const result = (body ?? {}) as Partial<AgnesResult>
  return {
    ok: result.ok === true,
    url: typeof result.url === 'string' ? result.url : undefined,
    b64_json: typeof result.b64_json === 'string' ? result.b64_json : undefined,
    source: result.source === 'env' || result.source === 'session' ? result.source : undefined,
    error: typeof result.error === 'string' ? result.error : undefined,
  }
}

function readVideoTask(value: unknown): AgnesVideoTask | undefined {
  const task = (value ?? {}) as Record<string, unknown>
  if (typeof task.videoId !== 'string') return undefined
  const status = typeof task.status === 'string' ? task.status : 'queued'
  return {
    videoId: task.videoId,
    status: status === 'in_progress' || status === 'completed' || status === 'failed' ? status : 'queued',
    progress: typeof task.progress === 'number' && Number.isFinite(task.progress) ? task.progress : 0,
    seconds: typeof task.seconds === 'string' ? task.seconds : null,
    size: typeof task.size === 'string' ? task.size : null,
    error: typeof task.error === 'string' ? task.error : null,
  }
}

interface VideoCreateResult {
  ok: boolean
  task?: AgnesVideoTask
  source?: 'env' | 'session'
  error?: string
}

function readVideoCreate(body: unknown): VideoCreateResult {
  const result = (body ?? {}) as Record<string, unknown>
  return {
    ok: result.ok === true,
    task: typeof result.task === 'object' && result.task !== null ? readVideoTask(result.task) : undefined,
    source: result.source === 'env' || result.source === 'session' ? result.source : undefined,
    error: typeof result.error === 'string' ? result.error : undefined,
  }
}

interface VideoPollResult {
  ok: boolean
  task?: AgnesVideoTask
  url?: string | null
  error?: string
}

function readVideoPoll(body: unknown): VideoPollResult {
  const result = (body ?? {}) as Record<string, unknown>
  return {
    ok: result.ok === true,
    task: typeof result.task === 'object' && result.task !== null ? readVideoTask(result.task) : undefined,
    url: typeof result.url === 'string' ? result.url : null,
    error: typeof result.error === 'string' ? result.error : undefined,
  }
}

export function AgnesSection({ t }: AgnesSectionProps): ReactElement {
  const [keyInput, setKeyInput] = useState('')
  const [keyStatus, setKeyStatus] = useState<AgnesKeyStatus | null>(null)
  const [keyFlash, setKeyFlash] = useState<string | null>(null)
  const [mode, setMode] = useState<Mode>('t2i')
  const [prompt, setPrompt] = useState('')
  const [images, setImages] = useState<string[]>([])
  const [size, setSize] = useState('1K')
  const [ratio, setRatio] = useState('1:1')
  const [duration, setDuration] = useState('5s')
  const [resolution, setResolution] = useState('720p')
  const [videoRatio, setVideoRatio] = useState('16:9')
  const [negativePrompt, setNegativePrompt] = useState('')
  const [imageUrl, setImageUrl] = useState('')
  const [keyframeUrls, setKeyframeUrls] = useState<string[]>(['', ''])
  const [phase, setPhase] = useState<Phase>('idle')
  const [result, setResult] = useState<AgnesResult | null>(null)
  const [task, setTask] = useState<AgnesVideoTask | null>(null)
  const [videoUrl, setVideoUrl] = useState<string | null>(null)
  const [videoSource, setVideoSource] = useState<'env' | 'session' | undefined>(undefined)
  const [progress, setProgress] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const fileRef = useRef<HTMLInputElement | null>(null)
  const mountedRef = useRef(true)

  const isVideoMode = mode === 't2v' || mode === 'i2v' || mode === 'keyframes'
  const busy = phase === 'working' || phase === 'polling'

  const refreshKeyStatus = useCallback(async (): Promise<void> => {
    try {
      const response = await fetch('/dsh-market/agnes/status', { cache: 'no-store' })
      setKeyStatus(readKeyStatus(await response.json() as { configured?: unknown; source?: unknown }))
    } catch {
      setKeyStatus({ configured: false, source: 'none' })
    }
  }, [])

  useEffect(() => {
    void refreshKeyStatus()
    return () => { mountedRef.current = false }
  }, [refreshKeyStatus])

  const onSaveKey = useCallback(() => {
    setKeyFlash(null)
    void (async () => {
      try {
        const response = await fetch('/dsh-market/agnes/key', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ apiKey: keyInput }),
        })
        const body = (await response.json()) as { ok?: boolean; source?: string; error?: string }
        if (body.ok !== true) { setError(body.error ?? t('agnesFailed')); return }
        setKeyInput('')
        setKeyFlash(t('agnesKeySaved'))
        setKeyStatus(readKeyStatus({ configured: true, source: body.source }))
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause))
      }
    })()
  }, [keyInput, t])

  const onPickFiles = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    const files = event.target.files
    if (files === null) return
    setError(null)
    for (const file of Array.from(files)) {
      if (images.length >= MAX_IMAGES) break
      if (file.size > MAX_FILE_BYTES) { setError(t('agnesImageTooLarge')); continue }
      const reader = new FileReader()
      reader.onload = () => {
        const value = String(reader.result)
        if (value !== '') setImages(current => [...current, value].slice(0, MAX_IMAGES))
      }
      reader.readAsDataURL(file)
    }
    event.target.value = ''
  }, [images.length, t])

  const runVideo = useCallback(async (keyframes: string[] | undefined): Promise<void> => {
    setPhase('working')
    setResult(null)
    setVideoUrl(null)
    setTask(null)
    setProgress(0)
    const [width, height] = VIDEO_SIZES[resolution][videoRatio]
    try {
      // Task creation is a quick exchange; the generation itself runs
      // server-side afterwards and is tracked by polling.
      const response = await fetch('/dsh-market/agnes/video', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          prompt,
          numFrames: DURATION_FRAMES[duration],
          frameRate: VIDEO_FRAME_RATE,
          width,
          height,
          ...(mode === 'i2v' ? { image: imageUrl.trim() } : {}),
          ...(keyframes !== undefined ? { keyframes } : {}),
          ...(negativePrompt.trim() !== '' ? { negativePrompt: negativePrompt.trim() } : {}),
        }),
      })
      const created = readVideoCreate(await response.json() as unknown)
      if (created.ok !== true || created.task === undefined) {
        setError(created.error ?? t('agnesFailed'))
        setPhase('failed')
        return
      }
      const createdTask = created.task
      setTask(createdTask)
      setVideoSource(created.source)
      setPhase('polling')
      const deadline = Date.now() + POLL_DEADLINE_MS
      while (mountedRef.current && Date.now() < deadline) {
        await sleep(POLL_INTERVAL_MS)
        const polled = readVideoPoll(await (
          await fetch(`/dsh-market/agnes/video/result?videoId=${encodeURIComponent(createdTask.videoId)}`)
        ).json() as unknown)
        if (polled.ok !== true || polled.task === undefined) {
          setError(polled.error ?? t('agnesFailed'))
          setPhase('failed')
          return
        }
        const polledTask = polled.task
        setTask(polledTask)
        setProgress(polledTask.progress)
        if (polledTask.status === 'completed') {
          setVideoUrl(polled.url ?? null)
          setPhase('done')
          return
        }
        if (polledTask.status === 'failed') {
          setError(polledTask.error ?? t('agnesVideoFailed'))
          setPhase('failed')
          return
        }
      }
      if (mountedRef.current) {
        setError(t('agnesVideoTimedOut'))
        setPhase('failed')
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
      setPhase('failed')
    }
  }, [duration, imageUrl, mode, negativePrompt, prompt, resolution, t, videoRatio])

  const onGenerate = useCallback(() => {
    setError(null)
    // The button is disabled while the prompt or key is missing; what stays
    // reachable through a click is the input requirement per mode.
    if (mode === 'i2i' && images.length < 1) { setError(t('agnesImageNeed')); return }
    if (mode === 'multi' && images.length < 2) { setError(t('agnesImageNeedMulti')); return }
    if (mode === 'i2v' && imageUrl.trim() === '') { setError(t('agnesVideoImageNeed')); return }
    if (mode === 'keyframes') {
      const urls = keyframeUrls.map(value => value.trim()).filter(value => value !== '')
      if (urls.length < MIN_KEYFRAMES) { setError(t('agnesVideoKeyframesNeed')); return }
      void runVideo(urls)
      return
    }
    if (isVideoMode) {
      void runVideo(undefined)
      return
    }
    setPhase('working')
    setResult(null)
    void (async () => {
      try {
        const response = await fetch('/dsh-market/agnes/generate', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            prompt,
            size,
            ratio,
            ...(images.length > 0 ? { images } : {}),
          }),
        })
        const body = await response.json() as unknown
        const parsed = readResult(body)
        if (parsed.ok !== true) {
          setError(parsed.error ?? t('agnesFailed'))
          setPhase('failed')
          return
        }
        setResult(parsed)
        setPhase('done')
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause))
        setPhase('failed')
      }
    })()
  }, [imageUrl, images.length, isVideoMode, keyframeUrls, mode, prompt, ratio, runVideo, size, t])

  const imageSrc = result?.url ?? (result?.b64_json !== undefined ? `data:image/png;base64,${result.b64_json}` : null)
  const inputRow = images.map((dataUri, index) =>
    h('div', { className: css.agnesThumb, key: `${index}-${dataUri.slice(0, 40)}` },
      h('img', { className: css.agnesThumbImg, src: dataUri, alt: '' }),
      h('button', {
        type: 'button',
        className: css.agnesThumbX,
        title: t('agnesRemoveImage'),
        onClick: () => { setImages(current => current.filter((_, i) => i !== index)) },
      }, '×'),
    ),
  )
  const keyframeRows = keyframeUrls.map((value, index) =>
    h('div', { className: css.agnesKeyframeRow, key: index },
      h(Input, {
        className: css.agnesUrlInput,
        placeholder: t('agnesVideoKeyframePh'),
        value,
        disabled: busy,
        onChange: (event: ChangeEvent<HTMLInputElement>) => {
          setKeyframeUrls(current => current.map((item, i) => i === index ? event.target.value : item))
        },
      }),
      keyframeUrls.length > MIN_KEYFRAMES
        ? h('button', {
            type: 'button',
            className: css.agnesThumbX,
            title: t('agnesRemoveImage'),
            onClick: () => { setKeyframeUrls(current => current.filter((_, i) => i !== index)) },
          }, '×')
        : null,
    ),
  )
  const actionLabel = isVideoMode
    ? busy
      ? phase === 'working' ? t('agnesVideoCreating') : t('agnesVideoGenerating')
      : t('agnesVideoGenerate')
    : busy ? t('agnesGenerating') : t('agnesGenerate')

  return h('div', { className: css.agnes },
    h('div', { className: css.agnesHead },
      h('h2', { className: css.agnesTitle }, t('agnesNav')),
      h('p', { className: css.agnesSub }, t('agnesDesc')),
    ),

    // ---- API key --------------------------------------------------------
    h('div', { className: css.agnesCard },
      h('div', { className: css.agnesRow },
        h('div', { className: css.agnesLabelBox },
          h('div', { className: css.agnesLabel }, t('agnesKeyLabel')),
          h('div', { className: css.agnesHint }, t('agnesKeyHint')),
          keyStatus !== null
            ? h('div', { className: css.agnesKeyState },
                keyStatus.configured
                  ? h('span', { className: css.agnesKeyOn }, t(keyStatus.source === 'env' ? 'agnesKeyStateEnv' : 'agnesKeyStateSession'))
                  : h('span', { className: css.agnesKeyOff }, t('agnesKeyStateNone')),
                keyFlash !== null ? h('span', { className: css.agnesKeyFlash }, keyFlash) : null,
              )
            : null,
        ),
        h('div', { className: css.agnesKeyActions },
          h(Input, {
            type: 'password',
            className: css.agnesKeyInput,
            placeholder: t('agnesKeyPh'),
            value: keyInput,
            onChange: (event: ChangeEvent<HTMLInputElement>) => { setKeyInput(event.target.value) },
          }),
          h(Button, {
            variant: 'outline',
            size: 'sm',
            disabled: keyInput.trim() === '' && keyStatus?.source !== 'session',
            onClick: onSaveKey,
          }, keyInput.trim() === '' ? t('agnesKeyClear') : t('agnesKeySave')),
        ),
      ),
    ),

    // ---- mode + prompt + inputs -----------------------------------------
    h('div', { className: css.agnesCard },
      h('div', { className: css.agnesGroups },
        h('div', { className: css.agnesGroup },
          h('span', { className: css.agnesGroupLabel }, t('agnesModeGroupImage')),
          h('div', { className: css.agnesModes },
            IMAGE_MODES.map(id => h('button', {
              key: id,
              type: 'button',
              className: mode === id ? `${css.viewBtn} ${css.viewOn}` : css.viewBtn,
              onClick: () => {
                setMode(id)
                setResult(null)
                setVideoUrl(null)
                setTask(null)
                setError(null)
                setPhase('idle')
              },
            }, t(id === 't2i' ? 'agnesModeT2i' : id === 'i2i' ? 'agnesModeI2i' : 'agnesModeMulti'))),
          ),
        ),
        h('div', { className: css.agnesGroup },
          h('span', { className: css.agnesGroupLabel }, t('agnesModeGroupVideo')),
          h('div', { className: css.agnesModes },
            VIDEO_MODES.map(id => h('button', {
              key: id,
              type: 'button',
              className: mode === id ? `${css.viewBtn} ${css.viewOn}` : css.viewBtn,
              onClick: () => {
                setMode(id)
                setResult(null)
                setVideoUrl(null)
                setTask(null)
                setError(null)
                setPhase('idle')
              },
            }, t(id === 't2v' ? 'agnesModeT2v' : id === 'i2v' ? 'agnesModeI2v' : 'agnesModeKeyframes'))),
          ),
        ),
      ),
      h('div', { className: css.agnesHint }, t(MODE_HINTS[mode])),
      h('textarea', {
        className: css.agnesPrompt,
        placeholder: t('agnesPromptPh'),
        value: prompt,
        disabled: busy,
        rows: 3,
        onChange: (event: ChangeEvent<HTMLTextAreaElement>) => { setPrompt(event.target.value) },
      }),
      mode === 'i2i' || mode === 'multi'
        ? h('div', { className: css.agnesInputs },
            h('div', { className: css.agnesThumbs }, inputRow),
            images.length >= MAX_IMAGES ? null : h('div', { className: css.agnesAddWrap },
              h('input', {
                ref: fileRef,
                type: 'file',
                accept: 'image/*',
                multiple: true,
                className: css.hiddenFile,
                onChange: onPickFiles,
              }),
              h(Button, {
                variant: 'outline',
                size: 'sm',
                disabled: busy,
                onClick: () => { fileRef.current?.click() },
              }, t('agnesAddImage')),
              h('span', { className: css.agnesHint }, t('agnesImageMax').replace('{0}', String(MAX_IMAGES))),
            ),
          )
        : null,
      mode === 'i2v'
        ? h('div', { className: css.agnesInputs },
            h(Input, {
              className: css.agnesUrlInput,
              placeholder: t('agnesVideoImageUrlPh'),
              value: imageUrl,
              disabled: busy,
              onChange: (event: ChangeEvent<HTMLInputElement>) => { setImageUrl(event.target.value) },
            }),
            h('span', { className: css.agnesHint }, t('agnesVideoUrlHint')),
          )
        : null,
      mode === 'keyframes'
        ? h('div', { className: css.agnesInputs },
            h('div', { className: css.agnesKeyframes }, keyframeRows),
            keyframeUrls.length < MAX_KEYFRAMES
              ? h('div', { className: css.agnesAddWrap },
                  h(Button, {
                    variant: 'outline',
                    size: 'sm',
                    disabled: busy,
                    onClick: () => { setKeyframeUrls(current => [...current, '']) },
                  }, t('agnesVideoAddKeyframe')),
                  h('span', { className: css.agnesHint }, t('agnesVideoKeyframesMax').replace('{0}', String(MAX_KEYFRAMES))),
                )
              : null,
          )
        : null,
      isVideoMode
        ? h('input', {
            className: css.agnesPrompt,
            placeholder: t('agnesVideoNegativePh'),
            value: negativePrompt,
            disabled: busy,
            onChange: (event: ChangeEvent<HTMLInputElement>) => { setNegativePrompt(event.target.value) },
          })
        : null,
      isVideoMode
        ? h('div', { className: css.agnesParams },
            h('label', { className: css.agnesParam },
              t('agnesVideoDuration'),
              h('select', {
                className: css.assignSelect,
                value: duration,
                disabled: busy,
                onChange: (event: ChangeEvent<HTMLSelectElement>) => { setDuration(event.target.value) },
              }, DURATIONS.map(value => h('option', { key: value, value }, value))),
            ),
            h('label', { className: css.agnesParam },
              t('agnesVideoResolution'),
              h('select', {
                className: css.assignSelect,
                value: resolution,
                disabled: busy,
                onChange: (event: ChangeEvent<HTMLSelectElement>) => { setResolution(event.target.value) },
              }, VIDEO_RESOLUTIONS.map(value => h('option', { key: value, value }, value))),
            ),
            h('label', { className: css.agnesParam },
              t('agnesRatio'),
              h('select', {
                className: css.assignSelect,
                value: videoRatio,
                disabled: busy,
                onChange: (event: ChangeEvent<HTMLSelectElement>) => { setVideoRatio(event.target.value) },
              }, VIDEO_RATIOS.map(value => h('option', { key: value, value }, value))),
            ),
            h('span', { className: css.agnesHint }, t('agnesVideoSizeHint')),
            h('div', { className: css.grow }),
            h(Button, {
              variant: 'primary',
              size: 'md',
              disabled: busy || prompt.trim() === '' || keyStatus?.configured !== true,
              icon: busy ? h('span', { className: css.spin }, h(IconLoadingOutline16, { size: 16 })) : undefined,
              onClick: onGenerate,
            }, actionLabel),
          )
        : h('div', { className: css.agnesParams },
            h('label', { className: css.agnesParam },
              t('agnesSize'),
              h('select', {
                className: css.assignSelect,
                value: size,
                disabled: busy,
                onChange: (event: ChangeEvent<HTMLSelectElement>) => { setSize(event.target.value) },
              }, SIZES.map(value => h('option', { key: value, value }, value))),
            ),
            h('label', { className: css.agnesParam },
              t('agnesRatio'),
              h('select', {
                className: css.assignSelect,
                value: ratio,
                disabled: busy,
                onChange: (event: ChangeEvent<HTMLSelectElement>) => { setRatio(event.target.value) },
              }, RATIOS.map(value => h('option', { key: value, value }, value))),
            ),
            h('span', { className: css.agnesHint }, t('agnesSizeHint')),
            h('div', { className: css.grow }),
            h(Button, {
              variant: 'primary',
              size: 'md',
              disabled: busy || prompt.trim() === '' || keyStatus?.configured !== true,
              icon: busy ? h('span', { className: css.spin }, h(IconLoadingOutline16, { size: 16 })) : undefined,
              onClick: onGenerate,
            }, actionLabel),
          ),
      busy && !isVideoMode ? h('div', { className: css.agnesHint }, t('agnesGeneratingHint')) : null,
      phase === 'polling'
        ? h('div', { className: css.agnesPoll },
            h('div', { className: css.agnesProgress },
              h('div', { className: css.agnesProgressBar, style: { width: `${progress}%` } }),
            ),
            h('span', { className: css.agnesHint }, t('agnesVideoPolling').replace('{0}', String(progress))),
            task?.size !== null && task?.size !== undefined
              ? h('span', { className: css.agnesHint }, `${task.size}${task.seconds !== null ? ` · ${task.seconds}s` : ''}`)
              : null,
          )
        : null,
      error !== null ? h('div', { className: css.err }, error) : null,
    ),

    // ---- image result ---------------------------------------------------
    imageSrc !== null && phase === 'done'
      ? h('div', { className: css.agnesCard },
          h('img', { className: css.agnesResult, src: imageSrc, alt: '' }),
          h('div', { className: css.agnesResultBar },
            result?.url !== undefined
              ? h('a', {
                  className: css.src,
                  href: result.url,
                  target: '_blank',
                  rel: 'noopener noreferrer',
                }, t('agnesOpenOriginal'))
              : null,
            result?.b64_json !== undefined
              ? h('a', {
                  className: css.src,
                  href: `data:image/png;base64,${result.b64_json}`,
                  download: `agnes-image-${Date.now()}.png`,
                }, t('agnesDownload'))
              : null,
            result?.source !== undefined
              ? h('span', { className: css.agnesHint }, t(result.source === 'env' ? 'agnesKeyStateEnv' : 'agnesKeyStateSession'))
              : null,
          ),
        )
      : null,

    // ---- video result ---------------------------------------------------
    videoUrl !== null && phase === 'done'
      ? h('div', { className: css.agnesCard },
          h('video', { className: css.agnesResultVideo, src: videoUrl, controls: true }),
          h('div', { className: css.agnesResultBar },
            h('a', {
              className: css.src,
              href: videoUrl,
              target: '_blank',
              rel: 'noopener noreferrer',
            }, t('agnesVideoOpen')),
            h('a', {
              className: css.src,
              href: videoUrl,
              download: `agnes-video-${Date.now()}.mp4`,
            }, t('agnesVideoDownload')),
            task?.size !== null && task?.size !== undefined
              ? h('span', { className: css.agnesHint }, `${task.size}${task.seconds !== null ? ` · ${task.seconds}s` : ''}`)
              : null,
            videoSource !== undefined
              ? h('span', { className: css.agnesHint }, t(videoSource === 'env' ? 'agnesKeyStateEnv' : 'agnesKeyStateSession'))
              : null,
          ),
        )
      : null,
  )
}