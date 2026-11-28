import type { LogicalTab } from '../library-model'
import type { Library } from './library-db'
import { getLiveTabs, isWebTab, noGroup, restoreToken, restoreUrl, type NativeTab } from './live-tabs'
import { groupMembers, mappedGroup } from './reconcile'

type Checkpoint = () => Promise<void>

async function placeInSavedOrder(nativeGroupId: number, ids: number[]) {
  for (const [position, id] of ids.entries()) {
    const tabs = (await chrome.tabs.query({ groupId: nativeGroupId })).sort((a, b) => a.index - b.index)
    const managed = tabs.filter((tab) => tab.id !== undefined && ids.includes(tab.id))
    const slot = managed[position]
    if (!slot) throw new Error('原生组成员已变化，请重试恢复。')
    if (slot.id !== id) await chrome.tabs.move(id, { index: slot.index })
  }
  const tabs = (await chrome.tabs.query({ groupId: nativeGroupId })).sort((a, b) => a.index - b.index)
  const managed = tabs.flatMap((tab) => tab.id !== undefined && ids.includes(tab.id) ? [tab.id] : [])
  if (ids.some((id, index) => id !== managed[index])) {
    throw new Error('未能恢复全部成员的顺序，请重试恢复。')
  }
}

export async function restoreTabs(
  state: Library,
  target: LogicalTab[],
  epoch: string,
  preferredWindowId: number | undefined,
  checkpoint: Checkpoint,
) {
  const first = target[0]
  if (!first) return undefined

  const live = await getLiveTabs()
  const group = first.groupId ? state.groups.get(first.groupId) : undefined
  const configuredGroup = group && mappedGroup(state, live, epoch, group.id)
  const groupWindow = configuredGroup?.windowId
  const staged = new Map<string, NativeTab>()
  const markerTabs = new Map<string, NativeTab[]>()
  for (const tab of live.tabs.values()) {
    const token = restoreToken(tab)
    if (token) markerTabs.set(token, [...(markerTabs.get(token) ?? []), tab])
  }
  for (const tab of target) {
    const mapping = state.deviceTabs.get(tab.id)
    if (mapping?.status !== 'PENDING_RESTORE') continue
    const marked = mapping.token ? markerTabs.get(mapping.token) ?? [] : []
    if (marked.length > 1) throw new Error('发现重复的恢复过渡页，请关闭多余过渡页后重试。')
    const bound = mapping.epoch === epoch && mapping.nativeId !== undefined ? live.tabs.get(mapping.nativeId) : undefined
    const native = bound ?? marked[0]
    if (native) staged.set(tab.id, native)
  }

  const stagedGroups = new Set([...staged.values()].map((tab) => tab.groupId).filter((id) => id !== noGroup))
  if (group && stagedGroups.size > 1) throw new Error('待恢复标签已分散到多个组，请核对后重试。')
  const recoveredGroup = group && stagedGroups.size === 1 ? live.groups.get([...stagedGroups][0]) : undefined
  if (configuredGroup && recoveredGroup && configuredGroup.id !== recoveredGroup.id) {
    throw new Error('待恢复标签已被移到其他组，请核对后重试。')
  }
  const stagedWindow = [...staged.values()][0]?.windowId
  const preferred = preferredWindowId !== undefined && live.windowIds.has(preferredWindowId)
    ? preferredWindowId : undefined
  const windowId = groupWindow ?? recoveredGroup?.windowId ?? stagedWindow ?? preferred ?? live.focused ?? [...live.windowIds][0]
  if (windowId === undefined) throw new Error('请先打开一个普通浏览器窗口。')
  if (group && [...staged.values()].some((tab) => tab.windowId !== windowId)) {
    throw new Error('待恢复标签已移至其他窗口，请核对后重试。')
  }

  const failures = new Map<string, string>()
  for (const tab of target) {
    const old = state.deviceTabs.get(tab.id)
    const token = old?.status === 'PENDING_RESTORE' && old.token ? old.token : crypto.randomUUID()
    const existing = staged.get(tab.id)
    const mapping = {
      id: tab.id, epoch, status: 'PENDING_RESTORE' as const, token,
      nativeId: existing?.id, windowId: existing?.windowId ?? windowId,
      openedAt: existing ? old?.openedAt ?? Date.now() : Date.now(), idleBatchId: old?.idleBatchId,
    }
    state.deviceTabs.set(tab.id, mapping)
    await checkpoint()

    if (existing) continue
    try {
      const created = await chrome.tabs.create({ windowId, url: restoreUrl(token), active: false })
      if (created.id === undefined) throw new Error('浏览器未返回标签 ID。')
      staged.set(tab.id, { ...created, id: created.id })
      state.deviceTabs.set(tab.id, { ...mapping, nativeId: created.id, windowId: created.windowId })
      await checkpoint()
    } catch (error) {
      failures.set(tab.id, String(error))
    }
  }

  if (group && staged.size > 0) {
    let nativeGroupId = configuredGroup?.id ?? recoveredGroup?.id
    const stagedIds = [...staged.values()].map((tab) => tab.id) as [number, ...number[]]
    if (nativeGroupId === undefined) {
      nativeGroupId = await chrome.tabs.group({ tabIds: stagedIds, createProperties: { windowId } })
    } else {
      const [firstId, ...otherIds] = [...staged.values()].filter((tab) => tab.groupId !== nativeGroupId).map((tab) => tab.id)
      if (firstId !== undefined) await chrome.tabs.group({ tabIds: [firstId, ...otherIds], groupId: nativeGroupId })
    }
    const configure = !configuredGroup || state.deviceGroups.get(group.id)?.configure === true
    state.deviceGroups.set(group.id, { id: group.id, epoch, nativeId: nativeGroupId, windowId, configure })
    await checkpoint()

    const ids = groupMembers(state, group.id).flatMap((tab) => {
      const id = staged.get(tab.id)?.id
      if (id !== undefined) return [id]
      const mapped = state.deviceTabs.get(tab.id)
      if (mapped?.epoch !== epoch || mapped.status !== 'OPEN' || mapped.nativeId === undefined) return []
      return live.tabs.get(mapped.nativeId)?.groupId === nativeGroupId ? [mapped.nativeId] : []
    })
    await placeInSavedOrder(nativeGroupId, ids)
    if (configure) {
      await chrome.tabGroups.update(nativeGroupId, { title: group.title, color: group.color, collapsed: group.collapsed })
      state.deviceGroups.set(group.id, { id: group.id, epoch, nativeId: nativeGroupId, windowId })
      await checkpoint()
    }
  }

  for (const tab of target) {
    const native = staged.get(tab.id)
    if (!native) continue
    try {
      if (!isWebTab(native)) await chrome.tabs.update(native.id, { url: tab.url })
      const mapping = state.deviceTabs.get(tab.id)!
      state.deviceTabs.set(tab.id, { ...mapping, status: 'OPEN' })
      await checkpoint()
    } catch (error) {
      failures.set(tab.id, String(error))
    }
  }

  if (failures.size) {
    const names = target.filter((tab) => failures.has(tab.id)).map((tab) => tab.title)
    console.warn('TabNest restore errors', [...failures.values()])
    return `${failures.size} 个页面未恢复，可重试：${names.join('、')}`
  }
}
