import type { Counts, DavConfig, DavConnection, DavFile, DavPreferences, DavRequest, DavResponse, DavView, Records, RemoteFile } from '../webdav-model'
import { davSyncIntervals, defaultDavPreferences, normalizeConfig, validatePassphrase } from '../webdav-model'
import { importInitialTabs, matchSyncedTabs, notify } from './library'
import { copyLibrary, loadLibrary, onWebDavChanges, saveLibrary, type Library } from './library-db'
import { enqueue } from './queue'
import { DavError, readRemote, requirePermission, requireUnusedDirectory, testDirectory, writeRemote } from './webdav-http'
import { materializeDav, projectRecords } from './webdav-library'
import { compactRecords, equalRecords } from './webdav-merge'
import { mergeDavLibrary } from './webdav-association'

const alarm = 'tabnest-webdav'
let timer: ReturnType<typeof setTimeout> | undefined
let retryTimer: ReturnType<typeof setTimeout> | undefined
let running: Promise<void> | undefined
let again = false
let ticket: { id: string; config: DavConfig; destination: DavConfig; remote: RemoteFile | null; expires: number } | undefined

function counts(records: Records): Counts {
  const result = { groups: 0, tabs: 0 }
  for (const record of Object.values(records)) {
    if (!record || record.removed || record.mergedInto) continue
    if (record.kind === 'group') result.groups++
    else result.tabs++
  }
  return result
}

function view(state: Library): DavView {
  const connection = state.webdav.connection
  if (!connection) return { status: 'local', pending: false, conflicts: [] }
  return {
    status: connection.config.passphrase ? connection.status : 'paused',
    needsPassphrase: !connection.config.passphrase, provider: connection.config.provider, url: connection.config.url,
    preferences: connection.preferences ?? defaultDavPreferences,
    pending: !!connection.attempt || !equalRecords(projectRecords(state), connection.base?.file.records ?? {}),
    lastSyncAt: connection.lastSyncAt, error: connection.error,
    conflicts: connection.conflicts.map(conflict => {
      const choice = connection.choices[conflict.key]
      return { ...conflict, selected: choice?.signature === conflict.signature ? choice.use : undefined }
    }),
  }
}

function withConnection(state: Library, connection: DavConnection | undefined) {
  state.webdav = { ...state.webdav, connection }
}

async function update(id: string, change: (next: Library, connection: DavConnection) => void | Promise<void>) {
  return enqueue(async () => {
    const previous = await loadLibrary()
    const connection = previous.webdav.connection
    if (connection?.id !== id) return false
    const next = copyLibrary(previous)
    await change(next, connection)
    await saveLibrary(previous, next, false)
    return true
  })
}

async function prepare(id: string, remote: RemoteFile | null) {
  let outgoing: DavFile | undefined
  await update(id, async (state, connection) => {
    const next = { ...connection, error: undefined, retryAfter: undefined, attempt: undefined }
    if (remote?.file.commit && remote.file.commit === connection.attempt?.commit
      && equalRecords(remote.file.records, connection.attempt.records)) next.base = remote
    if (!remote && (next.base || next.joinedExisting)) {
      throw new DavError('云端资料文件已缺失。请先恢复文件，或断开后重新核对资料。', 422)
    }
    if (remote && remote.file.libraryId !== next.libraryId) {
      if (next.base || next.joinedExisting) throw new DavError('云端资料库已更换。请断开后重新测试并确认合并。', 422)
      next.libraryId = remote.file.libraryId
    }
    const baseline = next.base?.file.records ?? {}
    const cloud = remote?.file.records ?? {}
    if (Object.values(baseline).some((record) => record?.mergedInto && !cloud[record.id]?.mergedInto)) {
      throw new DavError('云端缺少已同步的合并记录。请恢复最新的云端资料文件。', 422)
    }
    await importInitialTabs(state)
    const { records, staged, conflicts } = mergeDavLibrary(baseline, projectRecords(state), cloud, next.choices)
    if (conflicts.length) {
      withConnection(state, { ...next, status: 'conflict', conflicts })
      return
    }
    const now = Date.now()
    const merged = compactRecords(records, now)
    materializeDav(state, compactRecords(staged, now))
    if (remote) await matchSyncedTabs(state, cloud)
    if (remote?.encrypted && equalRecords(remote.file.records, merged)) {
      withConnection(state, { ...next, base: remote, status: 'ready', conflicts: [], choices: {}, lastSyncAt: Date.now() })
      return
    }
    const version = Object.values(merged).some((record) => record?.mergedInto) ? 2 : 1
    outgoing = { version, libraryId: next.libraryId, commit: crypto.randomUUID(), records: merged }
    // Apply the merge and persist the pending write together. Native edits made
    // during the network request then stay in the logical library for the next round.
    withConnection(state, { ...next, base: remote ?? undefined, joinedExisting: !!remote || next.joinedExisting,
      attempt: outgoing, status: 'ready', conflicts: [], choices: {} })
  })
  return outgoing
}

async function exchange(manual: boolean) {
  const connection = (await loadLibrary()).webdav.connection
  if (!connection?.config.passphrase || (!manual && (connection.preferences?.automatic === false
    || (connection.retryAfter ?? 0) > Date.now()))) return
  const { id, config } = connection
  try {
    await requirePermission(config)
    for (let round = 0; round < 3; round++) {
      const current = (await loadLibrary()).webdav.connection
      if (current?.id !== id || (!manual && current.preferences?.automatic === false)) return
      const remote = await readRemote(config, current.attempt ? undefined : current.base)
      if (remote && !remote.encrypted && current.base?.encrypted) {
        throw new DavError('云端资料已变回未加密版本。请恢复最新的加密文件，再继续同步。', 422)
      }
      const outgoing = await prepare(id, remote)
      if (!outgoing) return
      if (!await writeRemote(config, outgoing, remote)) continue
      const stored = await readRemote(config)
      if (!stored?.encrypted || stored.file.commit !== outgoing.commit || !equalRecords(stored.file.records, outgoing.records)) continue
      if (remote && ((stored.etag ?? stored.contentHash) === (remote.etag ?? remote.contentHash)
        || (remote.modifiedAt !== undefined && (stored.modifiedAt ?? 0) <= remote.modifiedAt))) {
        throw new DavError('服务未能更新并发保护标识，同步已暂停。', 422)
      }
      let adoptAliases = false
      await update(id, (state, connected) => {
        adoptAliases = Object.values(stored.file.records).some((record) => record?.mergedInto
          && state.webdav.aliases?.[record.id]?.mergedInto !== record.mergedInto)
        if (adoptAliases) return
        withConnection(state, { ...connected, base: stored, joinedExisting: true, attempt: undefined,
          status: 'ready', lastSyncAt: Date.now() })
        if (!equalRecords(projectRecords(state), stored.file.records)) again = true
      })
      if (adoptAliases) continue
      return
    }
    throw new DavError('云端资料连续变化。本机修改已保留，将在下次同步时重试。')
  } catch (failure) {
    const error = failure instanceof DavError ? failure : new DavError('同步暂时失败。本机资料已保留。')
    const status = !error.status || error.status >= 500 || [423, 429].includes(error.status) ? 'offline' : 'paused'
    let automatic = false
    await update(id, (state, connected) => {
      automatic = connected.preferences?.automatic !== false
      withConnection(state, { ...connected, status, error: error.message, retryAfter: error.retryAfter })
    })
    if (automatic && error.status === 423) {
      clearTimeout(retryTimer)
      retryTimer = setTimeout(() => {
        retryTimer = undefined
        void syncNow().catch(() => {})
      }, Math.max(0, (error.retryAfter ?? Date.now()) - Date.now()) + Math.random() * 1000)
    }
  } finally {
    notify()
  }
}

function syncNow(manual = false): Promise<void> {
  if (running) {
    if (manual) return running.then(() => syncNow(true))
    again = true
    return running
  }
  running = exchange(manual).finally(() => {
    running = undefined
    if (again) {
      again = false
      schedule()
    }
  })
  return running
}

function schedule() {
  if (timer !== undefined) clearTimeout(timer)
  timer = setTimeout(() => {
    timer = undefined
    void syncNow().catch(() => {})
  }, 2500)
}

async function refreshSchedule(connection: DavConnection | undefined) {
  if (!connection?.config.passphrase || connection.preferences?.automatic === false) {
    clearTimeout(timer)
    clearTimeout(retryTimer)
    timer = retryTimer = undefined
    again = false
    await chrome.alarms.clear(alarm)
    return
  }
  const periodInMinutes = (connection.preferences ?? defaultDavPreferences).intervalMinutes
  if ((await chrome.alarms.get(alarm))?.periodInMinutes !== periodInMinutes) {
    await chrome.alarms.create(alarm, { periodInMinutes })
  }
}

async function setPreferences(patch: Partial<DavPreferences>) {
  const { automatic, intervalMinutes } = patch ?? {}
  if ((automatic !== undefined && typeof automatic !== 'boolean')
    || (intervalMinutes !== undefined && !davSyncIntervals.includes(intervalMinutes))) {
    throw new Error('请选择有效的自动同步设置。')
  }
  await enqueue(async () => {
    const previous = await loadLibrary()
    const connection = previous.webdav.connection
    if (!connection) throw new Error('请先启用同步。')
    const current = connection.preferences ?? defaultDavPreferences
    const preferences = {
      automatic: automatic ?? current.automatic,
      intervalMinutes: intervalMinutes ?? current.intervalMinutes,
    }
    const next = copyLibrary(previous)
    const updated = { ...connection, preferences }
    withConnection(next, updated)
    await saveLibrary(previous, next, false)
    await refreshSchedule(updated)
    if (!current.automatic && preferences.automatic) schedule()
  })
  // Finish any in-progress exchange before reporting that automatic sync is off.
  if (automatic === false && running) await running
  notify()
}

async function enable(config: DavConfig, id: string) {
  const tested = ticket
  ticket = undefined
  if (!tested || tested.id !== id || tested.expires <= Date.now()
    || JSON.stringify(tested.config) !== JSON.stringify(config)) throw new Error('配置已改变或测试已过期，请重新测试连接。')
  await requirePermission(config)
  const destination = tested.destination
  if (destination.url !== config.url) await requireUnusedDirectory(config)
  const remote = await readRemote(destination)
  if (remote?.etag !== tested.remote?.etag || remote?.contentHash !== tested.remote?.contentHash
    || remote?.file.libraryId !== tested.remote?.file.libraryId
    || remote?.file.commit !== tested.remote?.file.commit) throw new Error('云端资料在确认前已变化，请重新测试并核对。')
  await enqueue(async () => {
    const previous = await loadLibrary()
    if (previous.webdav.connection) throw new Error('请先断开现有同步。')
    const state = copyLibrary(previous)
    await importInitialTabs(state)
    withConnection(state, {
      id: crypto.randomUUID(), config: destination, status: 'ready', libraryId: remote?.file.libraryId ?? crypto.randomUUID(),
      joinedExisting: !!remote, choices: {}, conflicts: [],
    })
    await saveLibrary(previous, state, false)
    await refreshSchedule(state.webdav.connection)
  })
  await syncNow()
}

async function protectExisting(passphrase: string) {
  const connection = (await loadLibrary()).webdav.connection
  if (!connection || connection.config.passphrase) throw new Error('当前连接无需设置同步口令。')
  const config = { ...connection.config, passphrase: validatePassphrase(passphrase, connection.config.password) }
  await requirePermission(config)
  const remote = await readRemote(config)
  if (!remote && (connection.base || connection.joinedExisting)) throw new Error('云端资料文件已缺失，请先恢复文件。')
  if (remote && remote.file.libraryId !== connection.libraryId) throw new Error('云端资料库已更换，请断开后重新连接。')
  const saved = await update(connection.id, (state, current) => {
    if (current.config.passphrase) throw new Error('当前连接已设置同步口令。')
    const protectedConnection = { ...current, config, error: undefined }
    withConnection(state, protectedConnection)
  })
  if (!saved) throw new Error('同步连接已变化，请重新检查。')
  await refreshSchedule((await loadLibrary()).webdav.connection)
  await syncNow(true)
}

async function handle(request: DavRequest): Promise<DavResponse> {
  if (request.type === 'dav.test') {
    ticket = undefined
    const state = await loadLibrary()
    if (!state.initialized) throw new Error('请先在侧边栏确认本机导入。')
    const config = normalizeConfig(request.config)
    await requirePermission(config)
    const destination = await testDirectory(config)
    const remote = await readRemote(destination)
    const local = counts(projectRecords(await loadLibrary()))
    ticket = { id: crypto.randomUUID(), config, destination, remote, expires: Date.now() + 600_000 }
    return { ok: true, preview: { ticket: ticket.id, url: destination.url, local,
      cloud: remote ? counts(remote.file.records) : null, legacy: !!remote && !remote.encrypted } }
  }
  if (request.type === 'dav.enable') await enable(normalizeConfig(request.config), request.ticket)
  if (request.type === 'dav.protect') await protectExisting(request.passphrase)
  if (request.type === 'dav.now') await syncNow(true)
  if (request.type === 'dav.preferences') await setPreferences(request.preferences)
  if (request.type === 'dav.choose') {
    const current = (await loadLibrary()).webdav.connection
    if (!current) throw new Error('请先启用同步。')
    await update(current.id, (state, connection) => {
      if (!connection.conflicts.some(c => c.key === request.key && c.signature === request.choice.signature)) {
        throw new Error('冲突版本已变化，请重新核对。')
      }
      withConnection(state, { ...connection, choices: { ...connection.choices, [request.key]: request.choice } })
    })
    if (current.preferences?.automatic !== false) await syncNow()
  }
  if (request.type === 'dav.disconnect') {
    if (running) await running
    await enqueue(async () => {
      const previous = await loadLibrary()
      const state = copyLibrary(previous)
      withConnection(state, undefined)
      await saveLibrary(previous, state, false)
      await refreshSchedule(undefined)
    })
    notify()
  }
  return { ok: true, view: view(await loadLibrary()) }
}

const types = new Set(['dav.view', 'dav.test', 'dav.enable', 'dav.protect', 'dav.now', 'dav.preferences', 'dav.choose', 'dav.disconnect'])
chrome.runtime.onMessage.addListener((request: DavRequest, sender, respond: (response: DavResponse) => void) => {
  if (sender.id !== chrome.runtime.id || !types.has(request?.type)) return
  void handle(request).then(respond, (error: unknown) => {
    respond({ ok: false, error: error instanceof Error ? error.message : '同步请求失败。' })
  })
  return true
})

onWebDavChanges(schedule)
chrome.alarms.onAlarm.addListener(event => {
  if (event.name === alarm) void syncNow().catch(() => {})
})
chrome.runtime.onStartup.addListener(() => { void syncNow().catch(() => {}) })
void enqueue(async () => {
  const { webdav } = await loadLibrary()
  await refreshSchedule(webdav.connection)
}).catch(() => {})
