import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AudioEngine } from '../../src/audio/audioEngine'
import {
  MAX_AUDIO_IMPORT_BATCH_BYTES,
  MAX_AUDIO_IMPORT_BATCH_FILES,
  MAX_AUDIO_IMPORT_BYTES,
} from '../../src/shared/projectAudio'
import { encodeWav } from '../../src/shared/wavCodec'
import { useDawStore } from '../../src/store/dawStore'
import { importAudioFromFiles } from '../../src/renderer/utils/importAudio'
import { audioEngine } from '../../src/audio/audioEngine'

function makeFakeAudioContext(decodeImpl?: (buf: ArrayBuffer) => Promise<AudioBuffer>) {
  const createBuffer = (channels: number, length: number, sampleRate: number): AudioBuffer => {
    const data = Array.from({ length: channels }, () => new Float32Array(length))
    return {
      sampleRate,
      length,
      duration: length / sampleRate,
      numberOfChannels: channels,
      getChannelData: (ch: number) => data[ch],
      copyFromChannel: vi.fn(),
      copyToChannel: vi.fn(),
    } as unknown as AudioBuffer
  }
  return {
    sampleRate: 48000,
    state: 'running',
    createBuffer,
    decodeAudioData: decodeImpl ?? (async () => {
      throw new Error('force-wav-fallback')
    }),
    close: async () => undefined,
  } as unknown as AudioContext
}

function makeShortWavBytes(durationSec = 0.25, sr = 48000): ArrayBuffer {
  const samples = new Float32Array(Math.floor(sr * durationSec))
  for (let i = 0; i < samples.length; i++) {
    samples[i] = 0.3 * Math.sin((2 * Math.PI * 440 * i) / sr)
  }
  const u8 = encodeWav([samples], sr, 16)
  const copy = new Uint8Array(u8.byteLength)
  copy.set(u8)
  return copy.buffer
}

function makeFakeFile(name: string, size: number, bytes: ArrayBuffer, onRead?: () => void): File {
  return {
    name,
    size,
    arrayBuffer: async () => {
      onRead?.()
      return bytes.slice(0)
    },
  } as unknown as File
}

describe('multi-stem import caps, failure reporting, and session guards', () => {
  beforeEach(() => {
    vi.spyOn(audioEngine, 'init').mockImplementation(() => undefined)
    useDawStore.getState().newProject()
    useDawStore.getState().setActiveBanner(null)
    useDawStore.getState().setImportModalOpen(false)
    useDawStore.getState().setExportModalOpen(false)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    audioEngine.dispose()
    useDawStore.getState().setImportModalOpen(false)
    useDawStore.getState().setExportModalOpen(false)
  })

  it('caps window-dropped batches to MAX_AUDIO_IMPORT_BATCH_FILES and MAX_AUDIO_IMPORT_BATCH_BYTES before calling arrayBuffer()', async () => {
    const wavBytes = makeShortWavBytes()
    const fakeCtx = makeFakeAudioContext()
    vi.spyOn(audioEngine as unknown as { ensureAudioContextCreated: () => Promise<AudioContext> }, 'ensureAudioContextCreated').mockResolvedValue(fakeCtx)

    let readCalls = 0
    const files = Array.from({ length: 25 }, (_, i) =>
      makeFakeFile(`stem_${i + 1}.wav`, 1024, wavBytes, () => {
        readCalls++
      }),
    )

    const beforeTracks = useDawStore.getState().project.tracks.length
    await importAudioFromFiles(files)

    expect(readCalls).toBe(MAX_AUDIO_IMPORT_BATCH_FILES)
    expect(useDawStore.getState().project.tracks).toHaveLength(
      beforeTracks + MAX_AUDIO_IMPORT_BATCH_FILES,
    )
    expect(useDawStore.getState().activeBanner?.type).toBe('warning')
    expect(useDawStore.getState().activeBanner?.message).toContain(
      `Imported ${MAX_AUDIO_IMPORT_BATCH_FILES} tracks`,
    )

    // Now test byte cap before arrayBuffer()
    useDawStore.getState().newProject()
    let byteReadCalls = 0
    const largeFiles = [
      makeFakeFile('a.wav', 400 * 1024 * 1024, wavBytes, () => byteReadCalls++),
      makeFakeFile('b.wav', 400 * 1024 * 1024, wavBytes, () => byteReadCalls++),
      // 3rd file pushes total over 1 GB (1200 MB > 1024 MB) -> must be skipped BEFORE arrayBuffer()
      makeFakeFile('c.wav', 400 * 1024 * 1024, wavBytes, () => byteReadCalls++),
    ]
    expect(3 * 400 * 1024 * 1024).toBeGreaterThan(MAX_AUDIO_IMPORT_BATCH_BYTES)
    await importAudioFromFiles(largeFiles)
    expect(byteReadCalls).toBe(2)
  })

  it('reports an error banner (not Imported 1 file) when oversized and corrupt files are dropped together', async () => {
    const fakeCtx = makeFakeAudioContext(async () => {
      throw new Error('corrupt mp3 stream')
    })
    vi.spyOn(audioEngine as unknown as { ensureAudioContextCreated: () => Promise<AudioContext> }, 'ensureAudioContextCreated').mockResolvedValue(fakeCtx)

    const beforeTracks = useDawStore.getState().project.tracks.length
    let oversizedRead = false
    const oversizedWav = makeFakeFile(
      'huge.wav',
      MAX_AUDIO_IMPORT_BYTES + 1024,
      new ArrayBuffer(8),
      () => {
        oversizedRead = true
      },
    )
    const corruptMp3 = makeFakeFile('broken.mp3', 1024, new Uint8Array([1, 2, 3, 4]).buffer)

    await importAudioFromFiles([oversizedWav, corruptMp3])

    expect(oversizedRead).toBe(false)
    expect(useDawStore.getState().project.tracks).toHaveLength(beforeTracks)
    const banner = useDawStore.getState().activeBanner
    expect(banner?.type).toBe('error')
    expect(banner?.message).toContain('huge.wav')
    expect(banner?.message).toContain('broken.mp3')
    expect(banner?.message).not.toMatch(/Imported \d+/i)
  })

  it('aborts an in-flight stem batch when a new project starts during decoding', async () => {
    const engine = new AudioEngine()
    vi.spyOn(engine, 'init').mockImplementation(() => undefined)
    let releaseDecode!: () => void
    const decodeGate = new Promise<void>((resolve) => {
      releaseDecode = resolve
    })

    const fakeCtx = makeFakeAudioContext(async () => {
      await decodeGate
      return makeFakeAudioContext().createBuffer(2, 48000, 48000)
    })
    vi.spyOn(engine as unknown as { ensureAudioContextCreated: () => Promise<AudioContext> }, 'ensureAudioContextCreated').mockResolvedValue(fakeCtx)

    const projectAId = useDawStore.getState().project.id
    const importPromise = engine.importAudioBuffers([
      { name: 'Song_Vocals.mp3', arrayBuffer: new ArrayBuffer(64) },
      { name: 'Song_Instrumental.mp3', arrayBuffer: new ArrayBuffer(64) },
    ])

    // Switch to a brand new project while decoding is still in flight
    await Promise.resolve()
    useDawStore.getState().newProject()
    const projectBId = useDawStore.getState().project.id
    expect(projectBId).not.toBe(projectAId)

    releaseDecode()
    const res = await importPromise

    expect(res.aborted).toBe(true)
    expect(res.importedCount).toBe(0)
    expect(useDawStore.getState().project.id).toBe(projectBId)
    // Starter project B must have only its 2 default tracks and 0 imported assets
    expect(useDawStore.getState().project.tracks).toHaveLength(2)
    expect(Object.keys(useDawStore.getState().project.assets)).toHaveLength(0)

    engine.dispose()
  })

  it('rejects external open requests while the Import Stems dialog is open', async () => {
    const engine = new AudioEngine()
    vi.spyOn(engine, 'init').mockImplementation(() => undefined)
    const rejectExternalOpen = vi.fn(async () => undefined)
    const acceptExternalOpen = vi.fn()
    vi.stubGlobal('window', {
      intonApi: {
        rejectExternalOpen,
        acceptExternalOpen,
      },
    })

    try {
      useDawStore.getState().setImportModalOpen(true)
      await engine.handleExternalOpenRequest({ requestId: 'req-import-guard', filename: 'other.inton' })

      expect(rejectExternalOpen).toHaveBeenCalledWith({ requestId: 'req-import-guard' })
      expect(acceptExternalOpen).not.toHaveBeenCalled()
      expect(useDawStore.getState().activeBanner?.type).toBe('warning')
    } finally {
      engine.dispose()
    }
  })
})
