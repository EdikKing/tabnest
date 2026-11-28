import type { LogicalTab } from '../library-model'
import type { DavRecord, Records } from '../webdav-model'
import type { Library, TrashRecord } from './library-db'
import { compactRecords } from './webdav-merge'

function groupRecord({ id, title, color, order }: NonNullable<TrashRecord['group']>): DavRecord {
  return { id, kind: 'group', fields: { title, color, order: Math.max(0, order) } }
}

function tabRecord({ id, title, url, order, groupId }: TrashRecord['tabs'][number]): DavRecord {
  return { id, kind: 'tab', fields: { title, url, order: Math.max(0, order), groupId } }
}

export function captureTombstones(previous: Library, current: Library) {
  let tombstones = current.webdav.tombstones
  function write(record: DavRecord | undefined, id: string) {
    if (tombstones === current.webdav.tombstones) tombstones = { ...tombstones }
    if (record) tombstones[id] = record
    else delete tombstones[id]
  }
  for (const item of current.trash.values()) {
    if (previous.trash.has(item.id)) continue
    const removed = { id: item.id, at: item.deletedAt, expires: item.expiresAt }
    if (item.group) write({ ...groupRecord(item.group), removed }, item.group.id)
    for (const tab of item.tabs) write({ ...tabRecord(tab), removed }, tab.id)
  }
  for (const [id, marker] of Object.entries(tombstones)) {
    const item = marker?.kind === 'group' ? current.groups.get(id) : current.tabs.get(id)
    if (item && !item.deletionId) write(undefined, id)
  }
  if (tombstones !== current.webdav.tombstones) current.webdav = { ...current.webdav, tombstones }
}

export function projectRecords(state: Library): Records {
  const records: Records = { ...state.webdav.aliases, ...state.webdav.tombstones }
  // Retain explicit deletes recorded by the library before WebDAV was enabled.
  for (const item of state.trash.values()) {
    const removed = { id: item.id, at: item.deletedAt, expires: item.expiresAt }
    if (item.group && !records[item.group.id]) records[item.group.id] = { ...groupRecord(item.group), removed }
    for (const tab of item.tabs) if (!records[tab.id]) records[tab.id] = { ...tabRecord(tab), removed }
  }
  for (const group of state.groups.values()) if (!group.deletionId) records[group.id] = groupRecord(group)
  for (const tab of state.tabs.values()) {
    if (tab.deletionId) continue
    const validParent = tab.groupId && state.groups.get(tab.groupId)
    records[tab.id] = tabRecord(validParent && !validParent.deletionId ? tab : { ...tab, groupId: null })
  }
  return records
}

function reuseAssociations(state: Library, aliases: Records) {
  for (const alias of Object.values(aliases)) {
    if (!alias?.mergedInto) continue
    const { id, mergedInto: target } = alias
    if (alias.kind === 'group') {
      const link = state.deviceGroups.get(id)
      if (link && !state.deviceGroups.has(target)) state.deviceGroups.set(target, { ...link, id: target })
      const saved = state.groups.get(id)
      if (saved && !state.groups.has(target)) state.groups.set(target, { ...saved, id: target })
      state.deviceGroups.delete(id)
      state.groups.delete(id)
    } else {
      const link = state.deviceTabs.get(id)
      const existing = state.deviceTabs.get(target)
      if (link && (!existing || (link.nativeId !== undefined && existing.nativeId === undefined))) {
        state.deviceTabs.set(target, { ...link, id: target })
      }
      const saved = state.tabs.get(id)
      if (saved && !state.tabs.has(target)) state.tabs.set(target, { ...saved, id: target })
      state.deviceTabs.delete(id)
      state.tabs.delete(id)
    }
    const oldRule = `${alias.kind}:${id}`
    const newRule = `${alias.kind}:${target}`
    const rule = state.idleRules.get(oldRule)
    if (rule && !state.idleRules.has(newRule)) state.idleRules.set(newRule, { ...rule, id: newRule })
    state.idleRules.delete(oldRule)
  }

  for (const link of state.deviceTabs.values()) {
    const observed = link.observed
    const groupId = observed?.groupId && aliases[observed.groupId]?.mergedInto
    if (observed && groupId) state.deviceTabs.set(link.id, { ...link, observed: { ...observed, groupId } })
  }
  for (const intent of state.closeIntents.values()) {
    const target = aliases[intent.tabId]?.mergedInto
    if (target && state.deviceTabs.get(target)?.nativeId === intent.nativeId) {
      state.closeIntents.set(intent.id, { ...intent, tabId: target })
    }
  }
  for (const entry of state.idleHistory.values()) {
    const tabId = aliases[entry.tabId]?.mergedInto
    if (tabId) state.idleHistory.set(entry.id, { ...entry, tabId })
  }
}

export function deduplicateLocalTabs(state: Library, original: ReadonlyMap<string, LogicalTab>) {
  const byUrl = new Map<string, LogicalTab[]>()
  for (const tab of state.tabs.values()) {
    if (tab.deletionId) continue
    const bucket = byUrl.get(tab.url) ?? []
    bucket.push(tab)
    byUrl.set(tab.url, bucket)
  }
  const aliases: Records = {}
  const alreadySaved = (tab: LogicalTab) => Number(original.get(tab.id)?.url === tab.url)
  for (const tabs of byUrl.values()) {
    if (tabs.length < 2 || tabs.some((tab) => state.deviceTabs.get(tab.id)?.status === 'PENDING_RESTORE')) continue
    const [keeper, ...duplicates] = tabs.sort((a, b) => Number(!a.groupId) - Number(!b.groupId)
      || alreadySaved(b) - alreadySaved(a) || a.order - b.order || a.id.localeCompare(b.id))
    for (const tab of duplicates) aliases[tab.id] = { ...tabRecord(tab), mergedInto: keeper.id }
  }
  if (Object.keys(aliases).length) reuseAssociations(state, aliases)
}

export function materializeDav(state: Library, records: Records) {
  const tombstones: Records = {}
  const aliases = Object.fromEntries(Object.entries(records).filter(([, record]) => record?.mergedInto))
  reuseAssociations(state, aliases)
  const trash = new Map<string, TrashRecord>()
  const now = Date.now()
  for (const record of Object.values(records)) {
    if (!record || record.mergedInto) continue
    const { id, removed, fields } = record
    if (removed) tombstones[id] = record
    const mapped = record.kind === 'group' ? state.deviceGroups.has(id) : state.deviceTabs.get(id)?.nativeId !== undefined
    if (removed && removed.expires <= now && !mapped
      && !state.trash.has(removed.id)) {
      if (record.kind === 'group') state.groups.delete(id)
      else state.tabs.delete(id)
      continue
    }
    const entry = removed ? trash.get(removed.id) ?? {
      id: removed.id, deletedAt: removed.at, expiresAt: removed.expires, targets: [], tabs: [],
    } : undefined
    let hasFields = false
    if (record.kind === 'group') {
      const previous = state.groups.get(id)
      const data = record.fields ?? previous
      if (data) {
        const group = { id, title: data.title, color: data.color, order: data.order, collapsed: previous?.collapsed ?? false }
        state.groups.set(id, { ...group, deletionId: removed?.id })
        if (entry) entry.group = group
        hasFields = true
      }
    } else {
      const previous = state.tabs.get(id)
      const data = record.fields ?? previous
      if (data) {
        const tab = { id, title: data.title, url: data.url, order: data.order, groupId: data.groupId,
          lastAccessed: previous?.lastAccessed ?? null }
        state.tabs.set(id, { ...tab, deletionId: removed?.id })
        if (entry) {
          entry.tabs.push(tab)
          const previousTrash = state.trash.get(previous?.deletionId ?? entry.id)
          for (const target of previousTrash?.targets ?? []) {
            if (target.tabId === id) entry.targets.push(target)
          }
        }
        hasFields = true
      }
    }
    if (entry && hasFields) trash.set(entry.id, entry)
  }
  for (const item of state.trash.values()) {
    if (!trash.has(item.id) && (item.group ? records[item.group.id] : item.tabs.some(tab => records[tab.id]))) {
      state.trash.delete(item.id)
    }
  }
  for (const item of trash.values()) state.trash.set(item.id, item)
  state.webdav = { ...state.webdav, aliases, tombstones: compactRecords(tombstones, now) }
}
