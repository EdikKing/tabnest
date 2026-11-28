import type { SyncState } from '../sync-model'
import type { DavState } from '../webdav-model'
import { queueLibraryChanges } from './sync-project'
import { captureTombstones, projectRecords } from './webdav-library'
import { equalRecords } from './webdav-merge'
import { openDB, type DBSchema } from 'idb'
import type { CloseReason, DeletionSettings, IdleSettings, IdleThreshold, LogicalGroup, LogicalTab, TabStatus } from '../library-model'
import { generateStorageKey, seal, unseal, type SealedValue } from './encryption'

export interface DeviceGroup {
  id: string
  epoch: string
  nativeId: number
  windowId: number
  configure?: boolean
  observed?: { title: string; color: LogicalGroup['color']; index?: number }
}

export interface DeviceTab {
  id: string
  epoch: string
  status: TabStatus
  nativeId?: number
  windowId?: number
  token?: string
  closeReason?: CloseReason
  reviewAt?: number
  reviewWindowId?: number
  openedAt?: number
  lastUsedAt?: number
  idleBatchId?: string
  nativeClose?: { at: number; windowId: number }
  observed?: { url: string; title: string; groupId: string | null; nativeGroupId?: number; index: number }
}

export interface CloseTarget {
  tabId: string
  epoch: string
  nativeId: number
  windowId: number
  nativeGroupId: number
  url: string
  pendingUrl?: string
}

export interface CloseIntent extends CloseTarget {
  id: string
  opId: string
  reason: 'AUTO_IDLE' | 'EXTENSION_ARCHIVE' | 'EXTENSION_GROUP_ARCHIVE' | 'EXTENSION_DELETE'
  expiresAt: number
}

export interface TrashRecord {
  id: string
  group?: LogicalGroup
  tabs: LogicalTab[]
  targets: CloseTarget[]
  deletedAt: number
  expiresAt: number
}

export interface IdleRule {
  id: string
  threshold: IdleThreshold
  snoozedUntil?: number
}

export interface IdleHistoryEntry {
  id: string
  batchId: string
  tabId: string
  title: string
  at: number
}

type ProtectedValue = SealedValue & { sealed: 1 }
type Stored<T> = T | ProtectedValue
type StoredRecord<T> = T | (ProtectedValue & { id: string })

interface LibraryDatabase extends DBSchema {
  groups: { key: string; value: StoredRecord<LogicalGroup> }
  tabs: { key: string; value: StoredRecord<LogicalTab> }
  deviceGroups: { key: string; value: StoredRecord<DeviceGroup> }
  deviceTabs: { key: string; value: StoredRecord<DeviceTab> }
  settings: { key: 'initialized' | 'deletion' | 'idle'; value: Stored<boolean | DeletionSettings | (IdleSettings & { enabledAt?: number })> }
  closeIntents: { key: string; value: StoredRecord<CloseIntent> }
  trash: { key: string; value: StoredRecord<TrashRecord> }
  idleRules: { key: string; value: StoredRecord<IdleRule> }
  idleHistory: { key: string; value: StoredRecord<IdleHistoryEntry> }
  sync: { key: 'state' | 'webdav'; value: Stored<SyncState | DavState> }
  encryption: { key: 'key' | 'migrated'; value: CryptoKey | true }
}

const recordStores = ['groups', 'tabs', 'deviceGroups', 'deviceTabs', 'closeIntents', 'trash', 'idleRules', 'idleHistory'] as const
const stores = ['settings', 'sync', ...recordStores] as const
const defaultSettings: DeletionSettings = { retentionDays: 30, batchCount: 10, batchPercent: 30 }

const defaultIdleSettings: IdleSettings & { enabledAt?: number } = {
  enabled: false, thresholdMinutes: 4320, graceMinutes: 5, maxPerBatch: 5, includeUngrouped: true, excludedDomains: [],
}

const libraryDb = openDB<LibraryDatabase>('tabnest', 5, {
  upgrade(db, oldVersion) {
    if (oldVersion < 1) {
      for (const name of ['groups', 'tabs', 'deviceGroups', 'deviceTabs'] as const) {
        db.createObjectStore(name, { keyPath: 'id' })
      }
      db.createObjectStore('settings')
    }
    if (oldVersion < 2) {
      db.createObjectStore('closeIntents', { keyPath: 'id' })
      db.createObjectStore('trash', { keyPath: 'id' })
    }
    if (oldVersion < 3) {
      db.createObjectStore('idleRules', { keyPath: 'id' })
      db.createObjectStore('idleHistory', { keyPath: 'id' })
    }
    if (oldVersion < 4) db.createObjectStore('sync')
    if (oldVersion < 5) db.createObjectStore('encryption')
  },
})

async function protect(key: CryptoKey, store: string, id: string, value: unknown): Promise<ProtectedValue> {
  return { sealed: 1, ...await seal(key, JSON.stringify(value), `tabnest-library:${store}:${id}`) }
}

async function readProtected<T>(key: CryptoKey, store: string, id: string, value: Stored<T> | undefined): Promise<T | undefined> {
  if (value === undefined) return
  if (typeof value !== 'object' || value === null || !('sealed' in value) || value.sealed !== 1) {
    throw new Error('本机资料格式异常。请保留当前浏览器配置以便恢复。')
  }
  return JSON.parse(await unseal(key, value as ProtectedValue, `tabnest-library:${store}:${id}`)) as T
}

async function migrateStorage() {
  const db = await libraryDb
  const migrated = await db.get('encryption', 'migrated')
  const storedKey = await db.get('encryption', 'key')
  if (migrated && (!storedKey || storedKey === true)) throw new Error('本机资料加密密钥缺失。')
  const key = storedKey && storedKey !== true ? storedKey : await generateStorageKey()
  if (migrated) return key

  const read = db.transaction(stores)
  const entries = await Promise.all([
    ...recordStores.map(async (store) => ({
      store,
      records: await read.objectStore(store).getAll(),
    })),
    (async () => ({ store: 'settings' as const, records: await Promise.all(
      (['initialized', 'deletion', 'idle'] as const).map(async id => ({ id, value: await read.objectStore('settings').get(id) })),
    ) }))(),
    (async () => ({ store: 'sync' as const, records: await Promise.all(
      (['state', 'webdav'] as const).map(async id => ({ id, value: await read.objectStore('sync').get(id) })),
    ) }))(),
  ])
  await read.done
  const converted = await Promise.all(entries.map(({ store, records }) => Promise.all(records.map(async record => {
    const value = 'value' in record ? record.value : record
    return { store, id: record.id, value: value === undefined ? undefined : await protect(key, store, record.id, value) }
  }))))

  const write = db.transaction([...stores, 'encryption'], 'readwrite')
  if (await write.objectStore('encryption').get('migrated')) {
    const committedKey = await write.objectStore('encryption').get('key')
    await write.done
    if (!committedKey || committedKey === true) throw new Error('本机资料加密密钥缺失。')
    return committedKey
  }
  const writes = converted.flat().flatMap(({ store, id, value }) => {
    if (!value) return []
    if (store === 'settings') return [write.objectStore(store).put(value, id as LibraryDatabase['settings']['key'])]
    if (store === 'sync') return [write.objectStore(store).put(value, id as LibraryDatabase['sync']['key'])]
    return [write.objectStore(store).put({ ...value, id })]
  })
  await Promise.all([...writes, write.objectStore('encryption').put(key, 'key'),
    write.objectStore('encryption').put(true, 'migrated'), write.done])
  return key
}

let storageKey: Promise<CryptoKey> | undefined
function getStorageKey() {
  return storageKey ??= migrateStorage().catch(error => {
    storageKey = undefined
    throw error
  })
}

const items = <T extends { id: string }>(values: T[]) =>
  new Map(values.map((value) => [value.id, value]))

async function readRecords<T extends { id: string }>(key: CryptoKey, store: string, values: StoredRecord<T>[]) {
  const records = await Promise.all(values.map(async value => {
    const record = await readProtected<T>(key, store, value.id, value)
    if (!record || record.id !== value.id) throw new Error('本机资料记录无法验证。')
    return record
  }))
  return items(records)
}

export async function loadLibrary() {
  const key = await getStorageKey()
  const db = await libraryDb
  const tx = db.transaction(stores)
  const [initializedValue, settingsValue, idleValue, groupValues, tabValues, deviceGroupValues, deviceTabValues, closeValues, trashValues, ruleValues, historyValues, syncValue, webdavValue] = await Promise.all([
    tx.objectStore('settings').get('initialized'),
    tx.objectStore('settings').get('deletion'),
    tx.objectStore('settings').get('idle'),
    tx.objectStore('groups').getAll(),
    tx.objectStore('tabs').getAll(),
    tx.objectStore('deviceGroups').getAll(),
    tx.objectStore('deviceTabs').getAll(),
    tx.objectStore('closeIntents').getAll(),
    tx.objectStore('trash').getAll(),
    tx.objectStore('idleRules').getAll(),
    tx.objectStore('idleHistory').getAll(),
    tx.objectStore('sync').get('state'),
    tx.objectStore('sync').get('webdav'),
  ])
  await tx.done
  const [initialized, settings, idleSettings, groups, tabs, deviceGroups, deviceTabs, closeIntents, trash, idleRules, idleHistory, sync, webdav] = await Promise.all([
    readProtected(key, 'settings', 'initialized', initializedValue),
    readProtected(key, 'settings', 'deletion', settingsValue),
    readProtected(key, 'settings', 'idle', idleValue),
    readRecords<LogicalGroup>(key, 'groups', groupValues),
    readRecords<LogicalTab>(key, 'tabs', tabValues),
    readRecords<DeviceGroup>(key, 'deviceGroups', deviceGroupValues),
    readRecords<DeviceTab>(key, 'deviceTabs', deviceTabValues),
    readRecords<CloseIntent>(key, 'closeIntents', closeValues),
    readRecords<TrashRecord>(key, 'trash', trashValues),
    readRecords<IdleRule>(key, 'idleRules', ruleValues),
    readRecords<IdleHistoryEntry>(key, 'idleHistory', historyValues),
    readProtected(key, 'sync', 'state', syncValue),
    readProtected(key, 'sync', 'webdav', webdavValue),
  ])
  return {
    initialized: initialized === true,
    settings: typeof settings === 'object' && 'retentionDays' in settings ? settings : defaultSettings,
    idleSettings: typeof idleSettings === 'object' && 'thresholdMinutes' in idleSettings ? idleSettings : defaultIdleSettings,
    groups, tabs, deviceGroups, deviceTabs, closeIntents, trash, idleRules, idleHistory,
    sync: sync as SyncState | undefined,
    webdav: (webdav as DavState | undefined) ?? { tombstones: {} },
  }
}

export type Library = Awaited<ReturnType<typeof loadLibrary>>

export function copyLibrary(state: Library): Library {
  return {
    initialized: state.initialized,
    settings: state.settings,
    idleSettings: state.idleSettings,
    groups: new Map(state.groups),
    tabs: new Map(state.tabs),
    deviceGroups: new Map(state.deviceGroups),
    deviceTabs: new Map(state.deviceTabs),
    closeIntents: new Map(state.closeIntents),
    trash: new Map(state.trash),
    idleRules: new Map(state.idleRules),
    idleHistory: new Map(state.idleHistory),
    sync: state.sync,
    webdav: state.webdav,
  }
}

let onPending: (() => void) | undefined
let onDavChanges: (() => void) | undefined

export function onPendingSync(callback: () => void) {
  onPending = callback
}

export function onWebDavChanges(callback: () => void) {
  onDavChanges = callback
}

export async function saveLibrary(previous: Library, next: Library, capture = true) {
  if (capture) {
    queueLibraryChanges(previous, next)
    captureTombstones(previous, next)
  }
  const key = await getStorageKey()
  const changes: Promise<{ store: typeof stores[number]; id: string; value?: ProtectedValue }>[] = []
  const put = (store: typeof stores[number], id: string, value: unknown) => {
    changes.push(protect(key, store, id, value).then(protectedValue => ({ store, id, value: protectedValue })))
  }
  if (previous.initialized !== next.initialized) {
    put('settings', 'initialized', next.initialized)
  }
  if (JSON.stringify(previous.settings) !== JSON.stringify(next.settings)) {
    put('settings', 'deletion', next.settings)
  }
  if (JSON.stringify(previous.idleSettings) !== JSON.stringify(next.idleSettings)) {
    put('settings', 'idle', next.idleSettings)
  }
  for (const name of recordStores) {
    for (const [id, value] of next[name]) {
      if (JSON.stringify(previous[name].get(id)) !== JSON.stringify(value)) put(name, id, value)
    }
    for (const id of previous[name].keys()) {
      if (!next[name].has(id)) changes.push(Promise.resolve({ store: name, id }))
    }
  }
  if (previous.sync !== next.sync) {
    if (next.sync) put('sync', 'state', next.sync)
    else changes.push(Promise.resolve({ store: 'sync', id: 'state' }))
  }
  if (previous.webdav !== next.webdav) put('sync', 'webdav', next.webdav)
  const writes = await Promise.all(changes)
  if (writes.length) {
    const db = await libraryDb
    const tx = db.transaction(stores, 'readwrite')
    const requests = writes.map(({ store, id, value }) => {
      if (store === 'settings') return tx.objectStore(store).put(value!, id as LibraryDatabase['settings']['key'])
      if (store === 'sync') {
        const sync = tx.objectStore(store)
        const syncId = id as LibraryDatabase['sync']['key']
        return value ? sync.put(value, syncId) : sync.delete(syncId)
      }
      const records = tx.objectStore(store)
      return value ? records.put({ ...value, id }) : records.delete(id)
    })
    await Promise.all([...requests, tx.done])
  }
  if (capture && next.sync && next.sync.outbox.length > (previous.sync?.outbox.length ?? 0)) onPending?.()
  if (capture && next.webdav.connection && next.webdav.connection.preferences?.automatic !== false
    && !equalRecords(projectRecords(previous), projectRecords(next))) onDavChanges?.()
  return writes.length > 0
}
