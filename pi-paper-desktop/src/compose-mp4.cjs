// Only accept local containers. FilePathSource reads packets on demand in the
// generation worker. No browser, WebCodecs implementation or network is needed.
const { isDeepStrictEqual } = require('node:util')
const {
  Input, FilePathSource, MP4, QTFF, WEBM, MATROSKA,
  EncodedPacketSink, EncodedAudioPacketSource, EncodedVideoPacketSource,
  Output, Mp4OutputFormat, FilePathTarget,
} = require('mediabunny')

function openClip(filePath) {
  return new Input({ source: new FilePathSource(filePath), formats: [MP4, QTFF, WEBM, MATROSKA] })
}

async function inspectClip(filePath) {
  const input = openClip(filePath)
  try {
    const [video, extraVideo] = await input.getVideoTracks()
    const [audio, extraAudio] = await input.getAudioTracks()
    const clip = {
      width: await video.getDisplayWidth(), height: await video.getDisplayHeight(),
      audio: Boolean(audio), duration: await video.computeDuration(),
    }
    // Reject edits and shifted timelines we cannot faithfully represent by
    // moving packet timestamps. A negative AAC priming packet is normal.
    if (extraVideo || extraAudio || await video.getCodec() !== 'avc'
      || await video.getRotation() !== 0 || await video.getFirstTimestamp() !== 0
      || !Number.isFinite(clip.duration) || clip.duration <= 0) return clip
    if (audio && (await audio.getCodec() !== 'aac' || await audio.getFirstTimestamp() > 0
      || Math.abs(await audio.computeDuration() - clip.duration) > 0.001)) return clip
    const videoConfig = await video.getDecoderConfig()
    const audioConfig = audio ? await audio.getDecoderConfig() : null
    if (videoConfig?.description && (!audio || audioConfig?.description)) {
      clip.config = { video: videoConfig, audio: audioConfig }
    }
    return clip
  } finally {
    input.dispose()
  }
}

async function appendTrack(track, source, config, offset, duration) {
  const sink = new EncodedPacketSink(track)
  let first = true
  for await (const packet of sink.packets(undefined, undefined, { verifyKeyPackets: true })) {
    if (packet.timestamp < 0 && track.type === 'audio' && packet.timestamp + packet.duration <= 1e-6) continue
    if ((first && (packet.type !== 'key' || packet.timestamp !== 0))
      || packet.timestamp < 0 || packet.timestamp >= duration) throw new Error('Unsupported packet timeline')
    await source.add(packet.clone({ timestamp: offset + packet.timestamp }), first ? { decoderConfig: config } : undefined)
    first = false
  }
  if (first) throw new Error('Empty input track')
}

async function remuxCompatibleClips(paths, clips, destination) {
  const config = clips[0]?.config
  // Compare the codec initialization bytes (including SPS/PPS), not just dimensions.
  if (!config || !clips.every((clip) => isDeepStrictEqual(config, clip?.config))) return false
  const output = new Output({
    format: new Mp4OutputFormat({ fastStart: false }), target: new FilePathTarget(destination),
  })
  const video = new EncodedVideoPacketSource('avc')
  const audio = config.audio && new EncodedAudioPacketSource('aac')
  output.addVideoTrack(video)
  if (audio) output.addAudioTrack(audio)
  let offset = 0
  try {
    await output.start()
    for (const [index, filePath] of paths.entries()) {
      const input = openClip(filePath)
      try {
        const { duration } = clips[index]
        const videoTrack = await input.getPrimaryVideoTrack()
        const audioTrack = audio && await input.getPrimaryAudioTrack()
        await Promise.all([
          appendTrack(videoTrack, video, config.video, offset, duration),
          audio && appendTrack(audioTrack, audio, config.audio, offset, duration),
        ])
        offset += duration
      } finally {
        input.dispose()
      }
    }
    await output.finalize()
    return true
  } catch {
    await output.cancel().catch(() => undefined)
    return false
  }
}

module.exports = { inspectClip, remuxCompatibleClips }
