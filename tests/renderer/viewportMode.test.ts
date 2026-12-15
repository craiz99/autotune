import { describe, expect, it } from 'vitest'
import { classifyViewport } from '../../src/renderer/hooks/useViewportMode'

describe('classifyViewport', () => {
  it('classifies iPhone portrait viewports as mobile-portrait', () => {
    expect(classifyViewport(375, 667)).toBe('mobile-portrait') // iPhone SE
    expect(classifyViewport(390, 844)).toBe('mobile-portrait') // iPhone 14/15
    expect(classifyViewport(393, 852)).toBe('mobile-portrait') // iPhone 15 Pro
    expect(classifyViewport(430, 932)).toBe('mobile-portrait') // iPhone Pro Max
  })

  it('classifies iPhone landscape viewports as mobile-landscape', () => {
    expect(classifyViewport(667, 375)).toBe('mobile-landscape') // iPhone SE landscape
    expect(classifyViewport(844, 390)).toBe('mobile-landscape') // iPhone 14/15 landscape
    expect(classifyViewport(932, 430)).toBe('mobile-landscape') // iPhone Pro Max landscape
  })

  it('classifies narrow tablet portrait viewports (< 960px) as mobile-portrait so TopBar never clips', () => {
    expect(classifyViewport(768, 1024)).toBe('mobile-portrait') // iPad portrait
    expect(classifyViewport(834, 1194)).toBe('mobile-portrait') // iPad Pro 11 portrait
  })

  it('preserves desktop layout for Electron minimum (1080x680), iPad landscape, and wide desktops', () => {
    expect(classifyViewport(1080, 680)).toBe('desktop') // Electron E2E minimum guarantee
    expect(classifyViewport(1024, 768)).toBe('desktop') // iPad landscape
    expect(classifyViewport(1360, 840)).toBe('desktop')
    expect(classifyViewport(1920, 1080)).toBe('desktop')
  })

  it('handles non-finite or zero dimensions gracefully as desktop', () => {
    expect(classifyViewport(0, 0)).toBe('desktop')
    expect(classifyViewport(Number.NaN, Number.NaN)).toBe('desktop')
  })
})
