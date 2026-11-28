import type {
  Change, Credentials, Operation, Receipt, Snapshot, SnapshotInfo, SnapshotPreview, SyncDevice, SyncRequest, SyncResponse, SyncState, SyncView,
} from '../sync-model'
import { originPermission, serverOrigin } from '../sync-model'
import { closeTargets, closeWithIntents, sameTarget } from './close-tabs'
import { captureLibrary, notify } from './library'
import { copyLibrary, loadLibrary, onPendingSync, saveLibrary, type Library } from './library-db'
import { getLiveTabs, isWebTab, noGroup } from './live-tabs'
import { browserSessionId, enqueue } from './queue'
import { mappedGroup } from './reconcile'
import { applyChanges, applyNative, applySnapshot, materialize } from './sync-apply'
import { patch, recordKey } from './sync-project'

const alarmName = 'tabnest-sync'
const prefix = '/api/v1'
const sameConnection = (left: SyncState | undefined, right: SyncState) => left?.credentials.deviceId === right.credentials.deviceId

let status: SyncView['status'] = 'local'
let lastError: string | undefined
let socket: WebSocket | undefined
let socketDevice: string | undefined
let socketReady = false
let socketRetryAt = 0
let socketFailures = 0
let timer: ReturnType<typeof setTimeout> | undefined
let timerAt = Infinity
let running = false
let again = false
let failures = 0
let pairing = false

const messages: Record<string, string> = {
  PAIRING_EXPIRED: '配对码无效、已使用或已过期。',
  INVALID_PAIRING: '请检查配对码和设备名称。',
  UNAUTHORIZED: '设备已撤销或令牌失效，请重新配对。',
  INVALID_OPERATION: '服务器拒绝了一条操作。可在本机查看现有记录。',
  SNAPSHOT_CHANGED: '预览后共享记录已变化，请重新预览。',
  SNAPSHOT_MISSING: '此历史快照已到期或不存在。',
  INVALID_SNAPSHOT: '请检查快照名称或刷新列表。',
  RESET_CURSOR: '服务端资料库已更新，请同步后重试。',
  OP_ID_REUSED: '服务器发现重复操作编号。',
  CONFLICT_ALREADY_HANDLED: '这项冲突已在另一台设备处理。',
}

class SyncError extends Error {
  constructor(public code: string) {
    super(messages[code] ?? '服务器暂时无法同步，请稍后重试。')
  }
}

async function request<T>(origin: string, path: string, token?: string, body?: unknown, method?: string, generation?: string): Promise<T> {
  const base = serverOrigin(origin)
  const headers = new Headers({ Accept: 'application/json' })
  if (token) headers.set('Authorization', `Bearer ${token}`)
  if (generation) headers.set('X-TabNest-Generation', generation)
  if (body !== undefined) headers.set('Content-Type', 'application/json')
  let response: Response
  try {
    response = await fetch(base + prefix + path, {
      signal: AbortSignal.timeout(12_000), redirect: 'error', cache: 'no-store', credentials: 'omit',
      method: method ?? (body === undefined ? 'GET' : 'POST'), headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  } catch {
    throw new Error('无法连接同步服务器。')
  }
  if (!response.ok) {
    const payload: { error?: string } = await response.json().catch(() => ({}))
    throw new SyncError(response.status === 401 ? 'UNAUTHORIZED' : payload.error ?? 'SERVER_ERROR')
  }
  return await response.json() as T
}

async function authorized<T>(sync: SyncState, path: string, body?: unknown, method?: string) {
  return request<T>(sync.origin, path, sync.credentials.token, body, method, sync.generation)
}

function syncView(state: Library): SyncView {
  const sync = state.sync
  if (!sync) return { status: 'local', pending: 0, conflicts: [] }
  const conflicts = Object.values(sync.conflicts).map((conflict) => ({
    ...conflict,
    record: sync.shadow[recordKey(conflict.attempt.kind, conflict.attempt.entityId)] ?? conflict.record,
  }))
  return {
    deviceId: sync.credentials.deviceId, origin: sync.origin, cursor: sync.cursor,
    autoOpen: sync.autoOpen, pending: sync.outbox.length, recoveryPending: sync.recoveryOutbox?.length, conflicts,
    status: status === 'local' ? 'connecting' : status, lastSyncAt: sync.lastSyncAt,
    error: lastError ?? (sync.rejected && (messages[sync.rejected] ?? '有操作需要重新确认。'))
      ?? (status === 'online' && !socketReady ? '实时通知正在重连，已启用定期补拉。' : undefined),
  }
}

function kick(delay = 0) {
  const at = Date.now() + delay
  if (timer !== undefined && at >= timerAt) return
  if (timer !== undefined) clearTimeout(timer)
  timerAt = at
  timer = setTimeout(() => {
    timer = undefined
    timerAt = Infinity
    if (running) {
      again = true
      return
    }
    void exchange()
  }, delay)
}

function backoff(attempt: number) {
  return Math.min(50_000, 1000 * 2 ** Math.min(attempt, 6)) * (0.75 + Math.random() * 0.5)
}

function closeSocket() {
  const current = socket
  socket = undefined
  socketDevice = undefined
  socketReady = false
  current?.close()
}

function connect(sync: SyncState) {
  const device = sync.credentials.deviceId
  if (socketDevice === device) return
  const wait = socketRetryAt - Date.now()
  if (wait > 0) {
    kick(wait)
    return
  }
  closeSocket()
  const url = new URL(prefix + '/ws', serverOrigin(sync.origin))
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  const connection = new WebSocket(url)
  socket = connection
  socketDevice = device
  connection.onopen = () => {
    if (socket === connection) connection.send(JSON.stringify({ type: 'auth', token: sync.credentials.token }))
  }
  connection.onmessage = ({ data }) => {
    if (socket !== connection) return
    let message: { type: string; seq: number }
    try {
      message = JSON.parse(String(data)) as typeof message
    } catch {
      connection.close()
      return
    }
    if (message.type === 'ready') {
      socketReady = true
      socketFailures = 0
      kick()
      notify()
    } else if (message.type === 'head') kick()
  }
  connection.onclose = () => {
    if (socket !== connection) return
    closeSocket()
    const wait = backoff(socketFailures++)
    socketRetryAt = Date.now() + wait
    kick(wait)
    notify()
  }
}

async function update(sync: SyncState, action: (state: Library, epoch: string) => void) {
  return enqueue(async () => {
    const before = await loadLibrary()
    if (!sameConnection(before.sync, sync)) return false
    const { state, epoch } = await captureLibrary()
    if (!sameConnection(state.sync, sync)) return false
    const original = copyLibrary(state)
    action(state, epoch)
    await saveLibrary(original, state, false)
    return true
  })
}

async function pull(config: SyncState) {
  let snapshotNeeded = false
  for (;;) {
    const sync = (await loadLibrary()).sync
    if (!sync || !sameConnection(sync, config)) return
    if (sync.cursor === null || !sync.generation || snapshotNeeded) {
      const snapshot = await authorized<Snapshot>(sync, '/bootstrap')
      await update(sync, (state) => applySnapshot(state, snapshot))
      return
    }
    let changes: Change[]
    try {
      changes = await authorized<Change[]>(sync, `/sync/changes?after_seq=${sync.cursor}`)
    } catch (error) {
      if (!(error instanceof SyncError) || error.code !== 'RESET_CURSOR') throw error
      snapshotNeeded = true
      continue
    }
    if (!changes?.length) return
    if (changes[0].seq !== sync.cursor + 1) {
      snapshotNeeded = true
      continue
    }
    const applied = await update(sync, (state, epoch) => {
      const openGroups = new Set([...state.deviceGroups.values()].filter((link) => link.epoch === epoch).map((link) => link.id))
      applyChanges(state, changes, openGroups)
    })
    if (!applied || changes.length < 200) return
  }
}

async function settle(config: SyncState, receipts: Receipt[]) {
  await update(config, (state) => {
    const sync = state.sync!
    const processed = new Set(receipts.filter(({ seq }) => seq <= (sync.cursor ?? 0)).map(({ id }) => id))
    const declined = receipts.find(({ code, seq }) => code && seq === 0)
    state.sync = {
      ...sync, outbox: sync.outbox.filter((op) => !processed.has(op.id)),
      lastSyncAt: Date.now(), rejected: declined?.code ?? sync.rejected,
    }
    materialize(state, sync.shadow)
  })
  await enqueue(async () => {
    const [state, epoch] = await Promise.all([loadLibrary(), browserSessionId])
    if (sameConnection(state.sync, config)) await applyNative(state, epoch)
  })
}

async function exchange() {
  running = true
  let config: SyncState | undefined
  try {
    config = (await loadLibrary()).sync
    if (!config) {
      closeSocket()
      await chrome.alarms.clear(alarmName)
      return
    }
    if (status === 'revoked') return
    connect(config)
    await pull(config)
    const current = (await loadLibrary()).sync
    if (!current || !sameConnection(current, config)) return
    const ops = current.outbox.slice(0, 20)
    const receipts = ops.length ? await authorized<Receipt[]>(current, '/sync/operations', ops) : []
    if (receipts.length) await pull(config)
    await settle(config, receipts)
    if (!sameConnection((await loadLibrary()).sync, config)) return
    failures = 0
    status = 'online'
    lastError = undefined
    const remaining = (await loadLibrary()).sync?.outbox.length
    if (remaining) again = true
  } catch (error) {
    if (config && sameConnection((await loadLibrary()).sync, config)) {
      lastError = error instanceof Error ? error.message : '同步失败，请稍后重试。'
      if (error instanceof SyncError && error.code === 'UNAUTHORIZED') {
        status = 'revoked'
        closeSocket()
      } else {
        status = 'offline'
        kick(backoff(failures++))
      }
      again = false
    }
  } finally {
    running = false
    if (again) {
      again = false
      kick()
    }
    notify()
  }
}

async function pair(action: Extract<SyncRequest, { type: 'sync.pair' }>) {
  if (pairing) throw new Error('设备正在配对。')
  pairing = true
  try {
    const origin = serverOrigin(action.origin)
    if (!await chrome.permissions.contains({ origins: [originPermission(origin)] })) throw new Error('请授权访问同步服务器。')
    if ((await loadLibrary()).sync) throw new Error('请先断开已有的设备配对。')
    const credentials = await request<Credentials>(origin, '/pairing/complete', undefined,
      { code: action.code.trim(), name: action.name.trim() })
    await enqueue(async () => {
      const before = await loadLibrary()
      const next = copyLibrary(before)
      next.sync = {
        credentials, origin, cursor: null, uploadExisting: action.upload, autoOpen: true,
        outbox: [], shadow: {}, conflicts: {}, pendingOpens: [],
      }
      await saveLibrary(before, next, false)
    })
    await chrome.alarms.create(alarmName, { periodInMinutes: 1 })
    status = 'connecting'
    lastError = undefined
    socketRetryAt = 0
    socketFailures = 0
    failures = 0
    kick()
  } finally {
    pairing = false
  }
}

async function resolve(action: Extract<SyncRequest, { type: 'sync.resolve' }>) {
  await enqueue(async () => {
    const before = await loadLibrary()
    const sync = before.sync
    const conflict = sync?.conflicts[action.id]
    if (!sync || !conflict) throw new Error('冲突已变化，请刷新。')
    const state = copyLibrary(before)
    const { kind, entityId, fields } = conflict.attempt
    const record = sync.shadow[recordKey(kind, entityId)]
    const dismiss: Operation = { id: crypto.randomUUID(), type: 'dismiss', kind, entityId, conflictId: action.id }
    const ops: Operation[] = []
    switch (action.choice) {
      case 'keep':
        ops.push(dismiss)
        break
      case 'apply':
        if (!record || record.deletionId || !fields || conflict.code !== 'CONFLICT') throw new Error('记录已变化，请刷新。')
        if (Object.keys(fields).some((key) => record.revisions[key] !== action.expected?.[key])) {
          throw new Error('云端记录又有更新，请核对后重试。')
        }
        ops.push({ ...patch(sync, kind, entityId, fields), conflictId: action.id })
        break
      case 'copy': {
        if (!record?.deletionId || (kind !== 'group' && kind !== 'tab') || !fields) throw new Error('当前记录无法复制。')
        const id = crypto.randomUUID()
        const detail = { ...record.fields, ...fields }
        if (kind === 'tab' && typeof detail.groupId === 'string'
          && sync.shadow[recordKey('group', detail.groupId)]?.deletionId) detail.groupId = null
        ops.push(patch(sync, kind, id, detail, true))
        if (kind === 'group') {
          for (const tab of Object.values(sync.shadow)) {
            if (tab.kind === 'tab' && tab.deletionId === record.deletionId && tab.fields.groupId === entityId) {
              ops.push(patch(sync, 'tab', crypto.randomUUID(), { ...tab.fields, groupId: id }, true))
            }
          }
        }
        ops.push(dismiss)
        break
      }
    }
    state.sync = { ...sync, outbox: [...sync.outbox, ...ops] }
    await saveLibrary(before, state, false)
  })
  kick()
}

async function nativeAction(action: Extract<SyncRequest, { type: 'sync.navigate' | 'sync.deletedPage' }>) {
  await enqueue(async () => {
    const [before, epoch, live] = await Promise.all([loadLibrary(), browserSessionId, getLiveTabs()])
    const state = copyLibrary(before)
    const tab = state.tabs.get(action.id)
    const link = state.deviceTabs.get(action.id)
    const native = link?.epoch === epoch && link.nativeId !== undefined ? live.tabs.get(link.nativeId) : undefined
    if (!state.sync || !tab || !link || !native || !isWebTab(native)) throw new Error('本机标签已变化，请刷新。')
    if (action.type === 'sync.navigate') {
      if (tab.deletionId) throw new Error('该记录已删除。')
      await chrome.tabs.update(native.id, { url: tab.url })
      return
    }
    if (!tab.deletionId || !state.sync.shadow[recordKey('tab', tab.id)]?.deletionId
      || (link.observed?.url ?? tab.url) !== native.url || native.pendingUrl) {
      throw new Error('本机标签或删除状态已变化，请刷新。')
    }
    if (action.choice === 'close') {
      const [target] = closeTargets(state, [tab], live, epoch)
      if (!target || !sameTarget(target, await chrome.tabs.get(native.id))) throw new Error('本机标签已变化，请刷新。')
      let checkpoint = before
      const failure = await closeWithIntents(state, [target], tab.deletionId, 'EXTENSION_DELETE', async () => {
        await saveLibrary(checkpoint, state, false)
        checkpoint = copyLibrary(state)
      })
      if (failure) throw new Error(failure)
      return
    }
    const id = crypto.randomUUID()
    // Keep the current page and give it an independent shared identity.
    if (native.groupId !== noGroup) await chrome.tabs.ungroup(native.id)
    state.deviceTabs.delete(tab.id)
    state.deviceTabs.set(id, { ...link, id, observed: { url: native.url, groupId: null, title: native.title ?? native.url, index: native.index } })
    state.tabs.set(id, { id, groupId: null, url: native.url, title: native.title || native.url,
      order: Math.max(0, ...[...state.tabs.values()].filter((tab) => tab.groupId === null).map((tab) => tab.order + 1)),
      lastAccessed: native.lastAccessed ?? null })
    await saveLibrary(before, state)
  })
}

async function handle(action: SyncRequest): Promise<SyncResponse> {
  if (action.type === 'sync.pair') await pair(action)
  if (action.type === 'sync.now') {
    if (status === 'revoked') status = 'connecting'
    kick()
  }
  if (action.type === 'sync.resolve') await resolve(action)
  if (action.type === 'sync.navigate' || action.type === 'sync.deletedPage') await nativeAction(action)
  if (action.type === 'sync.disconnect' || action.type === 'sync.autoOpen') {
    await enqueue(async () => {
      const before = await loadLibrary()
      const state = copyLibrary(before)
      if (action.type === 'sync.disconnect') state.sync = undefined
      else if (action.type === 'sync.autoOpen' && state.sync) state.sync = { ...state.sync, autoOpen: action.enabled }
      await saveLibrary(before, state, false)
    })
    if (action.type === 'sync.disconnect') {
      closeSocket()
      await chrome.alarms.clear(alarmName)
      status = 'local'
      lastError = undefined
    }
  }
  const state = await loadLibrary()
  const sync = state.sync
  if (action.type === 'sync.exportRecovery') return { ok: true, recovery: sync?.recoveryOutbox ?? [] }
  if (action.type === 'sync.snapshots' || action.type === 'sync.snapshotCreate'
    || action.type === 'sync.snapshotPreview' || action.type === 'sync.snapshotRestore') {
    if (!sync) throw new Error('请先配对设备。')
    if (action.type === 'sync.snapshotPreview') {
      return { ok: true, snapshot: await authorized<SnapshotPreview>(sync, `/snapshots/${encodeURIComponent(action.id)}`) }
    }
    if (action.type === 'sync.snapshotRestore') {
      await authorized({ ...sync, generation: action.generation }, `/snapshots/${encodeURIComponent(action.id)}/restore`,
        { opId: action.opId, expectedSeq: action.expectedSeq })
      kick()
    } else if (action.type === 'sync.snapshotCreate') {
      await authorized(sync, '/snapshots', { label: action.label })
    }
    const before = action.type === 'sync.snapshots' && action.before ? `?before=${encodeURIComponent(action.before)}` : ''
    return { ok: true, snapshots: await authorized<SnapshotInfo[]>(sync, '/snapshots' + before) }
  }
  if (action.type === 'sync.devices' || action.type === 'sync.code' || action.type === 'sync.revoke') {
    if (!state.sync) throw new Error('请先配对设备。')
    if (action.type === 'sync.code') return { ok: true, ...await authorized<{ code: string }>(state.sync, '/pairing/init', {}) }
    if (action.type === 'sync.revoke') {
      await authorized(state.sync, `/devices/${encodeURIComponent(action.id)}`, undefined, 'DELETE')
      kick()
    }
    if (action.type === 'sync.revoke' && action.id === state.sync.credentials.deviceId) {
      return handle({ type: 'sync.disconnect' })
    }
    return { ok: true, devices: await authorized<SyncDevice[]>(state.sync, '/devices') }
  }
  return { ok: true, view: syncView(state) }
}

const types = new Set([
  'sync.view', 'sync.pair', 'sync.now', 'sync.devices', 'sync.code', 'sync.disconnect',
  'sync.snapshots', 'sync.snapshotCreate', 'sync.snapshotPreview', 'sync.snapshotRestore', 'sync.exportRecovery',
  'sync.revoke', 'sync.autoOpen', 'sync.resolve', 'sync.navigate', 'sync.deletedPage',
])
chrome.runtime.onMessage.addListener((action: SyncRequest, sender, respond: (response: SyncResponse) => void) => {
  if (sender.id !== chrome.runtime.id || !types.has(action?.type)) return
  void handle(action).then((value) => {
    if (action.type !== 'sync.view') notify()
    respond(value)
  }, (error: unknown) => respond({ ok: false, error: error instanceof Error ? error.message : '同步请求失败。' }))
  return true
})

onPendingSync(kick)
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === alarmName) kick()
})
void loadLibrary().then(async ({ sync }) => {
  if (!sync) return
  if (!await chrome.alarms.get(alarmName)) await chrome.alarms.create(alarmName, { periodInMinutes: 1 })
  kick()
})
