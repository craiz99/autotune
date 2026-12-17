import path from 'node:path'
import { app, BrowserWindow, dialog, Menu, powerMonitor, session } from 'electron'
import type { MenuItemConstructorOptions } from 'electron'
import type { MenuAction } from '../shared/types'
import { IPC_CHANNELS, registerIpcHandlers } from './ipcHandlers'
import { configureSessionMediaPermissions, isTrustedAppOrigin } from './micPermissions'
import { ProjectIOService } from './projectIO'
import { registerIntonProtocolHandler, registerIntonScheme } from './protocol'

// Must execute BEFORE app.whenReady()
registerIntonScheme()
const gotSingleInstanceLock = app.requestSingleInstanceLock()

const PROD_CSP_HEADER = [
  "default-src 'self' inton:",
  "script-src 'self' inton:",
  "style-src 'self' 'unsafe-inline' inton:",
  "worker-src 'self' blob: inton:",
  "media-src 'self' blob: inton:",
  "connect-src 'self' inton:",
  "img-src 'self' data: blob: inton:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ')

function buildDevCspHeader(origin: string): string {
  let wsOrigin = ''
  try {
    const parsed = new URL(origin)
    const wsProto = parsed.protocol === 'https:' ? 'wss:' : 'ws:'
    wsOrigin = `${wsProto}//${parsed.host}`
  } catch {
    wsOrigin = ''
  }
  const connectSources = wsOrigin ? `'self' inton: ${origin} ${wsOrigin}` : `'self' inton: ${origin}`
  return [
    `default-src 'self' inton: ${origin}`,
    `script-src 'self' 'unsafe-inline' inton: ${origin}`,
    `style-src 'self' 'unsafe-inline' inton: ${origin}`,
    `worker-src 'self' blob: inton: ${origin}`,
    `media-src 'self' blob: inton: ${origin}`,
    `connect-src ${connectSources}`,
    `img-src 'self' data: blob: inton: ${origin}`,
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ')
}

const rendererUrl = process.env.ELECTRON_RENDERER_URL
const isDev = !app.isPackaged && Boolean(rendererUrl)
const devOrigin = (() => {
  if (!isDev || !rendererUrl) return null
  try {
    return new URL(rendererUrl).origin
  } catch {
    return null
  }
})()
const activeCspHeader = isDev && devOrigin ? buildDevCspHeader(devOrigin) : PROD_CSP_HEADER

const projectIO = new ProjectIOService()
let mainWindow: BrowserWindow | null = null
let isDirty = false
let isRecording = false
let finishCloseSave: ((saved: boolean) => void) | null = null
let allowClose = false
let isQuitting = false
let isConfirmingClose = false
let didCleanupBeforeQuit = false
let rendererReadyForExternalOpen = false

function extractIntonPathFromArgv(
  argv: readonly string[],
  workingDirectory?: string,
): string | null {
  for (const arg of argv) {
    if (typeof arg !== 'string' || arg.length === 0 || arg.startsWith('-')) continue
    if (!/\.inton$/i.test(arg)) continue
    if (path.isAbsolute(arg)) return arg
    return workingDirectory ? path.resolve(workingDirectory, arg) : path.resolve(arg)
  }
  return null
}

function handleIncomingExternalFile(rawFilePath: string): void {
  if (typeof rawFilePath !== 'string' || !/\.inton$/i.test(rawFilePath)) {
    return
  }
  const req = projectIO.queueExternalOpen(rawFilePath)
  if (!app.isReady()) {
    return
  }
  if (!mainWindow || mainWindow.isDestroyed()) {
    mainWindow = createMainWindow()
    return
  }
  if (mainWindow.isMinimized()) {
    mainWindow.restore()
  }
  mainWindow.show()
  mainWindow.focus()
  if (rendererReadyForExternalOpen) {
    mainWindow.webContents.send(IPC_CHANNELS.externalOpenRequest, req)
  }
}

function sendMenuAction(action: MenuAction): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('inton:menuAction', action)
  }
}

function sendPowerEvent(kind: 'suspend' | 'resume'): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('inton:powerEvent', kind)
  }
}

function buildApplicationMenu(): Menu {
  const isMac = process.platform === 'darwin'

  const template: MenuItemConstructorOptions[] = [
    ...(isMac
      ? [
          {
            label: app.name,
            submenu: [
              { role: 'about' as const },
              { type: 'separator' as const },
              { role: 'services' as const },
              { type: 'separator' as const },
              { role: 'hide' as const },
              { role: 'hideOthers' as const },
              { role: 'unhide' as const },
              { type: 'separator' as const },
              { role: 'quit' as const },
            ],
          },
        ]
      : []),
    {
      label: 'File',
      submenu: [
        {
          label: 'New Project',
          accelerator: 'CmdOrCtrl+N',
          click: () => sendMenuAction('new-project'),
        },
        {
          label: 'New Vocal Layer',
          accelerator: 'CmdOrCtrl+Shift+N',
          click: () => sendMenuAction('new-vocal-layer'),
        },
        {
          label: 'Open Project…',
          accelerator: 'CmdOrCtrl+O',
          click: () => sendMenuAction('open-project'),
        },
        { type: 'separator' },
        {
          label: 'Save',
          accelerator: 'CmdOrCtrl+S',
          click: () => sendMenuAction('save-project'),
        },
        {
          label: 'Save As…',
          accelerator: 'CmdOrCtrl+Shift+S',
          click: () => sendMenuAction('save-project-as'),
        },
        { type: 'separator' },
        {
          label: 'Import Audio / Stems…',
          accelerator: 'CmdOrCtrl+I',
          click: () => sendMenuAction('import-audio'),
        },
        {
          label: 'Export Audio (WAV / MP3)…',
          accelerator: 'CmdOrCtrl+E',
          click: () => sendMenuAction('export-wav'),
        },
        { type: 'separator' },
        {
          label: 'Load Demo Take',
          accelerator: 'CmdOrCtrl+Shift+D',
          click: () => sendMenuAction('load-demo'),
        },
        { type: 'separator' },
        isMac ? { role: 'close' } : { role: 'quit' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        {
          label: 'Undo',
          accelerator: 'CmdOrCtrl+Z',
          click: () => sendMenuAction('undo'),
        },
        {
          label: 'Redo',
          accelerator: 'CmdOrCtrl+Shift+Z',
          click: () => sendMenuAction('redo'),
        },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' },
      ],
    },
    {
      label: 'Tools',
      submenu: [
        {
          label: 'Live Pitch Tuner',
          accelerator: 'CmdOrCtrl+Shift+T',
          click: () => sendMenuAction('toggle-tuner'),
        },
      ],
    },
    {
      label: 'View',
      submenu: [
        ...(isDev
          ? [
              { role: 'reload' as const },
              { role: 'forceReload' as const },
              { role: 'toggleDevTools' as const },
              { type: 'separator' as const },
            ]
          : []),
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    {
      label: 'Window',
      submenu: isMac
        ? [{ role: 'minimize' }, { role: 'zoom' }, { type: 'separator' }, { role: 'front' }]
        : [{ role: 'minimize' }, { role: 'close' }],
    },
  ]

  return Menu.buildFromTemplate(template)
}

function createMainWindow(): BrowserWindow {
  allowClose = false
  isConfirmingClose = false
  rendererReadyForExternalOpen = false

  const win = new BrowserWindow({
    width: 1360,
    height: 840,
    minWidth: 1080,
    minHeight: 680,
    backgroundColor: '#F4F3EE',
    title: 'Inton',
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      additionalArguments: isDev ? ['--inton-dev'] : [],
    },
  })

  configureSessionMediaPermissions(win, isDev, devOrigin)

  // Block untrusted navigations, redirects, webviews, and popups
  win.webContents.on('will-navigate', (event, targetUrl) => {
    if (!isDev || !isTrustedAppOrigin(targetUrl, isDev, devOrigin)) {
      event.preventDefault()
    }
  })

  win.webContents.on('will-redirect', (event, targetUrl) => {
    if (!isDev || !isTrustedAppOrigin(targetUrl, isDev, devOrigin)) {
      event.preventDefault()
    }
  })

  win.webContents.on('will-attach-webview', (event) => {
    event.preventDefault()
  })

  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))

  // Clean up any in-flight file transfers if the renderer reloads or crashes
  win.webContents.on('render-process-gone', () => {
    finishCloseSave?.(false)
    rendererReadyForExternalOpen = false
    void projectIO.cleanupAllTransfers()
  })

  win.webContents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace) {
      finishCloseSave?.(false)
      rendererReadyForExternalOpen = false
      void projectIO.cleanupAllTransfers()
    }
  })

  async function confirmClose(): Promise<boolean> {
    const recording = isRecording
    const { response } = await dialog.showMessageBox(win, {
      type: 'warning',
      buttons: recording
        ? ['Discard Recording', 'Cancel', 'Stop and Save']
        : ['Discard Changes', 'Cancel', 'Save'],
      defaultId: 1,
      cancelId: 1,
      title: 'Unsaved Changes',
      message: recording ? 'Stop recording and save before closing?' : 'Save changes before closing?',
      detail: recording
        ? 'Discarding will lose this take and any other unsaved edits.'
        : 'Discarding will lose your unsaved edits.',
    })
    if (response === 0) return recording || !isRecording
    if (response !== 2 || win.isDestroyed()) return false
    return new Promise<boolean>((resolve) => {
      finishCloseSave = (saved) => {
        finishCloseSave = null
        resolve(saved && !isDirty && !isRecording)
      }
      sendMenuAction('save-before-close')
    })
  }

  win.on('close', (event) => {
    if (allowClose) return
    if (!isConfirmingClose && !isDirty && !isRecording) return
    event.preventDefault()
    if (isConfirmingClose) return
    isConfirmingClose = true
    void confirmClose().then((confirmed) => {
      if (!confirmed || win.isDestroyed()) {
        isQuitting = false
        return
      }
      allowClose = true
      if (isQuitting) app.quit()
      else win.close()
    }).catch(() => {
      isQuitting = false
    }).finally(() => {
      isConfirmingClose = false
    })
  })

  win.on('closed', () => {
    if (mainWindow === win) {
      mainWindow = null
      rendererReadyForExternalOpen = false
      isDirty = false
      isRecording = false
      finishCloseSave?.(false)
      projectIO.resetActiveProject()
    }
    void projectIO.cleanupAllTransfers()
  })

  if (isDev && rendererUrl) {
    void win.loadURL(rendererUrl)
  } else {
    void win.loadURL('inton://app/index.html')
  }

  return win
}

if (!gotSingleInstanceLock) {
  app.quit()
} else {
  const initialIntonPath = extractIntonPathFromArgv(
    process.argv.slice(app.isPackaged ? 1 : 2),
    process.cwd(),
  )
  if (initialIntonPath) {
    projectIO.queueExternalOpen(initialIntonPath)
  }

  // Must execute BEFORE app.whenReady() to capture cold-start macOS Finder launches
  app.on('open-file', (event, filePath) => {
    event.preventDefault()
    handleIncomingExternalFile(filePath)
  })

  app.on('second-instance', (_event, argv, workingDirectory) => {
    const intonPath = extractIntonPathFromArgv(argv.slice(1), workingDirectory)
    if (intonPath) {
      handleIncomingExternalFile(intonPath)
      return
    }
    if (!app.isReady()) return
    if (!mainWindow || mainWindow.isDestroyed()) {
      mainWindow = createMainWindow()
      return
    }
    if (mainWindow.isMinimized()) {
      mainWindow.restore()
    }
    mainWindow.show()
    mainWindow.focus()
  })

  app.whenReady().then(() => {
    const rendererDir = path.join(__dirname, '../renderer')
    registerIntonProtocolHandler(rendererDir)

    // Apply strict CSP header (stripping any existing CSP case-insensitively)
    // without setting a restrictive Permissions-Policy
    session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
      const responseHeaders: Record<string, string[]> = {}
      for (const [headerName, headerValue] of Object.entries(details.responseHeaders ?? {})) {
        if (headerName.toLowerCase() === 'content-security-policy') continue
        responseHeaders[headerName] = headerValue
      }
      responseHeaders['Content-Security-Policy'] = [activeCspHeader]
      callback({ responseHeaders })
    })

    registerIpcHandlers({
      getMainWindow: () => mainWindow,
      isDev,
      devOrigin,
      projectIO,
      getIsDirty: () => isDirty,
      onCloseSave: (saved) => finishCloseSave?.(saved),
      onDirtyChange: (dirty, recording) => {
        isRecording = recording
        isDirty = dirty
        if (mainWindow && !mainWindow.isDestroyed() && process.platform === 'darwin') {
          mainWindow.setDocumentEdited(dirty || recording)
        }
      },
      onActiveProjectPathChange: (filePath) => {
        if (process.platform !== 'darwin') return
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.setRepresentedFilename(filePath ?? '')
        }
        if (filePath) {
          app.addRecentDocument(filePath)
        }
      },
      onRendererReadyForExternalOpen: () => {
        rendererReadyForExternalOpen = true
      },
    })

    Menu.setApplicationMenu(buildApplicationMenu())

    powerMonitor.on('suspend', () => sendPowerEvent('suspend'))
    powerMonitor.on('resume', () => sendPowerEvent('resume'))

    mainWindow = createMainWindow()

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        mainWindow = createMainWindow()
      }
    })
  })

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit()
    }
  })

  app.on('before-quit', () => {
    isQuitting = true
  })

  app.on('will-quit', (event) => {
    if (didCleanupBeforeQuit) return
    event.preventDefault()
    didCleanupBeforeQuit = true
    void projectIO.cleanupAllTransfers().finally(() => {
      app.quit()
    })
  })
}
