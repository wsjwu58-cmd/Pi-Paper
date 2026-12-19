const fs = require('node:fs/promises')
const path = require('node:path')
const { randomUUID } = require('node:crypto')

function createExtensionTrustStore(userDataDirectory) {
  const filename = path.join(userDataDirectory, 'extension-trust.json')
  let writes = Promise.resolve()

  async function load() {
    try {
      const data = JSON.parse(await fs.readFile(filename, 'utf8'))
      if (data?.schemaVersion !== 1 || !Array.isArray(data.records)) throw new Error('Invalid extension trust store')
      return data
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      return { schemaVersion: 1, records: [] }
    }
  }

  function update(change) {
    const result = writes.then(async () => {
      const data = await load()
      change(data)
      await fs.mkdir(userDataDirectory, { recursive: true })
      const temporary = filename + '.' + randomUUID() + '.tmp'
      try {
        const handle = await fs.open(temporary, 'wx', 0o600)
        try {
          await handle.writeFile(JSON.stringify(data, null, 2) + '\n')
          await handle.sync()
        } finally { await handle.close() }
        await fs.rename(temporary, filename)
      } finally { await fs.rm(temporary, { force: true }) }
    })
    writes = result.catch(() => {})
    return result
  }

  async function evaluate(discoveredList) {
    await writes
    const { records } = await load()
    return discoveredList.map(item => {
      const record = records.find(r => r.canonicalPath === item.canonicalPath)
      let status = 'untrusted'
      if (record?.status === 'revoked') status = 'revoked'
      else if (record?.status === 'trusted' && record.extensionId === item.extensionId) {
        status = record.digest === item.digest ? 'trusted' : 'changed'
      }
      return { ...item, status }
    })
  }

  function trust({ extensionId, canonicalPath, digest }) {
    return update(data => {
      if (!extensionId || !path.isAbsolute(canonicalPath) || !/^[a-f0-9]{64}$/.test(digest)) {
        throw new Error('Invalid extension trust descriptor')
      }
      data.records = data.records.filter(record => record.canonicalPath !== canonicalPath)
      data.records.push({ extensionId, canonicalPath, digest, status: 'trusted' })
    })
  }

  function revoke(idOrPath) {
    return update(data => {
      for (const record of data.records) {
        if (record.extensionId === idOrPath || record.canonicalPath === idOrPath) record.status = 'revoked'
      }
    })
  }

  function forget(canonicalPath) {
    return update(data => { data.records = data.records.filter(record => record.canonicalPath !== canonicalPath) })
  }

  return { load, evaluate, trust, revoke, forget }
}

module.exports = { createExtensionTrustStore }
