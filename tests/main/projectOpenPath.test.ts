import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { BrowserWindow } from 'electron'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { PROJECT_SCHEMA_VERSION } from '../../src/shared/types'
import { createStoreZip } from '../../src/shared/zipStore'

const showMessageBoxMock = vi.fn()
const showOpenDialogMock = vi.fn()
const showSaveDialogMock = vi.fn()

vi.mock('electron', () => ({
  dialog: {
    showMessageBox: (...args: unknown[]) => showMessageBoxMock(...args),
    showOpenDialog: (...args: unknown[]) => showOpenDialogMock(...args),
    showSaveDialog: (...args: unknown[]) => showSaveDialogMock(...args),
  },
}))

import { ProjectIOService, validateIntonOpenPath } from '../../src/main/projectIO'

const textEncoder = new TextEncoder()

function makeValidIntonArchive(projectId = 'proj-12345678', assetId = 'asset-12345678'): Uint8Array {
  const projectJson = JSON.stringify({
    schemaVersion: PROJECT_SCHEMA_VERSION,
    id: projectId,
    name: 'Test Session',
    bpm: 120,
    timeSignature: '4/4',
    projectKey: 0,
    projectScale: 'major',
    metronomeEnabled: false,
    countInEnabled: false,
    latencyOffsetMs: 0,
    tracks: [],
    assets: {},
  })
  const entries = new Map<string, Uint8Array>()
  entries.set('project.json', textEncoder.encode(projectJson))
  entries.set(`assets/${assetId}.wav`, new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00]))
  return createStoreZip(entries)
}

describe('validateIntonOpenPath', () => {
  let tmpDir: string
  let validIntonPath: string
  let upperIntonPath: string
  let symlinkToIntonPath: string
  let targetTxtPath: string
  let evilSymlinkPath: string
  let emptyIntonPath: string
  let dirIntonPath: string

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'inton-open-path-'))
    validIntonPath = path.join(tmpDir, 'my_song.inton')
    upperIntonPath = path.join(tmpDir, 'UPPER_TAKE.INTON')
    symlinkToIntonPath = path.join(tmpDir, 'alias.inton')
    targetTxtPath = path.join(tmpDir, 'target.txt')
    evilSymlinkPath = path.join(tmpDir, 'evil.inton')
    emptyIntonPath = path.join(tmpDir, 'empty.inton')
    dirIntonPath = path.join(tmpDir, 'folder.inton')

    await fs.writeFile(validIntonPath, makeValidIntonArchive('proj-valid-01', 'asset-valid-01'))
    await fs.writeFile(upperIntonPath, makeValidIntonArchive('proj-upper-01', 'asset-upper-01'))
    await fs.symlink(validIntonPath, symlinkToIntonPath)
    await fs.writeFile(targetTxtPath, 'not an inton archive')
    await fs.symlink(targetTxtPath, evilSymlinkPath)
    await fs.writeFile(emptyIntonPath, new Uint8Array(0))
    await fs.mkdir(dirIntonPath)
  })

  afterAll(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  it('accepts a valid .inton file and returns realPath, projectName, and size', async () => {
    const res = await validateIntonOpenPath(validIntonPath)
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.realPath).toBe(await fs.realpath(validIntonPath))
      expect(res.projectName).toBe('my_song')
      expect(res.size).toBeGreaterThan(0)
    }
  })

  it('accepts case-insensitive .INTON extension and strips it from projectName', async () => {
    const res = await validateIntonOpenPath(upperIntonPath)
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.projectName).toBe('UPPER_TAKE')
      expect(res.size).toBeGreaterThan(0)
    }
  })

  it('accepts a symlink whose resolved target is also a .inton file', async () => {
    const res = await validateIntonOpenPath(symlinkToIntonPath)
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.realPath).toBe(await fs.realpath(validIntonPath))
      expect(res.projectName).toBe('my_song')
    }
  })

  it('rejects empty or non-string paths', async () => {
    expect((await validateIntonOpenPath('')).ok).toBe(false)
    expect((await validateIntonOpenPath('   ')).ok).toBe(false)
    expect((await validateIntonOpenPath(null as unknown as string)).ok).toBe(false)
  })

  it('rejects relative paths', async () => {
    const res = await validateIntonOpenPath('relative/song.inton')
    expect(res.ok).toBe(false)
  })

  it('rejects paths containing NUL bytes', async () => {
    const res = await validateIntonOpenPath(`${tmpDir}/song\0.inton`)
    expect(res.ok).toBe(false)
  })

  it('rejects non-.inton files such as .txt', async () => {
    const res = await validateIntonOpenPath(targetTxtPath)
    expect(res.ok).toBe(false)
  })

  it('rejects symlink evil.inton -> target.txt whose resolved target is not .inton', async () => {
    const res = await validateIntonOpenPath(evilSymlinkPath)
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.error).toMatch(/\.inton/i)
    }
  })

  it('rejects empty .inton files', async () => {
    const res = await validateIntonOpenPath(emptyIntonPath)
    expect(res.ok).toBe(false)
  })

  it('rejects directories named with .inton extension', async () => {
    const res = await validateIntonOpenPath(dirIntonPath)
    expect(res.ok).toBe(false)
  })

  it('rejects nonexistent .inton files', async () => {
    const res = await validateIntonOpenPath(path.join(tmpDir, 'does_not_exist.inton'))
    expect(res.ok).toBe(false)
  })
})

describe('ProjectIOService two-phase open & external open handshake', () => {
  let tmpDir: string
  let firstIntonPath: string
  let secondIntonPath: string
  let badAssetIntonPath: string
  const fakeWin = {} as BrowserWindow

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'inton-io-service-'))
    firstIntonPath = path.join(tmpDir, 'first.inton')
    secondIntonPath = path.join(tmpDir, 'second.inton')
    badAssetIntonPath = path.join(tmpDir, 'bad_asset.inton')

    await fs.writeFile(firstIntonPath, makeValidIntonArchive('proj-first-01', 'asset-first-01'))
    await fs.writeFile(secondIntonPath, makeValidIntonArchive('proj-second-02', 'asset-second-02'))

    const badEntries = new Map<string, Uint8Array>()
    badEntries.set(
      'project.json',
      textEncoder.encode(JSON.stringify({ schemaVersion: PROJECT_SCHEMA_VERSION, id: 'proj-bad-01' })),
    )
    badEntries.set('assets/BAD_ID!.wav', new Uint8Array([1, 2, 3, 4]))
    await fs.writeFile(badAssetIntonPath, createStoreZip(badEntries))
  })

  afterAll(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  beforeEach(() => {
    showMessageBoxMock.mockReset()
    showOpenDialogMock.mockReset()
    showSaveDialogMock.mockReset()
  })

  it('defers promoting activeProjectPath until commitProjectOpen succeeds', async () => {
    const service = new ProjectIOService()
    expect(service.getActiveProjectPath()).toBeNull()

    const firstOpen = await service.openProjectFromPath(firstIntonPath)
    expect(firstOpen.canceled).toBe(false)
    expect(firstOpen.transferId).toBeTruthy()
    // Still null before commitProjectOpen!
    expect(service.getActiveProjectPath()).toBeNull()

    const commitFirst = service.commitProjectOpen({ transferId: firstOpen.transferId! })
    expect(commitFirst.ok).toBe(true)
    expect(service.getActiveProjectPath()).toBe(await fs.realpath(firstIntonPath))

    // Start opening second project, then abort without committing -> first activeProjectPath must NOT be hijacked!
    const secondOpen = await service.openProjectFromPath(secondIntonPath)
    expect(secondOpen.transferId).toBeTruthy()
    expect(service.getActiveProjectPath()).toBe(await fs.realpath(firstIntonPath))

    await service.closeProjectTransfer({ transferId: secondOpen.transferId! })
    expect(service.getActiveProjectPath()).toBe(await fs.realpath(firstIntonPath))
    expect(service.commitProjectOpen({ transferId: secondOpen.transferId! }).ok).toBe(false)
  })

  it('rejects archives with invalid assetId entries', async () => {
    const service = new ProjectIOService()
    const res = await service.openProjectFromPath(badAssetIntonPath)
    expect(res.canceled).toBe(false)
    expect(res.transferId).toBeUndefined()
    expect(res.error).toMatch(/Invalid assetId/i)
  })

  it('queues external opens without exposing raw filePath, honors dirty Cancel/Discard, and supports reject', async () => {
    const service = new ProjectIOService()

    const req1 = service.queueExternalOpen(firstIntonPath)
    expect(req1.filename).toBe('first.inton')
    expect('filePath' in (req1 as unknown as Record<string, unknown>)).toBe(false)

    // consumePendingExternalOpen keeps request mapped until accepted or rejected
    expect(service.consumePendingExternalOpen()).toEqual(req1)
    expect(service.peekPendingExternalOpen()).toEqual(req1)

    service.rejectExternalOpen(req1.requestId)
    expect(service.peekPendingExternalOpen()).toBeNull()

    // Queue again and test dirty Cancel (response: 1)
    const req2 = service.queueExternalOpen(firstIntonPath)
    showMessageBoxMock.mockResolvedValueOnce({ response: 1, checkboxChecked: false })
    const cancelRes = await service.acceptExternalOpen(fakeWin, req2.requestId, true)
    expect(cancelRes).toEqual({ canceled: true })
    expect(showMessageBoxMock).toHaveBeenCalledTimes(1)
    expect(service.getActiveProjectPath()).toBeNull()

    // Queue again and test dirty Discard (response: 0) -> opens transfer with deferred commit
    const req3 = service.queueExternalOpen(secondIntonPath)
    showMessageBoxMock.mockResolvedValueOnce({ response: 0, checkboxChecked: false })
    const openRes = await service.acceptExternalOpen(fakeWin, req3.requestId, true)
    expect(openRes.canceled).toBe(false)
    expect(openRes.transferId).toBeTruthy()
    expect(openRes.projectName).toBe('second')
    expect(service.getActiveProjectPath()).toBeNull()

    const commit = service.commitProjectOpen({ transferId: openRes.transferId! })
    expect(commit.ok).toBe(true)
    expect(service.getActiveProjectPath()).toBe(await fs.realpath(secondIntonPath))
  })

  it('keeps the Finder request pending only until save completes or is canceled', async () => {
    const service = new ProjectIOService()
    const request = service.queueExternalOpen(firstIntonPath)
    showMessageBoxMock.mockResolvedValueOnce({ response: 2 })
    const result = await service.acceptExternalOpen(fakeWin, request.requestId, true)
    expect(result.saveRequested).toBe(true)
    expect(service.peekPendingExternalOpen()).toEqual(request)
    expect(service.getActiveProjectPath()).toBeNull()
    const opened = await service.acceptExternalOpen(fakeWin, request.requestId, false)
    expect(opened.transferId).toBeTruthy()
    expect(service.peekPendingExternalOpen()).toBeNull()
  })

  it('serializes acceptExternalOpen so concurrent requests never stack dirty confirmation dialogs', async () => {
    const service = new ProjectIOService()
    const req1 = service.queueExternalOpen(firstIntonPath)

    let resolveDialog!: (val: { response: number; checkboxChecked: boolean }) => void
    const dialogPromise = new Promise<{ response: number; checkboxChecked: boolean }>((resolve) => {
      resolveDialog = resolve
    })
    showMessageBoxMock.mockReturnValueOnce(dialogPromise)

    const firstAcceptPromise = service.acceptExternalOpen(fakeWin, req1.requestId, true)

    // Simulate a second Finder open-file arriving while the dirty confirmation dialog is still open
    const req2 = service.queueExternalOpen(secondIntonPath)
    const concurrentResult = await service.acceptExternalOpen(fakeWin, req2.requestId, true)
    expect(concurrentResult).toEqual({ canceled: true })
    expect(showMessageBoxMock).toHaveBeenCalledTimes(1)

    // Resolving the first dialog completes the first open and releases the lock
    resolveDialog({ response: 0, checkboxChecked: false })
    const firstResult = await firstAcceptPromise
    expect(firstResult.canceled).toBe(false)
    expect(firstResult.transferId).toBeTruthy()
    expect(firstResult.projectName).toBe('first')

    // After the first accept completes, subsequent requests work cleanly
    const req3 = service.queueExternalOpen(secondIntonPath)
    const thirdResult = await service.acceptExternalOpen(fakeWin, req3.requestId, false)
    expect(thirdResult.canceled).toBe(false)
    expect(thirdResult.projectName).toBe('second')
  })

  it('opens a valid symlinked .inton via O_NOFOLLOW handle read without exposing TOCTOU', async () => {
    const service = new ProjectIOService()
    const linkPath = path.join(tmpDir, 'linked_first.inton')
    await fs.symlink(firstIntonPath, linkPath)
    try {
      const res = await service.openProjectFromPath(linkPath)
      expect(res.canceled).toBe(false)
      expect(res.transferId).toBeTruthy()
      expect(res.projectName).toBe('first')
      const commit = service.commitProjectOpen({ transferId: res.transferId! })
      expect(commit.ok).toBe(true)
      expect(service.getActiveProjectPath()).toBe(await fs.realpath(firstIntonPath))
    } finally {
      await fs.unlink(linkPath).catch(() => undefined)
    }
  })
})
