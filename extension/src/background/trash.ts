import type { DeletePreview, DeletionSettings, LibraryView, RecordTarget, TrashItem } from '../library-model'
import { needsCloseReview } from '../library-model'
import { closeTargets, nativeCloseGrace, sameTarget } from './close-tabs'
import type { CloseTarget, Library, TrashRecord } from './library-db'
import { noGroup, type LiveTabs } from './live-tabs'

const day = 86_400_000

export function selectRecords(state: Library, target: RecordTarget) {
  if (target.kind === 'group') {
    const group = state.groups.get(target.id)
    if (!group || group.deletionId) throw new Error('找不到当前标签组。')
    const tabs = [...state.tabs.values()].filter((tab) => !tab.deletionId && tab.groupId === group.id)
    return { group, tabs, title: group.title || '未命名组' }
  }
  const tab = state.tabs.get(target.id)
  if (!tab || tab.deletionId) throw new Error('找不到当前标签页。')
  return { tabs: [tab], title: tab.title }
}

export function selectReviewRecords(state: Library, ids: string[]) {
  if (!Array.isArray(ids) || !ids.length) return
  const tabs = [...state.tabs.values()].filter((tab) => {
    const link = state.deviceTabs.get(tab.id)
    return !tab.deletionId && link && needsCloseReview(link)
  })
  const chosen = new Set(ids)
  if (chosen.size === ids.length && chosen.size === tabs.length && tabs.every((tab) => chosen.has(tab.id))) {
    return { tabs, title: '待核对记录' }
  }
}

export async function previewDelete(state: Library, live: LiveTabs, epoch: string, target: RecordTarget) {
  const records = selectRecords(state, target)
  const closing = closeTargets(state, records.tabs, live, epoch, records.group?.id)
  const count = records.tabs.length
  const total = [...state.tabs.values()].filter((tab) => !tab.deletionId).length
  const requiresBatchConfirmation = count >= 2 && (count >= state.settings.batchCount
    || count * 100 >= state.settings.batchPercent * total)
  const fingerprint = JSON.stringify([
    epoch, target.kind, target.id, records.title, records.tabs.map((tab) => tab.id).sort(), closing,
    state.settings, requiresBatchConfirmation,
  ])
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(fingerprint))
  const signature = Array.from(new Uint8Array(digest), (part) => part.toString(16).padStart(2, '0')).join('')
  const preview: DeletePreview = { target, signature, title: records.title, count, openCount: closing.length, requiresBatchConfirmation }
  return { preview, records, closing }
}

export function makeTombstone(state: Library, records: ReturnType<typeof selectRecords>, targets: CloseTarget[]) {
  const id = crypto.randomUUID()
  const deletedAt = Date.now()
  const item: TrashRecord = {
    id, group: records.group, tabs: records.tabs, targets, deletedAt,
    expiresAt: deletedAt + state.settings.retentionDays * day,
  }
  state.trash.set(id, item)
  if (records.group) state.groups.set(records.group.id, { ...records.group, deletionId: id })
  for (const tab of records.tabs) {
    state.tabs.set(tab.id, { ...tab, deletionId: id })
    const mapping = state.deviceTabs.get(tab.id)
    if (mapping?.reviewAt !== undefined) state.deviceTabs.set(tab.id, { ...mapping, reviewAt: undefined, reviewWindowId: undefined })
  }
  return item
}

export function settleNativeDeletes(state: Library, live: LiveTabs, epoch: string, now: number) {
  let deadline: number | undefined
  for (const link of state.deviceTabs.values()) {
    const close = link.nativeClose
    if (!close) continue
    if (link.epoch !== epoch) {
      state.deviceTabs.set(link.id, { ...link, nativeClose: undefined })
      continue
    }
    if (close.at + nativeCloseGrace > now) {
      deadline = Math.min(deadline ?? Infinity, close.at + nativeCloseGrace)
      continue
    }
    const tab = state.tabs.get(link.id)
    const windowOpen = live.windowIds.has(close.windowId)
    state.deviceTabs.set(link.id, { ...link, nativeClose: undefined,
      closeReason: windowOpen ? link.closeReason : 'WINDOW_CLOSE',
    })
    if (tab && !tab.deletionId && windowOpen && link.status === 'PARKED'
      && !live.webTabs.some((native) => native.url === tab.url)) {
      makeTombstone(state, { tabs: [tab], title: tab.title }, [])
    }
  }
  return deadline
}

export function matchingTrashTargets(state: Library, item: TrashRecord, live: LiveTabs, epoch: string) {
  return item.targets.filter((target) => target.epoch === epoch
    && state.deviceTabs.get(target.tabId)?.nativeId === target.nativeId
    && sameTarget(target, live.tabs.get(target.nativeId)))
}

// Native pages surviving a confirmed deletion stay excluded from automatic import.
export function trashNativeIds(state: Library, item: TrashRecord, live: LiveTabs, epoch: string) {
  const ids = new Set<number>()
  for (const tab of item.tabs) {
    const link = state.deviceTabs.get(tab.id)
    if (link?.nativeId === undefined) continue
    if (link.epoch === epoch) {
      if (live.tabs.has(link.nativeId)) ids.add(link.nativeId)
      continue
    }
    const watched = item.targets.some((target) => target.tabId === tab.id)
      || state.sync?.shadow[`tab/${tab.id}`]?.deletionId === item.id
      || state.webdav.tombstones[tab.id]?.removed?.id === item.id
    if (!watched) continue
    const observedUrl = link.observed?.url ?? tab.url
    const group = tab.groupId && (item.group ?? state.groups.get(tab.groupId))
    for (const native of live.webTabs) {
      if (native.url !== observedUrl) continue
      const sameGroup = group ? live.groups.get(native.groupId)?.title === group.title : native.groupId === noGroup
      if (sameGroup) ids.add(native.id)
    }
  }
  return ids
}

export function trashView(state: Library, live: LiveTabs, epoch: string): LibraryView['trash'] {
  return [...state.trash.values()].sort((left, right) => right.deletedAt - left.deletedAt).map((entry): TrashItem => ({
    id: entry.id, kind: entry.group ? 'group' : 'tab',
    title: entry.group ? entry.group.title || '未命名组' : entry.tabs.length > 1 ? '待核对记录' : entry.tabs[0].title,
    count: entry.tabs.length, openCount: trashNativeIds(state, entry, live, epoch).size,
    canRetryClose: matchingTrashTargets(state, entry, live, epoch).length > 0,
    remotePages: entry.tabs.flatMap((tab) => {
      if (!state.sync || !state.sync.shadow[`tab/${tab.id}`]?.deletionId
        || entry.targets.some((target) => target.tabId === tab.id)) return []
      const link = state.deviceTabs.get(tab.id)
      return link?.epoch === epoch && link.nativeId !== undefined && live.webTabs.some((native) => native.id === link.nativeId)
        ? [{ id: tab.id, title: tab.title }] : []
    }),
    deletedAt: entry.deletedAt, expiresAt: entry.expiresAt,
  }))
}

export function restoreRecord(state: Library, entry: TrashRecord, live: LiveTabs, epoch: string) {
  if (entry.group) state.groups.set(entry.group.id, entry.group)
  for (const snapshot of entry.tabs) {
    const parent = snapshot.groupId ? state.groups.get(snapshot.groupId) : undefined
    if (parent?.deletionId) throw new Error('请先从回收站恢复所属标签组。')
    const groupId = parent?.id ?? null
    const order = groupId === snapshot.groupId
      ? state.tabs.get(snapshot.id)?.order ?? snapshot.order
      : Math.max(-1, ...[...state.tabs.values()].filter((tab) => tab.groupId === null).map((tab) => tab.order)) + 1
    state.tabs.set(snapshot.id, { ...snapshot, groupId, order })
    const link = state.deviceTabs.get(snapshot.id)
    const original = entry.targets.find((target) => target.tabId === snapshot.id && target.epoch === epoch)
    if (link?.epoch === epoch && link.nativeId !== undefined
      && (original ? link.nativeId === original.nativeId && sameTarget(original, live.tabs.get(original.nativeId))
        : live.webTabs.some((tab) => tab.id === link.nativeId && (link.observed?.url ?? snapshot.url) === tab.url))) {
      continue
    }
    state.deviceTabs.set(snapshot.id, { id: snapshot.id, epoch, status: 'PARKED' })
  }
  for (const [id, intent] of state.closeIntents) {
    if (intent.opId === entry.id) state.closeIntents.delete(id)
  }
  state.trash.delete(entry.id)
}

export function expireTrash(state: Library, live: LiveTabs, epoch: string, now: number) {
  for (const entry of state.trash.values()) {
    if (entry.expiresAt > now || trashNativeIds(state, entry, live, epoch).size) continue
    if (entry.group) {
      state.groups.delete(entry.group.id)
      state.deviceGroups.delete(entry.group.id)
    }
    const tabIds = new Set(entry.tabs.map((tab) => tab.id))
    for (const id of tabIds) {
      state.tabs.delete(id)
      state.deviceTabs.delete(id)
    }
    for (const [id, intent] of state.closeIntents) {
      if (tabIds.has(intent.tabId)) state.closeIntents.delete(id)
    }
    state.trash.delete(entry.id)
  }
}

export function validateSettings(settings: DeletionSettings) {
  if (![7, 30, 90].includes(settings?.retentionDays)
    || !Number.isInteger(settings.batchCount) || settings.batchCount < 2
    || !Number.isInteger(settings.batchPercent) || settings.batchPercent < 1 || settings.batchPercent > 100) {
    throw new Error('请检查回收站保留期和批量确认阈值。')
  }
}
