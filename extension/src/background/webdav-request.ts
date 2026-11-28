import { davPermission, type DavConfig } from '../webdav-model'

export class DavError extends Error {
  readonly status: number
  readonly retryAfter?: number

  constructor(message: string, status = 0, retryAfter?: number) {
    super(message)
    this.status = status
    this.retryAfter = retryAfter
  }
}

function delay(response: Response) {
  const value = response.headers.get('Retry-After')
  if (!value) return undefined
  return /^\d+$/.test(value) ? Date.now() + Number(value) * 1000 : Date.parse(value) || undefined
}

export function requirePermission(config: DavConfig) {
  return chrome.permissions.contains({ origins: [davPermission(config)] }).then(granted => {
    if (!granted) throw new DavError('请重新授权访问此 WebDAV 主机。', 403)
  })
}

export async function request(config: DavConfig, name: string, method: string, headers: Record<string, string> = {}, body?: string) {
  const auth = btoa(Array.from(new TextEncoder().encode(`${config.username}:${config.password}`), byte => String.fromCharCode(byte)).join(''))
  let response: Response
  try {
    response = await fetch(new URL(name, config.url), {
      method, body, redirect: 'error', cache: 'no-store', credentials: 'omit',
      signal: AbortSignal.timeout(12_000),
      headers: { Authorization: `Basic ${auth}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
    })
  } catch {
    throw new DavError('无法连接 WebDAV，请检查 HTTPS 地址、证书和网络。')
  }
  const status = response.status
  if (response.ok || [304, 404, 412].includes(status) || (method === 'MKCOL' && status === 405)
    || (method === 'MOVE' && status === 409)) return response
  if (status === 401) throw new DavError('WebDAV 账号或应用密码未通过验证。', status)
  if (status === 403 || status === 405) throw new DavError('WebDAV 目录权限不足，需允许读写和清理测试文件。', status)
  if (status === 423) throw new DavError('WebDAV 文件暂时被锁定，本机修改已保留。', status, delay(response) ?? Date.now() + 2000)
  if (status === 429 || status === 503) throw new DavError('WebDAV 暂时限制请求，将稍后重试。', status, delay(response))
  throw new DavError(`WebDAV 请求失败（HTTP ${status}）。请检查目录地址和网页访问状态。`, status)
}
