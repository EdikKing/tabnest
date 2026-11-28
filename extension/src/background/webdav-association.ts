import type { DavChoice, DavConflict, DavRecord, Records } from '../webdav-model'
import { equalRecord, mergeRecords } from './webdav-merge'

function reparent(record: DavRecord, aliases: Records): DavRecord {
  if (record.kind !== 'tab' || !record.fields?.groupId) return record
  const groupId = aliases[record.fields.groupId]?.mergedInto
  return groupId ? { ...record, fields: { ...record.fields, groupId } } : record
}

function canonicalRecords(records: Records, aliases: Records): Records {
  return Object.fromEntries(Object.entries(records).flatMap(([id, record]) =>
    record && !record.mergedInto && !aliases[id] ? [[id, reparent(record, aliases)]] : []))
}

function applyOfflineEdits(base: Records, local: Records, cloud: Records, aliases: Records,
  choices: Partial<Record<string, DavChoice>>, ancestor: Records, current: Records) {
  const conflicts: DavConflict[] = []
  for (const alias of Object.values(aliases)) {
    if (!alias?.mergedInto) continue
    const old = base[alias.id]
    const stale = local[alias.id]
    if (!stale || stale.mergedInto) continue
    const origin = reparent(old && !old.mergedInto ? old : alias, aliases)
    const edited = reparent(stale, aliases)
    const targetId = alias.mergedInto
    const remote = cloud[targetId]
    if (!remote) continue
    const fields = Object.fromEntries(Object.entries(edited.fields ?? {}).filter(([field, value]) =>
      field !== 'order' && value !== (origin.fields as Record<string, unknown> | undefined)?.[field]))
    if (!Object.keys(fields).length && edited.removed?.id === origin.removed?.id) continue

    const key = `${alias.id}/merged`
    const signature = JSON.stringify([origin, edited, remote])
    const choice = choices[key]
    if (choice?.signature !== signature) {
      conflicts.push({ key, signature, title: edited.fields?.title || remote.fields?.title || '保存记录',
        field: 'merged', local: edited, cloud: remote })
      continue
    }
    if (choice.use === 'local') {
      const target = current[targetId] ?? remote
      const targetFields = target.fields ?? reparent(alias, aliases).fields
      ancestor[targetId] ??= remote
      current[targetId] = { ...target, removed: edited.removed,
        fields: { ...targetFields, ...fields } } as DavRecord
    }
  }
  return conflicts
}

function consolidate(staged: Records, cloud: Records): Records {
  const records = { ...staged }
  const redirects: Records = {}
  const cloudPriority = (record: DavRecord) => cloud[record.id] && !cloud[record.id]?.mergedInto && !cloud[record.id]?.removed ? 0 : 1
  const order = (a: DavRecord, b: DavRecord) => cloudPriority(a) - cloudPriority(b)
    || (a.fields?.order ?? 0) - (b.fields?.order ?? 0) || a.id.localeCompare(b.id)

  const groups = new Map<string, string>()
  for (const group of Object.values(records).filter((item) => item?.kind === 'group').sort(order)) {
    if (!group || group.removed || group.mergedInto || !group.fields?.title.trim()) continue
    const target = groups.get(group.fields.title)
    if (!target) groups.set(group.fields.title, group.id)
    else redirects[group.id] = records[group.id] = { ...group, mergedInto: target }
  }

  const tabs = new Map<string, string>()
  const activeTabs = Object.values(records).filter((item): item is DavRecord & { kind: 'tab' } =>
    item?.kind === 'tab' && !!item.fields && !item.removed && !item.mergedInto)
  const ungrouped = (item: typeof activeTabs[number]) => Number(!item.fields?.groupId)
  const moving = (item: typeof activeTabs[number]) => Number(!!item.fields?.groupId && !!redirects[item.fields.groupId])
  for (const original of activeTabs.sort((a, b) => ungrouped(a) - ungrouped(b) || moving(a) - moving(b) || order(a, b))) {
    const tab = reparent(original, redirects)
    if (tab.kind !== 'tab' || !tab.fields) continue
    const key = tab.fields.url
    const target = tabs.get(key)
    if (target) redirects[tab.id] = records[tab.id] = { ...original, mergedInto: target }
    else {
      tabs.set(key, tab.id)
      records[tab.id] = tab
    }
  }
  for (const record of Object.values(records)) {
    if (record?.mergedInto && redirects[record.mergedInto]?.mergedInto) {
      records[record.id] = { ...record, mergedInto: redirects[record.mergedInto]?.mergedInto }
    }
  }
  return records
}

export function mergeDavLibrary(base: Records, local: Records, cloud: Records, choices: Partial<Record<string, DavChoice>>) {
  const aliases = Object.fromEntries(Object.entries(cloud).filter(([, record]) => record?.mergedInto))
  const ancestor = canonicalRecords(base, aliases)
  const current = canonicalRecords(local, aliases)
  const offlineConflicts = applyOfflineEdits(base, local, cloud, aliases, choices, ancestor, current)
  if (offlineConflicts.length) return { staged: {}, records: {}, conflicts: offlineConflicts }
  const result = mergeRecords(ancestor, current, canonicalRecords(cloud, aliases), choices)
  const staged = { ...result.records, ...aliases }
  return { staged, records: consolidate(staged, cloud), conflicts: result.conflicts }
}
