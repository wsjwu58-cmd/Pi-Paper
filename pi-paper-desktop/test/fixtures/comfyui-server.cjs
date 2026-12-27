const http = require('node:http')
const { once } = require('node:events')

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')

async function serveComfyFixture() {
  const submissions = []
  const requests = []
  const node = (required, output_node = false) => ({ input: { required }, output_node })
  const text = ['STRING']
  const integer = ['INT', { min: 0, max: 8192, step: 1 }]
  const definitions = {
    LoadImage: node({ image: [['local.png'], { image_upload: true }] }),
    LoadAudio: node({ audio: [['local.wav'], { audio_upload: true }] }),
    LoadVideo: node({ file: [['local.mp4'], { video_upload: true }] }),
    ImageScale: node({ image: ['IMAGE'], upscale_method: [['lanczos', 'bilinear']], width: integer, height: integer, crop: [['center', 'disabled']] }),
    SaveImage: node({ images: ['IMAGE'], filename_prefix: text }, true),
    SaveVideo: node({ video: ['VIDEO'], filename_prefix: text }, true),
    SaveAudioAdvanced: node({ audio: ['AUDIO'], filename_prefix: text, format: ['COMFY_DYNAMICCOMBO'] }, true),
    Portrait: node({ image: ['IMAGE'], audio: ['AUDIO'], prompt: text, strength: ['FLOAT', { min: 0, max: 1, step: 0.05 }], animate: ['BOOLEAN'] }),
    CLIPTextEncode: node({ text, clip: ['CLIP'] }),
  }
  const fixture = { submissions, requests, png, definitions, uploads: [], checkpoints: ['sd15.safetensors', 'sdxl/base.safetensors'] }
  const server = http.createServer(async (req, res) => {
    requests.push(req.url)
    const json = data => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(data)) }
    if (fixture.redirect) {
      res.writeHead(302, { location: '/redirected' })
      return res.end()
    }
    if (fixture.apiPrefix && req.url.startsWith('/api/')) req.url = req.url.slice(4)
    if (fixture.prompt404 && req.url === '/prompt') {
      res.writeHead(404)
      return res.end()
    }
    if (req.url === '/system_stats') return json({ system: { comfyui_version: 'fixture' }, devices: [] })
    if (req.url === '/object_info/CheckpointLoaderSimple') return json({
      CheckpointLoaderSimple: { input: { required: { ckpt_name: [fixture.checkpoints] } } },
    })
    if (req.url.startsWith('/object_info/')) {
      const type = decodeURIComponent(req.url.slice('/object_info/'.length))
      return json({ [type]: definitions[type] })
    }
    if (req.url === '/upload/image' && req.method === 'POST') {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const bytes = Buffer.concat(chunks)
      const name = bytes.toString('latin1').match(/name="image"; filename="([^"]+)"/)?.[1]
      fixture.uploads.push({ bytes, name })
      return json({ name, type: 'input', subfolder: fixture.uploadFolder ?? '' })
    }
    if (req.url === '/prompt' && req.method === 'POST') {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      submissions.push(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      return json({ prompt_id: 'fixture-' + submissions.length })
    }
    const filename = submissions.at(-1)?.client_id + '_00001_.' + (fixture.extension ?? 'png')
    const id = 'fixture-' + submissions.length
    if (req.url === '/history/' + id) {
      if (fixture.waiting) return json({})
      return json({ [id]: {
        status: { status_str: fixture.failure ? 'error' : 'success' },
        outputs: { [fixture.outputId ?? '9']: { [fixture.key ?? 'images']: [{ filename, subfolder: fixture.subfolder ?? 'VibePaper', type: 'output' }] } },
      } })
    }
    if (req.url === '/view?filename=' + filename + '&subfolder=VibePaper&type=output') {
      res.writeHead(200, { 'Content-Type': 'image/png' })
      return res.end(fixture.bytes ?? png)
    }
    res.writeHead(404)
    res.end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return Object.assign(fixture, { endpoint: 'http://127.0.0.1:' + server.address().port, close: () => server.close() })
}

module.exports = { serveComfyFixture }
