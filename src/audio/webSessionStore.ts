import { PROJECT_SCHEMA_VERSION } from '../shared/types'
import type { Project } from '../shared/types'

export const WEB_SESSION_DB_NAME = 'inton-web-session-v1'
export const WEB_SESSION_DB_VERSION = 1
const META_STORE = 'meta'
const ASSETS_STORE = 'assets'
const ACTIVE_SESSION_KEY = 'active'

export type WebAutosaveStatus = 'idle' | 'saving' | 'saved' | 'error'

export interface StoredAudioChannels {
  sampleRate: number
  numberOfChannels: number
  channels: Float32Array[]
}

export interface LoadedWebSession {
  project: Project
  savedAt: number
  assets: Map<string, StoredAudioChannels>
}

interface StoredMetaRecord {
  key: string
  schemaVersion: number
  savedAt: number
  project: Project
}

interface StoredAssetRecord {
  assetId: string
  sampleRate: number
  numberOfChannels: number
  channels: ArrayBuffer[]
}

export interface WebSessionStorageAdapter {
  save(
    project: Project,
    getDryBuffer: (assetId: string) => {
      sampleRate: number
      numberOfChannels: number
      getChannelData(channel: number): Float32Array
    } | null,
  ): Promise<void>
  load(): Promise<LoadedWebSession | null>
  clear(): Promise<void>
}

function resolveIndexedDb(override?: IDBFactory | null): IDBFactory | null {
  if (override !== undefined) return override
  if (typeof globalThis === 'undefined') return null
  try {
    return globalThis.indexedDB ?? null
  } catch {
    return null
  }
}

function openSessionDb(idb: IDBFactory): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = idb.open(WEB_SESSION_DB_NAME, WEB_SESSION_DB_VERSION)
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains(META_STORE)) {
        db.createObjectStore(META_STORE, { keyPath: 'key' })
      }
      if (!db.objectStoreNames.contains(ASSETS_STORE)) {
        db.createObjectStore(ASSETS_STORE, { keyPath: 'assetId' })
      }
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error ?? new Error('Failed to open browser session database.'))
  })
}

function idbRequest<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed.'))
  })
}

function waitTransaction(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed.'))
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted.'))
  })
}

function isValidStoredProject(project: unknown): project is Project {
  if (!project || typeof project !== 'object') return false
  const candidate = project as Partial<Project>
  if (candidate.schemaVersion !== PROJECT_SCHEMA_VERSION) return false
  if (
    !Array.isArray(candidate.tracks) ||
    !candidate.tracks.every((t) => t !== null && typeof t === 'object' && Array.isArray(t.clips))
  ) {
    return false
  }
  if (
    !candidate.assets ||
    typeof candidate.assets !== 'object' ||
    Array.isArray(candidate.assets)
  ) {
    return false
  }
  return true
}

/**
 * Creates a browser IndexedDB session persistence adapter for zero-install Web App mode.
 * Stores serializable Project JSON plus raw 32-bit float PCM channels with incremental
 * asset diffing and orphan pruning. Never runs inside Electron desktop.
 */
export function createIndexedDbSessionStore(
  idbOverride?: IDBFactory | null,
): WebSessionStorageAdapter {
  // Order writes and clears even when an earlier transaction rejects.
  let tail = Promise.resolve()
  function enqueue(operation: () => Promise<void>) {
    const result = tail.then(operation)
    tail = result.catch(() => undefined)
    return result
  }

  const storage: WebSessionStorageAdapter = {
    async save(project, getDryBuffer): Promise<void> {
      const idb = resolveIndexedDb(idbOverride)
      if (!idb) throw new Error('Browser storage is unavailable.')

      const requiredAssetIds = Object.keys(project.assets)
      for (const track of project.tracks) {
        for (const clip of track.clips) {
          if (!Object.hasOwn(project.assets, clip.assetId)) {
            throw new Error(`Missing audio metadata for ${clip.name}.`)
          }
        }
      }
      const db = await openSessionDb(idb)
      try {
        // One transaction keeps the diff valid even if another tab also saves.
        const writeTx = db.transaction([META_STORE, ASSETS_STORE], 'readwrite')
        const assetsStore = writeTx.objectStore(ASSETS_STORE)
        const metaStore = writeTx.objectStore(META_STORE)
        const existingKeysRaw = await idbRequest(assetsStore.getAllKeys())
        const existingKeys = new Set<string>(existingKeysRaw.map((k) => String(k)))

        // Validate and prepare synchronously before issuing any mutations.
        const newAssetRecords: StoredAssetRecord[] = []
        for (const assetId of requiredAssetIds) {
          if (existingKeys.has(assetId)) continue
          const buf = getDryBuffer(assetId)
          if (!buf || buf.numberOfChannels < 1) throw new Error(`Missing audio for asset ${assetId}.`)
          const channels: ArrayBuffer[] = []
          for (let ch = 0; ch < buf.numberOfChannels; ch++) {
            const view = buf.getChannelData(ch)
            if (!view.length) throw new Error(`Empty audio for asset ${assetId}.`)
            const copy = new Float32Array(view.length)
            copy.set(view)
            channels.push(copy.buffer)
          }
          newAssetRecords.push({
            assetId,
            sampleRate: buf.sampleRate,
            numberOfChannels: buf.numberOfChannels,
            channels,
          })
        }

        const requiredSet = new Set(requiredAssetIds)
        const obsoleteKeys: string[] = []
        for (const key of existingKeys) {
          if (!requiredSet.has(key)) {
            obsoleteKeys.push(key)
          }
        }

        const metaRecord: StoredMetaRecord = {
          key: ACTIVE_SESSION_KEY,
          schemaVersion: PROJECT_SCHEMA_VERSION,
          savedAt: Date.now(),
          project: structuredClone(project),
        }
        try {
          for (const record of newAssetRecords) assetsStore.put(record)
          for (const key of obsoleteKeys) assetsStore.delete(key)
          metaStore.put(metaRecord)
        } catch (error) {
          writeTx.abort()
          throw error
        }
        await waitTransaction(writeTx)
      } finally {
        db.close()
      }
    },

    async load(): Promise<LoadedWebSession | null> {
      const idb = resolveIndexedDb(idbOverride)
      if (!idb) return null

      const db = await openSessionDb(idb)
      try {
        const tx = db.transaction([META_STORE, ASSETS_STORE], 'readonly')
        const metaRaw = (await idbRequest(
          tx.objectStore(META_STORE).get(ACTIVE_SESSION_KEY),
        )) as StoredMetaRecord | undefined

        if (!metaRaw || metaRaw.schemaVersion !== PROJECT_SCHEMA_VERSION) {
          return null
        }
        if (!isValidStoredProject(metaRaw.project)) {
          return null
        }

        const assetIds = Object.keys(metaRaw.project.assets)
        const assets = new Map<string, StoredAudioChannels>()
        const assetsStore = tx.objectStore(ASSETS_STORE)

        for (const assetId of assetIds) {
          const rec = (await idbRequest(assetsStore.get(assetId))) as
            | StoredAssetRecord
            | undefined
          if (!rec || !Array.isArray(rec.channels) || rec.channels.length === 0) {
            return null
          }
          const channels: Float32Array[] = rec.channels.map((ab) => new Float32Array(ab))
          assets.set(assetId, {
            sampleRate: rec.sampleRate,
            numberOfChannels: rec.numberOfChannels,
            channels,
          })
        }

        return {
          project: metaRaw.project,
          savedAt: typeof metaRaw.savedAt === 'number' ? metaRaw.savedAt : Date.now(),
          assets,
        }
      } finally {
        db.close()
      }
    },

    async clear(): Promise<void> {
      const idb = resolveIndexedDb(idbOverride)
      if (!idb) throw new Error('Browser storage is unavailable.')

      const db = await openSessionDb(idb)
      try {
        const tx = db.transaction([META_STORE, ASSETS_STORE], 'readwrite')
        tx.objectStore(META_STORE).clear()
        tx.objectStore(ASSETS_STORE).clear()
        await waitTransaction(tx)
      } finally {
        db.close()
      }
    },
  }
  return {
    save: (project, lookup) => enqueue(() => storage.save(project, lookup)),
    clear: () => enqueue(() => storage.clear()),
    load: async () => {
      await tail
      return storage.load()
    },
  }
}

export const defaultWebSessionStore = createIndexedDbSessionStore()
