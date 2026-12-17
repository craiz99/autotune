import crypto from 'node:crypto'
import { constants as fsConstants } from 'node:fs'
import fs from 'node:fs/promises'
import path from 'node:path'
import { dialog } from 'electron'
import type { BrowserWindow } from 'electron'
import { ASSET_ID_REGEX, PROJECT_SCHEMA_VERSION } from '../shared/types'
import type {
  ExportFormat,
  ExternalOpenRequest,
  ImportedAudioFilePayload,
  OpenProjectResult,
} from '../shared/types'
import { DESKTOP_ARCHIVE_BYTES as MAX_PROJECT_FILE_BYTES } from '../shared/projectAudio'
import { createStoreZip, readStoreZip } from '../shared/zipStore'

const MAX_AUDIO_IMPORT_BYTES = 500 * 1024 * 1024 // 500 MB per file
const MAX_AUDIO_IMPORT_BATCH_FILES = 16
const MAX_AUDIO_IMPORT_BATCH_BYTES = 1024 * 1024 * 1024 // 1 GB total batch
const MAX_ASSET_BYTES = 500 * 1024 * 1024 // 500 MB
const MAX_PROJECT_JSON_BYTES = 16 * 1024 * 1024 // 16 MB
const MAX_REQUIRED_ASSETS = 1024
const MAX_CONCURRENT_TRANSFERS = 4
const TRANSFER_IDLE_TTL_MS = 10 * 60 * 1000 // 10 minutes
const DEFAULT_READ_CHUNK_BYTES = 4 * 1024 * 1024 // 4 MB
const MAX_READ_CHUNK_BYTES = 16 * 1024 * 1024 // 16 MB
const INTON_EXT_REGEX = /\.inton$/i

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder('utf-8', { fatal: true })

export type IntonPathValidationResult =
  | { ok: true; realPath: string; projectName: string; size: number }
  | { ok: false; error: string }

/**
 * Pure Node-testable validation guard for opening `.inton` project files.
 * Enforces absolute paths, NUL-byte rejection, symlink-resolved `.inton` extension
 * on both raw and real paths, regular file type, and file size bounds.
 */
export async function validateIntonOpenPath(rawPath: string): Promise<IntonPathValidationResult> {
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0) {
    return { ok: false, error: 'Project path must be a non-empty string.' }
  }
  if (rawPath.includes('\0')) {
    return { ok: false, error: 'Project path contains invalid NUL bytes.' }
  }
  if (!path.isAbsolute(rawPath)) {
    return { ok: false, error: 'Project path must be absolute.' }
  }
  if (!INTON_EXT_REGEX.test(rawPath)) {
    return { ok: false, error: 'Only .inton project files can be opened.' }
  }

  let realPath: string
  try {
    realPath = await fs.realpath(rawPath)
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Unable to resolve project file path.',
    }
  }

  if (!INTON_EXT_REGEX.test(realPath)) {
    return { ok: false, error: 'Resolved project target must be a .inton file.' }
  }

  let stat: Awaited<ReturnType<typeof fs.stat>>
  try {
    stat = await fs.stat(realPath)
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Unable to inspect project file.',
    }
  }

  if (!stat.isFile()) {
    return { ok: false, error: 'Selected path is not a regular file.' }
  }
  if (stat.size <= 0) {
    return { ok: false, error: 'Project file is empty.' }
  }
  if (stat.size > MAX_PROJECT_FILE_BYTES) {
    return { ok: false, error: 'Project file exceeds maximum supported size.' }
  }

  const projectName = path.basename(realPath).replace(INTON_EXT_REGEX, '') || 'Untitled'
  return {
    ok: true,
    realPath,
    projectName,
    size: stat.size,
  }
}

interface SaveTransferSession {
  targetPath: string
  projectId: string
  projectJson: string
  requiredAssetIds: string[]
  expectedUploads: Set<string>
  reusableAssets: Map<string, Uint8Array>
  reusableBytes: number
  uploadedChunks: Map<string, Buffer[]>
  uploadedBytesByAsset: Map<string, number>
  totalUploadedBytes: number
  lastActivityMs: number
}

interface OpenTransferSession {
  assets: Map<string, Uint8Array>
  pendingFilePath: string
  pendingProjectId: string | null
  lastActivityMs: number
}

interface PendingExternalOpen {
  requestId: string
  filePath: string
  filename: string
}

interface ExportTransferSession {
  targetPath: string
  tmpPath: string
  fileHandle: fs.FileHandle
  totalWrittenBytes: number
  closed: boolean
  lastActivityMs: number
}

function sanitizeSuggestedName(name: string, ext: string): string {
  const cleaned = (name || 'Untitled')
    .replace(/[/\\:*?"<>|\0]/g, '_')
    .trim()
  const base = cleaned.length > 0 ? cleaned : 'Untitled'
  return base.toLowerCase().endsWith(ext.toLowerCase()) ? base : `${base}${ext}`
}

function ensureExtension(filePath: string, ext: string): string {
  return filePath.toLowerCase().endsWith(ext.toLowerCase()) ? filePath : `${filePath}${ext}`
}

function assertValidAssetId(assetId: string): void {
  if (typeof assetId !== 'string' || !ASSET_ID_REGEX.test(assetId)) {
    throw new Error(`Invalid assetId: ${String(assetId)}`)
  }
}

function toBuffer(data: Uint8Array): Buffer {
  if (!(data instanceof Uint8Array)) {
    throw new Error('Expected Uint8Array payload')
  }
  return Buffer.from(data.buffer, data.byteOffset, data.byteLength)
}

export class ProjectIOService {
  private activeProjectPath: string | null = null
  private activeProjectId: string | null = null
  private pendingExternalOpen: PendingExternalOpen | null = null
  private acceptingExternalOpen = false
  private readonly saveTransfers = new Map<string, SaveTransferSession>()
  private readonly openTransfers = new Map<string, OpenTransferSession>()
  private readonly exportTransfers = new Map<string, ExportTransferSession>()

  getActiveProjectPath(): string | null {
    return this.activeProjectPath
  }

  resetActiveProject(): void {
    this.activeProjectPath = null
    this.activeProjectId = null
  }

  queueExternalOpen(filePath: string): ExternalOpenRequest {
    const requestId = crypto.randomUUID()
    const filename = path.basename(filePath)
    this.pendingExternalOpen = { requestId, filePath, filename }
    return { requestId, filename }
  }

  peekPendingExternalOpen(): ExternalOpenRequest | null {
    if (!this.pendingExternalOpen) return null
    return {
      requestId: this.pendingExternalOpen.requestId,
      filename: this.pendingExternalOpen.filename,
    }
  }

  consumePendingExternalOpen(): ExternalOpenRequest | null {
    return this.peekPendingExternalOpen()
  }

  rejectExternalOpen(requestId: string): void {
    if (this.pendingExternalOpen && this.pendingExternalOpen.requestId === requestId) {
      this.pendingExternalOpen = null
    }
  }

  async acceptExternalOpen(
    win: BrowserWindow,
    requestId: string,
    isDirty: boolean,
  ): Promise<OpenProjectResult> {
    if (this.acceptingExternalOpen) {
      return { canceled: true }
    }
    const pending = this.pendingExternalOpen
    if (!pending || pending.requestId !== requestId) {
      return { canceled: true }
    }
    this.acceptingExternalOpen = true
    let awaitingSave = false

    try {
      if (isDirty) {
        const { response } = await dialog.showMessageBox(win, {
          type: 'warning',
          buttons: ['Discard Changes', 'Cancel', 'Save'],
          defaultId: 1,
          cancelId: 1,
          title: 'Unsaved Changes',
          message: 'Save changes before opening this project?',
          detail: `Opening "${pending.filename}" will replace your current session and discard unsaved changes.`,
        })
        if (response === 2) {
          // The renderer must save, then retry this same opaque request or reject it.
          awaitingSave = true
          return { canceled: true, saveRequested: true }
        }
        if (response !== 0) {
          return { canceled: true }
        }
      }

      return await this.openProjectFromPath(pending.filePath)
    } finally {
      if (!awaitingSave && this.pendingExternalOpen?.requestId === requestId) {
        this.pendingExternalOpen = null
      }
      this.acceptingExternalOpen = false
    }
  }

  private getTotalActiveTransferCount(): number {
    return this.saveTransfers.size + this.openTransfers.size + this.exportTransfers.size
  }

  private async pruneExpiredTransfers(now = Date.now()): Promise<void> {
    for (const [id, session] of this.saveTransfers.entries()) {
      if (now - session.lastActivityMs > TRANSFER_IDLE_TTL_MS) {
        this.saveTransfers.delete(id)
      }
    }
    for (const [id, session] of this.openTransfers.entries()) {
      if (now - session.lastActivityMs > TRANSFER_IDLE_TTL_MS) {
        this.openTransfers.delete(id)
      }
    }
    const expiredExports: ExportTransferSession[] = []
    for (const [id, session] of this.exportTransfers.entries()) {
      if (now - session.lastActivityMs > TRANSFER_IDLE_TTL_MS) {
        this.exportTransfers.delete(id)
        expiredExports.push(session)
      }
    }
    await Promise.all(
      expiredExports.map(async (session) => {
        if (!session.closed) {
          session.closed = true
          await session.fileHandle.close().catch(() => undefined)
          await fs.unlink(session.tmpPath).catch(() => undefined)
        }
      }),
    )
  }

  async openAudioFileDialog(win: BrowserWindow): Promise<{
    canceled: boolean
    files?: ImportedAudioFilePayload[]
    name?: string
    data?: ArrayBuffer
    warning?: string
    error?: string
  }> {
    const result = await dialog.showOpenDialog(win, {
      title: 'Import Audio / Stems',
      properties: ['openFile', 'multiSelections'],
      filters: [
        { name: 'Audio Files', extensions: ['wav', 'mp3', 'm4a', 'aif', 'aiff', 'flac', 'ogg'] },
      ],
    })

    if (result.canceled || result.filePaths.length === 0) {
      return { canceled: true }
    }

    const selectedPaths = result.filePaths.slice(0, MAX_AUDIO_IMPORT_BATCH_FILES)
    const skipped: string[] = []
    if (result.filePaths.length > MAX_AUDIO_IMPORT_BATCH_FILES) {
      skipped.push(
        `Only the first ${MAX_AUDIO_IMPORT_BATCH_FILES} files were read (${result.filePaths.length} selected).`,
      )
    }

    const files: ImportedAudioFilePayload[] = []
    let totalBytes = 0

    for (const filePath of selectedPaths) {
      const name = path.basename(filePath)
      try {
        const stat = await fs.stat(filePath)
        if (!stat.isFile()) {
          skipped.push(`${name}: not a regular file`)
          continue
        }
        if (stat.size > MAX_AUDIO_IMPORT_BYTES) {
          skipped.push(`${name}: exceeds 500 MB limit`)
          continue
        }
        if (totalBytes + stat.size > MAX_AUDIO_IMPORT_BATCH_BYTES) {
          skipped.push(`${name}: batch exceeds 1 GB total limit`)
          continue
        }

        const buf = await fs.readFile(filePath)
        totalBytes += buf.byteLength
        const arrayBuffer = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)
        files.push({ name, data: arrayBuffer })
      } catch (err) {
        skipped.push(`${name}: ${err instanceof Error ? err.message : 'failed to read'}`)
      }
    }

    if (files.length === 0) {
      return {
        canceled: false,
        error: skipped.length > 0 ? skipped.join('; ') : 'Failed to read selected audio file(s).',
      }
    }

    return {
      canceled: false,
      files,
      name: files[0].name,
      data: files[0].data,
      ...(skipped.length > 0 ? { warning: `Skipped: ${skipped.join('; ')}` } : {}),
    }
  }

  async beginSaveProject(
    win: BrowserWindow,
    req: {
      projectJson: string
      saveAs: boolean
      suggestedName: string
      requiredAssetIds: string[]
    },
  ): Promise<{
    canceled: boolean
    transferId?: string
    assetIdsToUpload?: string[]
    error?: string
  }> {
    await this.pruneExpiredTransfers()
    if (this.getTotalActiveTransferCount() >= MAX_CONCURRENT_TRANSFERS) {
      return { canceled: false, error: 'Too many concurrent file transfers in progress.' }
    }

    if (
      typeof req?.projectJson !== 'string' ||
      Buffer.byteLength(req.projectJson, 'utf8') > MAX_PROJECT_JSON_BYTES
    ) {
      return { canceled: false, error: 'Project JSON payload is invalid or exceeds 16 MB limit.' }
    }
    if (!Array.isArray(req.requiredAssetIds) || req.requiredAssetIds.length > MAX_REQUIRED_ASSETS) {
      return { canceled: false, error: 'Invalid requiredAssetIds list.' }
    }

    let parsedProject: { schemaVersion?: unknown; id?: unknown }
    try {
      parsedProject = JSON.parse(req.projectJson) as { schemaVersion?: unknown; id?: unknown }
    } catch {
      return { canceled: false, error: 'Invalid project JSON payload.' }
    }

    if (!parsedProject || typeof parsedProject !== 'object') {
      return { canceled: false, error: 'Invalid project JSON payload.' }
    }

    if (parsedProject.schemaVersion !== PROJECT_SCHEMA_VERSION) {
      return {
        canceled: false,
        error: `Unsupported project schemaVersion: ${String(parsedProject.schemaVersion)}`,
      }
    }

    const projectId = typeof parsedProject.id === 'string' ? parsedProject.id.trim() : ''

    const uniqueAssetIds: string[] = []
    const seen = new Set<string>()
    for (const id of req.requiredAssetIds) {
      try {
        assertValidAssetId(id)
      } catch (err) {
        return { canceled: false, error: err instanceof Error ? err.message : 'Invalid assetId' }
      }
      if (!seen.has(id)) {
        seen.add(id)
        uniqueAssetIds.push(id)
      }
    }

    const matchesActiveProject =
      this.activeProjectPath !== null &&
      this.activeProjectId !== null &&
      projectId.length > 0 &&
      this.activeProjectId === projectId

    const canSaveInPlace = !req.saveAs && matchesActiveProject

    let targetPath: string
    if (canSaveInPlace && this.activeProjectPath) {
      targetPath = this.activeProjectPath
    } else {
      const saveResult = await dialog.showSaveDialog(win, {
        title: 'Save Inton Project',
        defaultPath: sanitizeSuggestedName(req.suggestedName, '.inton'),
        filters: [{ name: 'Inton Project', extensions: ['inton'] }],
      })

      if (saveResult.canceled || !saveResult.filePath) {
        return { canceled: true }
      }
      targetPath = ensureExtension(saveResult.filePath, '.inton')
    }

    // Re-check transfer cap after awaiting native dialog
    await this.pruneExpiredTransfers()
    if (this.getTotalActiveTransferCount() >= MAX_CONCURRENT_TRANSFERS) {
      return { canceled: false, error: 'Too many concurrent file transfers in progress.' }
    }

    // Inspect existing .inton archive to reuse unchanged persisted asset WAVs
    const reusableAssets = new Map<string, Uint8Array>()
    let reusableBytes = 0
    const inspectPath = canSaveInPlace
      ? targetPath
      : matchesActiveProject
        ? this.activeProjectPath
        : null

    if (inspectPath) {
      try {
        const inspectStat = await fs.stat(inspectPath)
        if (inspectStat.isFile() && inspectStat.size <= MAX_PROJECT_FILE_BYTES) {
          const existingBytes = await fs.readFile(inspectPath)
          const existingEntries = readStoreZip(
            new Uint8Array(existingBytes.buffer, existingBytes.byteOffset, existingBytes.byteLength),
            { maxTotalBytes: MAX_PROJECT_FILE_BYTES },
          )
          for (const assetId of uniqueAssetIds) {
            const wav = existingEntries.get(`assets/${assetId}.wav`)
            if (wav && wav.byteLength > 0 && wav.byteLength <= MAX_ASSET_BYTES) {
              reusableAssets.set(assetId, wav)
              reusableBytes += wav.byteLength
            }
          }
        }
      } catch {
        // Missing or unreadable existing file: fall back to uploading all required assets
        reusableAssets.clear()
        reusableBytes = 0
      }
    }

    const assetIdsToUpload = uniqueAssetIds.filter((id) => !reusableAssets.has(id))
    const transferId = crypto.randomUUID()

    this.saveTransfers.set(transferId, {
      targetPath,
      projectId,
      projectJson: req.projectJson,
      requiredAssetIds: uniqueAssetIds,
      expectedUploads: new Set(assetIdsToUpload),
      reusableAssets,
      reusableBytes,
      uploadedChunks: new Map(),
      uploadedBytesByAsset: new Map(),
      totalUploadedBytes: 0,
      lastActivityMs: Date.now(),
    })

    return {
      canceled: false,
      transferId,
      assetIdsToUpload,
    }
  }

  async writeProjectAssetChunk(req: {
    transferId: string
    assetId: string
    data: Uint8Array
  }): Promise<{ ok: boolean; error?: string }> {
    const session = this.saveTransfers.get(req.transferId)
    if (!session) {
      return { ok: false, error: 'Unknown or expired save transferId.' }
    }
    session.lastActivityMs = Date.now()

    try {
      assertValidAssetId(req.assetId)
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Invalid assetId' }
    }

    if (!session.expectedUploads.has(req.assetId)) {
      return { ok: false, error: `Asset ${req.assetId} was not requested for upload.` }
    }

    let chunk: Buffer
    try {
      chunk = toBuffer(req.data)
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Invalid chunk data' }
    }

    const prevBytes = session.uploadedBytesByAsset.get(req.assetId) ?? 0
    if (prevBytes + chunk.byteLength > MAX_ASSET_BYTES) {
      return { ok: false, error: `Asset ${req.assetId} exceeds 500 MB limit.` }
    }

    if (session.reusableBytes + session.totalUploadedBytes + chunk.byteLength > MAX_PROJECT_FILE_BYTES) {
      return { ok: false, error: 'Project archive exceeds maximum supported size.' }
    }

    let list = session.uploadedChunks.get(req.assetId)
    if (!list) {
      list = []
      session.uploadedChunks.set(req.assetId, list)
    }
    list.push(chunk)
    session.uploadedBytesByAsset.set(req.assetId, prevBytes + chunk.byteLength)
    session.totalUploadedBytes += chunk.byteLength

    return { ok: true }
  }

  async commitProjectSave(req: {
    transferId: string
  }): Promise<{ ok: boolean; savedName?: string; persistedAssetIds?: string[]; error?: string }> {
    const session = this.saveTransfers.get(req.transferId)
    if (!session) {
      return { ok: false, error: 'Unknown or expired save transferId.' }
    }
    this.saveTransfers.delete(req.transferId)

    const entries = new Map<string, Uint8Array>()
    entries.set('project.json', textEncoder.encode(session.projectJson))

    for (const assetId of session.requiredAssetIds) {
      const chunks = session.uploadedChunks.get(assetId)
      if (chunks && chunks.length > 0) {
        const merged = Buffer.concat(chunks)
        entries.set(
          `assets/${assetId}.wav`,
          new Uint8Array(merged.buffer, merged.byteOffset, merged.byteLength),
        )
      } else {
        const reused = session.reusableAssets.get(assetId)
        if (!reused) {
          return { ok: false, error: `Missing audio data for asset ${assetId}.` }
        }
        entries.set(`assets/${assetId}.wav`, reused)
      }
    }

    const tmpPath = `${session.targetPath}.tmp-${crypto.randomBytes(6).toString('hex')}`
    try {
      const zipBytes = createStoreZip(entries, MAX_PROJECT_FILE_BYTES)
      const handle = await fs.open(tmpPath, 'w')
      try {
        await handle.writeFile(zipBytes)
        await handle.sync()
      } finally {
        await handle.close()
      }

      await fs.rename(tmpPath, session.targetPath)
      this.activeProjectPath = session.targetPath
      this.activeProjectId = session.projectId.length > 0 ? session.projectId : null

      return {
        ok: true,
        savedName: path.basename(session.targetPath).replace(INTON_EXT_REGEX, '') || 'Untitled',
        persistedAssetIds: [...session.requiredAssetIds],
      }
    } catch (err) {
      await fs.unlink(tmpPath).catch(() => undefined)
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Failed to commit project save.',
      }
    }
  }

  async openProjectFromPath(rawPath: string): Promise<OpenProjectResult> {
    await this.pruneExpiredTransfers()
    if (this.getTotalActiveTransferCount() >= MAX_CONCURRENT_TRANSFERS) {
      return { canceled: false, error: 'Too many concurrent file transfers in progress.' }
    }

    const validated = await validateIntonOpenPath(rawPath)
    if (!validated.ok) {
      return { canceled: false, error: validated.error }
    }

    try {
      const openFlags =
        fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0)
      const handle = await fs.open(validated.realPath, openFlags)
      let raw: Buffer
      try {
        const handleStat = await handle.stat()
        if (!handleStat.isFile()) {
          return { canceled: false, error: 'Selected path is not a regular file.' }
        }
        if (handleStat.size <= 0) {
          return { canceled: false, error: 'Project file is empty.' }
        }
        if (handleStat.size > MAX_PROJECT_FILE_BYTES) {
          return { canceled: false, error: 'Project file exceeds maximum supported size.' }
        }

        const expectedSize = handleStat.size
        const buf = Buffer.allocUnsafe(expectedSize)
        let offset = 0
        while (offset < expectedSize) {
          const { bytesRead } = await handle.read(buf, offset, expectedSize - offset, offset)
          if (bytesRead <= 0) {
            return { canceled: false, error: 'Project file changed unexpectedly while reading.' }
          }
          offset += bytesRead
        }

        const extraProbe = Buffer.allocUnsafe(1)
        const extraRead = await handle.read(extraProbe, 0, 1, offset)
        if (extraRead.bytesRead > 0) {
          return { canceled: false, error: 'Project file changed unexpectedly while reading.' }
        }

        raw = buf
      } finally {
        await handle.close().catch(() => undefined)
      }

      const entries = readStoreZip(raw, { maxTotalBytes: MAX_PROJECT_FILE_BYTES })

      const projectJsonBytes = entries.get('project.json')
      if (!projectJsonBytes) {
        return { canceled: false, error: 'Invalid .inton archive: missing project.json.' }
      }
      if (projectJsonBytes.byteLength > MAX_PROJECT_JSON_BYTES) {
        return { canceled: false, error: 'Invalid .inton archive: project.json exceeds size limit.' }
      }

      const projectJson = textDecoder.decode(projectJsonBytes)
      const parsed = JSON.parse(projectJson) as { schemaVersion?: unknown; id?: unknown }
      if (!parsed || typeof parsed !== 'object' || parsed.schemaVersion !== PROJECT_SCHEMA_VERSION) {
        return {
          canceled: false,
          error: `Unsupported project schemaVersion: ${String(parsed?.schemaVersion)}`,
        }
      }

      const assets = new Map<string, Uint8Array>()
      const assetSizes: Record<string, number> = {}

      for (const [entryPath, data] of entries) {
        if (entryPath === 'project.json') continue
        const match = /^assets\/([^/]+)\.wav$/.exec(entryPath)
        if (!match) continue
        if (assets.size >= MAX_REQUIRED_ASSETS) {
          return { canceled: false, error: 'Project archive exceeds maximum asset count.' }
        }
        const assetId = match[1]
        assertValidAssetId(assetId)
        if (data.byteLength > MAX_ASSET_BYTES) {
          return { canceled: false, error: `Asset ${assetId} exceeds 500 MB limit.` }
        }
        assets.set(assetId, data)
        assetSizes[assetId] = data.byteLength
      }

      await this.pruneExpiredTransfers()
      if (this.getTotalActiveTransferCount() >= MAX_CONCURRENT_TRANSFERS) {
        return { canceled: false, error: 'Too many concurrent file transfers in progress.' }
      }

      const transferId = crypto.randomUUID()
      const parsedId = typeof parsed.id === 'string' ? parsed.id.trim() : ''
      this.openTransfers.set(transferId, {
        assets,
        pendingFilePath: validated.realPath,
        pendingProjectId: parsedId.length > 0 ? parsedId : null,
        lastActivityMs: Date.now(),
      })

      return {
        canceled: false,
        transferId,
        projectJson,
        projectName: validated.projectName,
        assetSizes,
      }
    } catch (err) {
      return {
        canceled: false,
        error: err instanceof Error ? err.message : 'Failed to open project file.',
      }
    }
  }

  commitProjectOpen(req: { transferId: string }): { ok: boolean; error?: string } {
    const session = this.openTransfers.get(req.transferId)
    if (!session) {
      return { ok: false, error: 'Unknown or expired open transferId.' }
    }
    this.openTransfers.delete(req.transferId)
    this.activeProjectPath = session.pendingFilePath
    this.activeProjectId = session.pendingProjectId
    return { ok: true }
  }

  async openProject(win: BrowserWindow): Promise<OpenProjectResult> {
    await this.pruneExpiredTransfers()
    if (this.getTotalActiveTransferCount() >= MAX_CONCURRENT_TRANSFERS) {
      return { canceled: false, error: 'Too many concurrent file transfers in progress.' }
    }

    const result = await dialog.showOpenDialog(win, {
      title: 'Open Inton Project',
      properties: ['openFile'],
      filters: [{ name: 'Inton Project', extensions: ['inton'] }],
    })

    if (result.canceled || result.filePaths.length === 0) {
      return { canceled: true }
    }

    return this.openProjectFromPath(result.filePaths[0])
  }

  async readProjectAssetChunk(req: {
    transferId: string
    assetId: string
    offset: number
    length: number
  }): Promise<{ data: Uint8Array; done: boolean }> {
    const session = this.openTransfers.get(req.transferId)
    if (!session) {
      throw new Error('Unknown or expired open transferId')
    }
    session.lastActivityMs = Date.now()
    assertValidAssetId(req.assetId)

    if (!Number.isFinite(req.offset) || req.offset < 0) {
      throw new Error(`Invalid read offset: ${String(req.offset)}`)
    }
    if (!Number.isFinite(req.length) || req.length <= 0) {
      throw new Error(`Invalid read length: ${String(req.length)}`)
    }

    const assetBytes = session.assets.get(req.assetId)
    if (!assetBytes) {
      throw new Error(`Asset ${req.assetId} not found in project archive`)
    }

    const start = Math.floor(req.offset)
    const requestedLen = Math.floor(req.length) || DEFAULT_READ_CHUNK_BYTES
    const clampedLen = Math.min(MAX_READ_CHUNK_BYTES, Math.max(1, requestedLen))
    const end = Math.min(assetBytes.byteLength, start + clampedLen)

    const chunk = assetBytes.slice(start, end)
    return {
      data: chunk,
      done: end >= assetBytes.byteLength,
    }
  }

  async closeProjectTransfer(req: { transferId: string }): Promise<void> {
    this.openTransfers.delete(req.transferId)
    this.saveTransfers.delete(req.transferId)

    const exportSession = this.exportTransfers.get(req.transferId)
    if (exportSession) {
      this.exportTransfers.delete(req.transferId)
      if (!exportSession.closed) {
        exportSession.closed = true
        await exportSession.fileHandle.close().catch(() => undefined)
        await fs.unlink(exportSession.tmpPath).catch(() => undefined)
      }
    }
  }

  async beginExportWav(
    win: BrowserWindow,
    req: { defaultFilename: string; format?: ExportFormat },
  ): Promise<{ canceled: boolean; transferId?: string; error?: string }> {
    await this.pruneExpiredTransfers()
    if (this.getTotalActiveTransferCount() >= MAX_CONCURRENT_TRANSFERS) {
      return { canceled: false, error: 'Too many concurrent file transfers in progress.' }
    }

    const format: ExportFormat = req.format === 'mp3' ? 'mp3' : 'wav'
    const ext = format === 'mp3' ? '.mp3' : '.wav'
    const result = await dialog.showSaveDialog(win, {
      title: format === 'mp3' ? 'Export Stereo MP3' : 'Export Stereo WAV',
      defaultPath: sanitizeSuggestedName(req.defaultFilename, ext),
      filters:
        format === 'mp3'
          ? [{ name: 'MP3 Audio', extensions: ['mp3'] }]
          : [{ name: 'WAV Audio', extensions: ['wav'] }],
    })

    if (result.canceled || !result.filePath) {
      return { canceled: true }
    }

    await this.pruneExpiredTransfers()
    if (this.getTotalActiveTransferCount() >= MAX_CONCURRENT_TRANSFERS) {
      return { canceled: false, error: 'Too many concurrent file transfers in progress.' }
    }

    const targetPath = ensureExtension(result.filePath, ext)
    const tmpPath = `${targetPath}.tmp-${crypto.randomBytes(6).toString('hex')}`

    try {
      const fileHandle = await fs.open(tmpPath, 'w')
      const transferId = crypto.randomUUID()
      this.exportTransfers.set(transferId, {
        targetPath,
        tmpPath,
        fileHandle,
        totalWrittenBytes: 0,
        closed: false,
        lastActivityMs: Date.now(),
      })
      return { canceled: false, transferId }
    } catch (err) {
      return {
        canceled: false,
        error: err instanceof Error ? err.message : 'Failed to open export destination.',
      }
    }
  }

  async writeExportWavChunk(req: {
    transferId: string
    data: Uint8Array
  }): Promise<{ ok: boolean; error?: string }> {
    const session = this.exportTransfers.get(req.transferId)
    if (!session || session.closed) {
      return { ok: false, error: 'Unknown or closed export transferId.' }
    }
    session.lastActivityMs = Date.now()

    try {
      const buf = toBuffer(req.data)
      if (session.totalWrittenBytes + buf.byteLength > MAX_PROJECT_FILE_BYTES) {
        this.exportTransfers.delete(req.transferId)
        session.closed = true
        await session.fileHandle.close().catch(() => undefined)
        await fs.unlink(session.tmpPath).catch(() => undefined)
        return { ok: false, error: 'Export WAV exceeds maximum supported file size.' }
      }

      let written = 0
      while (written < buf.byteLength) {
        const res = await session.fileHandle.write(buf, written, buf.byteLength - written)
        if (res.bytesWritten <= 0) {
          throw new Error('Failed to write export WAV chunk to disk.')
        }
        written += res.bytesWritten
      }
      session.totalWrittenBytes += buf.byteLength
      return { ok: true }
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Failed to write WAV chunk.',
      }
    }
  }

  async commitExportWav(req: {
    transferId: string
  }): Promise<{ ok: boolean; savedName?: string; error?: string }> {
    const session = this.exportTransfers.get(req.transferId)
    if (!session || session.closed) {
      return { ok: false, error: 'Unknown or closed export transferId.' }
    }
    this.exportTransfers.delete(req.transferId)
    session.closed = true

    try {
      await session.fileHandle.sync()
      await session.fileHandle.close()
      await fs.rename(session.tmpPath, session.targetPath)
      return {
        ok: true,
        savedName: path.basename(session.targetPath),
      }
    } catch (err) {
      await session.fileHandle.close().catch(() => undefined)
      await fs.unlink(session.tmpPath).catch(() => undefined)
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Failed to finalize WAV export.',
      }
    }
  }

  async cleanupAllTransfers(): Promise<void> {
    this.openTransfers.clear()
    this.saveTransfers.clear()
    const exports = [...this.exportTransfers.values()]
    this.exportTransfers.clear()
    await Promise.all(
      exports.map(async (session) => {
        if (!session.closed) {
          session.closed = true
          await session.fileHandle.close().catch(() => undefined)
          await fs.unlink(session.tmpPath).catch(() => undefined)
        }
      }),
    )
  }
}
