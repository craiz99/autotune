import { useEffect, useState } from 'react'

export type ViewportMode = 'desktop' | 'mobile-portrait' | 'mobile-landscape'
export type MobileWorkspaceTab = 'tracks' | 'pitch' | 'tone'

export const MOBILE_BREAKPOINT_WIDTH = 960
export const MOBILE_LANDSCAPE_MAX_HEIGHT = 500

/**
 * Pure viewport classifier guaranteeing:
 * - Electron desktop minimum (1080×680) and iPad landscape (1024×768+) stay strictly 'desktop'
 * - Short phone landscape viewports (e.g. 667×375 .. 932×430) use 'mobile-landscape'
 * - Narrow viewports (< 960px wide, including iPhone portrait 375–430px & iPad portrait) use 'mobile-portrait'
 */
export function classifyViewport(width: number, height: number): ViewportMode {
  const safeW = Number.isFinite(width) && width > 0 ? width : 1280
  const safeH = Number.isFinite(height) && height > 0 ? height : 800
  if (safeH <= MOBILE_LANDSCAPE_MAX_HEIGHT && safeW <= MOBILE_BREAKPOINT_WIDTH) {
    return 'mobile-landscape'
  }
  if (safeW < MOBILE_BREAKPOINT_WIDTH) {
    return 'mobile-portrait'
  }
  return 'desktop'
}

function readWindowViewportMode(): ViewportMode {
  if (typeof window === 'undefined') return 'desktop'
  const w = window.visualViewport?.width ?? window.innerWidth
  const h = window.visualViewport?.height ?? window.innerHeight
  return classifyViewport(w, h)
}

export function useViewportMode(): ViewportMode {
  const [mode, setMode] = useState<ViewportMode>(readWindowViewportMode)

  useEffect(() => {
    if (typeof window === 'undefined') return
    const update = () => {
      const next = readWindowViewportMode()
      setMode((prev) => (prev === next ? prev : next))
    }
    update()
    window.addEventListener('resize', update)
    window.addEventListener('orientationchange', update)
    window.visualViewport?.addEventListener('resize', update)
    return () => {
      window.removeEventListener('resize', update)
      window.removeEventListener('orientationchange', update)
      window.visualViewport?.removeEventListener('resize', update)
    }
  }, [])

  return mode
}
