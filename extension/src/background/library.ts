import type { LibraryRequest, LibraryResponse, LogicalTab } from '../library-model'
import type { Records } from '../webdav-model'
import { forgetTabActivity, noteTabActivity } from './activity'
import { cleanIdleHistory, recordsForIdleBatch, scanIdleTabs, syncIdleAlarm } from './idle-archive'
import { idleAlarm, saveIdleSettings, setIdleRule, snoozeIdleTab } from './idle-policy'
import { closeTargets, closeWithIntents, observeRemoval, parkTab, sameTarget, settleIntents, settleWindowReviews } from './close-tabs'
import { copyLibrary, loadLibrary, saveLibrary, type CloseTarget, type Library } from './library-db'
import { getLiveTabs, mappedOpenTab, type LiveTabs } from './live-tabs'
import { browserSession, browserSessionId, enqueue } from './queue'
import { associateDavTabs, libraryView, reconcile, resolveCandidate } from './reconcile'
import { restoreTabs } from './restore'
import { expireTrash, makeTombstone, matchingTrashTargets, previewDelete, restoreRecord, selectRecords, selectReviewRecords, settleNativeDeletes, validateSettings } from './trash'

const closing = new Set<number>()
let refreshTimer: ReturnType<typeof setTimeout> | undefined
let closeTimer: ReturnType<typeof setTimeout> | undefined
const housekeepingAlarm = 'tabnest-trash-cleanup'
const emptyLive: LiveTabs = { windowIds: new Set(), focused: undefined, tabs: new Map(), webTabs: [], groups: new Map() }

export function notify() {
  void chrome.runtime.sendMessage({ type: 'library.changed' }).catch(() => {})
}

export async function matchSyncedTabs(state: Library, records: Records) {
  const [epoch, live] = await Promise.all([browserSessionId, getLiveTabs()])
  associateDavTabs(state, records, live, epoch, closing)
}

export async function importInitialTabs(state: Library) {
  if (state.initialized) return
  const [epoch, live] = await Promise.all([browserSessionId, getLiveTabs()])
  state.initialized = true
  await reconcile(state, live, epoch, closing)
}

async function readAndReconcile(cleanTrash = true, importing = false) {
  const [session, previous] = await Promise.all([browserSession, loadLibrary()])
  const epoch = session.id
  const state = copyLibrary(previous)
  if (!previous.initialized && !previous.webdav.connection && !importing) {
    return { session, epoch, previous, live: emptyLive, state, candidates: [] }
  }
  const live = await getLiveTabs()
  const now = Date.now()
  cleanIdleHistory(state, now)
  settleIntents(state, live, epoch, closing, now)
  settleWindowReviews(state, live, epoch, now)
  if (cleanTrash) expireTrash(state, live, epoch, now)
  const candidates = await reconcile(state, live, epoch, closing)
  const deadline = settleNativeDeletes(state, live, epoch, now)
  clearTimeout(closeTimer)
  if (deadline !== undefined) closeTimer = setTimeout(scheduleRefresh, Math.max(0, deadline - Date.now()))
  return { session, epoch, previous, live, state, candidates }
}

// Called inside the same queue as native events before applying a remote version.
export async function captureLibrary() {
  const result = await readAndReconcile()
  await saveLibrary(result.previous, result.state)
  return result
}

function scheduleRefresh() {
  if (refreshTimer !== undefined) return

  refreshTimer = setTimeout(() => {
    refreshTimer = undefined
    void enqueue(async () => {
      const { previous, state } = await readAndReconcile()
      await saveLibrary(previous, state)
      notify()
    })
  }, 120)
}

chrome.tabs.onCreated.addListener(scheduleRefresh)
chrome.tabs.onUpdated.addListener((id, change) => {
  if (change.url !== undefined || change.groupId !== undefined || change.status === 'loading') noteTabActivity(id)
  if (change.url !== undefined || change.title !== undefined || change.groupId !== undefined || change.status === 'complete') {
    scheduleRefresh()
  }
})
chrome.tabs.onMoved.addListener(scheduleRefresh)
chrome.tabs.onAttached.addListener(scheduleRefresh)
chrome.tabs.onDetached.addListener(scheduleRefresh)
chrome.tabs.onActivated.addListener(({ tabId }) => {
  noteTabActivity(tabId)
  scheduleRefresh()
})
chrome.windows.onFocusChanged.addListener((windowId) => {
  if (windowId !== chrome.windows.WINDOW_ID_NONE) {
    const at = Date.now()
    void loadLibrary().then(async ({ initialized }) => {
      if (!initialized) return
      const [tab] = await chrome.tabs.query({ windowId, active: true })
      if (tab?.id !== undefined) noteTabActivity(tab.id, at)
    }).finally(scheduleRefresh).catch(() => {})
  }
})
chrome.windows.onRemoved.addListener(scheduleRefresh)
chrome.tabGroups.onCreated.addListener(scheduleRefresh)
chrome.tabGroups.onUpdated.addListener(scheduleRefresh)
chrome.tabGroups.onMoved.addListener(scheduleRefresh)
chrome.runtime.onStartup.addListener(scheduleRefresh)
chrome.runtime.onInstalled.addListener(scheduleRefresh)
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === housekeepingAlarm) scheduleRefresh()
  if (alarm.name !== idleAlarm) return
  void enqueue(async () => {
    const { session, previous: initial, state, live } = await readAndReconcile(false)
    let previous = initial
    const checkpoint = async () => {
      await saveLibrary(previous, state)
      previous = copyLibrary(state)
    }
    await checkpoint()
    await scanIdleTabs(state, live, session, closing, checkpoint)
    await syncIdleAlarm(state.idleSettings.enabled)
    notify()
  })
})
void enqueue(async () => {
  const state = await loadLibrary()
  if ([...state.deviceTabs.values()].some((link) => link.nativeClose)) scheduleRefresh()
  await syncIdleAlarm(state.idleSettings.enabled)
})
void chrome.alarms.get(housekeepingAlarm).then(async (alarm) => {
  if (!alarm) await chrome.alarms.create(housekeepingAlarm, { periodInMinutes: 60 })
}).catch((error: unknown) => console.error('TabNest could not schedule trash cleanup', error))

chrome.tabs.onRemoved.addListener((nativeId, info) => {
  closing.add(nativeId)
  forgetTabActivity(nativeId)
  void enqueue(async (at) => {
    try {
      const [epoch, previous] = await Promise.all([browserSessionId, loadLibrary()])
      const state = copyLibrary(previous)
      observeRemoval(state, epoch, nativeId, info, at)
      await saveLibrary(previous, state)
    } finally {
      closing.delete(nativeId)
      scheduleRefresh()
    }
  })
})

chrome.tabGroups.onRemoved.addListener((group) => {
  void enqueue(async () => {
    const [epoch, previous] = await Promise.all([browserSessionId, loadLibrary()])
    const mapping = [...previous.deviceGroups.values()].find((link) => link.epoch === epoch && link.nativeId === group.id)
    if (mapping) {
      const state = copyLibrary(previous)
      state.deviceGroups.delete(mapping.id)
      await saveLibrary(previous, state)
    }
    scheduleRefresh()
  })
})

async function archiveGroup(state: Library, initial: LiveTabs, epoch: string, groupId: string, members: LogicalTab[],
  checkpoint: () => Promise<void>) {
  const selected = members.filter((tab) => state.deviceTabs.get(tab.id)?.status === 'OPEN')
  const attempted = new Set<number>()
  const warnings: string[] = []
  const batch = crypto.randomUUID()
  let live = initial
  for (;;) {
    const current = selected.flatMap(({ id }) => {
      const tab = state.tabs.get(id)
      return tab?.groupId === groupId && !tab.deletionId && state.deviceTabs.get(id)?.status === 'OPEN' ? [tab] : []
    })
    for (const tab of current) {
      const link = state.deviceTabs.get(tab.id)
      if (link?.epoch === epoch && link.observed && link.observed.groupId !== groupId) {
        // A duplicate in another group can stand in for this record. Keep the other group's actual tab open.
        parkTab(state, tab.id, epoch, 'EXTENSION_GROUP_ARCHIVE')
      }
    }
    const targets = closeTargets(state, current, live, epoch, groupId)
      .filter((target) => !attempted.has(target.nativeId) && !closing.has(target.nativeId)
        && sameTarget(target, initial.tabs.get(target.nativeId)))
    if (!targets.length) return warnings.length ? warnings.join('；') : undefined

    for (const target of targets) attempted.add(target.nativeId)
    const warning = await closeWithIntents(state, targets, batch, 'EXTENSION_GROUP_ARCHIVE', checkpoint)
    if (warning) warnings.push(warning)

    // A duplicate within this group may take over after its first native tab was closed.
    live = await getLiveTabs()
    await reconcile(state, live, epoch, closing)
  }
}

async function handleRequest(request: LibraryRequest): Promise<LibraryResponse> {
  const { session, epoch, previous: initial, live, state, candidates } = await readAndReconcile(true, request.type === 'library.import')
  if (!state.initialized && request.type !== 'library.view' && request.type !== 'library.import') {
    throw new Error('请先确认导入当前标签。')
  }
  let previous = initial
  let warning: string | undefined
  let undo: { id: string; until: number } | undefined
  const checkpoint = async () => {
    await saveLibrary(previous, state)
    previous = copyLibrary(state)
  }
  const trash = async (records: ReturnType<typeof selectRecords>, targets: CloseTarget[]) => {
    const entry = makeTombstone(state, records, targets)
    if (targets.length) warning = await closeWithIntents(state, targets, entry.id, 'EXTENSION_DELETE', checkpoint)
    undo = { id: entry.id, until: Date.now() + 10_000 }
  }
  await checkpoint()
  if (request.type === 'library.view') {
    return { ok: true, view: libraryView(state, live, epoch, candidates, session.startedAt) }
  }
  if (request.type === 'library.deletePreview') {
    const { preview } = await previewDelete(state, live, epoch, request.target)
    return { ok: true, view: libraryView(state, live, epoch, candidates, session.startedAt), deletion: preview }
  }
  if (request.type === 'library.import') {
    state.initialized = true
    await reconcile(state, live, epoch, closing)
  } else if (request.type === 'library.resolve') {
    const candidate = candidates.find((item) => item.kind === request.kind && item.nativeId === request.nativeId)
    if (!candidate) throw new Error('关联候选已变化，请刷新后重试。')
    resolveCandidate(state, live, epoch, candidate, request.id)
  } else if (request.type === 'library.focus') {
    selectRecords(state, { kind: 'tab', id: request.id })
    const native = mappedOpenTab(state.deviceTabs.get(request.id), live, epoch)
    if (!native) throw new Error('该标签页已关闭。')
    await chrome.tabs.update(native.id, { active: true })
    await chrome.windows.update(native.windowId, { focused: true })
  } else if (request.type === 'library.restore' || request.type === 'library.idleRestore') {
    const selected = request.type === 'library.idleRestore' ? recordsForIdleBatch(state, request.batchId)
      : selectRecords(state, { kind: request.kind, id: request.id }).tabs
    const missing = selected.filter((item) => !mappedOpenTab(state.deviceTabs.get(item.id), live, epoch))
    const ids = new Set(missing.map((item) => item.id))
    const groups = new Map<string | null, LogicalTab[]>()
    for (const item of missing) {
      const members = groups.get(item.groupId) ?? []
      members.push(item)
      groups.set(item.groupId, members)
    }
    if (candidates.some((candidate) => candidate.matches.some((match) =>
      candidate.kind === 'group' ? groups.has(match.id) : ids.has(match.id)))) {
      throw new Error('浏览器中已有可能对应的页面，请先处理待关联项。')
    }
    if (missing.some((item) => !request.approved.includes(item.id))) {
      throw new Error('待恢复页已变化，请刷新并重新确认。')
    }
    const warnings: string[] = []
    for (const tabs of groups.values()) {
      const message = await restoreTabs(state, tabs.sort((a, b) => a.order - b.order), epoch, request.windowId, checkpoint)
      if (message) warnings.push(message)
    }
    warning = warnings.length ? warnings.join('；') : undefined
  } else if (request.type === 'library.archive') {
    const { tabs, group } = selectRecords(state, request.target)
    warning = group ? await archiveGroup(state, live, epoch, group.id, tabs, checkpoint)
      : await closeWithIntents(state, closeTargets(state, tabs, live, epoch), crypto.randomUUID(), 'EXTENSION_ARCHIVE', checkpoint)
  } else if (request.type === 'library.delete') {
    const { preview, records, closing: targets } = await previewDelete(state, live, epoch, request.target)
    if (preview.signature !== request.signature) {
      return { ok: true, view: libraryView(state, live, epoch, candidates, session.startedAt), deletion: preview, warning: '影响范围已变化，请重新确认。' }
    }
    if (preview.requiresBatchConfirmation && !request.batchConfirmed) {
      return { ok: true, view: libraryView(state, live, epoch, candidates, session.startedAt), deletion: preview, warning: '请确认批量删除的影响范围。' }
    }
    await trash(records, targets)
  } else if (request.type === 'library.trashTab') {
    const records = selectRecords(state, { kind: 'tab', id: request.id })
    await trash(records, closeTargets(state, records.tabs, live, epoch))
  } else if (request.type === 'library.trashReviews') {
    const records = selectReviewRecords(state, request.ids)
    if (records) await trash(records, [])
    else warning = '待核对记录已变化，请核对当前列表。'
  } else if (request.type === 'library.keep') {
    selectRecords(state, { kind: 'tab', id: request.id })
    const link = state.deviceTabs.get(request.id)
    if (link) state.deviceTabs.set(link.id, { ...link, reviewAt: undefined, reviewWindowId: undefined })
  } else if (request.type === 'library.trashRestore' || request.type === 'library.trashRetry') {
    const entry = state.trash.get(request.id)
    if (!entry) throw new Error('找不到此回收站记录。')
    if (request.type === 'library.trashRestore') restoreRecord(state, entry, live, epoch)
    else warning = await closeWithIntents(state, matchingTrashTargets(state, entry, live, epoch), entry.id, 'EXTENSION_DELETE', checkpoint)
  } else if (request.type === 'library.deletionSettings') {
    validateSettings(request.settings)
    state.settings = request.settings
  } else if (request.type === 'library.idleSettings') {
    saveIdleSettings(state, request.settings, request.acknowledged, Date.now())
    await checkpoint()
    await syncIdleAlarm(state.idleSettings.enabled)
  } else if (request.type === 'library.idleRule') {
    selectRecords(state, request.target)
    setIdleRule(state, request.target, request.threshold)
  } else if (request.type === 'library.idleSnooze') {
    selectRecords(state, { kind: 'tab', id: request.id })
    snoozeIdleTab(state, request.id, Date.now())
  }
  await checkpoint()
  const latest = await getLiveTabs()
  const remaining = await reconcile(state, latest, epoch, closing)
  await checkpoint()
  notify()
  return { ok: true, view: libraryView(state, latest, epoch, remaining, session.startedAt), warning, undo }
}

const requestTypes = new Set([
  'library.view', 'library.import', 'library.resolve', 'library.focus', 'library.restore', 'library.archive',
  'library.trashTab', 'library.trashReviews',
  'library.deletePreview', 'library.delete', 'library.keep', 'library.trashRestore', 'library.trashRetry', 'library.deletionSettings',
  'library.idleSettings', 'library.idleRule', 'library.idleSnooze', 'library.idleRestore',
])
chrome.runtime.onMessage.addListener((request: LibraryRequest, _sender, respond: (response: LibraryResponse) => void) => {
  if (!requestTypes.has(request?.type)) return
  void enqueue(() => handleRequest(request)).then(respond, (error: unknown) => {
    respond({ ok: false, error: error instanceof Error ? error.message : String(error) })
  })
  return true
})
