import { describe, expect, it } from 'vitest'
import { detectIsIOSDevice } from '../../src/audio/micInputManager'
import { createIndexedDbSessionStore } from '../../src/audio/webSessionStore'
import {
  createDefaultPitchSettings,
  createDefaultToneSettings,
  PROJECT_SCHEMA_VERSION,
} from '../../src/shared/types'
import type { Project } from '../../src/shared/types'

/**
 * Lightweight synchronous-backed in-memory IndexedDB mock implementing the exact
 * subset of IDBFactory/IDBDatabase/IDBTransaction/IDBObjectStore used by webSessionStore.ts.
 */
function createMemoryIdbFactory() {
  const stores = new Map<string, Map<string, unknown>>()
  const putCounts = new Map<string, number>()

  function makeRequest<T>(executor: () => T): IDBRequest<T> {
    const req = {
      result: undefined as unknown as T,
      error: null as DOMException | null,
      onsuccess: null as ((ev: Event) => void) | null,
      onerror: null as ((ev: Event) => void) | null,
    }
    queueMicrotask(() => {
      try {
        req.result = executor()
        req.onsuccess?.({} as Event)
      } catch (err) {
        req.error = err as DOMException
        req.onerror?.({} as Event)
      }
    })
    return req as unknown as IDBRequest<T>
  }

  const factory = {
    open(_name: string, _version?: number) {
      const req = {
        result: null as unknown as IDBDatabase,
        error: null as DOMException | null,
        onupgradeneeded: null as ((ev: IDBVersionChangeEvent) => void) | null,
        onsuccess: null as ((ev: Event) => void) | null,
        onerror: null as ((ev: Event) => void) | null,
      }

      const db = {
        objectStoreNames: {
          contains: (name: string) => stores.has(name),
        },
        createObjectStore: (name: string) => {
          if (!stores.has(name)) {
            stores.set(name, new Map())
          }
          return {}
        },
        transaction: (storeNames: string | string[], _mode?: IDBTransactionMode) => {
          const names = Array.isArray(storeNames) ? storeNames : [storeNames]
          const tx = {
            error: null as DOMException | null,
            oncomplete: null as ((ev: Event) => void) | null,
            onerror: null as ((ev: Event) => void) | null,
            onabort: null as ((ev: Event) => void) | null,
            objectStore: (storeName: string) => {
              if (!names.includes(storeName) || !stores.has(storeName)) {
                throw new Error(`Unknown store: ${storeName}`)
              }
              const map = stores.get(storeName)!
              return {
                getAllKeys: () => makeRequest(() => Array.from(map.keys())),
                get: (key: string) => makeRequest(() => map.get(String(key))),
                put: (value: Record<string, unknown>) => {
                  const key = String(value.key ?? value.assetId)
                  putCounts.set(storeName, (putCounts.get(storeName) ?? 0) + 1)
                  map.set(key, value)
                  return makeRequest(() => key)
                },
                delete: (key: string) => {
                  map.delete(String(key))
                  return makeRequest(() => undefined)
                },
                clear: () => {
                  map.clear()
                  return makeRequest(() => undefined)
                },
              }
            },
          }
          setTimeout(() => {
            tx.oncomplete?.({} as Event)
          }, 0)
          return tx as unknown as IDBTransaction
        },
        close: () => undefined,
      }

      req.result = db as unknown as IDBDatabase
      queueMicrotask(() => {
        if (stores.size === 0) {
          req.onupgradeneeded?.({} as IDBVersionChangeEvent)
        }
        req.onsuccess?.({} as Event)
      })
      return req as unknown as IDBOpenDBRequest
    },
  }

  return {
    idb: factory as unknown as IDBFactory,
    stores,
    putCounts,
  }
}

function makeSampleProject(assetIds: string[]): Project {
  const assets: Project['assets'] = {}
  for (const id of assetIds) {
    assets[id] = {
      id,
      name: `Take ${id}`,
      sampleRate: 48000,
      numberOfChannels: 1,
      duration: 0.25,
      sourceKind: 'recorded',
    }
  }
  return {
    schemaVersion: PROJECT_SCHEMA_VERSION,
    id: 'proj-1',
    name: 'iPhone Take',
    bpm: 118,
    timeSignature: '4/4',
    projectKey: 0,
    projectScale: 'major',
    metronomeEnabled: true,
    countInEnabled: true,
    latencyOffsetMs: 0,
    tracks: [
      {
        id: 'track-1',
        name: '01 Lead Vocal',
        kind: 'vocal',
        volume: 1,
        pan: 0,
        muted: false,
        solo: false,
        recordArmed: true,
        pitch: createDefaultPitchSettings(),
        tone: createDefaultToneSettings(),
        clips: assetIds.map((id, idx) => ({
          id: `clip-${idx}`,
          assetId: id,
          name: `Clip ${idx}`,
          timelineStart: idx * 0.5,
          trimStart: 0,
          duration: 0.25,
        })),
      },
    ],
    assets,
  }
}

describe('webSessionStore (IndexedDB browser autosave)', () => {
  it('saves and restores project JSON + exact Float32 PCM channels', async () => {
    const { idb } = createMemoryIdbFactory()
    const store = createIndexedDbSessionStore(idb)

    const pcm = new Float32Array([0.1, -0.25, 0.5, -0.75, 0.99])
    const project = makeSampleProject(['asset-a'])

    await store.save(project, (id) =>
      id === 'asset-a'
        ? {
            sampleRate: 48000,
            numberOfChannels: 1,
            getChannelData: () => pcm,
          }
        : null,
    )

    const loaded = await store.load()
    expect(loaded).not.toBeNull()
    expect(loaded!.project.name).toBe('iPhone Take')
    expect(loaded!.project.bpm).toBe(118)
    const restoredAudio = loaded!.assets.get('asset-a')
    expect(restoredAudio).toBeDefined()
    expect(restoredAudio!.sampleRate).toBe(48000)
    expect(Array.from(restoredAudio!.channels[0])).toEqual(Array.from(pcm))
  })

  it('diffs assets incrementally and prunes deleted assets on subsequent saves', async () => {
    const { idb, stores, putCounts } = createMemoryIdbFactory()
    const store = createIndexedDbSessionStore(idb)

    const pcmA = new Float32Array([0.2, 0.4])
    const pcmB = new Float32Array([-0.3, -0.6])
    const lookup = (id: string) => {
      if (id === 'asset-a') {
        return { sampleRate: 48000, numberOfChannels: 1, getChannelData: () => pcmA }
      }
      if (id === 'asset-b') {
        return { sampleRate: 48000, numberOfChannels: 1, getChannelData: () => pcmB }
      }
      return null
    }

    await store.save(makeSampleProject(['asset-a']), lookup)
    expect(putCounts.get('assets')).toBe(1)

    // Saving again with same asset-a should NOT re-write asset-a
    await store.save(makeSampleProject(['asset-a']), lookup)
    expect(putCounts.get('assets')).toBe(1)

    // Switching to asset-b should write asset-b and prune asset-a
    await store.save(makeSampleProject(['asset-b']), lookup)
    expect(putCounts.get('assets')).toBe(2)
    expect(stores.get('assets')?.has('asset-a')).toBe(false)
    expect(stores.get('assets')?.has('asset-b')).toBe(true)
  })

  it('rejects incompatible schema versions and missing asset buffers safely', async () => {
    const { idb, stores } = createMemoryIdbFactory()
    const store = createIndexedDbSessionStore(idb)

    const project = makeSampleProject(['asset-a'])
    await store.save(project, () => ({
      sampleRate: 48000,
      numberOfChannels: 1,
      getChannelData: () => new Float32Array([0.1]),
    }))

    // Simulate corrupt / missing binary asset
    stores.get('assets')?.delete('asset-a')
    expect(await store.load()).toBeNull()

    // Simulate future schema version mismatch
    stores.get('meta')?.set('active', {
      key: 'active',
      schemaVersion: 999,
      savedAt: Date.now(),
      project: { ...project, schemaVersion: 999 },
    })
    expect(await store.load()).toBeNull()
  })

  it('preserves the last recoverable session when a required buffer is missing', async () => {
    const { idb } = createMemoryIdbFactory()
    const store = createIndexedDbSessionStore(idb)
    await store.save(makeSampleProject(['original']), () => ({
      sampleRate: 48000, numberOfChannels: 1, getChannelData: () => new Float32Array([1]),
    }))
    await expect(store.save(makeSampleProject(['lost']), () => null)).rejects.toThrow(/missing/i)
    expect((await store.load())?.assets.has('original')).toBe(true)
  })

  it('orders overlapping writes and clears, even after a failed save', async () => {
    const store = createIndexedDbSessionStore(createMemoryIdbFactory().idb)
    const save = () => store.save(makeSampleProject([]), () => null)
    await Promise.all([save(), store.clear()])
    expect(await store.load()).toBeNull()
    await Promise.all([store.clear(), save()])
    expect((await store.load())?.project.id).toBe('proj-1')
  })

  it('clears both stores and reports unavailable storage', async () => {
    const { idb } = createMemoryIdbFactory()
    const store = createIndexedDbSessionStore(idb)
    await store.save(makeSampleProject(['asset-a']), () => ({
      sampleRate: 48000,
      numberOfChannels: 1,
      getChannelData: () => new Float32Array([0.1]),
    }))
    await store.clear()
    expect(await store.load()).toBeNull()

    const noIdbStore = createIndexedDbSessionStore(null)
    await expect(noIdbStore.save(makeSampleProject([]), () => null)).rejects.toThrow(/unavailable/)
    await expect(noIdbStore.load()).resolves.toBeNull()
    await expect(noIdbStore.clear()).rejects.toThrow(/unavailable/)
  })
})

describe('detectIsIOSDevice', () => {
  it('detects iPhone, iPad, iPod, and iPadOS desktop-class Safari user agents', () => {
    expect(
      detectIsIOSDevice(
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15',
        'iPhone',
        5,
      ),
    ).toBe(true)
    expect(
      detectIsIOSDevice(
        'Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15',
        'iPad',
        5,
      ),
    ).toBe(true)
    expect(
      detectIsIOSDevice(
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15',
        'MacIntel',
        5,
      ),
    ).toBe(true)
  })

  it('returns false for macOS desktop and Linux/Windows browsers', () => {
    expect(
      detectIsIOSDevice(
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15',
        'MacIntel',
        0,
      ),
    ).toBe(false)
    expect(
      detectIsIOSDevice('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36', 'Linux x86_64', 0),
    ).toBe(false)
  })
})
