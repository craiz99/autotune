import { shell, systemPreferences } from 'electron'
import type { BrowserWindow } from 'electron'
import type { MicPermissionStatus } from '../shared/types'

const MAC_MIC_PRIVACY_URL =
  'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone'

let inFlightMicRequest: Promise<boolean> | null = null

function normalizeMacMicStatus(raw: string): MicPermissionStatus {
  switch (raw) {
    case 'not-determined':
    case 'granted':
    case 'denied':
    case 'restricted':
    case 'unknown':
      return raw
    default:
      return 'unknown'
  }
}

export function getMicPermissionStatus(): MicPermissionStatus {
  if (process.platform !== 'darwin') {
    return 'unsupported'
  }
  return normalizeMacMicStatus(systemPreferences.getMediaAccessStatus('microphone'))
}

/**
 * Request macOS TCC microphone access, serializing concurrent calls via a singleton Promise.
 * On non-macOS platforms, returns `{ granted: true, status: 'unsupported' }`.
 */
export async function requestMicPermission(): Promise<{
  granted: boolean
  status: MicPermissionStatus
}> {
  if (process.platform !== 'darwin') {
    return { granted: true, status: 'unsupported' }
  }

  const current = getMicPermissionStatus()
  if (current === 'granted') {
    return { granted: true, status: 'granted' }
  }
  if (current === 'denied' || current === 'restricted') {
    return { granted: false, status: current }
  }

  if (!inFlightMicRequest) {
    inFlightMicRequest = systemPreferences
      .askForMediaAccess('microphone')
      .catch(() => false)
      .finally(() => {
        inFlightMicRequest = null
      })
  }

  const granted = await inFlightMicRequest
  const status = getMicPermissionStatus()
  return { granted: granted && status === 'granted', status }
}

/**
 * Open macOS System Settings -> Privacy & Security -> Microphone via a zero-arg allowlisted URL.
 */
export async function openMicPrivacySettings(): Promise<void> {
  if (process.platform !== 'darwin') {
    return
  }
  await shell.openExternal(MAC_MIC_PRIVACY_URL)
}

/**
 * Parse a URL/origin string cleanly using `new URL(...)` and verify it belongs
 * to either the production `inton://app` origin or the explicit dev server origin.
 */
export function isTrustedAppOrigin(
  urlOrOrigin: string | null | undefined,
  isDev: boolean,
  devOrigin: string | null,
): boolean {
  if (!urlOrOrigin || typeof urlOrOrigin !== 'string') {
    return false
  }
  let parsed: URL
  try {
    parsed = new URL(urlOrOrigin)
  } catch {
    return false
  }

  // Note: Node's WHATWG URL reports `.origin === 'null'` for custom schemes,
  // so compare protocol + hostname + empty port/credentials explicitly for `inton://app`.
  if (
    parsed.protocol === 'inton:' &&
    parsed.hostname === 'app' &&
    parsed.port === '' &&
    parsed.username === '' &&
    parsed.password === ''
  ) {
    return true
  }

  if (isDev && devOrigin) {
    try {
      const expectedDev = new URL(devOrigin)
      if (
        (expectedDev.protocol === 'http:' || expectedDev.protocol === 'https:') &&
        parsed.protocol === expectedDev.protocol &&
        parsed.hostname === expectedDev.hostname &&
        parsed.port === expectedDev.port &&
        parsed.username === '' &&
        parsed.password === ''
      ) {
        return true
      }
    } catch {
      return false
    }
  }

  return false
}

function isTrustedWithFallback(
  primaryUrl: string | undefined,
  fallbackSecurityOrigin: string | undefined,
  isDev: boolean,
  devOrigin: string | null,
): boolean {
  if (primaryUrl !== undefined && primaryUrl.length > 0) {
    // Never fall through on opaque sandboxed origins ('null')
    if (primaryUrl.trim().toLowerCase() === 'null') {
      return false
    }
    return isTrustedAppOrigin(primaryUrl, isDev, devOrigin)
  }
  if (fallbackSecurityOrigin !== undefined && fallbackSecurityOrigin.trim().toLowerCase() === 'null') {
    return false
  }
  return isTrustedAppOrigin(fallbackSecurityOrigin, isDev, devOrigin)
}

/**
 * Configure strict audio-only media permission handlers on the window session.
 * Explicitly blocks video/camera requests and disables WebUSB/HID device permissions.
 */
export function configureSessionMediaPermissions(
  win: BrowserWindow,
  isDev: boolean,
  devOrigin: string | null,
): void {
  const ses = win.webContents.session

  ses.setPermissionRequestHandler((webContents, permission, callback, details) => {
    const securityOrigin =
      'securityOrigin' in details && typeof details.securityOrigin === 'string'
        ? details.securityOrigin
        : undefined
    const mediaTypes =
      'mediaTypes' in details && Array.isArray(details.mediaTypes) ? details.mediaTypes : undefined

    const trusted = isTrustedWithFallback(details.requestingUrl, securityOrigin, isDev, devOrigin)
    const allowed =
      webContents === win.webContents &&
      trusted &&
      permission === 'media' &&
      details.isMainFrame !== false &&
      Array.isArray(mediaTypes) &&
      mediaTypes.length > 0 &&
      mediaTypes.every((t) => t === 'audio')

    callback(allowed)
  })

  ses.setPermissionCheckHandler((webContents, permission, requestingOrigin, details) => {
    if (webContents !== null && webContents !== win.webContents) {
      return false
    }
    const trusted = isTrustedWithFallback(
      requestingOrigin,
      details.securityOrigin,
      isDev,
      devOrigin,
    )
    if (!trusted || permission !== 'media') {
      return false
    }
    return details.mediaType === 'audio' || details.mediaType === 'unknown'
  })

  ses.setDevicePermissionHandler(() => false)
}
