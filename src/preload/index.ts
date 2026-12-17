import { contextBridge, ipcRenderer } from 'electron'
import type { IpcRendererEvent } from 'electron'
import type { ExternalOpenRequest, IntonApi, MenuAction } from '../shared/types'

const hasDevFlag =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  process.argv.includes('--inton-dev')

const intonApi: IntonApi = {
  platform: typeof process !== 'undefined' ? process.platform : 'unknown',
  isDev:
    typeof process !== 'undefined' &&
    Boolean(process.env?.ELECTRON_RENDERER_URL) &&
    hasDevFlag,

  getMicPermissionStatus() {
    return ipcRenderer.invoke('inton:getMicPermissionStatus')
  },

  requestMicPermission() {
    return ipcRenderer.invoke('inton:requestMicPermission')
  },

  openMicPrivacySettings() {
    return ipcRenderer.invoke('inton:openMicPrivacySettings')
  },

  relaunchApp() {
    return ipcRenderer.invoke('inton:relaunchApp')
  },

  resetActiveProject() {
    return ipcRenderer.invoke('inton:resetActiveProject')
  },

  openAudioFileDialog() {
    return ipcRenderer.invoke('inton:openAudioFileDialog')
  },

  openExternalUrl(req) {
    return ipcRenderer.invoke('inton:openExternalUrl', req)
  },

  beginSaveProject(req) {
    return ipcRenderer.invoke('inton:beginSaveProject', req)
  },

  writeProjectAssetChunk(req) {
    return ipcRenderer.invoke('inton:writeProjectAssetChunk', req)
  },

  commitProjectSave(req) {
    return ipcRenderer.invoke('inton:commitProjectSave', req)
  },

  openProject() {
    return ipcRenderer.invoke('inton:openProject')
  },

  commitProjectOpen(req) {
    return ipcRenderer.invoke('inton:commitProjectOpen', req)
  },

  consumePendingOpenFile() {
    return ipcRenderer.invoke('inton:consumePendingOpenFile')
  },

  acceptExternalOpen(req) {
    return ipcRenderer.invoke('inton:acceptExternalOpen', req)
  },

  rejectExternalOpen(req) {
    return ipcRenderer.invoke('inton:rejectExternalOpen', req)
  },

  readProjectAssetChunk(req) {
    return ipcRenderer.invoke('inton:readProjectAssetChunk', req)
  },

  closeProjectTransfer(req) {
    return ipcRenderer.invoke('inton:closeProjectTransfer', req)
  },

  beginExportWav(req) {
    return ipcRenderer.invoke('inton:beginExportWav', req)
  },

  writeExportWavChunk(req) {
    return ipcRenderer.invoke('inton:writeExportWavChunk', req)
  },

  commitExportWav(req) {
    return ipcRenderer.invoke('inton:commitExportWav', req)
  },

  setDirtyState(dirty, recording) {
    return ipcRenderer.invoke('inton:setDirtyState', dirty, recording)
  },

  finishCloseSave(saved) {
    return ipcRenderer.invoke('inton:finishCloseSave', saved)
  },

  onMenuAction(cb: (action: MenuAction) => void) {
    const listener = (_event: IpcRendererEvent, action: MenuAction) => {
      cb(action)
    }
    ipcRenderer.on('inton:menuAction', listener)
    return () => {
      ipcRenderer.removeListener('inton:menuAction', listener)
    }
  },

  onPowerEvent(cb: (event: 'suspend' | 'resume') => void) {
    const listener = (_event: IpcRendererEvent, eventName: 'suspend' | 'resume') => {
      cb(eventName)
    }
    ipcRenderer.on('inton:powerEvent', listener)
    return () => {
      ipcRenderer.removeListener('inton:powerEvent', listener)
    }
  },

  onExternalOpenRequest(cb: (req: ExternalOpenRequest) => void) {
    const listener = (_event: IpcRendererEvent, req: ExternalOpenRequest) => {
      cb(req)
    }
    ipcRenderer.on('inton:externalOpenRequest', listener)
    return () => {
      ipcRenderer.removeListener('inton:externalOpenRequest', listener)
    }
  },
}

contextBridge.exposeInMainWorld('intonApi', intonApi)
