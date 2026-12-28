const fs = require('node:fs/promises')
const { createReadStream } = require('node:fs')
const { createHash } = require('node:crypto')
const { execFileSync } = require('node:child_process')
const path = require('node:path')
const os = require('node:os')
const { manifest, platformKey } = require('@seankit/ffmpeg')

async function digest(filename) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(filename)) hash.update(chunk)
  return hash.digest('hex')
}

async function stageFfmpeg(appRoot, platform = process.platform, arch = process.arch) {
  const key = platformKey(platform, arch)
  const entry = manifest.platforms[key]
  if (!entry) throw new Error(`Unsupported FFmpeg target: ${platform}-${arch}`)
  let source = path.resolve(__dirname, '..', 'node_modules', entry.package)
  let temp
  try {
    // Native builds use npm ci's locked dependency. A dual-arch macOS build
    // also needs the other architecture, which npm omits on the build host.
    if (key !== platformKey()) {
      temp = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-paper-media-'))
      source = path.join(temp, 'package')
      const npm = process.env.npm_execpath
      const args = ['pack', '--ignore-scripts', '--pack-destination', temp, `${entry.package}@${entry.version}`]
      execFileSync(npm ? process.execPath : 'npm', npm ? [npm, ...args] : args, { stdio: 'inherit' })
      const archive = path.join(temp, entry.file)
      if (await digest(archive) !== entry.sha256) throw new Error(`FFmpeg archive checksum mismatch: ${key}`)
      execFileSync('tar', ['-xzf', archive, '-C', temp])
    }
    if (await digest(path.join(source, entry.binary)) !== entry.binarySha256) throw new Error(`FFmpeg checksum mismatch: ${key}`)
    const target = path.join(appRoot, 'vendor', 'ffmpeg')
    await fs.mkdir(path.join(target, 'bin'), { recursive: true })
    for (const filename of [entry.binary, 'LICENSE', 'BUILDINFO.json', 'README.md']) {
      await fs.copyFile(path.join(source, filename), path.join(target, filename))
    }
    if (platform !== 'win32') await fs.chmod(path.join(target, entry.binary), 0o755)
  } finally {
    if (temp) await fs.rm(temp, { recursive: true, force: true })
  }
}

module.exports = { stageFfmpeg }
