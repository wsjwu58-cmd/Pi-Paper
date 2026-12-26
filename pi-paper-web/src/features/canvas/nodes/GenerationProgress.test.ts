import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { GenerationProgress } from './GenerationProgress'
import {
  formatElapsedSeconds,
  getElapsedSeconds,
  resolveGenerationProgressStatus,
} from './generation-progress'

describe('generation progress task state', () => {
  it.each([
    ['text', '文本生成'],
    ['image', '图片生成'],
    ['video', '视频生成'],
    ['audio', '音频生成'],
    ['compose', '视频合成'],
  ] as const)('renders the active %s preview with an accessible status and a real task clock', (modality, label) => {
    const markup = renderToStaticMarkup(createElement(GenerationProgress, {
      modality, status: 'running', startedAt: new Date().toISOString(),
    }))
    expect(markup).toContain('role="status"')
    expect(markup).toContain(label)
    expect(markup).toContain('vp-generation-progress__icon')
    expect(markup).toContain('vp-generation-progress__elapsed')
    expect(markup).toContain('vp-generation-progress__particles')
    expect(markup).toContain('vp-generation-progress__scan')
  })

  it.each(['executing', 'submitting'] as const)('does not invent elapsed time while %s', (status) => {
    const markup = renderToStaticMarkup(createElement(GenerationProgress, { modality: 'video', status }))
    expect(markup).toContain(status === 'executing' ? '执行中' : '提交中')
    expect(markup).not.toContain('vp-generation-progress__elapsed')
  })

  it('shows only real queued and running task states', () => {
    expect(resolveGenerationProgressStatus('queued', 'queued', 'task-1', 'task-1')).toBe('queued')
    expect(resolveGenerationProgressStatus('running', 'running', 'task-1', 'task-1')).toBe('running')
    expect(resolveGenerationProgressStatus('succeeded', 'running', 'task-1', 'task-1')).toBeNull()
    expect(resolveGenerationProgressStatus('failed', 'running', 'task-1', 'task-1')).toBeNull()
    expect(resolveGenerationProgressStatus('cancelled', 'cancelled', 'task-1', 'task-1')).toBeNull()
    expect(resolveGenerationProgressStatus('running', 'cancelled', 'task-1', 'task-1')).toBe('running')
    expect(resolveGenerationProgressStatus('running', 'failed', 'task-1', 'task-2')).toBeNull()
    expect(resolveGenerationProgressStatus('running', 'cancelled', 'task-1', 'task-2')).toBeNull()
  })

  it('computes elapsed time from the task timestamp without going below zero', () => {
    expect(getElapsedSeconds('2026-10-04T00:00:00.000Z', Date.parse('2026-10-04T00:00:08.900Z'))).toBe(8)
    expect(getElapsedSeconds('2026-10-04T00:00:10.000Z', Date.parse('2026-10-04T00:00:08.000Z'))).toBe(0)
    expect(getElapsedSeconds(undefined, 100)).toBeNull()
    expect(getElapsedSeconds('invalid-date', 100)).toBeNull()
  })

  it('formats elapsed seconds as minute or hour durations', () => {
    expect(formatElapsedSeconds(0)).toBe('00:00')
    expect(formatElapsedSeconds(74)).toBe('01:14')
    expect(formatElapsedSeconds(3661)).toBe('01:01:01')
  })
})
