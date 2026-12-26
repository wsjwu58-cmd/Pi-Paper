import { t as uiText, useUiLanguage } from '@/lib/i18n'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Clapperboard } from 'lucide-react'
import type { GenerationModality, GenerationProgressInput, NodeActivity } from './generation-progress'
import { formatElapsedSeconds, getElapsedSeconds } from './generation-progress'
import {
  AudioNodeIcon,
  ImageNodeIcon,
  TextNodeIcon,
  VideoNodeIcon,
  type NodeIconComponent,
} from './NodeTypeIcons'

const modalityMeta: Record<GenerationModality, { label: string; Icon: NodeIconComponent }> = {
  text: { label: '文本生成', Icon: TextNodeIcon },
  image: { label: '图片生成', Icon: ImageNodeIcon },
  video: { label: '视频生成', Icon: VideoNodeIcon },
  audio: { label: '音频生成', Icon: AudioNodeIcon },
  compose: { label: '视频合成', Icon: Clapperboard },
}

type ProgressProps = Pick<GenerationProgressInput, 'modality' | 'startedAt' | 'references'> & {
  status: GenerationProgressInput['status'] | NodeActivity
}

export function GenerationProgress({ status, modality, startedAt, references = [] }: ProgressProps) {
  useUiLanguage()
  const rootRef = useRef<HTMLDivElement>(null)
  const [visible, setVisible] = useState(false)
  const [now, setNow] = useState(() => Date.now())
  const meta = modalityMeta[modality]
  const elapsed = useMemo(() => {
    const seconds = getElapsedSeconds(startedAt, now)
    return seconds == null ? null : formatElapsedSeconds(seconds)
  }, [now, startedAt])
  const previews = references.filter((reference) => Boolean(reference.src)).slice(0, 4)
  const stateLabel = {
    submitting: uiText("提交中"),
    executing: uiText("执行中"),
    queued: startedAt ? uiText("排队中") : uiText("提交中"),
    running: startedAt ? uiText("生成中") : uiText("读取任务状态"),
  }[status]

  useEffect(() => {
    const element = rootRef.current
    if (!element) return
    if (typeof IntersectionObserver === 'undefined') {
      setVisible(true)
      return
    }
    const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting))
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    if (!visible || !startedAt) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [visible, startedAt])

  return (
    <div
      ref={rootRef}
      className={`vp-generation-progress vp-generation-progress--${status} vp-generation-progress--references-${Math.min(previews.length, 4)}${visible ? ' vp-generation-progress--visible' : ''}`}
      role="status"
      aria-label={uiText("{0}，{1}{2}", { 0: uiText(meta.label), 1: stateLabel, 2: elapsed ? uiText("，已用时 {0}", { 0: elapsed }) : '' })}
      data-has-reference={previews.length > 0 ? 'true' : 'false'}
    >
      <div className="vp-generation-progress__media" aria-hidden="true">
        {previews.map((reference, index) => (
          reference.type === 'video' ? (
            <video
              key={`${reference.src}-${index}`}
              src={reference.src}
              poster={reference.poster}
              muted
              playsInline
              preload={visible ? 'metadata' : 'none'}
              className="vp-generation-progress__reference"
            />
          ) : (
            <img
              key={`${reference.src}-${index}`}
              src={reference.src}
              alt={reference.alt ?? ''}
              loading="lazy"
              className="vp-generation-progress__reference"
            />
          )
        ))}
      </div>
      <div className="vp-generation-progress__particles" aria-hidden="true">
        <span />
        <span />
        <span />
      </div>
      <div className="vp-generation-progress__scan" aria-hidden="true" />
      <meta.Icon className="vp-generation-progress__icon" size={52} strokeWidth={1.65} aria-hidden="true" />
      <span className="vp-generation-progress__state">
        {stateLabel}
      </span>
      {elapsed && <span className="vp-generation-progress__elapsed">{uiText("已用时 {0}", { 0: elapsed })}</span>}
    </div>
  )
}
