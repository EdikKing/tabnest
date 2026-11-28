export type RecordKind = 'group' | 'tab' | 'rule' | 'settings'
export type Value = string | number | boolean | string[] | null
export type Fields = Record<string, Value>

export interface Credentials {
  libraryId: string
  deviceId: string
  token: string
}

export interface SharedRecord {
  kind: RecordKind
  id: string
  fields: Fields
  revisions: Record<string, number>
  deletionId?: string
  deletedAt?: number
  expiresAt?: number
}

export interface Operation {
  id: string
  type: 'create' | 'patch' | 'delete' | 'restore' | 'dismiss'
  kind: RecordKind
  entityId: string
  fields?: Fields
  base?: Record<string, number>
  after?: Record<string, string>
  members?: string[]
  deletionId?: string
  retentionDays?: number
  conflictId?: string
}

export interface Conflict {
  id: string
  deviceId: string
  code: string
  record?: SharedRecord
  attempt: Operation
}

export interface Change {
  historical?: boolean
  seq: number
  opId: string
  deviceId: string
  records?: SharedRecord[]
  conflict?: Conflict
  resolved?: string
}

export interface Receipt {
  id: string
  seq: number
  code?: string
}

export interface Snapshot {
  generation: string
  restored?: boolean
  libraryId: string
  seq: number
  records: SharedRecord[]
  conflicts: Conflict[]
}

export interface SnapshotInfo {
  id: string
  createdAt: string
  seq: number
  reason: 'manual' | 'periodic' | 'before_delete' | 'before_restore'
  label: string
  count: number
}

export interface SnapshotPreview extends SnapshotInfo {
  generation: string
  expectedSeq: number
  records: SharedRecord[]
}

export interface SyncState {
  generation?: string
  recoveryOutbox?: Operation[]
  credentials: Credentials
  origin: string
  cursor: number | null
  uploadExisting: boolean
  autoOpen: boolean
  outbox: Operation[]
  shadow: Record<string, SharedRecord>
  conflicts: Record<string, Conflict>
  pendingOpens: string[]
  lastSyncAt?: number
  rejected?: string
}

export interface SyncDevice {
  id: string
  name: string
  createdAt: string
  revokedAt?: string
}

export interface SyncView {
  deviceId?: string
  origin?: string
  cursor?: number | null
  autoOpen?: boolean
  pending: number
  recoveryPending?: number
  conflicts: Conflict[]
  status: 'local' | 'connecting' | 'online' | 'offline' | 'revoked'
  lastSyncAt?: number
  error?: string
}

export type SyncRequest =
  | { type: 'sync.snapshots'; before?: string }
  | { type: 'sync.snapshotCreate'; label: string }
  | { type: 'sync.snapshotPreview'; id: string }
  | { type: 'sync.snapshotRestore'; id: string; opId: string; expectedSeq: number; generation: string }
  | { type: 'sync.exportRecovery' }
  | { type: 'sync.view' | 'sync.now' | 'sync.devices' | 'sync.code' | 'sync.disconnect' }
  | { type: 'sync.pair'; origin: string; code: string; name: string; upload: boolean }
  | { type: 'sync.revoke'; id: string }
  | { type: 'sync.autoOpen'; enabled: boolean }
  | { type: 'sync.resolve'; id: string; choice: 'keep' | 'apply' | 'copy'; expected?: Record<string, number> }
  | { type: 'sync.navigate'; id: string }
  | { type: 'sync.deletedPage'; id: string; choice: 'close' | 'detach' }

export type SyncResponse =
  | { ok: true; view?: SyncView; devices?: SyncDevice[]; code?: string; snapshots?: SnapshotInfo[]; snapshot?: SnapshotPreview; recovery?: Operation[] }
  | { ok: false; error: string }

export function serverOrigin(text: string) {
  const url = new URL(text.trim())
  const webstore = import.meta.env.MODE === 'webstore'
  const loopback = ['localhost', '127.0.0.1'].includes(url.hostname)
  if (url.protocol !== 'https:' && (webstore || !loopback || url.protocol !== 'http:')) {
    throw new Error(webstore ? '上架版同步需要 HTTPS 地址。' : '服务器需要 HTTPS 地址。本机测试可用 HTTP。')
  }
  if (url.pathname !== '/' || url.username || url.password || url.search || url.hash) {
    throw new Error('请输入服务器的地址和端口。')
  }
  return url.origin
}

export function originPermission(origin: string) {
  const url = new URL(origin)
  return `${url.protocol}//${url.hostname}/*`
}
