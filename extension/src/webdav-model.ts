import type { LogicalGroup, LogicalTab } from './library-model'

export const providers = {
  jianguoyun: {
    label: '坚果云', url: 'https://dav.jianguoyun.com/dav/',
    account: '账号邮箱', addressHelp: '',
    passwordHelp: '在「账户信息 → 安全选项 → 第三方应用管理」生成应用密码。',
    guide: 'https://help.jianguoyun.com/?p=2064',
  },
  koofr: {
    label: 'Koofr', url: 'https://app.koofr.net/dav/Koofr/',
    account: '账号邮箱', addressHelp: '',
    passwordHelp: '在「Preferences → Password → App passwords」生成应用密码。',
    guide: 'https://koofr.eu/help/linking-koofr-with-desktops/how-to-generate-an-application-specific-password-in-koofr/',
  },
  nextcloud: {
    label: 'Nextcloud', url: '', account: '账号',
    addressHelp: '在 Nextcloud「文件 → 文件设置」复制 WebDAV 地址。',
    passwordHelp: '在个人设置的「安全」中创建应用密码。',
    guide: 'https://docs.nextcloud.com/server/latest/user_manual/en/files/access_webdav.html',
  },
  custom: {
    label: '自定义 WebDAV', url: '', account: '账号',
    addressHelp: '填写已有且可写的 WebDAV 文件夹完整地址。',
    passwordHelp: '使用服务商或管理员提供的 WebDAV 凭据。',
    guide: '',
  },
} as const

export type Provider = keyof typeof providers

export interface DavConfig {
  provider: Provider
  url: string
  username: string
  password: string
  passphrase?: string
  bareIfMatch?: true
  createWithMove?: true
  lockWrites?: true
}

export type GroupFields = Pick<LogicalGroup, 'title' | 'color' | 'order'>
export type TabFields = Pick<LogicalTab, 'title' | 'url' | 'order' | 'groupId'>

type Metadata = { id: string; removed?: { id: string; at: number; expires: number }; mergedInto?: string }
export type DavRecord = Metadata & (
  | { kind: 'group'; fields?: GroupFields }
  | { kind: 'tab'; fields?: TabFields }
)
export type Records = Partial<Record<string, DavRecord>>

export interface DavFile {
  version: 1 | 2
  libraryId: string
  commit: string
  records: Records
}

export interface RemoteFile {
  file: DavFile
  etag?: string
  contentHash?: string
  modifiedAt?: number
  metadataTag?: true
  encrypted?: true
}

export interface DavConflict {
  key: string
  signature: string
  title: string
  field: string
  local: unknown
  cloud: unknown
}

export interface DavChoice { signature: string; use: 'local' | 'cloud' }

export const davSyncIntervals = [1, 5, 10, 15, 30, 60] as const

export interface DavPreferences {
  automatic: boolean
  intervalMinutes: typeof davSyncIntervals[number]
}

export const defaultDavPreferences: Readonly<DavPreferences> = { automatic: true, intervalMinutes: 5 }

export interface DavConnection {
  id: string
  config: DavConfig
  preferences?: DavPreferences
  libraryId: string
  joinedExisting: boolean
  base?: RemoteFile
  attempt?: DavFile
  choices: Partial<Record<string, DavChoice>>
  conflicts: DavConflict[]
  status: 'ready' | 'offline' | 'paused' | 'conflict'
  error?: string
  lastSyncAt?: number
  retryAfter?: number
}

export interface DavState { tombstones: Records; aliases?: Records; connection?: DavConnection }
export interface Counts { groups: number; tabs: number }
export interface DavPreview { ticket: string; url: string; local: Counts; cloud: Counts | null; legacy?: boolean }

export interface DavView {
  status: 'local' | DavConnection['status']
  provider?: Provider
  url?: string
  preferences?: DavPreferences
  pending: boolean
  lastSyncAt?: number
  conflicts: (DavConflict & { selected?: DavChoice['use'] })[]
  error?: string
  needsPassphrase?: boolean
}

export type DavRequest =
  | { type: 'dav.view' | 'dav.now' | 'dav.disconnect' }
  | { type: 'dav.test'; config: DavConfig }
  | { type: 'dav.enable'; config: DavConfig; ticket: string }
  | { type: 'dav.protect'; passphrase: string }
  | { type: 'dav.preferences'; preferences: Partial<DavPreferences> }
  | { type: 'dav.choose'; key: string; choice: DavChoice }

export type DavResponse = { ok: true; view?: DavView; preview?: DavPreview } | { ok: false; error: string }

export function validatePassphrase(passphrase: string | undefined, password: string) {
  if (typeof passphrase !== 'string' || passphrase.trim().length < 16 || passphrase.length > 256 || passphrase === password) {
    throw new Error('请输入与 WebDAV 密码不同的同步口令，长度为 16 至 256 个字符。')
  }
  return passphrase
}

export function normalizeConfig(input: DavConfig): DavConfig {
  const provider = Object.hasOwn(providers, input?.provider) ? providers[input.provider] : undefined
  if (!provider) throw new Error('请选择 WebDAV 服务。')
  let url: URL
  try {
    url = new URL(provider.url || input.url.trim())
  } catch {
    throw new Error('请输入完整的 WebDAV HTTPS 地址。')
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error('请输入 WebDAV HTTPS 目录地址，账号和密码请单独填写。')
  }
  url.pathname = url.pathname.replace(/\/*$/, '/')
  const username = input.username.trim()
  if (!username || username.includes(':') || !input.password) throw new Error('请输入有效的账号和 WebDAV 密码。')
  return { provider: input.provider, url: url.href, username, password: input.password,
    passphrase: validatePassphrase(input.passphrase, input.password) }
}

export const davPermission = (config: DavConfig) => `https://${new URL(config.url).hostname}/*`
