import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(__dirname, '..')
const BUNDLE_ID = 'com.inton.daw'
const APP_NAME = 'Inton.app'
const PGREP_PATTERN = '/Inton\\.app/Contents/MacOS/Inton($|[[:space:]])'
const LSREGISTER_PATH =
  '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister'

function printHelp() {
  console.log(`Usage: npm run install:mac -- [options]

Builds a standalone console-free macOS Inton.app for this Mac's native architecture
and atomically installs it into /Applications (or ~/Applications if not writable).

Options:
  --arch <arm64|x64>  Override target macOS architecture (default: native host arch, Rosetta-safe)
  --dir <path>        Install directory (default: /Applications if writable, else ~/Applications)
  --no-launch         Install without opening Inton.app afterward
  --force-quit        Force-quit a running packaged Inton.app if graceful quit times out
  -h, --help          Show this help message
`)
}

function parseArgs(argv) {
  const opts = {
    arch: null,
    dir: null,
    noLaunch: false,
    forceQuit: false,
    help: false,
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') {
      opts.help = true
    } else if (arg === '--no-launch') {
      opts.noLaunch = true
    } else if (arg === '--force-quit') {
      opts.forceQuit = true
    } else if (arg === '--arch') {
      const next = argv[++i]
      if (!next || next.startsWith('-')) {
        throw new Error('Missing value for --arch (expected "arm64" or "x64").')
      }
      opts.arch = next
    } else if (arg.startsWith('--arch=')) {
      opts.arch = arg.slice('--arch='.length)
    } else if (arg === '--dir') {
      const next = argv[++i]
      if (!next || next.startsWith('-')) {
        throw new Error('Missing value for --dir (expected a directory path).')
      }
      opts.dir = next
    } else if (arg.startsWith('--dir=')) {
      opts.dir = arg.slice('--dir='.length)
    } else {
      throw new Error(`Unknown option: ${arg}. Run with --help to see supported options.`)
    }
  }

  if (opts.arch !== null && opts.arch !== 'arm64' && opts.arch !== 'x64') {
    throw new Error(`Invalid --arch "${opts.arch}". Supported values: arm64, x64.`)
  }
  if (opts.dir !== null && opts.dir.trim().length === 0) {
    throw new Error('Invalid --dir: path cannot be empty.')
  }

  return opts
}

function expandTilde(inputPath) {
  if (inputPath === '~') return homedir()
  if (inputPath.startsWith('~/')) return join(homedir(), inputPath.slice(2))
  return inputPath
}

function detectNativeMacArch() {
  try {
    const hasArm64 = execFileSync('sysctl', ['-n', 'hw.optional.arm64'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    if (hasArm64 === '1') {
      return 'arm64'
    }
  } catch {
    // Older macOS or Intel host without hw.optional.arm64 key
  }
  return process.arch === 'arm64' ? 'arm64' : 'x64'
}

function verifyCodesignAvailable() {
  try {
    execFileSync('which', ['codesign'], { stdio: 'ignore' })
  } catch {
    throw new Error(
      'Apple codesign utility not found. Install Xcode Command Line Tools first:\n  xcode-select --install',
    )
  }
  try {
    execFileSync('xcode-select', ['-p'], { stdio: 'ignore' })
  } catch {
    throw new Error(
      'Xcode Command Line Tools are not configured. Run:\n  xcode-select --install',
    )
  }
}

function sleepMs(ms) {
  const arr = new Int32Array(new SharedArrayBuffer(4))
  Atomics.wait(arr, 0, 0, ms)
}

function pathExistsLstat(p) {
  try {
    lstatSync(p)
    return true
  } catch {
    return false
  }
}

function getRunningPackagedPids() {
  try {
    const out = execFileSync('pgrep', ['-f', PGREP_PATTERN], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    if (!out) return []
    return out
      .split(/\s+/)
      .map((s) => Number.parseInt(s, 10))
      .filter((pid) => Number.isInteger(pid) && pid > 0 && pid !== process.pid)
  } catch (err) {
    // pgrep exits 1 when no matching process exists
    if (err && typeof err === 'object' && 'status' in err && err.status === 1) {
      return []
    }
    throw new Error(
      `Failed to check running ${APP_NAME} processes via pgrep: ${err instanceof Error ? err.message : String(err)}`,
    )
  }
}

function waitForAppExit(timeoutMs) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (getRunningPackagedPids().length === 0) {
      return true
    }
    sleepMs(150)
  }
  return getRunningPackagedPids().length === 0
}

function quitRunningIntonIfNeeded(forceQuit) {
  const initialPids = getRunningPackagedPids()
  if (initialPids.length === 0) {
    return
  }

  console.log(`[install-mac] Detected running packaged ${APP_NAME} (PID ${initialPids.join(', ')}). Requesting graceful quit...`)
  try {
    execFileSync('osascript', ['-e', `tell application id "${BUNDLE_ID}" to quit`], {
      timeout: 2000,
      stdio: 'ignore',
    })
  } catch {
    // Timed out or app displayed an unsaved-changes confirmation modal; check below
  }

  if (waitForAppExit(3000)) {
    return
  }

  if (!forceQuit) {
    throw new Error(
      `Packaged ${APP_NAME} is still running (it may have an unsaved project open). ` +
        `Please save your work and quit Inton (Cmd+Q), then re-run \`npm run install:mac\`, ` +
        `or pass \`--force-quit\` to terminate it forcefully.`,
    )
  }

  const remaining = getRunningPackagedPids()
  console.log(`[install-mac] --force-quit set; terminating PID ${remaining.join(', ')}...`)
  for (const pid of remaining) {
    try {
      process.kill(pid, 'SIGTERM')
    } catch {
      // Already exited
    }
  }
  if (!waitForAppExit(1500)) {
    for (const pid of getRunningPackagedPids()) {
      try {
        process.kill(pid, 'SIGKILL')
      } catch {
        // Already exited
      }
    }
    if (!waitForAppExit(1000)) {
      throw new Error(`Failed to terminate running ${APP_NAME} process.`)
    }
  }
}

function validateInstallDirectory(dir) {
  if (/\.app(\/|$)/i.test(dir)) {
    throw new Error(
      `Invalid install directory "${dir}": target must be a parent folder (e.g. /Applications), not an .app bundle or path inside one.`,
    )
  }
  if (pathExistsLstat(dir)) {
    let st
    try {
      st = statSync(dir)
    } catch {
      throw new Error(
        `Invalid install directory "${dir}": path exists as a broken symlink or cannot be inspected.`,
      )
    }
    if (!st.isDirectory()) {
      throw new Error(`Invalid install directory "${dir}": path exists and is not a directory.`)
    }
  }
}

function normalizeForContainmentCheck(p) {
  const abs = resolve(p)
  try {
    return realpathSync(abs)
  } catch {
    return abs
  }
}

function assertTargetOutsideBuiltApp(targetDir, builtApp) {
  const resolvedTarget = resolve(targetDir)
  const resolvedBuilt = resolve(builtApp)
  const realTarget = normalizeForContainmentCheck(targetDir)
  const realBuilt = normalizeForContainmentCheck(builtApp)

  const pairs = [
    [resolvedTarget, resolvedBuilt],
    [realTarget, realBuilt],
  ]
  for (const [target, built] of pairs) {
    const tLower = target.toLowerCase()
    const bLower = built.toLowerCase()
    if (tLower === bLower || tLower.startsWith(`${bLower}${sep}`)) {
      throw new Error(
        `Invalid install directory "${targetDir}": cannot install into or inside the built app bundle "${builtApp}".`,
      )
    }
  }
}

function resolveInstallDirectory(explicitDir) {
  if (explicitDir) {
    const dir = resolve(expandTilde(explicitDir))
    validateInstallDirectory(dir)
    mkdirSync(dir, { recursive: true })
    try {
      accessSync(dir, constants.W_OK)
    } catch {
      throw new Error(`Install directory is not writable: ${dir}`)
    }
    return dir
  }

  const systemApps = '/Applications'
  try {
    validateInstallDirectory(systemApps)
    accessSync(systemApps, constants.W_OK)
    return systemApps
  } catch {
    const userApps = join(homedir(), 'Applications')
    validateInstallDirectory(userApps)
    mkdirSync(userApps, { recursive: true })
    accessSync(userApps, constants.W_OK)
    return userApps
  }
}

function buildMacDirBundle(arch) {
  console.log(`[install-mac] Building production Electron bundles (npm run build)...`)
  execFileSync('npm', ['run', 'build'], { cwd: ROOT, stdio: 'inherit' })

  console.log(`[install-mac] Packaging macOS ${arch} directory bundle (fast dir target, no DMG compression)...`)
  const localBuilder = join(ROOT, 'node_modules', '.bin', 'electron-builder')
  const builderArgs = ['--mac', 'dir', `--${arch}`, '--publish=never']
  if (existsSync(localBuilder)) {
    execFileSync(localBuilder, builderArgs, { cwd: ROOT, stdio: 'inherit' })
  } else {
    execFileSync('npx', ['--no-install', 'electron-builder', ...builderArgs], {
      cwd: ROOT,
      stdio: 'inherit',
    })
  }

  const builtApp = resolve(ROOT, arch === 'arm64' ? 'dist/mac-arm64' : 'dist/mac', APP_NAME)
  if (!existsSync(builtApp)) {
    throw new Error(`Expected packaged app bundle not found: ${builtApp}`)
  }
  return builtApp
}

function atomicInstallApp(builtApp, targetDir) {
  const destApp = join(targetDir, APP_NAME)
  const replacingExisting = pathExistsLstat(destApp)
  const suffix = `${process.pid}-${randomBytes(4).toString('hex')}`
  const tmpApp = join(targetDir, `.${APP_NAME}.tmp-${suffix}`)
  const backupApp = join(targetDir, `.${APP_NAME}.bak-${suffix}`)

  let movedBackup = false
  let installedDest = false

  try {
    console.log(`[install-mac] Staging ${APP_NAME} into ${targetDir} via ditto --rsrc...`)
    execFileSync('ditto', ['--rsrc', builtApp, tmpApp], { stdio: 'inherit' })

    // Best-effort clear quarantine / extended attributes on staged bundle
    try {
      execFileSync('xattr', ['-cr', tmpApp], { stdio: 'ignore' })
    } catch {
      // Ignore xattr failures on filesystems without extended attributes
    }

    console.log(`[install-mac] Verifying inside-out ad-hoc code signature...`)
    execFileSync('codesign', ['--verify', '--deep', '--strict', tmpApp], { stdio: 'inherit' })

    // Reversible 3-step same-volume atomic swap (lstat-aware so broken symlinks are safely replaced)
    if (pathExistsLstat(destApp)) {
      renameSync(destApp, backupApp)
      movedBackup = true
    }

    try {
      renameSync(tmpApp, destApp)
      installedDest = true
    } catch (swapErr) {
      if (movedBackup && pathExistsLstat(backupApp) && !pathExistsLstat(destApp)) {
        try {
          renameSync(backupApp, destApp)
        } catch (restoreErr) {
          console.error(
            `[install-mac] CRITICAL: Failed to restore backup ${backupApp} -> ${destApp}: ${restoreErr instanceof Error ? restoreErr.message : String(restoreErr)}`,
          )
        }
      }
      throw swapErr
    }

    if (movedBackup && pathExistsLstat(backupApp)) {
      try {
        rmSync(backupApp, { recursive: true, force: true })
      } catch (cleanupErr) {
        console.warn(
          `[install-mac] Warning: Installed ${destApp}, but could not remove previous backup ${backupApp}: ${cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr)}`,
        )
      }
    }
  } finally {
    if (!installedDest && pathExistsLstat(tmpApp)) {
      try {
        rmSync(tmpApp, { recursive: true, force: true })
      } catch {
        // Ignore staging cleanup error
      }
    }
  }

  return { destApp, replacingExisting }
}

function registerLaunchServices(destApp) {
  if (!existsSync(LSREGISTER_PATH)) {
    return
  }
  try {
    execFileSync(LSREGISTER_PATH, ['-f', destApp], { stdio: 'ignore' })
  } catch {
    // Non-fatal: Spotlight and Finder will still pick up the app bundle
  }
}

function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (opts.help) {
    printHelp()
    return
  }

  if (process.platform !== 'darwin') {
    throw new Error(
      `\`npm run install:mac\` only runs on macOS (current platform: ${process.platform}).`,
    )
  }

  verifyCodesignAvailable()

  const arch = opts.arch ?? detectNativeMacArch()
  const targetDir = resolveInstallDirectory(opts.dir)

  console.log(`[install-mac] Target architecture: ${arch}`)
  console.log(`[install-mac] Install directory:   ${targetDir}`)

  const builtApp = buildMacDirBundle(arch)
  assertTargetOutsideBuiltApp(targetDir, builtApp)
  quitRunningIntonIfNeeded(opts.forceQuit)

  const { destApp, replacingExisting } = atomicInstallApp(builtApp, targetDir)
  registerLaunchServices(destApp)

  console.log('')
  console.log(`[install-mac] Installed standalone macOS app: ${destApp}`)
  console.log(`[install-mac] Launch anytime via Spotlight (Cmd+Space -> "Inton"), Dock, or double-clicking any .inton project in Finder.`)
  if (replacingExisting) {
    console.log('')
    console.log(
      `[install-mac] Note: Rebuilding an ad-hoc signed app changes its cdhash. If macOS streams silence when recording even though Microphone is enabled in System Settings, reset TCC once and relaunch:`,
    )
    console.log(`  tccutil reset Microphone ${BUNDLE_ID}`)
  }

  if (!opts.noLaunch) {
    console.log(`[install-mac] Opening ${destApp}...`)
    execFileSync('open', [destApp], { stdio: 'inherit' })
  }
}

try {
  main()
} catch (err) {
  console.error(`[install-mac] Error: ${err instanceof Error ? err.message : String(err)}`)
  process.exit(1)
}
