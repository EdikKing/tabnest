import type { DavConfig, DavFile, RemoteFile } from '../webdav-model'
import { propfindTag } from './webdav-etag'
import { decryptWebDav, encryptWebDav } from './webdav-encryption'
import { parseFile } from './webdav-merge'
import { probeLock, readLockFile, writeLocked } from './webdav-lock'
import { DavError, request } from './webdav-request'
export { DavError, requirePermission } from './webdav-request'

const libraryName = 'tabnest-library.json'
const appDirectory = 'TabNest/'
const etagRequest = '<d:propfind xmlns:d="DAV:"><d:prop><d:getetag/></d:prop></d:propfind>'
const bareTag = /^[A-Za-z0-9._:+/=-]+$/
const isNutstore = (config: DavConfig) => new URL(config.url).hostname === 'dav.jianguoyun.com'

class ProbeCreateError extends DavError {
  constructor(status: number) {
    const message = status === 412 ? '服务拒绝创建新的测试文件。请确认服务支持 WebDAV 条件写入。'
      : status === 403 ? '服务拒绝在此目录创建文件。请检查目录写入权限和上传配额。'
      : status === 405 ? '服务不允许向此地址写入。请使用可写的 WebDAV 目录，并确认服务允许条件 PUT。'
      : '此地址下无法创建文件。请填写已有且可写的 WebDAV 文件夹地址。'
    super(`${message}（HTTP ${status}）`, status)
  }
}

class UnsafeConditionError extends DavError {
  readonly step: 'create' | 'update'

  constructor(step: UnsafeConditionError['step'], status: number) {
    const operation = step === 'create' ? '重复创建' : '旧版本写入'
    super(`验证${operation}时，服务未拒绝写入（预期 HTTP 412，实际 HTTP ${status}）。`, 422)
    this.step = step
  }
}

function normalizeTag(config: DavConfig, value: string | undefined | null) {
  const tag = value?.trim()
  if (!tag || /^W\//i.test(tag)) return undefined
  if (/^"[\x21\x23-\x7e\x80-\xff]*"$/.test(tag)) return tag
  if (isNutstore(config) && bareTag.test(tag)) return `"${tag}"`
  return undefined
}

function headerTag(config: DavConfig, response: Response) {
  // Nextcloud exposes the resource tag separately from the tag an HTTP
  // compression filter can attach to the encoded GET response.
  const originTag = config.provider === 'nextcloud' ? response.headers.get('OC-ETag') : null
  return normalizeTag(config, originTag ?? response.headers.get('ETag'))
}

function modifiedAt(config: DavConfig, response: Response) {
  if (config.provider !== 'nextcloud') return undefined
  const time = Date.parse(response.headers.get('Last-Modified') ?? '')
  if (!Number.isFinite(time)) throw new DavError('Nextcloud 未返回可用于并发保护的修改时间。', 422)
  return time
}

async function metadataTag(config: DavConfig, name: string) {
  const optional = (error: unknown) => {
    if (error instanceof DavError && [400, 403, 405, 501].includes(error.status)) return
    throw error
  }
  const head = await request(config, name, 'HEAD').catch(optional)
  const fromHead = head?.ok && headerTag(config, head)
  if (fromHead) return { etag: fromHead, method: 'HEAD' }
  const prop = await request(config, name, 'PROPFIND', {
    Depth: '0', 'Content-Type': 'application/xml; charset=utf-8',
  }, etagRequest).catch(optional)
  const fromProperty = prop?.status === 207 && normalizeTag(config, propfindTag(await prop.text(), new URL(name, config.url)))
  if (fromProperty) return { etag: fromProperty, method: 'PROPFIND' }
  throw new DavError('GET、HEAD 和 WebDAV 文件属性均未提供可用于并发保护的 ETag。', 422)
}

async function readVersioned(config: DavConfig, name: string, response: Response) {
  async function read(result: Response, etag: string, fromMetadata?: true) {
    return { etag, modifiedAt: modifiedAt(config, result), metadataTag: fromMetadata, text: await result.text() }
  }

  const direct = headerTag(config, response)
  if (direct) return read(response, direct)
  await response.body?.cancel().catch(() => {})

  // A validator fetched after the original GET alone could belong to newer
  // bytes. Bracket a fresh GET with matching validators before using it.
  let before = await metadataTag(config, name)
  for (let round = 0; round < 2; round++) {
    const body = await request(config, name, 'GET')
    if (body.status !== 200) throw new DavError('读取期间云端文件已变化，请重试。')
    const inline = headerTag(config, body)
    if (inline) return read(body, inline)
    const snapshot = await read(body, before.etag, true)
    const after = await metadataTag(config, name)
    if (after.etag === before.etag && after.method === before.method) return snapshot
    before = after
  }
  throw new DavError('读取期间云端文件版本连续变化，请重试。')
}

async function parseRemote(config: DavConfig, { text, ...version }: { text: string } & Omit<RemoteFile, 'file'>): Promise<RemoteFile> {
  try {
    const clear = await decryptWebDav(text, config.passphrase)
    return { file: parseFile(clear.text), ...version, encrypted: clear.encrypted }
  } catch (error) {
    if (error instanceof DavError) throw error
    throw new DavError(error instanceof SyntaxError ? '云端资料文件已损坏，请先修复。'
      : error instanceof Error ? error.message : '云端资料文件不可读取。', 422)
  }
}

export async function readRemote(config: DavConfig, cached?: RemoteFile): Promise<RemoteFile | null> {
  if (config.lockWrites) {
    const snapshot = await readLockFile(config, libraryName)
    return snapshot && parseRemote(config, snapshot)
  }
  const headers: Record<string, string> = cached?.etag && !cached.metadataTag && !isNutstore(config) && config.provider !== 'nextcloud'
    ? { 'If-None-Match': cached.etag } : {}
  const response = await request(config, libraryName, 'GET', headers)
  if (response.status === 404) return null
  if (response.status === 304 && cached) return cached
  if (response.status !== 200) throw new DavError('WebDAV 未返回完整的资料文件。', 422)
  return parseRemote(config, await readVersioned(config, libraryName, response))
}

function putHeaders(config: DavConfig, etag?: string, modified?: number) {
  const validator = etag && config.bareIfMatch ? etag.slice(1, -1) : etag
  if (validator !== undefined && config.bareIfMatch && !bareTag.test(validator)) {
    throw new DavError('服务返回的 ETag 格式已变化，请重新测试连接。', 422)
  }
  const conditional: Record<string, string> = validator ? { 'If-Match': validator } : { 'If-None-Match': '*' }
  if (config.provider !== 'nextcloud') return conditional
  // Nextcloud's local storage can reuse an ETag for same-size edits within
  // one second. Advance its server-side mtime with each conditional write.
  const stamp = Math.max(Math.floor(Date.now() / 1000), Math.floor((modified ?? 0) / 1000) + 1)
  return { ...conditional, 'X-OC-MTime': String(stamp) }
}

function checkMtime(config: DavConfig, response: Response) {
  if (config.provider === 'nextcloud' && response.ok && response.headers.get('X-OC-MTime') !== 'accepted') {
    throw new DavError('Nextcloud 未接受并发保护所需的修改时间。', 422)
  }
}

async function createByMove(config: DavConfig, name: string, content: string) {
  const stage = `tabnest-stage-${crypto.randomUUID()}.json`
  const uploaded = await request(config, stage, 'PUT', putHeaders(config), content)
  if (!uploaded.ok) throw new DavError(`无法上传 WebDAV 临时文件（HTTP ${uploaded.status}）。`, uploaded.status)

  let moved = false
  try {
    checkMtime(config, uploaded)
    const response = await request(config, stage, 'MOVE', {
      Destination: new URL(name, config.url).href,
      Overwrite: 'F',
    })
    if (response.status === 201) {
      moved = true
      return true
    }
    if (response.status === 412) return false
    // Nutstore also reports an existing destination as a conflict. Check that
    // the destination exists before treating a 409 as another writer winning.
    if (response.status === 409 && isNutstore(config)) {
      const destination = await request(config, name, 'GET')
      await destination.body?.cancel().catch(() => {})
      if (destination.status === 200) return false
    }
    throw new DavError(`WebDAV MOVE 未能安全创建文件（HTTP ${response.status}）。`, 422)
  } finally {
    if (!moved) {
      const deleted = await request(config, stage, 'DELETE')
      if (!deleted.ok && deleted.status !== 404) throw new DavError('无法清理 WebDAV 临时文件，请检查目录权限。', 403)
    }
  }
}

export async function writeRemote(config: DavConfig, file: DavFile, remote: RemoteFile | null) {
  if (!config.passphrase) throw new DavError('请先设置同步口令。', 422)
  const content = await encryptWebDav(JSON.stringify(file), config.passphrase)
  if (config.lockWrites) {
    if (remote && !remote.contentHash) throw new DavError('缺少写锁模式的资料版本，请先重新读取云端。', 422)
    return writeLocked(config, libraryName, content, remote?.contentHash)
  }
  if (!remote && config.createWithMove) return createByMove(config, libraryName, content)
  if (remote && !remote.etag) throw new DavError('缺少资料的 ETag，请先重新读取云端。', 422)
  const response = await request(config, libraryName, 'PUT', putHeaders(config, remote?.etag, remote?.modifiedAt), content)
  if (response.status === 412) return false
  if (!response.ok) throw new DavError('无法写入 WebDAV 资料文件，请检查目录地址和写入权限。', response.status)
  checkMtime(config, response)
  return true
}

async function probe(config: DavConfig) {
  const name = `tabnest-test-${crypto.randomUUID()}.json`
  const create = putHeaders(config)
  const incompatible = () => new DavError('服务未正确执行条件写入，无法安全启用同步。', 422)
  const sample = (n: number) => JSON.stringify({ probe: n, padding: 'x'.repeat(4096) })
  async function check(method: string, headers?: Record<string, string>, body?: string) {
    for (let retry = 0; ; retry++) {
      try {
        return await request(config, name, method, headers, body)
      } catch (error) {
        if (!(error instanceof DavError) || error.status !== 423 || retry >= 2) throw error
        await new Promise(resolve => setTimeout(resolve, 350 * (retry + 1)))
      }
    }
  }
  async function expectRefusal(step: UnsafeConditionError['step'], headers: Record<string, string>, body: string) {
    const response = await check('PUT', headers, body)
    if (response.ok) throw new UnsafeConditionError(step, response.status)
    if (response.status !== 412) throw incompatible()
  }
  let owned = false
  try {
    if (config.createWithMove) {
      owned = await createByMove(config, name, sample(0))
      if (!owned) throw new DavError('WebDAV MOVE 无法创建新的测试文件。', 422)
      if (await createByMove(config, name, sample(3))) throw new DavError('WebDAV MOVE 未拒绝覆盖已有文件。', 422)
    } else {
      const first = await check('PUT', create, sample(0)).catch((error: unknown) => {
        if (error instanceof DavError && [403, 405, 409].includes(error.status)) throw new ProbeCreateError(error.status)
        throw error
      })
      if (!first.ok) throw new ProbeCreateError(first.status)
      owned = true
      checkMtime(config, first)
      await expectRefusal('create', create, sample(3))
    }
    const read = await check('GET')
    if (read.status !== 200) throw incompatible()
    const { etag: tag, modifiedAt: modified, text } = await readVersioned(config, name, read)
    if (text !== sample(0)) {
      if (config.createWithMove) throw new DavError('WebDAV MOVE 返回冲突后，原文件内容仍被修改。', 422)
      throw incompatible()
    }
    let verified = config
    let replacement = putHeaders(verified, tag, modified)
    let written = await check('PUT', replacement, sample(1))
    // Nutstore can require its opaque token without HTTP's quotation marks.
    // Negotiate on the scratch file and verify the stale write is still refused.
    if (written.status === 412 && isNutstore(config) && !config.bareIfMatch && bareTag.test(tag.slice(1, -1))) {
      verified = { ...config, bareIfMatch: true }
      replacement = putHeaders(verified, tag, modified)
      written = await check('PUT', replacement, sample(1))
    }
    if (!written.ok) throw incompatible()
    checkMtime(config, written)
    await expectRefusal('update', replacement, sample(2))
    const final = await check('GET')
    if (final.status !== 200) throw incompatible()
    const after = await readVersioned(config, name, final)
    if (after.etag === tag || after.text !== sample(1)) throw incompatible()
    if (modified !== undefined && (after.modifiedAt ?? 0) <= modified) throw incompatible()
    return verified
  } finally {
    if (owned) {
      const deleted = await check('DELETE')
      if (!deleted.ok && deleted.status !== 404) throw new DavError('无法清理 WebDAV 测试文件，请检查目录权限。', 403)
    }
  }
}

async function probeWriteProtection(config: DavConfig): Promise<DavConfig> {
  try {
    return await probe(config)
  } catch (error) {
    if (!(error instanceof UnsafeConditionError)) throw error
    let diagnostic = error.message
    if (error.step === 'create') {
      try {
        return await probe({ ...config, createWithMove: true })
      } catch (moveError) {
        const reason = moveError instanceof Error ? moveError.message : '测试未完成。'
        diagnostic += `MOVE 防覆盖验证未通过。${reason}`
      }
    }
    try {
      await probeLock(config)
    } catch (lockError) {
      const reason = lockError instanceof Error ? lockError.message : '写锁测试未完成。'
      throw new DavError(`${diagnostic}独占写锁验证也未通过，暂不能启用同步。${reason}`, 422)
    }
    return { ...config, lockWrites: true }
  }
}

export async function requireUnusedDirectory(config: DavConfig) {
  if (await readRemote(config)) {
    throw new DavError('原目录已有 TabNest 资料。请恢复原目录的写入权限，以继续使用现有资料库。', 409)
  }
}

export async function testDirectory(config: DavConfig) {
  try {
    return await probeWriteProtection(config)
  } catch (error) {
    const url = new URL(config.url)
    const nutstoreRoot = isNutstore(config) && url.pathname === '/dav/'
    const directoryStatuses = nutstoreRoot ? [403, 404, 405, 409] : [404, 409]
    if (!(error instanceof ProbeCreateError) || !directoryStatuses.includes(error.status)
      || url.pathname.toLowerCase().endsWith('/tabnest/')) throw error
  }

  await requireUnusedDirectory(config)
  const destination = { ...config, url: new URL(appDirectory, config.url).href }
  const directoryError = (status: number) => new DavError(
    `无法创建 TabNest 子目录（HTTP ${status}）。请在网盘中手动创建文件夹，再通过「自定义 WebDAV」填写完整地址。`, status,
  )
  const folder = await request(destination, '', 'MKCOL').catch((error: unknown) => {
    if (error instanceof DavError && [403, 409].includes(error.status)) throw directoryError(error.status)
    throw error
  })
  // 405 can mean the collection already exists. Verify it with the file probe.
  if (!folder.ok && folder.status !== 405) throw directoryError(folder.status)
  try {
    return await probeWriteProtection(destination)
  } catch (error) {
    if (error instanceof ProbeCreateError) {
      throw new DavError(`TabNest 子目录无法写入。${error.message}`, error.status)
    }
    throw error
  }
}
