const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { randomUUID } = require('node:crypto')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { Worker } = require('node:worker_threads')
const { once } = require('node:events')

async function composeInWorker(root, job) {
  const worker = new Worker(`
    const { parentPort, workerData } = require('node:worker_threads')
    process.parentPort = parentPort
    require(workerData)
  `, { eval: true, workerData: path.join(root, 'src', 'generation-worker.cjs') })
  try {
    const reply = once(worker, 'message', { signal: AbortSignal.timeout(60_000) })
    worker.postMessage({ id: 1, method: 'generate:compose', payload: job })
    const [message] = await reply
    assert.equal(message.ok, true, message.errorMessage)
    return message.result
  } finally {
    await worker.terminate()
  }
}

async function smokeCompose(root, packaged = true) {
  const { composeVideos, resolveFfmpegPath } = require(path.join(root, 'src', 'compose-provider.cjs'))
  const { inspectClip } = require(path.join(root, 'src', 'compose-mp4.cjs'))
  const ffmpeg = resolveFfmpegPath({ env: { PATH: '' } })
  assert.ok(ffmpeg, 'Missing application FFmpeg')
  if (packaged) {
    const vendor = path.join(root, 'vendor', 'ffmpeg')
    assert.equal(ffmpeg, path.join(vendor, 'bin', process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'))
    await fs.access(path.join(vendor, 'LICENSE'))
    const info = JSON.parse(await fs.readFile(path.join(vendor, 'BUILDINFO.json'), 'utf8'))
    assert.equal(info.platform, `${process.platform}-${process.arch}`)
    await fs.access(path.join(root, 'vendor', 'Mediabunny-LICENSE.txt'))
  }
  const run = (...args) => execFileSync(ffmpeg, ['-v', 'error', '-xerror', ...args],
    { timeout: 30_000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 })
  const temp = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'pi compose 空格 '))
  const generated = path.join(temp, 'generated')
  async function fixture(color, size, tone) {
    const file = path.join(generated, randomUUID(), tone ? 'result.mp4' : 'result.webm')
    await fs.mkdir(path.dirname(file), { recursive: true })
    run('-f', 'lavfi', '-i', `color=c=${color}:s=${size}:r=24:d=1`,
      ...(tone ? ['-f', 'lavfi', '-i', `sine=frequency=${tone}:duration=1`, '-c:a', 'aac'] : ['-an']),
      '-c:v', tone ? 'libx264' : 'libvpx', '-pix_fmt', 'yuv420p', file)
    return file
  }
  async function check(inputPaths, direct) {
    const taskId = randomUUID()
    const outputDirectory = path.join(generated, taskId)
    await fs.mkdir(outputDirectory)
    const job = { taskId, outputDirectory, inputPaths }
    const result = direct
      ? await composeVideos(job, { resolveFfmpegPath: () => null })
      : await composeInWorker(root, job)
    const file = path.join(temp, result.outputPath)
    assert.deepEqual(await fs.readdir(outputDirectory), ['result.mp4'])
    const clip = await inspectClip(file)
    assert.equal(clip.width, 180)
    assert.equal(clip.height, 320)
    assert.ok(Math.abs(clip.duration - 2) < 0.1, `Unexpected duration ${clip.duration}`)
    const frames = run('-i', file, '-vf', 'crop=4:4,scale=1:1', '-fps_mode', 'passthrough', '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-')
    assert.equal(frames.length, 48 * 3)
    assert.ok(frames[12 * 3] > 200 && frames[36 * 3 + 2] > 200, 'Expected red then blue')
    const audio = run('-i', file, '-map', '0:a:0', '-ac', '1', '-ar', '8000', '-f', 's16le', '-')
    const samples = new Int16Array(audio.buffer, audio.byteOffset, audio.length / 2)
    assert.ok(samples.length >= 15500 && samples.length <= 17000, 'audio samples: ' + samples.length)
    const tone = (start) => {
      let crossings = 0
      for (let i = start; i < start + 4000; i++) if (samples[i] < 0 && samples[i + 1] >= 0) crossings++
      return crossings * 2
    }
    assert.ok(Math.abs(tone(2000) - (direct ? 440 : 0)) < 10)
    assert.ok(Math.abs(tone(10000) - 660) < 10)
  }
  try {
    const blue = await fixture('blue', '180x320', 660)
    await check([await fixture('red', '180x320', 440), blue], true)
    await check([await fixture('red', '180x320', null), await fixture('blue', '320x180', 660)], false)
  } finally {
    await fs.rm(temp, { recursive: true, force: true })
  }
}

if (require.main === module) {
  process.env.PATH = ''
  delete process.env.VIBEPAPER_FFMPEG_PATH
  delete process.env.FFMPEG_PATH
  smokeCompose(path.resolve(process.argv[2])).then(() => console.log('Packaged offline composition passed.'))
    .catch((error) => { console.error(error); process.exitCode = 1 })
}
module.exports = { smokeCompose }
