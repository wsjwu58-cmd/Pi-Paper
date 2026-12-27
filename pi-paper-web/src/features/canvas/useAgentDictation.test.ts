import { describe, expect, it } from 'vitest'
import { insertDictation } from './useAgentDictation'

describe('local Agent dictation', () => {
  it('replaces only the selected text and places the cursor after the transcript', () => {
    expect(insertDictation('画小狗。', 1, 3, '小猫')).toEqual({ value: '画小猫。', cursor: 3 })
    expect(insertDictation('画。', 1, 1, '一只猫')).toEqual({ value: '画一只猫。', cursor: 4 })
  })

  it('separates adjacent English words without adding spaces before punctuation or duplicating them', () => {
    expect(insertDictation('Drawcat', 4, 4, 'a black')).toEqual({ value: 'Draw a black cat', cursor: 12 })
    expect(insertDictation('Hello ,', 6, 6, 'cat')).toEqual({ value: 'Hello cat,', cursor: 9 })
  })
})
