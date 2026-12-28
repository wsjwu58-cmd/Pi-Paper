const { execFileSync } = require('node:child_process')
const path = require('node:path')

const nsisUninstallDiagnostics = process.env.VIBEPAPER_NSIS_UNINSTALL_DIAGNOSTICS_TEST_ONLY === '1'
const nsisUninstallInclude = nsisUninstallDiagnostics ? 'uninstall-diagnostics.nsh' : 'uninstall-cleanup.nsh'

module.exports = {
  appId: 'com.vibepaper.desktop',
  productName: 'Pi-Paper',
  directories: { app: 'dist/app', output: 'release', buildResources: 'assets' },
  // Utility processes load the same standalone CJS modules as the development host.
  asar: false,
  npmRebuild: false,
  // MCP clients and packaged smoke checks start this binary in Node mode.
  electronFuses: { runAsNode: true },
  files: [
    'package.json', 'src/**/*.cjs',
    'dist/agent-worker.cjs', 'dist/extension-host-worker.cjs', 'dist/pi-official-media.cjs', 'dist/plugin-template-graph.cjs', 'dist/plugin-preset.cjs',
    'dist/creator-runtime.cjs', 'dist/digital-human.ts',
    'dist/mcp-launcher.cjs', 'dist/mcp-stdio.cjs',
    'renderer/**/*', 'assets/app-icon.*', 'vendor/*.txt',
  ],
  artifactName: 'Pi-Paper-${version}-${os}-${arch}.${ext}',
  publish: null,
  toolsets: { appimage: '1.0.3' },
  win: {
    icon: 'assets/app-icon.ico',
    target: [{ target: 'nsis', arch: ['x64'] }],
  },
  nsis: {
    oneClick: false,
    perMachine: false,
    allowToChangeInstallationDirectory: true,
    createDesktopShortcut: true,
    createStartMenuShortcut: true,
    shortcutName: 'Pi-Paper',
    deleteAppDataOnUninstall: false,
    include: nsisUninstallInclude,
  },
  mac: {
    icon: 'assets/app-icon.icns',
    category: 'public.app-category.productivity',
    target: ['dmg', 'zip'],
    forceCodeSigning: true,
    hardenedRuntime: true,
    extendInfo: { NSMicrophoneUsageDescription: 'Pi-Paper 使用麦克风在本机将语音转为可编辑的对话草稿。' },
    entitlements: 'assets/entitlements.mac.plist',
    entitlementsInherit: 'assets/entitlements.mac.plist',
    notarize: true,
  },
  dmg: { sign: true },
  async afterPack({ electronPlatformName, arch, appOutDir, packager }) {
    const targetArch = require('electron-builder').Arch[arch]
    const { stageFfmpeg } = require('./scripts/stage-ffmpeg.cjs')
    await stageFfmpeg(path.join(packager.getResourcesDir(appOutDir), 'app'), electronPlatformName, targetArch)
  },
  afterSign({ electronPlatformName, appOutDir, packager }) {
    if (electronPlatformName === 'darwin') {
      // Missing notarization credentials must never produce a public release.
      const app = path.join(appOutDir, packager.appInfo.productFilename + '.app')
      execFileSync('xcrun', ['stapler', 'validate', app], { stdio: 'inherit' })
    }
  },
  linux: {
    icon: 'assets/app-icon.png',
    category: 'Graphics',
    executableName: 'pi-paper',
    target: [{ target: 'AppImage', arch: ['x64'] }, { target: 'deb', arch: ['x64'] }],
    maintainer: 'Pi-Paper Contributors',
  },
}
