import { app, ipcMain } from 'electron'
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron'
import {
  getMicPermissionStatus,
  isTrustedAppOrigin,
  openMicPrivacySettings,
  requestMicPermission,
} from './micPermissions'
import type { ProjectIOService } from './projectIO'

export interface IpcHandlerOptions {
  getMainWindow: () => BrowserWindow | null
  isDev: boolean
  devOrigin: string | null
  projectIO: ProjectIOService
  onDirtyChange: (dirty: boolean) => void
}

const IPC_CHANNELS = [
  'inton:getMicPermissionStatus',
  'inton:requestMicPermission',
  'inton:openMicPrivacySettings',
  'inton:relaunchApp',
  'inton:resetActiveProject',
  'inton:openAudioFileDialog',
  'inton:beginSaveProject',
  'inton:writeProjectAssetChunk',
  'inton:commitProjectSave',
  'inton:openProject',
  'inton:readProjectAssetChunk',
  'inton:closeProjectTransfer',
  'inton:beginExportWav',
  'inton:writeExportWavChunk',
  'inton:commitExportWav',
  'inton:setDirtyState',
] as const

const MAX_PROJECT_JSON_CHARS = 16 * 1024 * 1024 // 16M chars
const MAX_REQUIRED_ASSET_IDS = 1024
const MAX_TRANSFER_ID_LEN = 128
const MAX_FILENAME_LEN = 512

function assertRecord(value: unknown, name: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`Invalid IPC payload: expected object for ${name}`)
  }
  return value as Record<string, unknown>
}

function assertString(value: unknown, field: string, maxLen?: number): string {
  if (typeof value !== 'string') {
    throw new Error(`Invalid IPC field '${field}': expected string`)
  }
  if (maxLen !== undefined && value.length > maxLen) {
    throw new Error(`Invalid IPC field '${field}': exceeds maximum length`)
  }
  return value
}

function assertNonEmptyString(value: unknown, field: string, maxLen?: number): string {
  const s = assertString(value, field, maxLen)
  if (s.length === 0) {
    throw new Error(`Invalid IPC field '${field}': expected non-empty string`)
  }
  return s
}

function assertBoolean(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') {
    throw new Error(`Invalid IPC field '${field}': expected boolean`)
  }
  return value
}

function assertFiniteNumber(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`Invalid IPC field '${field}': expected finite number`)
  }
  return value
}

function assertUint8Array(value: unknown, field: string): Uint8Array {
  if (!(value instanceof Uint8Array)) {
    throw new Error(`Invalid IPC field '${field}': expected Uint8Array`)
  }
  return value
}

function assertStringArray(value: unknown, field: string, maxItems: number): string[] {
  if (!Array.isArray(value) || value.length > maxItems) {
    throw new Error(`Invalid IPC field '${field}': expected array (max ${maxItems} items)`)
  }
  const out: string[] = []
  for (let i = 0; i < value.length; i++) {
    if (typeof value[i] !== 'string') {
      throw new Error(`Invalid IPC field '${field}[${i}]': expected string`)
    }
    out.push(value[i] as string)
  }
  return out
}

export function registerIpcHandlers(options: IpcHandlerOptions): void {
  const { getMainWindow, isDev, devOrigin, projectIO, onDirtyChange } = options

  function assertTrustedSender(event: IpcMainInvokeEvent): BrowserWindow {
    const win = getMainWindow()
    if (!win || win.isDestroyed() || event.sender !== win.webContents) {
      throw new Error('Unauthorized IPC sender')
    }
    const frame = event.senderFrame
    if (
      !frame ||
      frame !== win.webContents.mainFrame ||
      !isTrustedAppOrigin(frame.url, isDev, devOrigin)
    ) {
      throw new Error(`Untrusted IPC origin/frame: ${frame?.url ?? '<missing>'}`)
    }
    return win
  }

  for (const channel of IPC_CHANNELS) {
    ipcMain.removeHandler(channel)
  }

  ipcMain.handle('inton:getMicPermissionStatus', (event) => {
    assertTrustedSender(event)
    return getMicPermissionStatus()
  })

  ipcMain.handle('inton:requestMicPermission', async (event) => {
    assertTrustedSender(event)
    return requestMicPermission()
  })

  ipcMain.handle('inton:openMicPrivacySettings', async (event) => {
    assertTrustedSender(event)
    await openMicPrivacySettings()
  })

  ipcMain.handle('inton:relaunchApp', async (event) => {
    assertTrustedSender(event)
    await projectIO.cleanupAllTransfers()
    app.relaunch()
    app.exit(0)
  })

  ipcMain.handle('inton:resetActiveProject', (event) => {
    assertTrustedSender(event)
    projectIO.resetActiveProject()
  })

  ipcMain.handle('inton:openAudioFileDialog', async (event) => {
    const win = assertTrustedSender(event)
    return projectIO.openAudioFileDialog(win)
  })

  ipcMain.handle('inton:beginSaveProject', async (event, rawReq: unknown) => {
    const win = assertTrustedSender(event)
    const obj = assertRecord(rawReq, 'beginSaveProject')
    const req = {
      projectJson: assertNonEmptyString(obj.projectJson, 'projectJson', MAX_PROJECT_JSON_CHARS),
      saveAs: assertBoolean(obj.saveAs, 'saveAs'),
      suggestedName: assertString(obj.suggestedName, 'suggestedName', MAX_FILENAME_LEN),
      requiredAssetIds: assertStringArray(
        obj.requiredAssetIds,
        'requiredAssetIds',
        MAX_REQUIRED_ASSET_IDS,
      ),
    }
    return projectIO.beginSaveProject(win, req)
  })

  ipcMain.handle('inton:writeProjectAssetChunk', async (event, rawReq: unknown) => {
    assertTrustedSender(event)
    const obj = assertRecord(rawReq, 'writeProjectAssetChunk')
    const req = {
      transferId: assertNonEmptyString(obj.transferId, 'transferId', MAX_TRANSFER_ID_LEN),
      assetId: assertNonEmptyString(obj.assetId, 'assetId', 128),
      data: assertUint8Array(obj.data, 'data'),
    }
    return projectIO.writeProjectAssetChunk(req)
  })

  ipcMain.handle('inton:commitProjectSave', async (event, rawReq: unknown) => {
    assertTrustedSender(event)
    const obj = assertRecord(rawReq, 'commitProjectSave')
    const req = {
      transferId: assertNonEmptyString(obj.transferId, 'transferId', MAX_TRANSFER_ID_LEN),
    }
    return projectIO.commitProjectSave(req)
  })

  ipcMain.handle('inton:openProject', async (event) => {
    const win = assertTrustedSender(event)
    return projectIO.openProject(win)
  })

  ipcMain.handle('inton:readProjectAssetChunk', async (event, rawReq: unknown) => {
    assertTrustedSender(event)
    const obj = assertRecord(rawReq, 'readProjectAssetChunk')
    const offset = assertFiniteNumber(obj.offset, 'offset')
    const length = assertFiniteNumber(obj.length, 'length')
    if (offset < 0 || length <= 0) {
      throw new Error('Invalid IPC chunk bounds: offset must be >= 0 and length must be > 0')
    }
    const req = {
      transferId: assertNonEmptyString(obj.transferId, 'transferId', MAX_TRANSFER_ID_LEN),
      assetId: assertNonEmptyString(obj.assetId, 'assetId', 128),
      offset,
      length,
    }
    return projectIO.readProjectAssetChunk(req)
  })

  ipcMain.handle('inton:closeProjectTransfer', async (event, rawReq: unknown) => {
    assertTrustedSender(event)
    const obj = assertRecord(rawReq, 'closeProjectTransfer')
    const req = {
      transferId: assertNonEmptyString(obj.transferId, 'transferId', MAX_TRANSFER_ID_LEN),
    }
    await projectIO.closeProjectTransfer(req)
  })

  ipcMain.handle('inton:beginExportWav', async (event, rawReq: unknown) => {
    const win = assertTrustedSender(event)
    const obj = assertRecord(rawReq, 'beginExportWav')
    const req = {
      defaultFilename: assertString(obj.defaultFilename, 'defaultFilename', MAX_FILENAME_LEN),
    }
    return projectIO.beginExportWav(win, req)
  })

  ipcMain.handle('inton:writeExportWavChunk', async (event, rawReq: unknown) => {
    assertTrustedSender(event)
    const obj = assertRecord(rawReq, 'writeExportWavChunk')
    const req = {
      transferId: assertNonEmptyString(obj.transferId, 'transferId', MAX_TRANSFER_ID_LEN),
      data: assertUint8Array(obj.data, 'data'),
    }
    return projectIO.writeExportWavChunk(req)
  })

  ipcMain.handle('inton:commitExportWav', async (event, rawReq: unknown) => {
    assertTrustedSender(event)
    const obj = assertRecord(rawReq, 'commitExportWav')
    const req = {
      transferId: assertNonEmptyString(obj.transferId, 'transferId', MAX_TRANSFER_ID_LEN),
    }
    return projectIO.commitExportWav(req)
  })

  ipcMain.handle('inton:setDirtyState', (event, dirty: unknown) => {
    assertTrustedSender(event)
    onDirtyChange(assertBoolean(dirty, 'dirty'))
  })
}
