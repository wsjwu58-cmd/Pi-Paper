const http = require('node:http')
const { once } = require('node:events')

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')

async function serveComfyFixture() {
  const submissions = []
  const requests = []
  const fixture = { submissions, requests, png, checkpoints: ['sd15.safetensors', 'sdxl/base.safetensors'] }
  const server = http.createServer(async (req, res) => {
    requests.push(req.url)
    const json = data => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(data)) }
    if (fixture.redirect) {
      res.writeHead(302, { location: '/redirected' })
      return res.end()
    }
    if (req.url === '/system_stats') return json({ system: { comfyui_version: 'fixture' }, devices: [] })
    if (req.url === '/object_info/CheckpointLoaderSimple') return json({
      CheckpointLoaderSimple: { input: { required: { ckpt_name: [fixture.checkpoints] } } },
    })
    if (req.url === '/prompt' && req.method === 'POST') {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      submissions.push(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      return json({ prompt_id: 'fixture-1' })
    }
    const filename = submissions[0]?.client_id + '_00001_.png'
    if (req.url === '/history/fixture-1') {
      if (fixture.waiting) return json({})
      return json({ 'fixture-1': {
        status: { status_str: fixture.failure ? 'error' : 'success' },
        outputs: { 9: { images: [{ filename, subfolder: fixture.subfolder ?? 'VibePaper', type: 'output' }] } },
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
