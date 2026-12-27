import { useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { t as uiText, type UiLanguage } from '@/lib/i18n'

const sampleRate = 16_000
const maxSeconds = 60
type Phase = 'idle' | 'requesting' | 'recording' | 'transcribing'
type Capture = {
  stream?: MediaStream
  recorder?: MediaRecorder
  worker?: Worker
  timer?: number
  timeout?: number
}

export function insertDictation(draft: string, start: number, end: number, text: string) {
  const left = draft.slice(0, start)
  const right = draft.slice(end)
  const before = /[a-z0-9]$/i.test(left) && /^[a-z0-9]/i.test(text) ? ' ' : ''
  const after = /[a-z0-9.!?]$/i.test(text) && /^[a-z0-9]/i.test(right) ? ' ' : ''
  const prefix = left + before + text
  return { value: prefix + after + right, cursor: prefix.length }
}

function release(capture: Capture) {
  window.clearInterval(capture.timer)
  window.clearTimeout(capture.timeout)
  if (capture.recorder?.state === 'recording') capture.recorder.stop()
  capture.stream?.getTracks().forEach(track => track.stop())
  capture.worker?.terminate()
}

function stop(capture: Capture) {
  if (capture.recorder?.state !== 'recording') return
  capture.recorder.stop()
  capture.stream?.getTracks().forEach(track => track.stop())
  window.clearInterval(capture.timer)
}

export function useAgentDictation(
  enabled: boolean, session: string | number | null, language: UiLanguage,
  field: RefObject<HTMLTextAreaElement | null>, onChange: (value: string) => void,
) {
  const current = useRef<Capture | null>(null)
  const [phase, setPhase] = useState<Phase>('idle')
  const [seconds, setSeconds] = useState(0)
  const [error, setError] = useState('')
  const active = phase !== 'idle'

  const cancel = () => {
    if (current.current) release(current.current)
    current.current = null
    setPhase('idle')
    setError('')
  }
  useLayoutEffect(() => {
    setPhase('idle')
    setError('')
    return () => {
      if (current.current) release(current.current)
      current.current = null
    }
  }, [enabled, session])
  useLayoutEffect(() => {
    if (!active) return
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      cancel()
    }
    document.addEventListener('keydown', escape, true)
    return () => document.removeEventListener('keydown', escape, true)
  }, [active])

  async function start() {
    const textarea = field.current
    if (!enabled || !textarea || current.current) return
    const { value, selectionStart, selectionEnd } = textarea
    const capture: Capture = {}
    current.current = capture
    setError('')
    setPhase('requesting')
    const fail = (message: string) => {
      if (current.current !== capture) return
      cancel()
      setError(message)
    }
    const recognitionError = () => fail(uiText('本地语音识别失败，请重试。'))
    const noSpeech = () => fail(uiText('没有听清，请靠近麦克风再试一次。'))
    try {
      capture.stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, noiseSuppression: true, echoCancellation: true }, video: false,
      })
      if (current.current !== capture) return release(capture)
      const recorder = capture.recorder = new MediaRecorder(capture.stream)
      const worker = capture.worker = new Worker(new URL('./agentDictation.worker.ts', import.meta.url), { type: 'module' })
      worker.onerror = recognitionError
      worker.onmessage = ({ data }) => {
        if (current.current !== capture) return
        if (data.error) return recognitionError()
        if (!data.text) return noSpeech()
        if (field.current !== textarea || textarea.value !== value) return fail(uiText('草稿已变化，听写内容未插入。'))
        const result = insertDictation(value, selectionStart, selectionEnd, data.text)
        cancel()
        onChange(result.value)
        requestAnimationFrame(() => {
          if (textarea.isConnected && textarea.value === result.value) {
            textarea.focus()
            textarea.setSelectionRange(result.cursor, result.cursor)
          }
        })
      }
      const chunks: Blob[] = []
      recorder.ondataavailable = event => { if (event.data.size) chunks.push(event.data) }
      const interrupted = () => fail(uiText('录音中断，请检查麦克风。'))
      recorder.onerror = interrupted
      capture.stream.getAudioTracks().forEach(track => { track.onended = interrupted })
      recorder.onstop = async () => {
        if (current.current !== capture) return
        window.clearInterval(capture.timer)
        capture.stream?.getTracks().forEach(track => track.stop())
        setPhase('transcribing')
        capture.timeout = window.setTimeout(recognitionError, 90_000)
        try {
          if (!chunks.length) return noSpeech()
          const context = new OfflineAudioContext(1, 1, sampleRate)
          const buffer = await context.decodeAudioData(await new Blob(chunks).arrayBuffer())
          if (current.current !== capture) return
          const samples = buffer.getChannelData(0).slice(0, sampleRate * maxSeconds)
          // Avoid Whisper inventing a transcript for silence or accidental clicks.
          if (samples.length < sampleRate / 4 || !samples.some(v => Math.abs(v) > 0.008)) return noSpeech()
          worker.postMessage({ samples, language }, [samples.buffer])
        } catch { recognitionError() }
      }
      recorder.start(1000)
      setPhase('recording')
      setSeconds(0)
      const started = performance.now()
      capture.timer = window.setInterval(() => {
        const duration = Math.floor((performance.now() - started) / 1000)
        setSeconds(duration)
        if (duration >= maxSeconds) stop(capture)
      }, 250)
    } catch (cause) {
      fail(cause instanceof DOMException && cause.name === 'NotAllowedError'
        ? uiText('请在系统隐私设置中允许 Pi-Paper 使用麦克风。')
        : uiText('无法启动录音，请检查麦克风。'))
    }
  }

  return { phase, active, seconds, error, cancel, toggle() {
    if (!current.current) void start()
    else if (phase === 'recording') stop(current.current)
    else cancel()
  } }
}
