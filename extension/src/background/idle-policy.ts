import type { IdleSettings, IdleTabView, IdleThreshold, LogicalTab, RecordTarget } from '../library-model'
import { tabIdleTimes } from './activity'
import type { Library } from './library-db'
import { isWebTab, noGroup, observedNativeGroup, type NativeTab } from './live-tabs'

export const minute = 60_000
export const idleAlarm = 'tabnest-idle-archive'
export const idlePeriodMinutes = 5

export const ruleId = (target: RecordTarget) => `${target.kind}:${target.id}`

function integerBetween(value: number, min: number, max: number) {
  return Number.isSafeInteger(value) && value >= min && value <= max
}

function validateThreshold(value: number) {
  if (!integerBetween(value, 30, Math.floor(Number.MAX_SAFE_INTEGER / minute))) {
    throw new Error('闲置时间至少为 30 分钟，请输入有效的整数分钟数。')
  }
}

function normalizeHost(hostname: string) {
  return hostname.toLowerCase().replace(/\.$/, '')
}

function normalizeDomain(value: string) {
  const input = value.trim()
  try {
    if (!input || /[/:?#@*\s]/u.test(input)) throw new Error()
    const host = normalizeHost(new URL(`http://${input}`).hostname)
    if (!host || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/.test(host)) throw new Error()
    return host
  } catch {
    throw new Error(`请输入有效域名，例如 docs.google.com。当前值为 ${value}。`)
  }
}

export function saveIdleSettings(state: Library, settings: IdleSettings, acknowledged: boolean, now: number) {
  if (!settings || typeof settings.enabled !== 'boolean' || typeof settings.includeUngrouped !== 'boolean'
    || !Array.isArray(settings.excludedDomains) || settings.excludedDomains.some((domain) => typeof domain !== 'string')) {
    throw new Error('闲置设置无效。')
  }
  validateThreshold(settings.thresholdMinutes)
  if (!integerBetween(settings.graceMinutes, 1, 60) || !integerBetween(settings.maxPerBatch, 1, 50)) {
    throw new Error('启动宽限期为 1–60 分钟，每批上限为 1–50 页。')
  }
  const enabling = settings.enabled && !state.idleSettings.enabled
  if (enabling && !state.idleSettings.enabledAt && !acknowledged) throw new Error('请先确认自动收纳的影响。')
  state.idleSettings = {
    ...settings,
    excludedDomains: [...new Set(settings.excludedDomains.map(normalizeDomain))],
    enabledAt: enabling ? now : state.idleSettings.enabledAt,
  }
}

export function setIdleRule(state: Library, target: RecordTarget, threshold: IdleThreshold) {
  if (typeof threshold === 'number') validateThreshold(threshold)
  else if (threshold !== null && (threshold !== 'never' || target.kind !== 'tab')) throw new Error('闲置规则无效。')
  const id = ruleId(target)
  const snoozedUntil = state.idleRules.get(id)?.snoozedUntil
  if (threshold === null && !snoozedUntil) state.idleRules.delete(id)
  else state.idleRules.set(id, { id, threshold, snoozedUntil })
}

export function snoozeIdleTab(state: Library, tabId: string, now: number) {
  const id = ruleId({ kind: 'tab', id: tabId })
  state.idleRules.set(id, { id, threshold: state.idleRules.get(id)?.threshold ?? null, snoozedUntil: now + 60 * minute })
}

export function idleGraceUntil(state: Library, sessionStartedAt: number) {
  return Math.max(sessionStartedAt, state.idleSettings.enabledAt ?? 0) + state.idleSettings.graceMinutes * minute
}

export function inspectIdleTab(
  state: Library,
  tab: LogicalTab,
  native: NativeTab | undefined,
  epoch: string,
  now: number,
  graceUntil: number,
  checkingOwnIntent = false,
): IdleTabView {
  const tabRule = state.idleRules.get(ruleId({ kind: 'tab', id: tab.id }))
  const threshold = tabRule?.threshold ?? null
  const mapping = state.deviceTabs.get(tab.id)
  const lastUsedAt = native && mapping ? tabIdleTimes(native, mapping, now).lastUsedAt : mapping?.lastUsedAt
  const view: IdleTabView = { threshold, lastUsedAt: lastUsedAt || undefined }
  const protect = (protection: string) => ({ ...view, protection })

  if (!state.idleSettings.enabled) return protect('自动收纳已关闭')
  if (tab.deletionId || !native || !mapping || mapping.status !== 'OPEN' || mapping.epoch !== epoch
    || mapping.windowId !== native.windowId || mapping.nativeId !== native.id || native.incognito
    || !isWebTab(native) || native.url !== tab.url) return protect('等待核对本机页面')
  if (tab.groupId ? observedNativeGroup(state, mapping, tab.groupId, epoch) !== native.groupId : native.groupId !== noGroup) {
    return protect('等待核对标签组')
  }
  if (native.active) return protect('活动页受保护')
  if (native.pinned) return protect('固定页受保护')
  if (native.audible) return protect('发声页受保护')
  if (native.status !== 'complete' || native.pendingUrl) return protect('页面正在加载或导航')
  if (!checkingOwnIntent && state.closeIntents.has(`${epoch}:${native.id}`)) return protect('关闭待核对')
  if (!tab.groupId && !state.idleSettings.includeUngrouped) return protect('未分组页已排除')
  const host = normalizeHost(new URL(tab.url).hostname)
  if (state.idleSettings.excludedDomains.some((domain) => host === domain || host.endsWith(`.${domain}`))) {
    return protect('域名已排除')
  }
  if (threshold === 'never') return protect('永不自动收纳')
  if (!lastUsedAt) return protect('等待记录使用时间')
  const groupThreshold = tab.groupId ? state.idleRules.get(ruleId({ kind: 'group', id: tab.groupId }))?.threshold : undefined
  const minutes = threshold ?? (typeof groupThreshold === 'number' ? groupThreshold : state.idleSettings.thresholdMinutes)
  return { ...view, eligibleAt: Math.max(lastUsedAt + minutes * minute, tabRule?.snoozedUntil ?? 0, graceUntil) }
}
