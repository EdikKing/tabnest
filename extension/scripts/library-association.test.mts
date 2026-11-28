import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'
import type { Library } from '../src/background/library-db.ts'
import type { LiveTabs, NativeTab } from '../src/background/live-tabs.ts'
import type { Records } from '../src/webdav-model.ts'

Object.defineProperty(globalThis, 'chrome', { value: {
  runtime: { getURL: (path: string) => `chrome-extension://test/${path}` },
  tabGroups: { TAB_GROUP_ID_NONE: -1 },
} })
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('.') && !/\.[a-z]+$/i.test(specifier)) return next(specifier + '.ts', context)
    return next(specifier, context)
  },
})
const { closeTargets, nativeCloseGrace, observeRemoval, parkTab } = await import('../src/background/close-tabs.ts')
const { associateDavTabs, libraryView, reconcile } = await import('../src/background/reconcile.ts')
const { makeTombstone, restoreRecord, selectReviewRecords, settleNativeDeletes } = await import('../src/background/trash.ts')
const { projectRecords, captureTombstones, materializeDav } = await import('../src/background/webdav-library.ts')
hooks.deregister()

const epoch = 'session'
const title = '项目'
const closeAt = Date.now()
const address = (path: string) => `https://example.test/${path}`
const group = (id: number, name = title, windowId = 1) => ({
  id, title: name, color: 'blue' as const, collapsed: false, windowId,
})
function native(id: number, path: string, groupId = -1, windowId = 1): NativeTab & { url: string } {
  return { id, index: id, title: path, url: address(path), groupId, windowId, pinned: false,
    highlighted: false, active: false, incognito: false, selected: false, status: 'complete' }
}
function snapshot(tabs: ReturnType<typeof native>[], groups: ReturnType<typeof group>[] = [], windows = [1]): LiveTabs {
  return { tabs: new Map(tabs.map((tab) => [tab.id, tab])), webTabs: tabs,
    groups: new Map(groups.map((item) => [item.id, item])), windowIds: new Set(windows), focused: windows[0] }
}
function library(): Library {
  return { initialized: true, groups: new Map(), tabs: new Map(), deviceGroups: new Map(), deviceTabs: new Map(),
    idleRules: new Map(), idleHistory: new Map(), trash: new Map(), closeIntents: new Map(),
    sync: undefined, webdav: { tombstones: {} }, settings: { retentionDays: 30, batchCount: 10, batchPercent: 30 },
    idleSettings: { enabled: false, thresholdMinutes: 30, graceMinutes: 1, maxPerBatch: 5, includeUngrouped: true, excludedDomains: [] } }
}
const visit = (state: Library, live: LiveTabs) => reconcile(state, live, epoch, new Set())
const savedPage = (state: Library, path: string) => [...state.tabs.values()].find((tab) => tab.url === address(path))!

test('shows previous-session records as open or parked according to current Chrome tabs', async () => {
  const state = library()
  const previousEpoch = 'previous-session'
  const previous = snapshot([native(1, 'group-open', 10), native(2, 'group-closed', 10),
    native(3, 'ungrouped-open'), native(4, 'unfinished-restore'), native(5, 'completed-restore')], [group(10)])
  await reconcile(state, previous, previousEpoch, new Set())
  const groupOpen = savedPage(state, 'group-open')
  const groupClosed = savedPage(state, 'group-closed')
  const ungroupedOpen = savedPage(state, 'ungrouped-open')
  const unfinished = savedPage(state, 'unfinished-restore')
  const completed = savedPage(state, 'completed-restore')
  state.deviceTabs.set(unfinished.id, { id: unfinished.id, epoch: previousEpoch, status: 'PENDING_RESTORE', token: 'resume' })
  state.deviceTabs.set(completed.id, { id: completed.id, epoch: previousEpoch, status: 'PENDING_RESTORE', token: 'complete' })

  const live = snapshot([native(11, 'group-open', 20), native(12, 'ungrouped-open'), native(13, 'completed-restore')], [group(20)])
  const candidates = await visit(state, live)
  const view = libraryView(state, live, epoch, candidates, closeAt)
  assert.deepEqual(candidates, [])
  const grouped = view.groups.find((item) => item.id === groupOpen.groupId)!
  const byPage = new Map([...grouped.tabs, ...view.ungrouped].map((tab) => [tab.url, [tab.id, tab.status, tab.nativeId]]))
  assert.deepEqual(byPage.get(groupOpen.url), [groupOpen.id, 'OPEN', 11])
  assert.deepEqual(byPage.get(groupClosed.url), [groupClosed.id, 'PARKED', undefined])
  assert.deepEqual(byPage.get(ungroupedOpen.url), [ungroupedOpen.id, 'OPEN', 12])
  assert.deepEqual(byPage.get(address('unfinished-restore')), [unfinished.id, 'PARKED', undefined])
  assert.deepEqual(byPage.get(completed.url), [completed.id, 'OPEN', 13])
  assert.equal(state.deviceTabs.get(unfinished.id)?.token, 'resume')
  assert.equal(state.trash.size, 0)
})

test('matches received WebDAV tabs by exact URL and parks absent tabs using the original saved IDs', async () => {
  const state = library()
  const records: Records = {
    saved: { id: 'saved', kind: 'group', fields: { title, color: 'blue', order: 0 } },
    same: { id: 'same', kind: 'tab', fields: { title: '保存标题', url: address('same'), groupId: 'saved', order: 0 } },
    other: { id: 'other', kind: 'tab', fields: { title: '另一分组', url: address('other'), groupId: 'saved', order: 1 } },
    loose: { id: 'loose', kind: 'tab', fields: { title: '未分组', url: address('loose'), groupId: null, order: 0 } },
    missing: { id: 'missing', kind: 'tab', fields: { title: '未打开', url: address('missing'), groupId: 'saved', order: 2 } },
  }
  const live = snapshot([native(1, 'same'), native(2, 'same', 10), native(3, 'other', 20), native(4, 'loose'),
    native(5, 'missing?changed=1')], [group(10), group(20, '本机组')])
  materializeDav(state, records)
  associateDavTabs(state, records, live, epoch, new Set())

  assert.deepEqual(projectRecords(state), records)
  assert.equal(state.deviceTabs.get('same')?.nativeId, 2)
  assert.equal(state.deviceTabs.get('other')?.nativeId, 3)
  assert.equal(state.deviceTabs.get('loose')?.nativeId, 4)
  assert.deepEqual(state.deviceTabs.get('missing'), { id: 'missing', epoch, status: 'PARKED', nativeId: undefined, windowId: undefined })
  const candidates = await visit(state, live)
  assert.deepEqual(candidates, [])
  const view = libraryView(state, live, epoch, candidates, Date.now())
  const saved = view.groups.find((item) => item.id === 'saved')!
  assert.deepEqual(saved.tabs.map((tab) => [tab.id, tab.status, tab.nativeId]), [
    ['same', 'OPEN', 2], ['other', 'OPEN', 3], ['missing', 'PARKED', undefined],
  ])
  assert.equal(saved.title, title)
  assert.equal(saved.tabs[0].title, '保存标题')
  assert.equal(state.trash.size, 0)
})

test('an existing WebDAV connection imports open tabs on a device that never ran the initial import', async () => {
  const state = library()
  state.initialized = false
  const live = snapshot([native(1, 'local-only'), native(2, 'cloud-page'), native(3, 'local-only')])
  await visit(state, live)
  assert.equal(state.tabs.size, 0)

  const records: Records = {
    cloud: { id: 'cloud', kind: 'tab', fields: { title: '云端页面', url: address('cloud-page'), groupId: null, order: 0 } },
  }
  materializeDav(state, records)
  state.webdav.connection = {
    id: 'connection', config: { provider: 'custom', url: 'https://example.test/dav/', username: 'fixture', password: 'fixture' },
    libraryId: 'library', joinedExisting: true, status: 'ready', choices: {}, conflicts: [],
    base: { file: { version: 1, libraryId: 'library', commit: 'commit', records } },
  }

  await visit(state, live)
  const local = savedPage(state, 'local-only')
  assert.equal(state.initialized, true)
  assert.equal(state.tabs.size, 2)
  assert.equal(local.groupId, null)
  assert.equal(state.deviceTabs.get(local.id)?.nativeId, 1)
  assert.equal(state.deviceTabs.get('cloud')?.nativeId, 2)
  assert.equal(projectRecords(state)[local.id]?.fields?.title, 'local-only')
})

test('passive WebDAV matching preserves close attribution, explicit group sleep and existing native owners', async () => {
  const state = library()
  const live = snapshot([native(1, 'sleep-copy', 10), native(2, 'sleep-copy'), native(3, 'owned')], [group(10)])
  await visit(state, live)
  const sleeping = savedPage(state, 'sleep-copy')
  const existing = savedPage(state, 'owned')
  const remote: Records = { ...projectRecords(state),
    duplicate: { id: 'duplicate', kind: 'tab', fields: { title: '云端副本', url: existing.url, groupId: null, order: 1 } },
  }
  parkTab(state, sleeping.id, epoch, 'EXTENSION_GROUP_ARCHIVE')
  const open = snapshot([native(2, 'sleep-copy'), native(3, 'owned')])
  materializeDav(state, remote)
  associateDavTabs(state, remote, open, epoch, new Set())
  assert.equal(state.deviceTabs.get(sleeping.id)?.status, 'PARKED')
  assert.equal(state.deviceTabs.get(existing.id)?.nativeId, 3)
  assert.equal(state.deviceTabs.get('duplicate')?.status, 'PARKED')

  associateDavTabs(state, remote, snapshot([]), epoch, new Set([3]))
  assert.equal(state.deviceTabs.get(existing.id)?.nativeId, 3)
  observeRemoval(state, epoch, 3, { windowId: 1, isWindowClosing: false }, closeAt)
  settleNativeDeletes(state, snapshot([]), epoch, closeAt + nativeCloseGrace)
  assert.equal(state.trash.size, 1)
})

test('merges same-name native groups, deduplicates incoming URLs and preserves the saved IDs', async () => {
  const state = library()
  state.groups.set('saved-group', { ...group(0), id: 'saved-group', order: 0 })
  state.tabs.set('saved-page', { id: 'saved-page', groupId: 'saved-group', title: '保存标题',
    url: address('same'), order: 0, lastAccessed: null })
  const live = snapshot([native(1, 'same', 10), native(2, 'same', 20, 2), native(3, 'unique', 20, 2),
    native(4, 'loose'), native(5, 'loose'), native(6, 'loose?mode=2')], [group(10), group(20, title, 2)], [1, 2])
  assert.deepEqual(await visit(state, live), [])
  assert.deepEqual([...state.groups.keys()], ['saved-group'])
  assert.equal(state.tabs.size, 4)
  assert.equal(savedPage(state, 'same').id, 'saved-page')
  assert.equal(savedPage(state, 'same').title, '保存标题')
  assert.equal(savedPage(state, 'unique').groupId, 'saved-group')
  assert.equal(savedPage(state, 'loose').groupId, null)
  assert.equal(savedPage(state, 'loose?mode=2').groupId, null)
  assert.deepEqual(closeTargets(state, [savedPage(state, 'unique')], live, epoch, 'saved-group').map((target) => target.nativeId), [3])
  assert.equal(state.deviceTabs.get('saved-page')?.nativeId, 1)
  assert.deepEqual(await visit(state, live), [])
  assert.equal(state.tabs.size, 4)

  observeRemoval(state, epoch, 1, { windowId: 1, isWindowClosing: false }, closeAt)
  const remaining = snapshot(live.webTabs.filter((tab) => tab.id !== 1), [group(20, title, 2)], [1, 2])
  await visit(state, remaining)
  settleNativeDeletes(state, remaining, epoch, closeAt + nativeCloseGrace)
  assert.equal(state.deviceTabs.get('saved-page')?.nativeId, 2)
  assert.equal(state.trash.size, 0)
})

test('only differently named groups with a possible saved match still ask for confirmation', async () => {
  const state = library()
  await visit(state, snapshot([native(1, 'parked', 10)], [group(10)]))
  observeRemoval(state, epoch, 1, { windowId: 1, isWindowClosing: true }, closeAt)
  settleNativeDeletes(state, snapshot([], [], []), epoch, closeAt + nativeCloseGrace)
  const next = await visit(state, snapshot([native(2, 'parked', 20)], [group(20, '改过的名称')]))
  assert.equal(next.length, 1)
  assert.equal(next[0].kind, 'group')
})

test('deduplicates one URL across named groups and ungrouped tabs, preferring the grouped Chrome association', async () => {
  const state = library()
  const live = snapshot([native(1, 'shared'), native(2, 'shared', 10), native(3, 'shared', 20), native(4, 'unique', 20),
    native(5, 'shared?variant=2'), native(6, 'shared#section')], [group(10, '甲'), group(20, '乙')])
  assert.deepEqual(await visit(state, live), [])
  assert.equal(state.groups.size, 2)
  assert.equal(state.tabs.size, 4)
  const chosen = savedPage(state, 'shared')
  assert.equal(state.groups.get(chosen.groupId!)?.title, '甲')
  assert.equal(state.deviceTabs.get(chosen.id)?.nativeId, 2)
  assert.equal(savedPage(state, 'unique').groupId === chosen.groupId, false)
  assert.equal(state.trash.size, 0)

  observeRemoval(state, epoch, 2, { windowId: 1, isWindowClosing: false }, closeAt)
  const remaining = snapshot(live.webTabs.filter((tab) => tab.id !== 2), [group(20, '乙')])
  await visit(state, remaining)
  settleNativeDeletes(state, remaining, epoch, closeAt + nativeCloseGrace)
  assert.equal(state.deviceTabs.get(chosen.id)?.nativeId, 3)
  assert.equal(savedPage(state, 'shared').groupId, chosen.groupId)
  assert.equal(state.trash.size, 0)

  const navigated = snapshot(remaining.webTabs.map((tab) => tab.id === 3 ? native(3, 'next-page', 20) : tab), [group(20, '乙')])
  await visit(state, navigated)
  assert.equal(savedPage(state, 'shared').id, chosen.id)
  assert.equal(state.deviceTabs.get(chosen.id)?.nativeId, 1)
  assert.equal(state.groups.get(savedPage(state, 'next-page').groupId!)?.title, '乙')
})

test('promotes an existing ungrouped record when a grouped copy opens', async () => {
  const state = library()
  await visit(state, snapshot([native(1, 'prior')]))
  const previouslySaved = savedPage(state, 'prior').id
  const both = snapshot([native(1, 'prior'), native(2, 'prior', 10)], [group(10, '已分组')])
  await visit(state, both)
  await visit(state, both)
  assert.equal(state.tabs.size, 1)
  assert.equal(savedPage(state, 'prior').id, previouslySaved)
  assert.equal(state.deviceTabs.get(previouslySaved)?.nativeId, 2)
  assert.equal(state.groups.get(savedPage(state, 'prior').groupId!)?.title, '已分组')
})

test('a group-slept record stays parked when only a copy outside its group is open', async () => {
  const state = library()
  const otherTab = native(2, 'group-copy', 20)
  const ungroupedCopy = native(3, 'group-copy')
  const groups = [group(10, '甲'), group(20, '乙')]
  await visit(state, snapshot([native(1, 'group-copy', 10), otherTab, ungroupedCopy], groups))
  const saved = savedPage(state, 'group-copy')
  parkTab(state, saved.id, epoch, 'EXTENSION_GROUP_ARCHIVE')

  const outside = snapshot([otherTab, ungroupedCopy], groups.slice(1))
  await visit(state, outside)
  assert.equal(state.deviceTabs.get(saved.id)?.status, 'PARKED')
  assert.equal(state.tabs.size, 1)
  assert.deepEqual(closeTargets(state, [saved], outside, epoch, saved.groupId!), [])

  const ownCopy = native(4, 'group-copy', 30)
  await visit(state, snapshot([ownCopy, otherTab, ungroupedCopy], [group(30, '甲'), groups[1]]))
  assert.equal(state.deviceTabs.get(saved.id)?.nativeId, ownCopy.id)
  assert.equal(savedPage(state, 'group-copy').groupId, saved.groupId)
})

test('consolidates existing local records even with all actual tabs closed', async () => {
  const state = library()
  state.groups.set('group-a', { ...group(10, '甲'), id: 'group-a', order: 0 })
  state.groups.set('group-b', { ...group(20, '乙'), id: 'group-b', order: 1 })
  const old = { url: address('saved'), title: '保存页', order: 0, lastAccessed: null }
  state.tabs.set('loose', { ...old, id: 'loose', groupId: null })
  state.tabs.set('in-a', { ...old, id: 'in-a', groupId: 'group-a' })
  state.tabs.set('in-b', { ...old, id: 'in-b', groupId: 'group-b', order: 1 })
  state.idleRules.set('tab:in-b', { id: 'tab:in-b', threshold: 'never' })
  await visit(state, snapshot([]))
  assert.deepEqual([...state.tabs.keys()], ['in-a'])
  assert.equal(state.idleRules.get('tab:in-a')?.threshold, 'never')
  assert.equal(state.groups.size, 2)
  assert.equal(state.trash.size, 0)
})

test('moves a single grouped or ungrouped close to the trash and projects a shared deletion', async () => {
  for (const groupId of [-1, 10]) {
    const state = library()
    const companion = native(2, 'keep', groupId)
    const groups = groupId === -1 ? [] : [group(10)]
    await visit(state, snapshot([native(1, 'close', groupId), companion], groups))
    const previous = { ...state, trash: new Map(state.trash) }
    const id = savedPage(state, 'close').id
    observeRemoval(state, epoch, 1, { windowId: 1, isWindowClosing: false }, closeAt)
    const live = snapshot([companion], groups)
    assert.equal(settleNativeDeletes(state, live, epoch, closeAt), closeAt + nativeCloseGrace)
    settleNativeDeletes(state, live, epoch, closeAt + nativeCloseGrace)
    const [entry] = state.trash.values()
    assert.equal(entry.tabs[0].id, id)
    assert.equal(savedPage(state, 'close').deletionId, entry.id)
    assert.equal(savedPage(state, 'keep').deletionId, undefined)
    captureTombstones(previous, state)
    assert.equal(projectRecords(state)[id]?.removed?.id, entry.id)
    restoreRecord(state, entry, live, epoch)
    assert.equal(savedPage(state, 'close').deletionId, undefined)
    assert.equal(state.deviceTabs.get(id)?.status, 'PARKED')
  }
})

test('trashes a closed group member while preserving the group, a closed window and intended archives', async () => {
  const state = library()
  await visit(state, snapshot([native(1, 'window'), native(2, 'group', 10, 2), native(3, 'archive', -1, 2), native(4, 'idle', -1, 2)],
    [group(10, title, 2)], [1, 2]))
  const archiveId = savedPage(state, 'archive').id
  const idleId = savedPage(state, 'idle').id
  const grouped = savedPage(state, 'group')
  state.closeIntents.set(epoch + ':3', { id: epoch + ':3', tabId: archiveId, epoch, nativeId: 3,
    url: address('archive'), opId: 'archive', nativeGroupId: -1, windowId: 2, expiresAt: closeAt + 30_000, reason: 'EXTENSION_ARCHIVE' })
  state.closeIntents.set(epoch + ':4', { id: epoch + ':4', tabId: idleId, epoch, nativeId: 4,
    url: address('idle'), opId: 'idle', nativeGroupId: -1, windowId: 2, expiresAt: closeAt + 30_000, reason: 'AUTO_IDLE' })
  observeRemoval(state, epoch, 1, { windowId: 1, isWindowClosing: true }, closeAt)
  observeRemoval(state, epoch, 2, { windowId: 2, isWindowClosing: false }, closeAt)
  observeRemoval(state, epoch, 3, { windowId: 2, isWindowClosing: false }, closeAt)
  observeRemoval(state, epoch, 4, { windowId: 2, isWindowClosing: false }, closeAt)
  settleNativeDeletes(state, snapshot([], [], [2]), epoch, closeAt + nativeCloseGrace)
  assert.deepEqual([...state.trash.values()].flatMap((entry) => entry.tabs.map((tab) => tab.id)), [grouped.id])
  assert.equal(state.groups.get(grouped.groupId!)?.deletionId, undefined)
  assert.equal(state.deviceTabs.get(savedPage(state, 'window').id)?.closeReason, 'WINDOW_CLOSE')
  assert.equal(state.deviceTabs.get(archiveId)?.closeReason, 'EXTENSION_ARCHIVE')
  assert.equal(state.deviceTabs.get(idleId)?.closeReason, 'AUTO_IDLE')
  assert.equal(state.idleHistory.size, 1)
})

test('moves every tab in a rapid batch to the trash without creating review labels', async () => {
  const state = library()
  await visit(state, snapshot([native(1, 'one'), native(2, 'two'), native(3, 'keep')]))
  observeRemoval(state, epoch, 1, { windowId: 1, isWindowClosing: false }, closeAt)
  observeRemoval(state, epoch, 2, { windowId: 1, isWindowClosing: false }, closeAt + 50)
  const live = snapshot([native(3, 'keep')])
  settleNativeDeletes(state, live, epoch, closeAt + nativeCloseGrace)
  settleNativeDeletes(state, live, epoch, closeAt + nativeCloseGrace + 50)
  assert.deepEqual([...state.trash.values()].flatMap((entry) => entry.tabs.map((tab) => tab.url)), [address('one'), address('two')])
  assert.equal([...state.deviceTabs.values()].filter((link) => link.reviewAt !== undefined).length, 0)
  assert.equal(savedPage(state, 'keep').deletionId, undefined)
})

test('retains prior review records and a window that disappears during the close grace period', async () => {
  const state = library()
  await visit(state, snapshot([native(1, 'closing-window'), native(2, 'keep')]))
  const historical = savedPage(state, 'keep').id
  state.deviceTabs.set(historical, { id: historical, epoch, status: 'PARKED', reviewAt: closeAt - 10_000 })
  observeRemoval(state, epoch, 1, { windowId: 1, isWindowClosing: false }, closeAt)
  settleNativeDeletes(state, snapshot([], [], []), epoch, closeAt + nativeCloseGrace)
  assert.equal(state.trash.size, 0)
  assert.equal(state.deviceTabs.get(historical)?.reviewAt, closeAt - 10_000)
  assert.equal(state.deviceTabs.get(savedPage(state, 'closing-window').id)?.closeReason, 'WINDOW_CLOSE')
})

test('only the exact current set of closed review records can be trashed and restored as one batch', async () => {
  const state = library()
  const live = snapshot([native(1, 'open'), native(2, 'first'), native(3, 'second', 10), native(4, 'parked')], [group(10)])
  await visit(state, live)
  const open = savedPage(state, 'open')
  const first = savedPage(state, 'first')
  const second = savedPage(state, 'second')
  const parked = savedPage(state, 'parked')
  state.deviceTabs.set(open.id, { ...state.deviceTabs.get(open.id)!, reviewAt: closeAt })
  for (const tab of [first, second]) state.deviceTabs.set(tab.id, { id: tab.id, epoch, status: 'PARKED', reviewAt: closeAt })
  state.deviceTabs.set(parked.id, { id: parked.id, epoch, status: 'PARKED' })
  assert.equal(selectReviewRecords(state, []), undefined)
  assert.equal(selectReviewRecords(state, [first.id, first.id]), undefined)
  assert.equal(selectReviewRecords(state, [first.id, open.id]), undefined)
  const chosen = selectReviewRecords(state, [first.id, second.id])
  assert.ok(chosen)
  const previous = { ...state, trash: new Map(state.trash) }
  const entry = makeTombstone(state, chosen, [])
  assert.equal(selectReviewRecords(state, [first.id, second.id]), undefined)
  assert.equal(state.tabs.get(open.id)?.deletionId, undefined)
  assert.equal(state.tabs.get(parked.id)?.deletionId, undefined)
  assert.deepEqual(entry.targets, [])
  captureTombstones(previous, state)
  const other = library()
  materializeDav(other, projectRecords(state))
  const syncedEntry = other.trash.get(entry.id)
  assert.ok(syncedEntry)
  assert.deepEqual(new Set(syncedEntry.tabs.map((tab) => tab.id)), new Set([first.id, second.id]))
  restoreRecord(other, syncedEntry, snapshot([]), epoch)
  assert.equal(other.trash.size, 0)
  assert.equal(other.tabs.get(first.id)?.deletionId, undefined)
  assert.equal(other.tabs.get(second.id)?.groupId, second.groupId)
})

test('closing a browser-only tab cannot delete a previously observed web page', async () => {
  const state = library()
  const initial = native(1, 'previous-page')
  const companion = native(2, 'keep')
  await visit(state, snapshot([initial, companion]))
  const browserOnly = snapshot([companion])
  browserOnly.tabs.set(initial.id, { ...initial, url: 'chrome://settings/' })
  await visit(state, browserOnly)
  assert.equal(state.deviceTabs.get(savedPage(state, 'previous-page').id)?.status, 'UNMAPPED')
  observeRemoval(state, epoch, initial.id, { windowId: 1, isWindowClosing: false }, closeAt)
  settleNativeDeletes(state, snapshot([companion]), epoch, closeAt + nativeCloseGrace)
  assert.equal(state.trash.size, 0)
  assert.equal(savedPage(state, 'previous-page').deletionId, undefined)
})

test('keeps each local retry target with its deleted tab when a sync moves it to another trash batch', async () => {
  const state = library()
  const live = snapshot([native(1, 'first'), native(2, 'second')])
  await visit(state, live)
  const first = savedPage(state, 'first')
  const second = savedPage(state, 'second')
  const previous = { ...state, trash: new Map(state.trash) }
  const batch = makeTombstone(state, { tabs: [first, second], title: '两页' }, closeTargets(state, [first, second], live, epoch))
  captureTombstones(previous, state)
  const records = projectRecords(state)
  const remoteBatch = { id: crypto.randomUUID(), at: batch.deletedAt, expires: batch.expiresAt + 1000 }
  records[first.id] = { ...records[first.id]!, removed: remoteBatch }
  materializeDav(state, records)

  assert.equal(state.tabs.get(first.id)?.deletionId, remoteBatch.id)
  assert.equal(state.tabs.get(second.id)?.deletionId, batch.id)
  assert.deepEqual(state.trash.get(remoteBatch.id)?.targets.map((item) => item.tabId), [first.id])
  assert.deepEqual(state.trash.get(batch.id)?.targets.map((item) => item.tabId), [second.id])
})
