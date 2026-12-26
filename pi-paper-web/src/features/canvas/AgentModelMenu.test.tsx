import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import type { DesktopAgentModel } from '@/desktop/desktop-bridge'
import { AgentModelIcon, AgentModelMenu, ThinkingControl } from './AgentModelMenu'

const model: DesktopAgentModel = {
  id: 'local-binding', providerId: 'google', apiModelId: 'gemini-3.8-flash', modelType: 'text',
  displayName: 'Gemini 3.8 Flash', name: 'Gemini', enabled: true, implemented: true, inputModes: ['text'],
  contextWindow: 1048576, maxTokens: 65536, thinkingLevels: ['low', 'medium', 'high'],
}
const actions = { onNavigate: vi.fn(), onDismiss: vi.fn(), onConfigure: vi.fn() }

describe('Agent model menu', () => {
  it('starts with the active model and exposes only supported thinking levels plus default', () => {
    const html = renderToStaticMarkup(<AgentModelMenu {...actions} current={model} list={false}
      adapter={{ thinkingLevel: 'high', onSelectThinkingLevel: vi.fn() }} />)
    expect(html).toContain(model.displayName)
    expect(html).toContain('aria-valuetext="高"')
    expect(html).toContain('max="3"')
    expect(html).toContain('value="3"')
    expect(html).not.toContain('vp-model-choices')
    const fixed = renderToStaticMarkup(<ThinkingControl model={{ ...model, thinkingLevels: [] }} onChange={vi.fn()} />)
    expect(fixed).not.toContain('type="range"')
    expect(fixed).toContain('默认思考设置')
  })

  it('distinguishes model limits from local budgets and marks only the current model', () => {
    const alternate: DesktopAgentModel = { ...model, id: 'alternate', contextWindow: 1000, maxTokens: 8192,
      contextMetadataStatus: 'application-budget', maxTokensMetadataStatus: 'application-cap' }
    const html = renderToStaticMarkup(<AgentModelMenu {...actions} current={model} list adapter={{ modelOptions: [model, alternate] }} />)
    expect(html.match(/aria-checked="true"/g)).toHaveLength(1)
    expect(html).toContain('1.05M')
    expect(html).not.toContain('· 1K')
    expect(html).toContain('最大输出 65.5K Token')
    expect(html).toContain('应用输出上限 8.2K Token')
    expect(html).not.toContain('local-binding')
  })

  it('keeps configuration accessible when the current binding is missing', () => {
    const html = renderToStaticMarkup(<AgentModelMenu {...actions} adapter={{}} list={false} />)
    expect(html).toContain('自定义配置')
    expect(html).not.toContain('type="range"')
  })

  it.each(['google', 'anthropic', 'xai', 'openai', 'agnes'])('uses a local, unframed %s mark', providerId => {
    const html = renderToStaticMarkup(<AgentModelIcon model={{ ...model, providerId }} />)
    expect(html).toContain(`data-brand="${providerId}"`)
    expect(html).not.toMatch(/bg-white|border|https?:\/\//)
    if (['google', 'anthropic', 'xai'].includes(providerId)) expect(html).toContain('<svg')
  })
})
