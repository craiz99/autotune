import React, { useEffect, useRef, useState } from 'react'
import { audioEngine } from '../../audio/audioEngine'
import type { AudioInputConfig, InputChannelMode, MicDiagnosticsState } from '../../shared/types'
import { useDawStore } from '../../store/dawStore'

export interface MicPopoverProps {
  micMeterElsRef: React.MutableRefObject<Map<number, HTMLDivElement>>
  anchorRef: React.RefObject<HTMLButtonElement | null>
  isMobile?: boolean
}

const CHANNEL_MODES: InputChannelMode[] = [
  'ch1',
  'ch2',
  'ch3',
  'ch4',
  'ch5',
  'ch6',
  'ch7',
  'ch8',
]

export const MicPopover: React.FC<MicPopoverProps> = ({
  micMeterElsRef,
  anchorRef,
  isMobile = false,
}) => {
  const isOpen = useDawStore((s) => s.isMicPopoverOpen)
  const setMicPopoverOpen = useDawStore((s) => s.setMicPopoverOpen)
  const latencyOffsetMs = useDawStore((s) => s.project.latencyOffsetMs)
  const setLatencyOffsetMs = useDawStore((s) => s.setLatencyOffsetMs)

  const popoverRef = useRef<HTMLDivElement | null>(null)
  const [diag, setDiag] = useState<MicDiagnosticsState>(() => audioEngine.getMicDiagnostics())
  const [inputCfg, setInputCfg] = useState<AudioInputConfig>(() => audioEngine.getInputConfig())
  const [isRequesting, setIsRequesting] = useState(false)
  const [latencyDraft, setLatencyDraft] = useState<string>(String(latencyOffsetMs))

  useEffect(() => {
    setLatencyDraft(String(latencyOffsetMs))
  }, [latencyOffsetMs])

  useEffect(() => {
    if (!isOpen) return

    const unsub = audioEngine.subscribeDiagnostics((next) => {
      setDiag(next)
      setInputCfg(audioEngine.getInputConfig())
    })

    setDiag(audioEngine.getMicDiagnostics())
    setInputCfg(audioEngine.getInputConfig())
    void audioEngine.refreshMicDevices()
    void audioEngine.acquireMicPreview()

    return () => {
      unsub()
      audioEngine.releaseMicPreview()
    }
  }, [isOpen])

  useEffect(() => {
    if (!isOpen) return
    const handlePointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null
      if (
        popoverRef.current &&
        target &&
        !popoverRef.current.contains(target) &&
        !(anchorRef.current && anchorRef.current.contains(target))
      ) {
        setMicPopoverOpen(false)
      }
    }
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setMicPopoverOpen(false)
      }
    }
    window.addEventListener('pointerdown', handlePointerDown)
    window.addEventListener('keydown', handleKeyDown)
    return () => {
      window.removeEventListener('pointerdown', handlePointerDown)
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [isOpen, anchorRef, setMicPopoverOpen])

  if (!isOpen) return null

  const channelCount = Math.max(1, Math.min(8, diag.detectedChannels || 1))
  const meterCount = Math.max(isMobile ? 1 : 2, Math.min(8, channelCount))
  const hasElectronApi = typeof window !== 'undefined' && Boolean(window.intonApi)

  const handleRequestPermission = async () => {
    setIsRequesting(true)
    try {
      await audioEngine.requestMicPermissionAndRefresh()
      await audioEngine.acquireMicPreview()
    } finally {
      setIsRequesting(false)
    }
  }

  const handleDeviceChange = async (deviceId: string) => {
    const dev = diag.devices.find((d) => d.deviceId === deviceId)
    await audioEngine.setInputConfig({
      deviceId,
      deviceLabel: dev?.label ?? '',
    })
    setInputCfg(audioEngine.getInputConfig())
  }

  const handleChannelChange = async (channelMode: InputChannelMode) => {
    await audioEngine.setInputConfig({ channelMode })
    setInputCfg(audioEngine.getInputConfig())
  }

  const commitLatencyDraft = async () => {
    const trimmed = latencyDraft.trim()
    const parsed = Number(trimmed)
    if (trimmed === '' || !Number.isFinite(parsed)) {
      setLatencyDraft(String(latencyOffsetMs))
      return
    }
    const clamped = Math.max(-250, Math.min(250, Math.round(parsed)))
    setLatencyDraft(String(clamped))
    if (clamped !== latencyOffsetMs) {
      setLatencyOffsetMs(clamped)
      await audioEngine.setInputConfig({ latencyOffsetMs: clamped })
      setInputCfg(audioEngine.getInputConfig())
    }
  }

  const handleSwitchSuggestedChannel = async () => {
    if (diag.suggestedChannelIndex === null) return
    const mode = CHANNEL_MODES[diag.suggestedChannelIndex]
    if (mode) {
      await handleChannelChange(mode)
    }
  }

  const permBadge = (() => {
    switch (diag.permissionStatus) {
      case 'granted':
        return { label: 'GRANTED', bg: 'var(--accent-green-soft)', fg: 'var(--accent-green)' }
      case 'denied':
      case 'restricted':
        return {
          label: diag.permissionStatus.toUpperCase(),
          bg: 'var(--accent-red-soft)',
          fg: 'var(--accent-red)',
        }
      case 'not-determined':
        return { label: 'NOT REQUESTED', bg: 'var(--accent-amber-soft)', fg: 'var(--accent-amber)' }
      default:
        return {
          label: diag.permissionStatus.toUpperCase(),
          bg: 'var(--bg-subtle)',
          fg: 'var(--ink-secondary)',
        }
    }
  })()

  const panelBody = (
    <div
      ref={popoverRef}
      role="dialog"
      aria-label="Audio Input and Microphone Diagnostics"
      data-testid="mic-popover"
      className={isMobile ? 'sw-sheet p-4' : 'fixed z-40 rounded-[4px] border p-3.5'}
      style={
        isMobile
          ? undefined
          : {
              top: 56,
              right: 14,
              width: 356,
              maxWidth: 'calc(100vw - 24px)',
              maxHeight: 'calc(100vh - 72px)',
              overflowY: 'auto',
              backgroundColor: 'var(--bg-surface)',
              borderColor: 'var(--border-strong)',
            }
      }
    >
      {/* Header */}
      <div
        className="flex items-center justify-between pb-2.5 mb-2.5 border-b"
        style={{ borderColor: 'var(--border-hairline)' }}
      >
        <div className="flex items-center gap-2">
          <span className="sw-section-label">AUDIO INPUT &amp; MIC</span>
          <span
            className="tabular px-1.5 py-0.5 rounded-[2px]"
            style={{
              backgroundColor: 'var(--bg-subtle)',
              color: 'var(--ink-secondary)',
              fontSize: '9px',
              fontWeight: 600,
            }}
          >
            {diag.sampleRate ? `${(diag.sampleRate / 1000).toFixed(1)} kHz` : '-- kHz'} ·{' '}
            {channelCount}ch
          </span>
        </div>

        <button
          type="button"
          aria-label="Close microphone popover"
          className="sw-btn sw-btn--compact"
          onClick={() => setMicPopoverOpen(false)}
        >
          ×
        </button>
      </div>

      {/* Permission Status Row */}
      <div
        className="flex items-center justify-between gap-2 pb-2.5 mb-2.5 border-b"
        style={{ borderColor: 'var(--bg-subtle)' }}
      >
        <div className="flex items-center gap-2">
          <span
            style={{
              fontSize: '9.5px',
              fontWeight: 700,
              letterSpacing: '0.07em',
              color: 'var(--ink-secondary)',
            }}
          >
            MIC ACCESS
          </span>
          <span
            data-testid="mic-permission-badge"
            className="tabular px-1.5 py-0.5 rounded-[2px]"
            style={{
              backgroundColor: permBadge.bg,
              color: permBadge.fg,
              fontSize: '9px',
              fontWeight: 700,
              letterSpacing: '0.06em',
            }}
          >
            {permBadge.label}
          </span>
        </div>

        <div className="flex items-center gap-1">
          {diag.permissionStatus === 'not-determined' && (
            <button
              type="button"
              disabled={isRequesting}
              data-testid="mic-request-btn"
              className="sw-btn sw-btn--compact sw-btn--primary"
              onClick={handleRequestPermission}
            >
              {isRequesting ? 'ASKING…' : 'REQUEST'}
            </button>
          )}

          {hasElectronApi &&
            (diag.permissionStatus === 'denied' || diag.permissionStatus === 'restricted') && (
              <>
                <button
                  type="button"
                  data-testid="mic-open-settings-btn"
                  className="sw-btn sw-btn--compact"
                  onClick={() => void window.intonApi?.openMicPrivacySettings()}
                >
                  SETTINGS
                </button>
                <button
                  type="button"
                  data-testid="mic-relaunch-btn"
                  className="sw-btn sw-btn--compact sw-btn--primary"
                  onClick={() => void window.intonApi?.relaunchApp()}
                >
                  RELAUNCH
                </button>
              </>
            )}
        </div>
      </div>

      {/* Device Picker */}
      <div className="mb-2.5">
        <div className="flex items-center justify-between mb-1">
          <label
            htmlFor="mic-device-select"
            style={{
              fontSize: '9px',
              fontWeight: 700,
              letterSpacing: '0.08em',
              color: 'var(--ink-secondary)',
            }}
          >
            INPUT DEVICE
          </label>
          <button
            type="button"
            className="sw-btn sw-btn--compact"
            style={{ height: 18, fontSize: '8.5px' }}
            onClick={() => void audioEngine.refreshMicDevices()}
          >
            REFRESH
          </button>
        </div>

        <select
          id="mic-device-select"
          data-testid="mic-device-select"
          className="sw-select w-full"
          style={{ height: 26, fontSize: '11px' }}
          value={inputCfg.deviceId || diag.activeDeviceId || 'default'}
          onChange={(e) => {
            void handleDeviceChange(e.target.value)
            e.currentTarget.blur()
          }}
        >
          {diag.devices.length === 0 ? (
            <option value="default">System Default Microphone</option>
          ) : (
            diag.devices.map((d) => (
              <option key={d.deviceId} value={d.deviceId}>
                {d.label || `Audio Input (${d.deviceId.slice(0, 8)})`}
              </option>
            ))
          )}
        </select>
      </div>

      {/* Channel Picker */}
      <div className="mb-2.5">
        <div className="flex items-center justify-between mb-1">
          <label
            htmlFor="mic-channel-select"
            style={{
              fontSize: '9px',
              fontWeight: 700,
              letterSpacing: '0.08em',
              color: 'var(--ink-secondary)',
            }}
          >
            INPUT CHANNEL
          </label>
          <span className="tabular" style={{ fontSize: '9px', color: 'var(--ink-muted)' }}>
            {diag.isMacOS ? 'DISCRETE COREAUDIO' : 'DISCRETE CHANNELS'}
          </span>
        </div>

        <select
          id="mic-channel-select"
          data-testid="mic-channel-select"
          className="sw-select w-full"
          style={{ height: 26, fontSize: '11px' }}
          value={inputCfg.channelMode}
          onChange={(e) => {
            void handleChannelChange(e.target.value as InputChannelMode)
            e.currentTarget.blur()
          }}
        >
          {Array.from({ length: channelCount }, (_, idx) => {
            const mode = CHANNEL_MODES[idx]
            return (
              <option key={mode} value={mode}>
                Channel {idx + 1} (Mono)
              </option>
            )
          })}
          {channelCount >= 2 && <option value="mix12">Ch 1 + 2 Mix (Mono Sum)</option>}
        </select>
      </div>

      {/* Live Pre-Record Input Meters (driven by App single rAF loop) */}
      <div
        className="p-2 mb-2.5 rounded-[2px] border"
        style={{
          backgroundColor: 'var(--bg-canvas)',
          borderColor: 'var(--border-hairline)',
        }}
      >
        <div className="flex items-center justify-between mb-1.5">
          <span
            style={{
              fontSize: '8.5px',
              fontWeight: 700,
              letterSpacing: '0.09em',
              color: 'var(--ink-secondary)',
            }}
          >
            LIVE INPUT LEVEL
          </span>
          <span className="tabular" style={{ fontSize: '8.5px', color: 'var(--ink-muted)' }}>
            MONITOR MUTED (NO FEEDBACK)
          </span>
        </div>

        <div className="flex flex-col gap-1">
          {Array.from({ length: meterCount }, (_, idx) => (
            <div key={idx} className="flex items-center gap-2">
              <span
                className="tabular shrink-0"
                style={{ fontSize: '9px', color: 'var(--ink-secondary)', width: 22 }}
              >
                CH{idx + 1}
              </span>
              <div
                className="flex-1 h-2 rounded-[1px] overflow-hidden"
                style={{ backgroundColor: 'var(--border-hairline)' }}
              >
                <div
                  ref={(el) => {
                    if (el) {
                      micMeterElsRef.current.set(idx, el)
                    } else {
                      micMeterElsRef.current.delete(idx)
                    }
                  }}
                  className="h-full w-full"
                  style={{
                    backgroundColor: 'var(--ink-primary)',
                    transformOrigin: 'left center',
                    transform: 'scaleX(0)',
                    willChange: 'transform',
                  }}
                />
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* Smart Diagnostic Alerts */}
      {diag.silentZeroWarning === 'other-channel' && diag.suggestedChannelIndex !== null && (
        <div
          data-testid="mic-switch-channel-alert"
          className="flex items-center justify-between gap-2 p-2 mb-2 rounded-[2px] border"
          style={{
            backgroundColor: 'var(--accent-amber-soft)',
            borderColor: 'var(--border-strong)',
            fontSize: '10.5px',
          }}
        >
          <span>Signal detected on Ch {diag.suggestedChannelIndex + 1}</span>
          <button
            type="button"
            className="sw-btn sw-btn--compact sw-btn--primary"
            onClick={() => void handleSwitchSuggestedChannel()}
          >
            SWITCH TO CH {diag.suggestedChannelIndex + 1}
          </button>
        </div>
      )}

      {diag.silentZeroWarning === 'all-zero' && (
        <div
          className="p-2 mb-2 rounded-[2px] border"
          style={{
            backgroundColor: 'var(--accent-red-soft)',
            borderColor: 'var(--accent-red)',
            fontSize: '10px',
            lineHeight: 1.4,
          }}
        >
          <div className="font-semibold mb-1">Input stream is digital silence.</div>
          {diag.isMacOS && (
            <div className="flex flex-col gap-1.5">
              <span>
                After rebuilding an unsigned app, reset macOS TCC cache and relaunch:
              </span>
              <code
                className="tabular block px-1.5 py-1 rounded-[2px] select-all"
                style={{
                  backgroundColor: 'var(--bg-surface)',
                  border: '1px solid var(--border-hairline)',
                  fontSize: '9.5px',
                }}
              >
                tccutil reset Microphone com.inton.daw
              </code>
              <div>
                <button
                  type="button"
                  className="sw-btn sw-btn--compact"
                  onClick={() => void window.intonApi?.relaunchApp()}
                >
                  RELAUNCH INTON
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {diag.isBluetoothWarning && (
        <div
          className="p-2 mb-2 rounded-[2px] border"
          style={{
            backgroundColor: 'var(--accent-amber-soft)',
            borderColor: 'var(--border-strong)',
            fontSize: '10px',
          }}
        >
          Bluetooth HFP mic detected (low sample rate / high latency). Prefer wired headphones or
          built-in/USB mic for vocals.
        </div>
      )}

      {diag.isTrackMuted && (
        <div
          className="p-2 mb-2 rounded-[2px] border"
          style={{
            backgroundColor: 'var(--accent-red-soft)',
            borderColor: 'var(--accent-red)',
            fontSize: '10px',
          }}
        >
          Audio input track is muted by the OS or hardware switch.
        </div>
      )}

      {diag.errorMessage && (
        <div
          className="p-2 mb-2 rounded-[2px] border"
          style={{
            backgroundColor: 'var(--accent-red-soft)',
            borderColor: 'var(--accent-red)',
            fontSize: '10px',
          }}
        >
          {diag.errorMessage}
        </div>
      )}

      {/* Latency Offset */}
      <div
        className="flex items-center justify-between gap-2 pt-2 border-t"
        style={{ borderColor: 'var(--bg-subtle)' }}
      >
        <label
          htmlFor="mic-latency-offset"
          style={{
            fontSize: '9.5px',
            fontWeight: 700,
            letterSpacing: '0.07em',
            color: 'var(--ink-secondary)',
          }}
        >
          LATENCY OFFSET
        </label>
        <div className="flex items-center gap-1.5">
          <input
            id="mic-latency-offset"
            data-testid="mic-latency-offset"
            type="text"
            inputMode="numeric"
            aria-label="Latency offset in milliseconds (-250 to 250)"
            value={latencyDraft}
            onChange={(e) => {
              const next = e.target.value
              if (/^-?\d*$/.test(next)) {
                setLatencyDraft(next)
              }
            }}
            onBlur={() => void commitLatencyDraft()}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                void commitLatencyDraft()
                e.currentTarget.blur()
              } else if (e.key === 'Escape') {
                e.stopPropagation()
                setLatencyDraft(String(latencyOffsetMs))
                e.currentTarget.blur()
              }
            }}
            className="tabular text-right px-1.5 py-0.5 rounded-[2px] border"
            style={{
              width: 64,
              fontSize: '10.5px',
              borderColor: 'var(--border-hairline)',
              backgroundColor: 'var(--bg-canvas)',
            }}
          />
          <span className="tabular" style={{ fontSize: '10px', color: 'var(--ink-secondary)' }}>
            ms
          </span>
        </div>
      </div>

      {/* macOS Standard Mic Mode Reminder */}
      {diag.isMacOS && (
        <div
          className="mt-2 pt-2 border-t"
          style={{
            borderColor: 'var(--bg-subtle)',
            fontSize: '9.5px',
            color: 'var(--ink-secondary)',
          }}
        >
          macOS Tip: Keep Control Center Mic Mode on <strong>Standard</strong> (not Voice Isolation)
          to preserve singing formants.
        </div>
      )}

      {/* Mobile / Web Wired Headphones Tip */}
      {!diag.isMacOS && isMobile && (
        <div
          className="mt-2 pt-2 border-t"
          style={{
            borderColor: 'var(--bg-subtle)',
            fontSize: '9.5px',
            color: 'var(--ink-secondary)',
          }}
        >
          Mobile Tip: Use wired USB-C / Lightning headphones for crisp <strong>L/R COMPARE</strong>{' '}
          and low-latency vocal overdubs without Bluetooth HFP bandwidth drop.
        </div>
      )}
    </div>
  )

  if (isMobile) {
    return (
      <div
        className="sw-sheet-backdrop"
        onMouseDown={(e) => {
          if (e.target === e.currentTarget) {
            setMicPopoverOpen(false)
          }
        }}
      >
        {panelBody}
      </div>
    )
  }

  return panelBody
}
