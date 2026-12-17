import { app, ipcMain, shell } from 'electron'
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron'
import { isAllowedExternalUrl } from '../shared/stemTools'
import type { ExportFormat } from '../shared/types'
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
  getIsDirty: () => boolean
  onDirtyChange: (dirty: boolean, recording: boolean) => void
  onCloseSave: (saved: boolean) => void
  onActiveProjectPathChange: (filePath: string | null) => void
  onRendererReadyForExternalOpen: () => void
}

export const IPC_CHANNELS = {
  getMicPermissionStatus: 'inton:getMicPermissionStatus',
  requestMicPermission: 'inton:requestMicPermission',
  openMicPrivacySettings: 'inton:openMicPrivacySettings',
  relaunchApp: 'inton:relaunchApp',
  resetActiveProject: 'inton:resetActiveProject',
  openAudioFileDialog: 'inton:openAudioFileDialog',
  openExternalUrl: 'inton:openExternalUrl',
  beginSaveProject: 'inton:beginSaveProject',
  writeProjectAssetChunk: 'inton:writeProjectAssetChunk',
  commitProjectSave: 'inton:commitProjectSave',
  openProject: 'inton:openProject',
  commitProjectOpen: 'inton:commitProjectOpen',
  consumePendingOpenFile: 'inton:consumePendingOpenFile',
  acceptExternalOpen: 'inton:acceptExternalOpen',
  rejectExternalOpen: 'inton:rejectExternalOpen',
  readProjectAssetChunk: 'inton:readProjectAssetChunk',
  closeProjectTransfer: 'inton:closeProjectTransfer',
  beginExportWav: 'inton:beginExportWav',
  writeExportWavChunk: 'inton:writeExportWavChunk',
  commitExportWav: 'inton:commitExportWav',
  setDirtyState: 'inton:setDirtyState',
  finishCloseSave: 'inton:finishCloseSave',
  externalOpenRequest: 'inton:externalOpenRequest',
} as const

const INVOKE_CHANNELS = [
  IPC_CHANNELS.getMicPermissionStatus,
  IPC_CHANNELS.requestMicPermission,
  IPC_CHANNELS.openMicPrivacySettings,
  IPC_CHANNELS.relaunchApp,
  IPC_CHANNELS.resetActiveProject,
  IPC_CHANNELS.openAudioFileDialog,
  IPC_CHANNELS.openExternalUrl,
  IPC_CHANNELS.beginSaveProject,
  IPC_CHANNELS.writeProjectAssetChunk,
  IPC_CHANNELS.commitProjectSave,
  IPC_CHANNELS.openProject,
  IPC_CHANNELS.commitProjectOpen,
  IPC_CHANNELS.consumePendingOpenFile,
  IPC_CHANNELS.acceptExternalOpen,
  IPC_CHANNELS.rejectExternalOpen,
  IPC_CHANNELS.readProjectAssetChunk,
  IPC_CHANNELS.closeProjectTransfer,
  IPC_CHANNELS.beginExportWav,
  IPC_CHANNELS.writeExportWavChunk,
  IPC_CHANNELS.commitExportWav,
  IPC_CHANNELS.setDirtyState,
  IPC_CHANNELS.finishCloseSave,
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
  const {
    getMainWindow,
    isDev,
    devOrigin,
    projectIO,
    getIsDirty,
    onDirtyChange,
    onActiveProjectPathChange,
    onRendererReadyForExternalOpen,
  } = options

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

  for (const channel of INVOKE_CHANNELS) {
    ipcMain.removeHandler(channel)
  }

  ipcMain.handle(IPC_CHANNELS.getMicPermissionStatus, (event) => {
    assertTrustedSender(event)
    return getMicPermissionStatus()
  })

  ipcMain.handle(IPC_CHANNELS.requestMicPermission, async (event) => {
    assertTrustedSender(event)
    return requestMicPermission()
  })

  ipcMain.handle(IPC_CHANNELS.openMicPrivacySettings, async (event) => {
    assertTrustedSender(event)
    await openMicPrivacySettings()
  })

  ipcMain.handle(IPC_CHANNELS.relaunchApp, async (event) => {
    assertTrustedSender(event)
    await projectIO.cleanupAllTransfers()
    app.relaunch()
    app.exit(0)
  })

  ipcMain.handle(IPC_CHANNELS.resetActiveProject, (event) => {
    assertTrustedSender(event)
    projectIO.resetActiveProject()
    onActiveProjectPathChange(null)
  })

  ipcMain.handle(IPC_CHANNELS.openAudioFileDialog, async (event) => {
    const win = assertTrustedSender(event)
    return projectIO.openAudioFileDialog(win)
  })

  ipcMain.handle(IPC_CHANNELS.openExternalUrl, async (event, rawReq: unknown) => {
    assertTrustedSender(event)
    const obj = assertRecord(rawReq, 'openExternalUrl')
    const url = assertNonEmptyString(obj.url, 'url', 256)
    if (!isAllowedExternalUrl(url)) {
      return { ok: false, error: 'URL is not in the approved stem-tool allowlist.' }
    }
    try {
      await shell.openExternal(url)
      return { ok: true }
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Failed to open external browser.',
      }
    }
  })

  ipcMain.handle(IPC_CHANNELS.beginSaveProject, async (event, rawReq: unknown) => {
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

  ipcMain.handle(IPC_CHANNELS.writeProjectAssetChunk, async (event, rawReq: unknown) => {
    assertTrustedSender(event)
    const obj = assertRecord(rawReq, 'writeProjectAssetChunk')
    const req = {
      transferId: assertNonEmptyString(obj.transferId, 'transferId', MAX_TRANSFER_ID_LEN),
      assetId: assertNonEmptyString(obj.assetId, 'assetId', 128),
      data: assertUint8Array(obj.data, 'data'),
    }
    return projectIO.writeProjectAssetChunk(req)
  })

  ipcMain.handle(IPC_CHANNELS.commitProjectSave, async (event, rawReq: unknown) => {
    assertTrustedSender(event)
    const obj = assertRecord(rawReq, 'commitProjectSave')
    const req = {
      transferId: assertNonEmptyString(obj.transferId, 'transferId', MAX_TRANSFER_ID_LEN),
    }
    const res = await projectIO.commitProjectSave(req)
    if (res.ok) {
      onActiveProjectPathChange(projectIO.getActiveProjectPath())
    }
    return res
  })

  ipcMain.handle(IPC_CHANNELS.openProject, async (event) => {
    const win = assertTrustedSender(event)
    return projectIO.openProject(win)
  })

  ipcMain.handle(IPC_CHANNELS.commitProjectOpen, (event, rawReq: unknown) => {
    assertTrustedSender(event)
    const obj = assertRecord(rawReq, 'commitProjectOpen')
    const req = {
      transferId: assertNonEmptyString(obj.transferId, 'transferId', MAX_TRANSFER_ID_LEN),
    }
    const res = projectIO.commitProjectOpen(req)
    if (res.ok) {
      onActiveProjectPathChange(projectIO.getActiveProjectPath())
    }
    return res
  })

  ipcMain.handle(IPC_CHANNELS.consumePendingOpenFile, (event) => {
    assertTrustedSender(event)
    onRendererReadyForExternalOpen()
    return projectIO.consumePendingExternalOpen()
  })

  ipcMain.handle(IPC_CHANNELS.acceptExternalOpen, async (event, rawReq: unknown) => {
    const win = assertTrustedSender(event)
    const obj = assertRecord(rawReq, 'acceptExternalOpen')
    const requestId = assertNonEmptyString(obj.requestId, 'requestId', MAX_TRANSFER_ID_LEN)
    return projectIO.acceptExternalOpen(win, requestId, getIsDirty())
  })

  ipcMain.handle(IPC_CHANNELS.rejectExternalOpen, (event, rawReq: unknown) => {
    assertTrustedSender(event)
    const obj = assertRecord(rawReq, 'rejectExternalOpen')
    const requestId = assertNonEmptyString(obj.requestId, 'requestId', MAX_TRANSFER_ID_LEN)
    projectIO.rejectExternalOpen(requestId)
  })

  ipcMain.handle(IPC_CHANNELS.readProjectAssetChunk, async (event, rawReq: unknown) => {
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

  ipcMain.handle(IPC_CHANNELS.closeProjectTransfer, async (event, rawReq: unknown) => {
    assertTrustedSender(event)
    const obj = assertRecord(rawReq, 'closeProjectTransfer')
    const req = {
      transferId: assertNonEmptyString(obj.transferId, 'transferId', MAX_TRANSFER_ID_LEN),
    }
    await projectIO.closeProjectTransfer(req)
  })

  ipcMain.handle(IPC_CHANNELS.beginExportWav, async (event, rawReq: unknown) => {
    const win = assertTrustedSender(event)
    const obj = assertRecord(rawReq, 'beginExportWav')
    let format: ExportFormat = 'wav'
    if (obj.format !== undefined) {
      const rawFormat = assertString(obj.format, 'format', 16)
      if (rawFormat !== 'wav' && rawFormat !== 'mp3') {
        throw new Error(`Invalid IPC field 'format': expected 'wav' or 'mp3'`)
      }
      format = rawFormat
    }
    const req = {
      defaultFilename: assertString(obj.defaultFilename, 'defaultFilename', MAX_FILENAME_LEN),
      format,
    }
    return projectIO.beginExportWav(win, req)
  })

  ipcMain.handle(IPC_CHANNELS.writeExportWavChunk, async (event, rawReq: unknown) => {
    assertTrustedSender(event)
    const obj = assertRecord(rawReq, 'writeExportWavChunk')
    const req = {
      transferId: assertNonEmptyString(obj.transferId, 'transferId', MAX_TRANSFER_ID_LEN),
      data: assertUint8Array(obj.data, 'data'),
    }
    return projectIO.writeExportWavChunk(req)
  })

  ipcMain.handle(IPC_CHANNELS.commitExportWav, async (event, rawReq: unknown) => {
    assertTrustedSender(event)
    const obj = assertRecord(rawReq, 'commitExportWav')
    const req = {
      transferId: assertNonEmptyString(obj.transferId, 'transferId', MAX_TRANSFER_ID_LEN),
    }
    return projectIO.commitExportWav(req)
  })

  ipcMain.handle(IPC_CHANNELS.finishCloseSave, (event, saved: unknown) => {
    assertTrustedSender(event)
    options.onCloseSave(assertBoolean(saved, 'saved'))
  })

  ipcMain.handle(IPC_CHANNELS.setDirtyState, (event, dirty: unknown, recording: unknown) => {
    assertTrustedSender(event)
    onDirtyChange(assertBoolean(dirty, 'dirty'), assertBoolean(recording, 'recording'))
  })
}
