import { SaxesParser } from 'saxes'
import type { DavConfig } from '../webdav-model'
import { DavError, request } from './webdav-request'

const tokenPattern = /^[a-z][a-z0-9+.-]*:[^\x00-\x20\x7f<>()]+$/i

function timeoutSeconds(xml: string, token: string) {
  const parser = new SaxesParser({ xmlns: true })
  const path: string[] = []
  let text = ''
  let timeout: string | undefined
  let href: string | undefined
  let seconds: string | undefined
  parser.on('doctype', () => { throw new Error('Unexpected WebDAV document type') })
  parser.on('opentag', tag => {
    path.push(tag.uri === 'DAV:' ? tag.local : '')
    if (path.join('/') === 'prop/lockdiscovery/activelock') {
      timeout = undefined
      href = undefined
    }
    text = ''
  })
  parser.on('text', value => { text += value })
  parser.on('closetag', () => {
    switch (path.join('/')) {
      case 'prop/lockdiscovery/activelock/timeout':
        timeout = text.trim()
        break
      case 'prop/lockdiscovery/activelock/locktoken/href':
        href = text.trim()
        break
      case 'prop/lockdiscovery/activelock':
        if (href === token) seconds = timeout
        break
    }
    path.pop()
    text = ''
  })
  try {
    parser.write(xml).close()
    return seconds
  } catch {
    return undefined
  }
}

async function acquire(config: DavConfig, name: string) {
  return request(config, name, 'LOCK', {
    Depth: '0', Timeout: 'Second-60', 'Content-Type': 'application/xml; charset=utf-8',
  }, `<d:lockinfo xmlns:d="DAV:"><d:lockscope><d:exclusive/></d:lockscope><d:locktype><d:write/></d:locktype><d:owner><d:href>urn:uuid:${crypto.randomUUID()}</d:href></d:owner></d:lockinfo>`)
}

function lockToken(response: Response) {
  const header = response.headers.get('Lock-Token')?.trim()
  const token = header?.startsWith('<') && header.endsWith('>') ? header.slice(1, -1) : header
  return token && tokenPattern.test(token) ? token : undefined
}

async function release(config: DavConfig, name: string, token: string) {
  const response = await request(config, name, 'UNLOCK', { 'Lock-Token': `<${token}>` })
  if (!response.ok) throw new DavError(`无法释放 WebDAV 写锁（HTTP ${response.status}）。`, response.status)
}

async function withLock<T>(config: DavConfig, name: string, work: (token: string) => Promise<T>, acquired?: () => void) {
  const response = await acquire(config, name)
  const token = lockToken(response)
  if (![200, 201].includes(response.status) || !token) {
    throw new DavError(`WebDAV 服务未提供可用的独占写锁（HTTP ${response.status}）。`, 422)
  }
  acquired?.()
  let completed = false
  try {
    const timeout = timeoutSeconds(await response.text(), token) ?? response.headers.get('Timeout')
    const seconds = Number(/^Second-(\d+)$/i.exec(timeout ?? '')?.[1])
    if (!Number.isInteger(seconds) || seconds < 1 || seconds > 3600) {
      throw new DavError('WebDAV 服务未提供可自动到期的短时写锁。', 422)
    }
    const result = await work(token)
    completed = true
    return result
  } finally {
    await release(config, name, token).catch(error => {
      if (completed) throw error
    })
  }
}

const lockHeaders = (token: string) => ({ If: `(<${token}>)` })

export async function readLockFile(config: DavConfig, name: string) {
  const response = await request(config, name, 'GET')
  if (response.status === 404 || response.status === 204) return null
  if (response.status !== 200) throw new DavError('WebDAV 未返回完整的资料文件。', 422)
  const bytes = await response.arrayBuffer()
  // LOCK on an unmapped URL can leave an empty resource if a worker stops.
  if (bytes.byteLength === 0) return null
  const hash = await crypto.subtle.digest('SHA-256', bytes)
  const contentHash = Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('')
  return { text: new TextDecoder().decode(bytes), contentHash }
}

export async function writeLocked(config: DavConfig, name: string, text: string, expectedHash: string | undefined) {
  return withLock(config, name, async token => {
    const current = await readLockFile(config, name)
    // The local merge happened before LOCK. Recheck its exact cloud baseline
    // while holding the lock and let the caller redo the merge on a mismatch.
    if (current?.contentHash !== expectedHash) return false
    const response = await request(config, name, 'PUT', lockHeaders(token), text)
    if (response.status === 412) return false
    if (!response.ok) throw new DavError('持有 WebDAV 写锁时仍无法写入资料。', response.status)
    return true
  })
}

export async function probeLock(config: DavConfig) {
  const name = `tabnest-test-lock-${crypto.randomUUID()}.json`
  const sample = (value: number) => JSON.stringify({ lockProbe: value })
  const incompatible = (step: string, status: number) => new DavError(
    `WebDAV 写锁验证失败（${step}，HTTP ${status}）。`, 422,
  )
  const status = (error: unknown) => {
    if (error instanceof DavError && error.status) return error.status
    throw error
  }
  async function expectBlock(step: string, headers: Record<string, string>) {
    const result = await request(config, name, 'PUT', headers, sample(9)).then(r => r.status, status)
    if (![412, 423].includes(result)) throw incompatible(step, result)
  }
  let owned = false
  try {
    const tokenUsed = await withLock(config, name, async token => {
      if (await readLockFile(config, name)) throw incompatible('创建空文件时已存在内容', 200)
      const second = await acquire(config, name).catch(error => status(error))
      const code = typeof second === 'number' ? second : second.status
      if (typeof second !== 'number' && second.ok) {
        const unexpected = lockToken(second)
        if (unexpected && unexpected !== token) await release(config, name, unexpected)
      }
      if (![409, 423].includes(code)) throw incompatible('第二个请求未被拒绝', code)
      await expectBlock('无锁写入未被拒绝', {})
      const written = await request(config, name, 'PUT', lockHeaders(token), sample(1))
      if (!written.ok) throw incompatible('有效锁令牌写入', written.status)
      return token
    }, () => { owned = true })
    await expectBlock('已释放的令牌仍可写入', lockHeaders(tokenUsed))
    await withLock(config, name, async token => {
      if ((await readLockFile(config, name))?.text !== sample(1)) throw incompatible('锁定后原内容有变化', 200)
      await expectBlock('无锁覆盖未被拒绝', {})
      await expectBlock('旧令牌覆盖未被拒绝', lockHeaders(tokenUsed))
      const written = await request(config, name, 'PUT', lockHeaders(token), sample(2))
      if (!written.ok) throw incompatible('有效锁令牌更新', written.status)
    })
    if ((await readLockFile(config, name))?.text !== sample(2)) throw incompatible('最终文件内容不一致', 200)
  } finally {
    if (owned) {
      const response = await request(config, name, 'DELETE')
      if (!response.ok && response.status !== 404) throw new DavError('无法清理 WebDAV 写锁探针。', response.status)
    }
  }
}
