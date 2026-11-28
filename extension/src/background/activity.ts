import type { DeviceTab } from './library-db'
import type { NativeTab } from './live-tabs'

const observed = new Map<number, number>()

export function noteTabActivity(id: number, at = Date.now()) {
  const previous = observed.get(id) ?? 0
  if (at > previous) observed.set(id, at)
}

export function forgetTabActivity(id: number) {
  observed.delete(id)
}

export function trustedTime(value: number | null | undefined, now: number) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= now ? value : 0
}

export function tabIdleTimes(tab: NativeTab, mapping: DeviceTab, now: number) {
  const openedAt = trustedTime(mapping.openedAt, now)
  const lastUsedAt = Math.max(
    openedAt,
    trustedTime(tab.lastAccessed, now),
    trustedTime(observed.get(tab.id), now),
    trustedTime(mapping.lastUsedAt, now),
  )
  return { openedAt, lastUsedAt }
}
