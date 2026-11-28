import type { IdleBatchView, LogicalTab } from '../library-model'
import { closeTargets, closeWithIntents } from './close-tabs'
import type { Library } from './library-db'
import { idleAlarm, idleGraceUntil, idlePeriodMinutes, inspectIdleTab, minute } from './idle-policy'
import type { LiveTabs } from './live-tabs'

export async function syncIdleAlarm(enabled: boolean) {
  if (!enabled) {
    await chrome.alarms.clear(idleAlarm)
    return
  }
  if (!(await chrome.alarms.get(idleAlarm))) {
    await chrome.alarms.create(idleAlarm, { periodInMinutes: idlePeriodMinutes })
  }
}

export async function scanIdleTabs(
  state: Library,
  live: LiveTabs,
  session: { id: string; startedAt: number },
  closing: ReadonlySet<number>,
  checkpoint: () => Promise<void>,
) {
  const now = Date.now()
  const graceUntil = idleGraceUntil(state, session.startedAt)
  if (!state.initialized || !state.idleSettings.enabled || graceUntil > now) return
  const { idleLastScanAt } = await chrome.storage.session.get('idleLastScanAt')
  // Allow small alarm dispatch jitter without admitting a second scan in the same period.
  if (typeof idleLastScanAt === 'number' && now - idleLastScanAt < idlePeriodMinutes * minute - 1000) return
  await chrome.storage.session.set({ idleLastScanAt: now })

  const candidates = [...state.tabs.values()].flatMap((tab) => {
    const id = state.deviceTabs.get(tab.id)?.nativeId
    const native = id === undefined ? undefined : live.tabs.get(id)
    if (!native || closing.has(native.id)) return []
    const activity = inspectIdleTab(state, tab, native, session.id, now, graceUntil)
    return activity.eligibleAt !== undefined && activity.eligibleAt <= now
      ? [{ tab, lastUsedAt: activity.lastUsedAt ?? now }] : []
  }).sort((left, right) => left.lastUsedAt - right.lastUsedAt || left.tab.id.localeCompare(right.tab.id))

  const batchId = crypto.randomUUID()
  for (const { tab } of candidates.slice(0, state.idleSettings.maxPerBatch)) {
    const [target] = closeTargets(state, [tab], live, session.id, tab.groupId ?? undefined)
    if (!target || closing.has(target.nativeId)) continue
    await closeWithIntents(state, [target], batchId, 'AUTO_IDLE', checkpoint, (actual) => {
      if (closing.has(target.nativeId)) return false
      const checkedAt = Date.now()
      const rechecked = inspectIdleTab(state, tab, actual, session.id, checkedAt, graceUntil, true)
      return rechecked.eligibleAt !== undefined && rechecked.eligibleAt <= checkedAt
    })
  }
}

export function cleanIdleHistory(state: Library, now: number) {
  const today = new Date(now).setHours(0, 0, 0, 0)
  for (const [id, entry] of state.idleHistory) {
    if (entry.at < today) state.idleHistory.delete(id)
  }
  for (const [id, rule] of state.idleRules) {
    if (rule.snoozedUntil !== undefined && rule.snoozedUntil <= now) {
      if (rule.threshold === null) state.idleRules.delete(id)
      else state.idleRules.set(id, { id, threshold: rule.threshold })
    }
  }
}

export function idleBatches(state: Library): IdleBatchView[] {
  const batches = new Map<string, IdleBatchView>()
  for (const entry of state.idleHistory.values()) {
    const batch = batches.get(entry.batchId) ?? { id: entry.batchId, at: entry.at, tabs: [] }
    batch.at = Math.min(batch.at, entry.at)
    const tab = state.tabs.get(entry.tabId)
    const link = state.deviceTabs.get(entry.tabId)
    const restorable = !!tab && !tab.deletionId && link?.idleBatchId === batch.id
      && (link.status === 'PARKED' || link.status === 'PENDING_RESTORE')
    batch.tabs.push({ id: entry.tabId, title: tab?.title ?? entry.title, restorable })
    batches.set(batch.id, batch)
  }
  return [...batches.values()].sort((left, right) => right.at - left.at)
}

export function recordsForIdleBatch(state: Library, batchId: string): LogicalTab[] {
  return (idleBatches(state).find((batch) => batch.id === batchId)?.tabs ?? [])
    .flatMap((item) => {
      const tab = state.tabs.get(item.id)
      return item.restorable && tab ? [tab] : []
    }).sort((left, right) => left.order - right.order)
}
