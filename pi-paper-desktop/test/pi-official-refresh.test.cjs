const assert = require('node:assert/strict')
const test = require('node:test')
const load = (name) => import(`../../pi-main/packages/ai/src/media/${name}.ts`)

test('new video bindings use exact transport IDs and per-model bounds', async () => {
  const { getOfficialProviderCatalog } = await load('catalog')
  const { buildSeedance20Request } = await load('official-video-seedance-20')
  const { buildPixVerseV6Request } = await load('official-video-pixverse')
  const { buildWanVideoRequest } = await load('official-video-wan')
  const { buildXaiVideoRequest } = await load('official-video-xai')
  const models = getOfficialProviderCatalog().models
  const cases = [
    ['Seedance 2.6', 'doubao-seedance-2-6-261215', buildSeedance20Request],
    ['Seedance 2.6 Flash', 'doubao-seedance-2-6-flash-261215', buildSeedance20Request],
    ['BytePlus Seedance 2.6', 'dreamina-seedance-2-6-261215', buildSeedance20Request],
    ['BytePlus Seedance 2.6 Flash', 'dreamina-seedance-2-6-flash-261215', buildSeedance20Request],
    ['PixVerse V7', 'v7', buildPixVerseV6Request],
    ['Wan 3.0 Prime', 'wan3.0-video-prime', buildWanVideoRequest],
    ['Grok Imagine Video 1.5 Lite', 'grok-imagine-video-1.5-lite', buildXaiVideoRequest],
  ]
  for (const [name, modelId, build] of cases) {
    const entry = models.find(item => item.name === name)
    assert.equal(entry.implemented, true, name)
    assert.equal(entry.enabled, false, name)
    const { maximumDuration, acceptedResolutions } = entry.constraints
    const buildAt = (duration, resolution) => build({
      providerId: entry.providerId, modelId: entry.apiModelId, modality: 'video', prompt: 'test',
      params: { ...entry.defaults, duration, resolution },
    })
    assert.equal(buildAt(maximumDuration, acceptedResolutions.at(-1)).model, modelId, name)
    assert.throws(() => buildAt(maximumDuration + 1, acceptedResolutions[0]), undefined, name)
    assert.throws(() => buildAt(5, acceptedResolutions.includes('480p') ? '4k' : '360p'), undefined, name)
  }
})

test('new image bindings preserve generation IDs through request serialization', async () => {
  const { generateOfficialImage } = await load('official-images')
  const { getOfficialProviderCatalog } = await load('catalog')
  for (const modelId of ['gpt-image-2.6-flare', 'gpt-image-2.6-sunburst', 'doubao-seedream-5-5-261028']) {
    const model = getOfficialProviderCatalog().models.find(m => m.apiModelId === modelId)
    const calls = []
    await assert.rejects(generateOfficialImage({
      providerId: model.providerId, modelId, modality: 'image', prompt: 'test', params: model.defaults,
    }, { apiKey: 'fixture-key', fetch: async (_url, init) => {
      calls.push(JSON.parse(init.body).model)
      return new Response('{}', { status: 400 })
    }}))
    assert.deepEqual(calls, [modelId])
  }
})
