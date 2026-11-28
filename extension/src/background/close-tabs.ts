import type { CloseReason, LogicalTab } from '../library-model'
import type { CloseIntent, CloseTarget, Library } from './library-db'
import { isWebTab, noGroup, observedNativeGroup, restoreToken, type LiveTabs, type NativeTab } from './live-tabs'

const intentId = (epoch: string, nativeId: number) => `${epoch}:${nativeId}`
export const nativeCloseGrace = 500

export function closeTargets(state: Library, tabs: LogicalTab[], live: LiveTabs, epoch: string, groupId?: string): CloseTarget[] {
  return tabs.flatMap((tab) => {
    const mapping = state.deviceTabs.get(tab.id)
    const native = mapping?.epoch === epoch && mapping.nativeId !== undefined ? live.tabs.get(mapping.nativeId) : undefined
    if (!native?.url || (!isWebTab(native) && !(mapping?.token && restoreToken(native) === mapping.token))) return []
    if (groupId && (!mapping || observedNativeGroup(state, mapping, groupId, epoch) !== native.groupId)) return []
    return [{
      tabId: tab.id, epoch, nativeId: native.id, windowId: native.windowId, nativeGroupId: native.groupId,
      url: native.url, pendingUrl: native.pendingUrl,
    }]
  }).sort((left, right) => left.tabId.localeCompare(right.tabId))
}

export function sameTarget(target: CloseTarget, tab: chrome.tabs.Tab | undefined) {
  return tab && !tab.incognito && tab.id === target.nativeId && tab.windowId === target.windowId
    && tab.groupId === target.nativeGroupId && tab.url === target.url && tab.pendingUrl === target.pendingUrl
}

export function parkTab(state: Library, id: string, epoch: string, closeReason: CloseReason) {
  const previous = state.deviceTabs.get(id)
  if (state.tabs.has(id)) state.deviceTabs.set(id, {
    id, epoch, status: 'PARKED', closeReason, lastUsedAt: previous?.lastUsedAt,
    observed: previous?.observed,
  })
}

function parkWithIntent(state: Library, intent: CloseIntent, at: number) {
  parkTab(state, intent.tabId, intent.epoch, intent.reason)
  const tab = state.tabs.get(intent.tabId)
  const link = state.deviceTabs.get(intent.tabId)
  if (intent.reason !== 'AUTO_IDLE' || !tab || tab.deletionId || !link) return
  state.deviceTabs.set(tab.id, { ...link, idleBatchId: intent.opId })
  const id = `${intent.opId}:${tab.id}`
  if (!state.idleHistory.has(id)) {
    state.idleHistory.set(id, { id, batchId: intent.opId, tabId: tab.id, title: tab.title, at })
  }
}

export function observeRemoval(
  state: Library,
  epoch: string,
  nativeId: number,
  info: { windowId: number; isWindowClosing: boolean },
  at: number,
) {
  const key = intentId(epoch, nativeId)
  const intent = state.closeIntents.get(key)
  const mapping = [...state.deviceTabs.values()].find((link) => link.epoch === epoch && link.nativeId === nativeId)
  const validIntent = intent && intent.windowId === info.windowId && intent.expiresAt >= at
    && (!mapping || mapping.id === intent.tabId)
  state.closeIntents.delete(key)

  if (validIntent) {
    const current = state.deviceTabs.get(intent.tabId)
    if (current?.epoch === epoch && (current.nativeId === undefined || current.nativeId === nativeId)) {
      parkWithIntent(state, intent, at)
    }
    return
  }
  if (!mapping) return
  const tab = state.tabs.get(mapping.id)
  if (!tab) return
  const observedGroup = mapping.observed?.groupId
  const groupId = mapping.observed?.nativeGroupId ?? (observedGroup === null ? noGroup
    : observedGroup ? observedNativeGroup(state, mapping, observedGroup, epoch) : undefined)
  const grouped = groupId === undefined ? tab.groupId !== null : groupId !== noGroup
  const reason = info.isWindowClosing ? 'WINDOW_CLOSE' : grouped ? 'GROUPED_CLOSE' : 'UNKNOWN'
  parkTab(state, mapping.id, epoch, reason)
  if (!tab.deletionId && !info.isWindowClosing && mapping.windowId === info.windowId && !mapping.token && mapping.status === 'OPEN') {
    state.deviceTabs.set(mapping.id, { ...state.deviceTabs.get(mapping.id)!, nativeClose: { at, windowId: info.windowId } })
  }
}

export function settleWindowReviews(state: Library, live: LiveTabs, epoch: string, now: number) {
  for (const mapping of state.deviceTabs.values()) {
    if (mapping.epoch === epoch && mapping.reviewAt !== undefined && now - mapping.reviewAt <= 1000
      && mapping.reviewWindowId !== undefined && !live.windowIds.has(mapping.reviewWindowId)) {
      parkTab(state, mapping.id, epoch, 'WINDOW_CLOSE')
    }
  }
}

export function settleIntents(state: Library, live: LiveTabs, epoch: string, closing: ReadonlySet<number>, now: number) {
  for (const intent of state.closeIntents.values()) {
    if (intent.epoch !== epoch) {
      state.closeIntents.delete(intent.id)
      continue
    }
    if (closing.has(intent.nativeId)) continue
    const mapping = state.deviceTabs.get(intent.tabId)
    if (!live.tabs.has(intent.nativeId) && mapping?.epoch === epoch && mapping.nativeId === intent.nativeId) {
      if (intent.expiresAt >= now) parkWithIntent(state, intent, now)
      else parkTab(state, intent.tabId, epoch, 'UNKNOWN')
      state.closeIntents.delete(intent.id)
    } else if (intent.expiresAt < now) {
      state.closeIntents.delete(intent.id)
    }
  }
}

export async function closeWithIntents(
  state: Library,
  targets: CloseTarget[],
  opId: string,
  reason: CloseIntent['reason'],
  checkpoint: () => Promise<void>,
  recheck?: (tab: NativeTab) => boolean,
) {
  const expiresAt = Date.now() + 30_000
  for (const target of targets) {
    const id = intentId(target.epoch, target.nativeId)
    state.closeIntents.set(id, { ...target, id, reason, opId, expiresAt })
  }
  await checkpoint()

  let failures = 0
  for (const target of targets) {
    const key = intentId(target.epoch, target.nativeId)
    const mapping = state.deviceTabs.get(target.tabId)
    const actual = await chrome.tabs.get(target.nativeId).catch(() => undefined)
    if (!actual) {
      if (reason !== 'AUTO_IDLE' && mapping?.nativeId === target.nativeId && mapping.epoch === target.epoch) {
        parkTab(state, target.tabId, target.epoch, reason)
      }
      state.closeIntents.delete(key)
      continue
    }
    if (Date.now() >= expiresAt || mapping?.nativeId !== target.nativeId || mapping.epoch !== target.epoch || !sameTarget(target, actual)) {
      state.closeIntents.delete(key)
      failures++
      continue
    }
    if (recheck && !recheck({ ...actual, id: target.nativeId })) {
      state.closeIntents.delete(key)
      continue
    }
    try {
      await chrome.tabs.remove(target.nativeId)
      const remaining = await chrome.tabs.get(target.nativeId).catch(() => undefined)
      if (remaining) failures++
      else {
        const intent = state.closeIntents.get(key)
        if (intent) parkWithIntent(state, intent, Date.now())
      }
    } catch {
      state.closeIntents.delete(key)
      failures++
    }
  }
  await checkpoint()
  return failures ? `${failures} 页仍打开。页面可能已变化，请核对后重试。` : undefined
}
