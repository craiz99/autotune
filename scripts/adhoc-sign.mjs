import { execFileSync } from 'node:child_process'
import {
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs'
import { join, sep } from 'node:path'

/**
 * Inside-out ad-hoc macOS code signing hook (`afterPack`).
 *
 * Why `afterPack` instead of `afterSign`?
 * When `mac.identity: null`, electron-builder skips signing AND skips `afterSign`.
 * Because electron-builder modifies `Info.plist` and renames Electron.app/helpers,
 * upstream signatures become invalid and Apple Silicon AMFI terminates the app
 * with SIGKILL unless every nested binary, framework, helper app, and outer bundle
 * is re-signed inside-out (never with `--deep`).
 */

function isMachO(filePath) {
  let fd
  try {
    const st = statSync(filePath)
    if (!st.isFile() || st.size < 4) return false
    const header = Buffer.alloc(8)
    fd = openSync(filePath, 'r')
    const bytesRead = readSync(fd, header, 0, 8, 0)
    if (bytesRead < 4) return false

    const magic = header.readUInt32BE(0)
    if (
      magic === 0xfeedface || // MH_MAGIC
      magic === 0xcefaedfe || // MH_CIGAM
      magic === 0xfeedfacf || // MH_MAGIC_64
      magic === 0xcffaedfe    // MH_CIGAM_64
    ) {
      return true
    }

    // Universal / FAT binaries require a sane nfat_arch count (1..31) to avoid
    // matching Java `.class` files which also start with 0xcafebabe (major version >= 45).
    if (bytesRead >= 8) {
      if (magic === 0xcafebabe || magic === 0xcafebabf) {
        // FAT_MAGIC / FAT_MAGIC_64 (big-endian nfat_arch)
        const nfatArch = header.readUInt32BE(4)
        return nfatArch >= 1 && nfatArch < 32
      }
      if (magic === 0xbebafeca || magic === 0xbfbafeca) {
        // FAT_CIGAM / FAT_CIGAM_64 (little-endian nfat_arch)
        const nfatArch = header.readUInt32LE(4)
        return nfatArch >= 1 && nfatArch < 32
      }
    }

    return false
  } catch {
    return false
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // Ignore close errors
      }
    }
  }
}

function pathDepth(p) {
  return p.split(sep).filter(Boolean).length
}

function sortDeepestFirst(paths) {
  return [...new Set(paths)].sort((a, b) => {
    const depthDiff = pathDepth(b) - pathDepth(a)
    if (depthDiff !== 0) return depthDiff
    return b.localeCompare(a)
  })
}

const BUNDLE_EXTS = ['.framework', '.app', '.appex', '.xpc', '.bundle', '.plugin']

function isBundleDir(name) {
  return BUNDLE_EXTS.some((ext) => name.endsWith(ext))
}

function walkMachOFiles(dir, results = []) {
  if (!existsSync(dir)) return results
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isSymbolicLink()) continue
    if (entry.isDirectory()) {
      walkMachOFiles(full, results)
    } else if (
      entry.name.endsWith('.dylib') ||
      entry.name.endsWith('.so') ||
      entry.name.endsWith('.node') ||
      entry.name === 'chrome_crashpad_handler' ||
      entry.name === 'ShipIt' ||
      isMachO(full)
    ) {
      results.push(full)
    }
  }
  return results
}

function walkNestedBundles(dir, results = []) {
  if (!existsSync(dir)) return results
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isSymbolicLink()) continue
    if (entry.isDirectory()) {
      walkNestedBundles(full, results)
      if (isBundleDir(entry.name)) {
        results.push(full)
      }
    }
  }
  return results
}

function resolveFrameworkVersionDir(fwPath) {
  const currentLink = join(fwPath, 'Versions', 'Current')
  if (existsSync(currentLink)) {
    try {
      return realpathSync(currentLink)
    } catch {
      // Fall through to Versions/A
    }
  }
  const versionA = join(fwPath, 'Versions', 'A')
  if (existsSync(versionA)) {
    return versionA
  }
  return fwPath
}

function codesignTarget(targetPath) {
  execFileSync('codesign', ['--force', '--sign', '-', targetPath], {
    stdio: 'inherit',
  })
}

function verifyMicrophoneUsageDescription(infoPlistPath) {
  let value
  try {
    value = execFileSync(
      'plutil',
      ['-extract', 'NSMicrophoneUsageDescription', 'raw', '-o', '-', infoPlistPath],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    ).trim()
  } catch (err) {
    throw new Error(
      `[adhoc-sign] NSMicrophoneUsageDescription is missing or unreadable in ${infoPlistPath}: ${err instanceof Error ? err.message : String(err)}`,
    )
  }
  if (value.length === 0) {
    throw new Error('[adhoc-sign] NSMicrophoneUsageDescription in Contents/Info.plist is empty!')
  }
}

export default async function afterPack(context) {
  if (context.electronPlatformName !== 'darwin' || process.platform !== 'darwin') {
    console.log('[adhoc-sign] Skipping macOS ad-hoc signing on non-darwin host/target.')
    return
  }

  const productFilename = context.packager.appInfo.productFilename
  const appPath = join(context.appOutDir, `${productFilename}.app`)
  if (!existsSync(appPath)) {
    throw new Error(`[adhoc-sign] Expected app bundle not found: ${appPath}`)
  }

  // 1. Verify non-empty NSMicrophoneUsageDescription exists in Info.plist (handles XML & binary plists)
  const infoPlistPath = join(appPath, 'Contents', 'Info.plist')
  verifyMicrophoneUsageDescription(infoPlistPath)

  // 2. Sign nested Mach-O binaries and bundles inside Frameworks, PlugIns, and app.asar.unpacked
  const frameworksDir = join(appPath, 'Contents', 'Frameworks')
  if (existsSync(frameworksDir)) {
    const entries = readdirSync(frameworksDir, { withFileTypes: true })

    // 2a. Sign nested Mach-O binaries & nested bundles inside every .framework deepest-first
    const frameworks = entries
      .filter((e) => !e.isSymbolicLink() && e.name.endsWith('.framework'))
      .map((e) => join(frameworksDir, e.name))
    for (const fwPath of sortDeepestFirst(frameworks)) {
      const versionDir = resolveFrameworkVersionDir(fwPath)
      const nestedMachOs = sortDeepestFirst(walkMachOFiles(versionDir))
      for (const bin of nestedMachOs) {
        codesignTarget(bin)
      }
      const nestedBundles = sortDeepestFirst(walkNestedBundles(versionDir))
      for (const bundle of nestedBundles) {
        codesignTarget(bundle)
      }
      // 2b. Sign the .framework bundle itself
      codesignTarget(fwPath)
    }

    // 2c. Sign nested Mach-O files inside Helper .app bundles deepest-first, then each Helper .app
    const helperApps = entries
      .filter((e) => !e.isSymbolicLink() && e.name.endsWith('.app'))
      .map((e) => join(frameworksDir, e.name))
    for (const helperApp of sortDeepestFirst(helperApps)) {
      const helperBins = sortDeepestFirst(walkMachOFiles(join(helperApp, 'Contents')))
      for (const bin of helperBins) {
        codesignTarget(bin)
      }
      const helperNestedBundles = sortDeepestFirst(walkNestedBundles(join(helperApp, 'Contents')))
      for (const bundle of helperNestedBundles) {
        codesignTarget(bundle)
      }
      codesignTarget(helperApp)
    }

    // 2d. Sign any remaining standalone dylibs/Mach-O files directly inside Contents/Frameworks
    const looseFrameworkBins = sortDeepestFirst(
      entries
        .filter((e) => !e.isSymbolicLink() && e.isFile())
        .map((e) => join(frameworksDir, e.name))
        .filter((p) => p.endsWith('.dylib') || p.endsWith('.so') || p.endsWith('.node') || isMachO(p)),
    )
    for (const bin of looseFrameworkBins) {
      codesignTarget(bin)
    }
  }

  // 2e. Sign unpacked native addons/binaries and PlugIns deepest-first
  const extraDirs = [
    join(appPath, 'Contents', 'PlugIns'),
    join(appPath, 'Contents', 'Resources', 'app.asar.unpacked'),
  ]
  for (const dir of extraDirs) {
    if (!existsSync(dir)) continue
    for (const bin of sortDeepestFirst(walkMachOFiles(dir))) {
      codesignTarget(bin)
    }
    for (const bundle of sortDeepestFirst(walkNestedBundles(dir))) {
      codesignTarget(bundle)
    }
  }

  // 3. Sign main executable and outer .app bundle
  const mainMacOSDir = join(appPath, 'Contents', 'MacOS')
  for (const bin of sortDeepestFirst(walkMachOFiles(mainMacOSDir))) {
    codesignTarget(bin)
  }
  codesignTarget(appPath)

  // 4. Verify signature deeply and strictly
  execFileSync('codesign', ['--verify', '--deep', '--strict', '--verbose=2', appPath], {
    stdio: 'inherit',
  })
  console.log(`[adhoc-sign] Verified inside-out ad-hoc signature for ${appPath}`)
}
