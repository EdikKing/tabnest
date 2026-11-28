import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'
import type { TestContext } from 'node:test'
import type { DavConfig } from '../src/webdav-model.ts'

const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('.') && !/\.[a-z]+$/i.test(specifier)) return next(specifier + '.ts', context)
    return next(specifier, context)
  },
})
const { readRemote, requireUnusedDirectory, testDirectory, writeRemote } = await import('../src/background/webdav-http.ts')
const { propfindTag } = await import('../src/background/webdav-etag.ts')
hooks.deregister()

const credentials = { username: 'qa', password: 'synthetic-fixture' }
const custom: DavConfig = { provider: 'custom', url: 'https://webdav.example.test/dav/', ...credentials,
  passphrase: 'synthetic-example-sync-phrase' }
const nutstore = { ...custom, url: 'https://dav.jianguoyun.com/dav/' }
const libraryPath = '/dav/tabnest-library.json'

function propertyResponse(path: string, etag: string) {
  return `<d:multistatus xmlns:d="DAV:"><d:response><d:href>${path}</d:href>
    <d:propstat><d:prop><d:getetag>${etag}</d:getetag></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat>
  </d:response></d:multistatus>`
}

function simulate(t: TestContext, {
  root = 201, folder = 201, existing = false, ignoreCondition = false,
  etagSource = 'get', bareIfMatch = false, ignoreIfMatch = false, ignoreIfNoneMatch = false,
  moveConflict = 0, overwriteOnMove = false,
} = {}) {
  const fixtures = new Map<string, { body: string; etag: string }>()
  let writableChild = false
  let sequence = 0
  if (existing) {
    const file = { version: 1, libraryId: crypto.randomUUID(), commit: crypto.randomUUID(), records: {} }
    fixtures.set(libraryPath, { body: JSON.stringify(file), etag: '"initial"' })
  }

  const fetch = t.mock.method(globalThis, 'fetch', async (input: URL, init: RequestInit) => {
    const path = input.pathname
    const current = fixtures.get(path)
    const headers = new Headers(init.headers)
    const respond = (status: number) => new Response(null, { status })
    if (init.method === 'MKCOL') {
      assert.equal(path, '/dav/TabNest/')
      if (folder === 201 || folder === 405) writableChild = true
      return respond(folder)
    }
    if (init.method === 'GET') {
      if (!current) return respond(404)
      const tag = etagSource === 'get' ? current.etag : etagSource === 'weak' ? `W/${current.etag}` : undefined
      return new Response(current.body, { headers: tag ? { ETag: tag } : {} })
    }
    if (init.method === 'HEAD') {
      if (!current || etagSource !== 'head') return respond(405)
      return new Response(null, { headers: { ETag: current.etag } })
    }
    if (init.method === 'PROPFIND') {
      if (!current || etagSource !== 'property') return respond(405)
      assert.equal(headers.get('Depth'), '0')
      assert.equal(headers.get('Content-Type'), 'application/xml; charset=utf-8')
      assert.match(String(init.body), /getetag/)
      return new Response(propertyResponse(path, bareIfMatch ? current.etag.slice(1, -1) : current.etag), { status: 207 })
    }
    if (init.method === 'DELETE') {
      assert.match(path, /tabnest-(?:test|stage)-[a-f0-9-]+\.json$/)
      return respond(fixtures.delete(path) ? 204 : 404)
    }
    if (init.method === 'LOCK') return respond(405)
    if (init.method === 'MOVE') {
      if (!moveConflict) return respond(405)
      const destination = new URL(headers.get('Destination')!)
      assert.equal(destination.origin, input.origin)
      assert.equal(headers.get('Overwrite'), 'F')
      assert.ok(current)
      if (fixtures.has(destination.pathname)) {
        if (overwriteOnMove) fixtures.set(destination.pathname, current)
        return respond(moveConflict)
      }
      fixtures.set(destination.pathname, current)
      fixtures.delete(path)
      return respond(201)
    }
    assert.equal(init.method, 'PUT')
    assert.match(path, /tabnest-(?:(?:test|stage)-[a-f0-9-]+|library)\.json$/)
    if (path.startsWith('/dav/TabNest/') ? !writableChild : root !== 201) return respond(root)
    const expected = bareIfMatch ? current?.etag.slice(1, -1) : current?.etag
    if (!ignoreCondition && ((!ignoreIfNoneMatch && headers.get('If-None-Match') === '*' && current)
      || (!ignoreIfMatch && headers.has('If-Match') && headers.get('If-Match') !== expected))) return respond(412)
    fixtures.set(path, { body: String(init.body), etag: `"${++sequence}"` })
    return respond(current ? 204 : 201)
  })
  return { fixtures, methods: () => fetch.mock.calls.map(call => call.arguments[1].method) }
}

test('keeps a working custom directory', async t => {
  const { fixtures, methods } = simulate(t)
  assert.deepEqual(await testDirectory(custom), custom)
  assert.equal(fixtures.size, 0)
  assert.ok(!methods().includes('MKCOL'))
})

test('upgrades an existing cloud file and rejects the wrong encryption passphrase', async t => {
  const { fixtures } = simulate(t, { existing: true })
  const config = custom
  const legacy = { ...config, passphrase: undefined }
  const previous = await readRemote(config)
  assert.ok(previous)
  assert.equal(previous.encrypted, undefined)
  const tabId = crypto.randomUUID()
  const file = { ...previous.file, records: {
    [tabId]: { id: tabId, kind: 'tab' as const, removed: undefined, mergedInto: undefined,
      fields: { title: 'Test page', url: 'https://example.test/private', order: 0, groupId: null } },
  } }
  await assert.rejects(writeRemote(legacy, file, previous), /设置同步口令/)
  assert.equal(await writeRemote(config, file, previous), true)
  const stored = fixtures.get(libraryPath)!
  assert.match(stored.body, /tabnest-aes-gcm-v1/)
  assert.doesNotMatch(stored.body, /example\.test|Test page|synthetic-example-sync-phrase/)
  const otherDevice = { ...config, password: 'other-synthetic-fixture' }
  assert.deepEqual((await readRemote(otherDevice))?.file, file)
  assert.equal((await readRemote(otherDevice))?.encrypted, true)
  await assert.rejects(readRemote({ ...otherDevice, passphrase: 'incorrect-synthetic-passphrase' }), /无法解密/)
  await assert.rejects(readRemote(legacy), /云端资料已加密/)
  const damaged = JSON.parse(stored.body)
  damaged.ciphertext = (damaged.ciphertext[0] === 'A' ? 'B' : 'A') + damaged.ciphertext.slice(1)
  stored.body = JSON.stringify(damaged)
  await assert.rejects(readRemote(otherDevice), /无法解密/)
})

for (const provider of ['jianguoyun', 'custom'] as const) {
  test(`uses an app directory on a Nutstore root for the ${provider} option`, async t => {
    const { fixtures, methods } = simulate(t, { root: 403 })
    const result = await testDirectory({ ...nutstore, provider })
    assert.equal(result.url, 'https://dav.jianguoyun.com/dav/TabNest/')
    assert.equal(fixtures.size, 0)
    assert.equal(methods().filter(method => method === 'MKCOL').length, 1)
  })
}

test('verifies an existing app collection after MKCOL returns 405', async t => {
  const { fixtures } = simulate(t, { root: 404, folder: 405 })
  assert.equal((await testDirectory(custom)).url, new URL('TabNest/', custom.url).href)
  assert.equal(fixtures.size, 0)
})

test('does not switch directories when the original library exists', async t => {
  const { fixtures, methods } = simulate(t, { root: 404, existing: true })
  const original = fixtures.get(libraryPath)
  await assert.rejects(testDirectory(custom), /原目录已有/)
  await assert.rejects(requireUnusedDirectory(custom), /原目录已有/)
  assert.ok(!methods().includes('MKCOL'))
  assert.deepEqual(fixtures.get(libraryPath), original)
})

test('reports a missing parent and a refused conditional create separately', async t => {
  await t.test('missing parent', async t => {
    const { fixtures } = simulate(t, { root: 409, folder: 409 })
    await assert.rejects(testDirectory(custom), /无法创建 TabNest 子目录.*HTTP 409/)
    assert.equal(fixtures.size, 0)
  })
  await t.test('conditional create refused', async t => {
    const { methods } = simulate(t, { root: 412 })
    await assert.rejects(testDirectory(custom), /服务拒绝创建新的测试文件.*HTTP 412/)
    assert.ok(!methods().includes('MKCOL'))
  })
})

test('rejects a server that ignores write conditions and removes the test file', async t => {
  const { fixtures, methods } = simulate(t, { ignoreCondition: true })
  await assert.rejects(testDirectory(custom), /验证重复创建.*HTTP 204.*独占写锁验证也未通过/)
  assert.equal(fixtures.size, 0)
  assert.ok(!methods().includes('MKCOL'))
})

test('uses a verified HEAD validator when GET omits ETag', async t => {
  const { fixtures, methods } = simulate(t, { etagSource: 'head' })
  assert.deepEqual(await testDirectory(custom), custom)
  assert.equal(fixtures.size, 0)
  assert.deepEqual(methods().slice(2, 6), ['GET', 'HEAD', 'GET', 'HEAD'])
  assert.ok(!methods().includes('PROPFIND'))
})

for (const provider of ['jianguoyun', 'custom'] as const) {
  test(`probes Nutstore's bare PROPFIND token and reuses it for library writes with ${provider}`, async t => {
    const { fixtures, methods } = simulate(t, { etagSource: 'property', bareIfMatch: true, existing: true })
    const config = await testDirectory({ ...nutstore, provider })
    assert.equal(config.bareIfMatch, true)
    const remote = await readRemote(config)
    assert.ok(remote?.metadataTag)
    const firstEdit = { ...remote.file, commit: crypto.randomUUID() }
    assert.equal(await writeRemote(config, firstEdit, remote), true)
    assert.equal(await writeRemote(config, { ...firstEdit, commit: crypto.randomUUID() }, remote), false)
    assert.deepEqual((await readRemote(config))?.file, firstEdit)
    assert.deepEqual([...fixtures.keys()], [libraryPath])
    assert.ok(methods().includes('PROPFIND'))
  })
}

for (const [provider, url, moveConflict] of [
  ['jianguoyun', nutstore.url, 409], ['custom', nutstore.url, 409], ['custom', custom.url, 412],
] as const) {
  test(`uses MOVE ${moveConflict} for competing creates with ${provider} at ${url}`, async t => {
    const bare = moveConflict === 409
    const { fixtures, methods } = simulate(t, {
      ignoreIfNoneMatch: true, moveConflict, etagSource: bare ? 'property' : 'get', bareIfMatch: bare,
    })
    const config = await testDirectory({ ...custom, provider, url })
    assert.equal(config.createWithMove, true)
    assert.equal(config.bareIfMatch, bare || undefined)
    assert.ok(!methods().includes('LOCK'))
    assert.equal(fixtures.size, 0)

    const first = { version: 1 as const, libraryId: crypto.randomUUID(), commit: crypto.randomUUID(), records: {} }
    const second = { ...first, libraryId: crypto.randomUUID(), commit: crypto.randomUUID() }
    const published = await Promise.all([writeRemote(config, first, null), writeRemote(config, second, null)])
    assert.equal(published.filter(Boolean).length, 1)
    const remote = await readRemote(config)
    assert.deepEqual(remote?.file, published[0] ? first : second)
    const updated = { ...remote!.file, commit: crypto.randomUUID() }
    assert.equal(await writeRemote(config, updated, remote), true)
    assert.equal(await writeRemote(config, second, remote), false)
    assert.deepEqual((await readRemote(config))?.file, updated)
    assert.deepEqual([...fixtures.keys()], [libraryPath])
  })
}

test('refuses MOVE that overwrites the destination despite returning a conflict', async t => {
  const { fixtures } = simulate(t, { ignoreIfNoneMatch: true, moveConflict: 409, overwriteOnMove: true })
  await assert.rejects(testDirectory(nutstore), /MOVE 返回冲突后，原文件内容仍被修改/)
  assert.equal(fixtures.size, 0)
})

test('keeps requiring stale updates to be refused even when MOVE is safe', async t => {
  const { fixtures } = simulate(t, { ignoreIfNoneMatch: true, moveConflict: 409, ignoreIfMatch: true })
  await assert.rejects(testDirectory(nutstore), /MOVE 防覆盖验证未通过.*验证旧版本写入.*HTTP 204/)
  assert.equal(fixtures.size, 0)
})

test('reports MOVE 409 with a missing destination and cleans up its staged file', async t => {
  const methods: string[] = []
  t.mock.method(globalThis, 'fetch', async (_url: URL, init: RequestInit) => {
    const statuses = { PUT: 201, MOVE: 409, GET: 404, DELETE: 204 } as const
    const method = init.method as keyof typeof statuses
    methods.push(method)
    return new Response(null, { status: statuses[method] })
  })
  const file = { version: 1 as const, libraryId: crypto.randomUUID(), commit: crypto.randomUUID(), records: {} }
  await assert.rejects(writeRemote({ ...nutstore, createWithMove: true }, file, null), /MOVE 未能安全创建文件.*HTTP 409/)
  assert.deepEqual(methods, ['PUT', 'MOVE', 'GET', 'DELETE'])
})

test('fails when only a weak ETag is returned', async t => {
  const { fixtures, methods } = simulate(t, { etagSource: 'weak' })
  await assert.rejects(testDirectory(custom), /均未提供可用于并发保护的 ETag/)
  assert.equal(fixtures.size, 0)
  assert.deepEqual(methods(), ['PUT', 'PUT', 'GET', 'HEAD', 'PROPFIND', 'DELETE'])
})

test('keeps requiring stale If-Match rejection when metadata supplies the ETag', async t => {
  const { fixtures } = simulate(t, { etagSource: 'property', bareIfMatch: true, ignoreIfMatch: true })
  await assert.rejects(testDirectory(nutstore), /验证旧版本写入.*HTTP 204.*独占写锁验证也未通过/)
  assert.equal(fixtures.size, 0)
})

test('pairs file bytes with metadata from the same revision when a write races the read', async t => {
  const first = { version: 1 as const, libraryId: crypto.randomUUID(), commit: crypto.randomUUID(), records: {} }
  const second = { ...first, commit: crypto.randomUUID() }
  let reads = 0
  t.mock.method(globalThis, 'fetch', async (_url: URL, init: RequestInit) => {
    if (init.method === 'HEAD') return new Response(null, { headers: { ETag: reads > 1 ? '"v2"' : '"v1"' } })
    assert.equal(init.method, 'GET')
    return Response.json(++reads > 2 ? second : first)
  })
  const read = await readRemote(custom)
  assert.equal(read?.etag, '"v2"')
  assert.deepEqual(read?.file, second)
  assert.equal(reads, 3)
})

test('reads only a successful DAV property for the exact requested resource', () => {
  const target = new URL('https://webdav.example.test/dav/report.json')
  const valid = propertyResponse('/dav/report.json', '&quot;v1&quot;')
  assert.equal(propfindTag(valid, target), '"v1"')
  assert.equal(propfindTag(valid.replace('200 OK', '404 Not Found'), target), undefined)
  assert.equal(propfindTag(valid.replace('/dav/report.json', 'https://other.example.test/dav/report.json'), target), undefined)
  assert.equal(propfindTag(valid.replace('xmlns:d="DAV:"', 'xmlns:d="urn:not-dav"'), target), undefined)
  assert.equal(propfindTag('<!DOCTYPE d:multistatus>' + valid, target), undefined)
})

function simulateLocks(t: TestContext, { unsafe = '', timeout = 'Second-60', conditionalCreate = false } = {}) {
  const files = new Map<string, string>()
  const locks = new Map<string, string>()
  let libraryWrites = 0
  t.mock.method(globalThis, 'fetch', async (url: URL, init: RequestInit) => {
    const path = url.pathname
    const headers = new Headers(init.headers)
    const reply = (status: number) => new Response(null, { status })
    const current = files.get(path)
    const lock = locks.get(path)
    const matches = lock && headers.get('If') === `(<${lock}>)`
    switch (init.method) {
      case 'GET':
        return current === undefined ? reply(404) : new Response(current, { headers: { ETag: '"version"' } })
      case 'LOCK': {
        if (lock && unsafe !== 'shared') return reply(423)
        assert.equal(headers.get('Depth'), '0')
        assert.match(String(init.body), /exclusive/)
        const token = 'opaquelocktoken:' + crypto.randomUUID()
        locks.set(path, token)
        if (current === undefined) files.set(path, '')
        return new Response(`<prop xmlns="DAV:"><lockdiscovery><activelock><timeout>${timeout}</timeout>
          <locktoken><href>${token}</href></locktoken></activelock></lockdiscovery></prop>`,
        { status: current === undefined ? 201 : 200, headers: { 'Lock-Token': `<${token}>` } })
      }
      case 'UNLOCK':
        if (!lock || headers.get('Lock-Token') !== `<${lock}>`) return reply(409)
        locks.delete(path)
        return reply(204)
      case 'DELETE':
        return reply(files.delete(path) ? 204 : 404)
      case 'PUT':
        if (lock && !matches && unsafe !== 'unlocked') return reply(headers.has('If') ? 412 : 423)
        if (!lock && headers.has('If') && unsafe !== 'stale-token') return reply(412)
        if (conditionalCreate && headers.get('If-None-Match') === '*' && current !== undefined) return reply(412)
        // This implementation ignores HTTP If-Match.
        files.set(path, String(init.body))
        if (path === libraryPath) libraryWrites++
        return reply(current === undefined ? 201 : 204)
      default:
        return reply(405)
    }
  })
  return { files, locks, writes: () => libraryWrites }
}

test('negotiates exclusive locks, creates a library and rechecks the merge baseline under lock', async t => {
  const { files, locks, writes } = simulateLocks(t)
  const config = await testDirectory(nutstore)
  assert.equal(config.lockWrites, true)
  assert.equal(files.size, 0)
  assert.equal(locks.size, 0)
  const first = { version: 1 as const, libraryId: crypto.randomUUID(), commit: crypto.randomUUID(), records: {} }
  assert.equal(await writeRemote(config, first, null), true)
  const baseline = await readRemote(config)
  assert.ok(baseline?.contentHash)
  const next = { ...first, commit: crypto.randomUUID() }
  const competing = { ...first, commit: crypto.randomUUID() }
  const results = await Promise.allSettled([
    writeRemote(config, next, baseline), writeRemote(config, competing, baseline),
  ])
  const success = results.findIndex(result => result.status === 'fulfilled' && result.value)
  assert.ok(success >= 0)
  assert.equal(results.filter(result => result.status === 'fulfilled' && result.value).length, 1)
  assert.equal(await writeRemote(config, competing, baseline), false)
  assert.equal(await writeRemote(config, competing, null), false)
  assert.equal(writes(), 2)
  assert.deepEqual((await readRemote(config))?.file, [next, competing][success])
  assert.equal(locks.size, 0)
})

test('refuses unsafe LOCK implementations', async t => {
  for (const [unsafe, diagnostic] of [
    ['shared', /第二个请求未被拒绝/],
    ['unlocked', /无锁写入未被拒绝/],
    ['stale-token', /已释放的令牌仍可写入/],
  ] as const) {
    await t.test(unsafe, async t => {
      const { writes } = simulateLocks(t, { unsafe })
      await assert.rejects(testDirectory(nutstore), diagnostic)
      assert.equal(writes(), 0)
    })
  }
  await t.test('unbounded timeout', async t => {
    const { files, locks, writes } = simulateLocks(t, { timeout: 'Infinite' })
    await assert.rejects(testDirectory(nutstore), /未提供可自动到期的短时写锁/)
    assert.equal(locks.size, 0)
    assert.equal(files.size, 0)
    assert.equal(writes(), 0)
  })
})

test('also negotiates locks when only stale updates bypass conditional protection', async t => {
  const { files, locks, writes } = simulateLocks(t, { conditionalCreate: true })
  assert.equal((await testDirectory(custom)).lockWrites, true)
  assert.equal(files.size, 0)
  assert.equal(locks.size, 0)
  assert.equal(writes(), 0)
})
