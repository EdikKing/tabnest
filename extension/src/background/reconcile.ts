import type { LibraryView, LogicalGroup, LogicalTab, SavedTab } from '../library-model'
import type { Records } from '../webdav-model'
import { tabIdleTimes, trustedTime } from './activity'
import { idleBatches } from './idle-archive'
import { idleGraceUntil, inspectIdleTab, ruleId } from './idle-policy'
import type { Library, DeviceTab } from './library-db'
import { isWebTab, mappedOpenTab, noGroup, restoreToken, reuseLiveMappings, type LiveTabs, type NativeTab } from './live-tabs'
import { trashNativeIds, trashView } from './trash'
import { deduplicateLocalTabs } from './webdav-library'

type Candidate = LibraryView['candidates'][number]
type WebTab = NativeTab & { url: string }
const byOrder = <T extends { order: number; id: string }>(a: T, b: T) => a.order - b.order || a.id.localeCompare(b.id)

export function groupMembers(state: Library, groupId: string | null) {
  return [...state.tabs.values()].filter((tab) => !tab.deletionId && tab.groupId === groupId).sort(byOrder)
}

export function mappedGroup(state: Library, live: LiveTabs, epoch: string, id: string) {
  const mapping = state.deviceGroups.get(id)
  if (mapping?.epoch === epoch) return live.groups.get(mapping.nativeId)
}

function bindGroup(state: Library, group: chrome.tabGroups.TabGroup, epoch: string, logical?: LogicalGroup, keepLogical = false) {
  const id = logical?.id ?? crypto.randomUUID()
  const order = logical?.order ?? Math.max(-1, ...[...state.groups.values()].map((g) => g.order)) + 1
  const previous = state.deviceGroups.get(id)
  const observed = previous?.epoch === epoch && previous.nativeId === group.id ? previous.observed : undefined
  const nativeTitle = group.title ?? ''
  const title = logical && (keepLogical || observed?.title === nativeTitle) ? logical.title : nativeTitle
  const color = logical && (keepLogical || observed?.color === group.color) ? logical.color : group.color
  state.groups.set(id, { id, title, color, collapsed: group.collapsed, order })
  state.deviceGroups.set(id, { id, epoch, nativeId: group.id, windowId: group.windowId,
    observed: { title: nativeTitle, color: group.color, index: observed?.index } })
  return id
}

function bindTab(state: Library, tab: WebTab, groupId: string | null, epoch: string, logical?: LogicalTab, keepLogical = false) {
  const id = logical?.id ?? crypto.randomUUID()
  const now = Date.now()
  const old = state.deviceTabs.get(id)
  const sameTab = old?.epoch === epoch && old.nativeId === tab.id
  const observed = sameTab ? old.observed : undefined
  const nativeTitle = tab.title || tab.url
  const restoring = !!(sameTab && old.token)
  const url = logical && (keepLogical || restoring || observed?.url === tab.url) ? logical.url : tab.url
  const title = logical && (keepLogical || restoring || observed?.title === nativeTitle || url !== tab.url) ? logical.title : nativeTitle
  const sameNativeGroup = observed?.groupId === null && observed.nativeGroupId !== noGroup && observed.nativeGroupId === tab.groupId
  const savedGroup = logical && (keepLogical || restoring || observed?.groupId === groupId || sameNativeGroup) ? logical.groupId : groupId
  const order = logical?.groupId === savedGroup ? logical.order : -1
  state.tabs.set(id, {
    id, groupId: savedGroup, url, title, order,
    lastAccessed: tab.lastAccessed ?? logical?.lastAccessed ?? null,
  })
  const samePage = sameTab && (observed?.url ?? logical?.url) === tab.url
  const openedAt = samePage ? trustedTime(old.openedAt, now) || trustedTime(tab.lastAccessed, now) || now : now
  const link: DeviceTab = {
    id, epoch, status: 'OPEN', nativeId: tab.id, windowId: tab.windowId, openedAt,
    lastUsedAt: samePage ? old.lastUsedAt : undefined,
    observed: { url: tab.url, title: nativeTitle, groupId, nativeGroupId: tab.groupId, index: tab.index },
    token: restoring && tab.status !== 'complete' ? old.token : undefined,
  }
  state.deviceTabs.set(id, { ...link, lastUsedAt: tabIdleTimes(tab, link, now).lastUsedAt })
}

function byNativeTab(state: Library, epoch: string) {
  const result = new Map<number, DeviceTab>()
  for (const mapping of state.deviceTabs.values()) {
    if (mapping.epoch === epoch && mapping.nativeId !== undefined) result.set(mapping.nativeId, mapping)
  }
  return result
}

function activeCloudTab(records: Records | undefined, id: string) {
  const record = records?.[id]
  return record?.kind === 'tab' && !record.removed && !record.mergedInto
}

export function associateDavTabs(state: Library, records: Records, live: LiveTabs, epoch: string, closing: ReadonlySet<number>) {
  const occupied = byNativeTab(state, epoch)
  const suppressed = new Set([...state.trash.values()].flatMap((item) => [...trashNativeIds(state, item, live, epoch)]))
  const intents = new Set<string>()
  for (const intent of state.closeIntents.values()) {
    if (intent.epoch !== epoch) continue
    intents.add(intent.tabId)
    suppressed.add(intent.nativeId)
  }
  const groupsByNative = new Map<number, string>()
  const groupsByTitle = new Map([...state.groups.values()].filter((group) => !group.deletionId && group.title)
    .sort(byOrder).reverse().map((group) => [group.title, group.id]))
  for (const native of live.groups.values()) {
    const id = native.title && groupsByTitle.get(native.title)
    if (id) groupsByNative.set(native.id, id)
  }
  for (const link of state.deviceGroups.values()) {
    if (mappedGroup(state, live, epoch, link.id)) groupsByNative.set(link.nativeId, link.id)
  }

  const byUrl = new Map<string, WebTab[]>()
  for (const tab of live.webTabs) {
    if (closing.has(tab.id) || suppressed.has(tab.id) || restoreToken(tab)) continue
    const matches = byUrl.get(tab.url) ?? []
    matches.push(tab)
    byUrl.set(tab.url, matches)
  }
  const observedGroup = (tab: WebTab) => groupsByNative.get(tab.groupId) ?? null
  for (const saved of state.tabs.values()) {
    if (saved.deletionId || !activeCloudTab(records, saved.id)) continue
    const link = state.deviceTabs.get(saved.id)
    if ((link?.status === 'PENDING_RESTORE' && link.epoch === epoch) || link?.nativeClose || intents.has(saved.id)) continue
    // Preserve a current association, including its native close-event attribution.
    if (link?.epoch === epoch && link.status === 'OPEN' && link.nativeId !== undefined) continue
    const matches = (byUrl.get(saved.url) ?? []).filter((tab) => {
      const owner = occupied.get(tab.id)
      return (!owner || owner.id === saved.id)
        && (link?.closeReason !== 'EXTENSION_GROUP_ARCHIVE' || observedGroup(tab) === saved.groupId)
    })
    const native = matches.find((tab) => saved.groupId ? observedGroup(tab) === saved.groupId : tab.groupId === noGroup)
      ?? matches[0]
    if (native) {
      bindTab(state, native, observedGroup(native), epoch, saved, true)
      occupied.set(native.id, state.deviceTabs.get(saved.id)!)
    } else if (!link || (link.status === 'UNMAPPED' && (link.epoch !== epoch || link.nativeId === undefined))) {
      state.deviceTabs.set(saved.id, { ...link, id: saved.id, epoch, status: 'PARKED', nativeId: undefined, windowId: undefined })
    }
  }
}

function groupCandidates(state: Library, live: LiveTabs, epoch: string, tabs: WebTab[]) {
  const urls = new Set(tabs.map((tab) => tab.url))
  const observedGroups = new Set([...state.deviceTabs.values()].flatMap((link) => {
    const observed = link.observed
    return needsAssociation(link) && observed?.groupId && urls.has(observed.url) ? [observed.groupId] : []
  }))
  return [...state.groups.values()].filter((saved) =>
    !saved.deletionId && !mappedGroup(state, live, epoch, saved.id)
    && (observedGroups.has(saved.id) || groupMembers(state, saved.id).some((tab) => urls.has(tab.url))),
  )
}

function needsAssociation(link: DeviceTab | undefined) {
  return link?.status === 'UNMAPPED' || (link?.status === 'PARKED' && link.closeReason === 'WINDOW_CLOSE')
}

function matchesObservedPage(link: DeviceTab | undefined, native: WebTab, groupId: string | null) {
  const observed = link?.observed
  return needsAssociation(link) && observed?.groupId === groupId && observed.url === native.url
}

function bindIncomingTab(state: Library, live: LiveTabs, native: WebTab, groupId: string | null, epoch: string, allowCreate: boolean) {
  const active = [...state.tabs.values()].filter((tab) => !tab.deletionId)
  const matches = active.filter((tab) => tab.url === native.url).sort(byOrder)
  const saved = matches.find((tab) => tab.groupId !== null && tab.groupId === groupId)
    ?? matches.find((tab) => tab.groupId !== null) ?? matches[0]
    ?? active.filter((tab) => matchesObservedPage(state.deviceTabs.get(tab.id), native, groupId)).sort(byOrder)[0]
  if (!saved && !allowCreate) return
  const link = saved && state.deviceTabs.get(saved.id)
  const promote = allowCreate && groupId !== null && saved?.groupId === null && saved.url === native.url
  const preferred = groupId !== null && saved?.groupId === groupId && link?.observed?.groupId !== groupId
  if ((link?.status === 'PENDING_RESTORE' && link.epoch === epoch)
    || (link?.status === 'PARKED' && link.closeReason === 'EXTENSION_GROUP_ARCHIVE' && saved?.groupId !== groupId)
    || (link?.status === 'OPEN' && link.epoch === epoch && link.nativeId !== undefined
      && link.nativeId !== native.id && live.tabs.has(link.nativeId) && !promote && !preferred)) return
  const logical = promote ? { ...saved, groupId, order: -1 } : saved
  bindTab(state, native, groupId, epoch, logical, !!logical)
}

function updateOrder(state: Library, live: LiveTabs, epoch: string, previous?: Map<number, DeviceTab>) {
  const buckets = new Map<string | null, LogicalTab[]>()
  for (const tab of state.tabs.values()) {
    const bucket = buckets.get(tab.groupId) ?? []
    bucket.push(tab)
    buckets.set(tab.groupId, bucket)
  }
  for (const members of buckets.values()) {
    if (members.some((tab) => !tab.deletionId && state.deviceTabs.get(tab.id)?.status === 'PENDING_RESTORE')) continue

    const open = new Map<string, NativeTab>()
    for (const tab of members) {
      if (tab.deletionId) continue
      const mapping = state.deviceTabs.get(tab.id)
      if (mapping?.status !== 'OPEN' || mapping.epoch !== epoch || mapping.nativeId === undefined) continue
      const native = live.tabs.get(mapping.nativeId)
      if (native && mapping.observed?.groupId === tab.groupId) open.set(tab.id, native)
    }
    const visible = members.filter((tab) => open.has(tab.id)).sort((a, b) => {
      const left = open.get(a.id)!
      const right = open.get(b.id)!
      return left.windowId - right.windowId || left.index - right.index
    })
    if ((state.webdav.connection || state.sync) && previous && members.every((tab) => tab.order >= 0)) {
      const common = visible.filter((tab) => {
        const native = open.get(tab.id)!
        const mapping = previous.get(native.id)
        return mapping?.windowId === native.windowId && mapping.observed?.groupId === tab.groupId
      })
      const earlier = [...common].sort((a, b) => {
        const left = open.get(a.id)!
        const right = open.get(b.id)!
        return left.windowId - right.windowId
          || previous.get(left.id)!.observed!.index - previous.get(right.id)!.observed!.index
      })
      if (common.every((tab, index) => tab.id === earlier[index].id)) continue
    }
    const existing = members.filter((tab) => tab.order >= 0).sort(byOrder)
    const reordered = visible.filter((tab) => tab.order >= 0)
    let cursor = 0
    const result = existing.map((tab) => open.has(tab.id) ? reordered[cursor++] : tab)
    for (const [index, tab] of visible.entries()) {
      if (tab.order >= 0) continue
      const next = visible.slice(index + 1).find((item) => item.order >= 0)
      const nextIndex = next ? result.findIndex((item) => item.id === next.id) : -1
      result.splice(nextIndex === -1 ? result.length : nextIndex, 0, tab)
    }
    for (const tab of members) {
      if (tab.order < 0 && !open.has(tab.id)) result.push(tab)
    }
    result.forEach((tab, order) => {
      if (tab.order !== order) state.tabs.set(tab.id, { ...tab, order })
    })
  }
}

function updateGroupOrder(state: Library, live: LiveTabs, epoch: string) {
  const windows = new Map<number, Array<{ id: string; index: number; previous?: number }>>()
  for (const link of state.deviceGroups.values()) {
    if (link.epoch !== epoch || !link.observed || state.groups.get(link.id)?.deletionId) continue
    const members = live.webTabs.filter((tab) => tab.groupId === link.nativeId)
    if (!members.length) continue
    const index = Math.min(...members.map((tab) => tab.index))
    const window = windows.get(link.windowId) ?? []
    window.push({ id: link.id, index, previous: link.observed.index })
    windows.set(link.windowId, window)
    state.deviceGroups.set(link.id, { ...link, observed: { ...link.observed, index } })
  }
  for (const groups of windows.values()) {
    const known = groups.filter((group) => group.previous !== undefined).sort((a, b) => a.index - b.index)
    const old = [...known].sort((a, b) => a.previous! - b.previous!)
    if (known.every((group, index) => group.id === old[index].id)) continue
    const moved = new Set(known.map(({ id }) => id))
    const active = [...state.groups.values()].filter((group) => !group.deletionId).sort(byOrder)
    let cursor = 0
    for (const [order, slot] of active.entries()) {
      const id = moved.has(slot.id) ? known[cursor++].id : slot.id
      const group = state.groups.get(id)!
      if (group.order !== order) state.groups.set(id, { ...group, order })
    }
  }
}

export async function reconcile(state: Library, live: LiveTabs, epoch: string, closing: ReadonlySet<number>) {
  // Connections created before first import was part of sync setup still need local capture.
  if (state.webdav.connection) state.initialized = true
  const original = state.webdav.connection ? undefined : new Map(state.tabs)
  reuseLiveMappings(state, live, epoch, closing)
  const cloud = state.webdav.connection?.base?.file.records
  if (cloud) associateDavTabs(state, cloud, live, epoch, closing)
  const candidates: Candidate[] = []
  const tabMappings = byNativeTab(state, epoch)
  const groupIds = new Map<number, string>()
  const waiting = new Set<number>()
  const suppressed = new Set([...state.trash.values()].flatMap((item) => [...trashNativeIds(state, item, live, epoch)]))
  for (const intent of state.closeIntents.values()) {
    if (intent.epoch === epoch && state.deviceTabs.get(intent.tabId)?.status === 'PARKED') suppressed.add(intent.nativeId)
  }
  for (const mapping of state.deviceGroups.values()) {
    const group = mappedGroup(state, live, epoch, mapping.id)
    const saved = state.groups.get(mapping.id)
    if (!group || !saved) continue
    if (saved.deletionId) {
      waiting.add(group.id)
      continue
    }
    groupIds.set(group.id, saved.id)
    if (!mapping.configure) bindGroup(state, group, epoch, saved)
  }

  for (const mapping of state.deviceTabs.values()) {
    if (mapping.epoch === epoch && mapping.nativeId !== undefined && closing.has(mapping.nativeId)) continue
    if (mapping.status === 'OPEN' && !mappedOpenTab(mapping, live, epoch)) {
      state.deviceTabs.set(mapping.id, { ...mapping, status: 'UNMAPPED' })
    }
  }

  const nativeMembers = new Map<number, WebTab[]>()
  for (const tab of live.webTabs) {
    if (tab.groupId === noGroup || closing.has(tab.id) || suppressed.has(tab.id)) continue
    const members = nativeMembers.get(tab.groupId) ?? []
    members.push(tab)
    nativeMembers.set(tab.groupId, members)
  }
  for (const [nativeId, members] of nativeMembers) {
    const group = live.groups.get(nativeId)
    if (!group || groupIds.has(nativeId) || waiting.has(nativeId)) continue
    if (members.some((tab) => tabMappings.get(tab.id)?.status === 'PENDING_RESTORE')) {
      waiting.add(nativeId)
      continue
    }
    const observedGroupIds = new Set(members.flatMap((tab) => {
      const observed = tabMappings.get(tab.id)?.observed
      return observed?.nativeGroupId === nativeId && observed.groupId ? [observed.groupId] : []
    }))
    const [observedId] = observedGroupIds
    const linked = observedGroupIds.size === 1 ? state.groups.get(observedId) : undefined
    if (linked && !linked.deletionId) {
      if (!mappedGroup(state, live, epoch, linked.id)) bindGroup(state, group, epoch, linked, true)
      groupIds.set(nativeId, linked.id)
      continue
    }
    const sameName = group.title && [...state.groups.values()].filter((saved) =>
      !saved.deletionId && saved.title === group.title).sort(byOrder)[0]
    if (sameName) {
      if (!mappedGroup(state, live, epoch, sameName.id)) bindGroup(state, group, epoch, sameName, true)
      groupIds.set(nativeId, sameName.id)
      continue
    }
    const matches = members.some((tab) => tabMappings.has(tab.id)) ? [] : groupCandidates(state, live, epoch, members)
    if (matches.length) {
      waiting.add(nativeId)
      candidates.push({
        kind: 'group', nativeId, title: group.title || '未命名组', windowId: group.windowId,
        matches: matches.map((match) => ({ id: match.id, title: match.title || '未命名组', tabCount: groupMembers(state, match.id).length })),
      })
    } else if (state.initialized) {
      groupIds.set(nativeId, bindGroup(state, group, epoch))
    }
  }

  const pendingTokens = new Set([...state.deviceTabs.values()].flatMap((mapping) => mapping.token ? [mapping.token] : []))
  for (const tab of [...live.webTabs].sort((a, b) => Number(a.groupId === noGroup) - Number(b.groupId === noGroup))) {
    if (closing.has(tab.id) || suppressed.has(tab.id) || waiting.has(tab.groupId) || pendingTokens.has(restoreToken(tab) ?? '')) continue
    const groupId = tab.groupId === noGroup ? null : groupIds.get(tab.groupId)
    if (groupId === undefined) continue
    const previous = tabMappings.get(tab.id)
    const mapping = previous && state.deviceTabs.get(previous.id)?.nativeId === tab.id ? previous : undefined
    const saved = mapping && state.tabs.get(mapping.id)
    if (saved?.deletionId || (mapping?.status === 'PENDING_RESTORE' && saved?.url !== tab.url)) continue
    if (saved?.groupId && groupId === null && mapping?.observed?.groupId !== null) {
      const confirmed = await chrome.tabs.get(tab.id).catch(() => undefined)
      if (!confirmed || confirmed.groupId !== noGroup || closing.has(tab.id)) continue
    }
    const observed = mapping?.observed
    const navigatedCopy = saved && observed && observed.groupId === groupId && saved.groupId !== groupId
      && observed.url === saved.url && tab.url !== observed.url
    if (saved && !navigatedCopy) bindTab(state, tab, groupId, epoch, saved)
    else {
      if (navigatedCopy) state.deviceTabs.set(saved.id, { id: saved.id, epoch, status: 'PARKED', observed })
      bindIncomingTab(state, live, tab, groupId, epoch, state.initialized)
    }
  }
  if (original) deduplicateLocalTabs(state, original)
  updateOrder(state, live, epoch, tabMappings)
  updateGroupOrder(state, live, epoch)
  return candidates
}

export function resolveCandidate(state: Library, live: LiveTabs, epoch: string, candidate: Candidate, id?: string) {
  if (id !== undefined && !candidate.matches.some((match) => match.id === id)) {
    throw new Error('关联选项已变化，请刷新后重试。')
  }
  if (candidate.kind === 'group') {
    const group = live.groups.get(candidate.nativeId)
    if (!group) throw new Error('原生标签组已关闭。')

    const saved = id ? state.groups.get(id) : undefined
    const groupId = bindGroup(state, group, epoch, saved, !!(state.webdav.connection || state.sync))
    const suppressed = new Set([...state.trash.values()].flatMap((item) => [...trashNativeIds(state, item, live, epoch)]))
    for (const tab of live.webTabs.filter((tab) => tab.groupId === group.id && !suppressed.has(tab.id)).sort((a, b) => a.index - b.index)) {
      bindIncomingTab(state, live, tab, groupId, epoch, true)
    }
  } else {
    const tab = live.webTabs.find((item) => item.id === candidate.nativeId)
    if (!tab) throw new Error('原生标签页已关闭。')
    const saved = id ? state.tabs.get(id) : undefined
    const groupId = [...state.deviceGroups.values()].find((group) =>
      group.epoch === epoch && group.nativeId === tab.groupId)?.id ?? null
    bindTab(state, tab, groupId, epoch, saved, !!(state.webdav.connection || state.sync))
  }
  updateOrder(state, live, epoch, byNativeTab(state, epoch))
}

export function libraryView(state: Library, live: LiveTabs, epoch: string, candidates: Candidate[], startedAt: number): LibraryView {
  const now = Date.now()
  const graceUntil = idleGraceUntil(state, startedAt)
  const pending = new Set([...state.closeIntents.values()].filter((item) => item.epoch === epoch && item.expiresAt >= Date.now()).map((item) => item.tabId))
  const tabs = [...state.tabs.values()].filter((tab) => !tab.deletionId).sort(byOrder).map((tab): SavedTab => {
    const mapping = state.deviceTabs.get(tab.id)
    const native = mappedOpenTab(mapping, live, epoch)
    return {
      ...tab, status: native ? 'OPEN' : 'PARKED', nativeId: native?.id,
      reviewAt: mapping?.status === 'PARKED' ? mapping.reviewAt : undefined, closeReason: mapping?.closeReason,
      syncedUrlPending: !!native?.url && !!(state.webdav.connection || state.sync) && native.url !== tab.url && isWebTab(native),
      closePending: !!native && pending.has(tab.id), idle: inspectIdleTab(state, tab, native, epoch, now, graceUntil),
    }
  })
  return {
    preview: !state.initialized,
    groups: [...state.groups.values()].filter((group) => !group.deletionId).sort(byOrder).map((group) => ({
      ...group, nativeId: mappedGroup(state, live, epoch, group.id)?.id,
      tabs: tabs.filter((tab) => tab.groupId === group.id),
      idleThreshold: Number(state.idleRules.get(ruleId({ kind: 'group', id: group.id }))?.threshold) || null,
    })),
    ungrouped: tabs.filter((tab) => tab.groupId === null),
    candidates,
    trash: trashView(state, live, epoch),
    settings: state.settings,
    idle: { settings: state.idleSettings, acknowledged: !!state.idleSettings.enabledAt, graceUntil, batches: idleBatches(state) },
  }
}
