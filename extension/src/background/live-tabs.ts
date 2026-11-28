import type { DeviceGroup, DeviceTab, Library } from './library-db'

export type NativeTab = chrome.tabs.Tab & { id: number }
type WebTab = NativeTab & { url: string }

const restorePrefix = chrome.runtime.getURL('restore.html') + '#'
export const noGroup = chrome.tabGroups.TAB_GROUP_ID_NONE

export function observedNativeGroup(state: Library, link: DeviceTab, groupId: string, epoch: string) {
  if (link.epoch !== epoch || link.observed?.groupId !== groupId) return undefined
  const primary = state.deviceGroups.get(groupId)
  if (primary?.epoch === epoch && primary.configure) return undefined
  return link.observed.nativeGroupId ?? (primary?.epoch === epoch ? primary.nativeId : undefined)
}

export function restoreUrl(token: string) {
  return restorePrefix + token
}

export function restoreToken(tab: NativeTab) {
  const marker = [tab.url, tab.pendingUrl].find((url) => url?.startsWith(restorePrefix))
  return marker?.slice(restorePrefix.length)
}

export function isWebTab(tab: NativeTab): tab is WebTab {
  return /^https?:\/\//i.test(tab.url ?? '')
}

export function mappedOpenTab(mapping: DeviceTab | undefined, live: LiveTabs, epoch: string) {
  if (mapping?.status !== 'OPEN' || mapping.epoch !== epoch || mapping.nativeId === undefined) return
  const native = live.tabs.get(mapping.nativeId)
  if (native && (isWebTab(native) || (mapping.token && restoreToken(native) === mapping.token))) return native
}

// Chrome clears extension session storage on reload as well as browser restart.
// Keep existing mappings only when current Chrome objects corroborate their identity.
export function reuseLiveMappings(state: Library, live: LiveTabs, epoch: string, closing: ReadonlySet<number>) {
  const verified = new Set<string>()
  const candidates: Array<{ link: DeviceTab; native: NativeTab; group?: DeviceGroup }> = []

  for (const link of state.deviceTabs.values()) {
    if (link.epoch === epoch || !link.observed || link.nativeId === undefined
      || (link.status !== 'OPEN' && link.status !== 'UNMAPPED') || closing.has(link.nativeId)) continue
    const tab = live.tabs.get(link.nativeId)
    if (!tab || !isWebTab(tab) || tab.windowId !== link.windowId || !state.tabs.has(link.id)) continue

    const oldGroup = link.observed.groupId
    if (oldGroup === null) {
      if (tab.groupId === noGroup && tab.url === link.observed.url) candidates.push({ link, native: tab })
      continue
    }
    const group = state.deviceGroups.get(oldGroup)
    if (!group || group.epoch !== link.epoch || group.nativeId !== tab.groupId
      || group.windowId !== tab.windowId || live.groups.get(group.nativeId)?.windowId !== tab.windowId) continue
    candidates.push({ link, native: tab, group })
    if (tab.url === link.observed.url) verified.add(group.id)
  }

  for (const { link, native, group } of candidates) {
    if (group) {
      if (!verified.has(group.id)) continue
      state.deviceGroups.set(group.id, { ...group, epoch })
    }
    state.deviceTabs.set(link.id, { ...link, epoch, nativeId: native.id, status: 'OPEN' })
  }
}

export async function getLiveTabs() {
  const [windows, groups] = await Promise.all([
    chrome.windows.getAll({ populate: true, windowTypes: ['normal'] }),
    chrome.tabGroups.query({}),
  ])
  const normal = windows.filter((window) => !window.incognito && window.id !== undefined)
  const windowIds = new Set(normal.map((window) => window.id!))
  const tabs = normal.flatMap((window) => window.tabs ?? [])
    .filter((tab): tab is NativeTab => !tab.incognito && tab.id !== undefined)
  const webTabs = tabs.filter(isWebTab)
  return {
    windowIds,
    focused: normal.find((window) => window.focused)?.id,
    tabs: new Map(tabs.map((tab) => [tab.id, tab])),
    webTabs,
    groups: new Map(groups.filter((group) => windowIds.has(group.windowId)).map((group) => [group.id, group])),
  }
}

export type LiveTabs = Awaited<ReturnType<typeof getLiveTabs>>
