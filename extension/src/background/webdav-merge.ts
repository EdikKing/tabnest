import type { DavChoice, DavConflict, DavFile, DavRecord, Records } from '../webdav-model'

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i
const colors = new Set(['grey', 'blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan', 'orange'])
const groupFields = ['title', 'color', 'order'] as const
const tabFields = ['title', 'url', 'order', 'groupId'] as const

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('云端资料格式无效。')
  return value as Record<string, unknown>
}

function id(value: unknown): string {
  if (typeof value !== 'string' || !uuid.test(value)) throw new Error('云端资料含有无效的记录标识。')
  return value
}

function order(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error('云端资料排序无效。')
  return value
}

function time(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > 8.64e15) {
    throw new Error('云端删除记录时间无效。')
  }
  return value
}

function parseRecord(key: string, value: unknown): DavRecord {
  const raw = object(value)
  const itemId = id(raw.id)
  if (itemId !== key) throw new Error('云端资料记录标识不匹配。')
  const removed = raw.removed === undefined ? undefined : object(raw.removed)
  const deletion = removed ? { id: id(removed.id), at: time(removed.at), expires: time(removed.expires) } : undefined
  if (deletion && deletion.expires < deletion.at) throw new Error('云端删除记录时间无效。')
  const fields = raw.fields === undefined ? undefined : object(raw.fields)
  if ((!fields && !deletion) || (fields && typeof fields.title !== 'string')) throw new Error('云端资料缺少记录字段。')
  const mergedInto = raw.mergedInto === undefined ? undefined : id(raw.mergedInto)
  if (mergedInto && (deletion || !fields)) throw new Error('云端资料含有无效的合并记录。')
  const metadata = { id: itemId, removed: deletion, mergedInto }
  if (raw.kind === 'group') {
    if (!fields) return { ...metadata, kind: 'group' }
    if (!colors.has(fields.color as string)) throw new Error('云端标签组颜色无效。')
    return { ...metadata, kind: 'group', fields: {
      title: fields.title as string, color: fields.color as chrome.tabGroups.TabGroup['color'], order: order(fields.order),
    } }
  }
  if (raw.kind === 'tab') {
    if (!fields) return { ...metadata, kind: 'tab' }
    let url: URL
    try {
      if (typeof fields.url !== 'string') throw new Error()
      url = new URL(fields.url)
      if (!['https:', 'http:'].includes(url.protocol)) throw new Error()
    } catch {
      throw new Error('云端资料含有无效的标签网址。')
    }
    return { ...metadata, kind: 'tab', fields: {
      title: fields.title as string, url: fields.url as string, order: order(fields.order),
      groupId: fields.groupId === null ? null : id(fields.groupId),
    } }
  }
  throw new Error('云端资料含有不支持的记录。')
}

export function parseFile(text: string): DavFile {
  const raw = object(JSON.parse(text))
  if (raw.version !== 1 && raw.version !== 2) throw new Error('云端资料格式版本不受支持。请检查所有设备的扩展版本。')
  const records: Records = {}
  for (const [key, value] of Object.entries(object(raw.records))) {
    records[id(key)] = parseRecord(key, value)
  }
  for (const record of Object.values(records)) {
    if (record?.mergedInto) {
      const target = records[record.mergedInto]
      if (raw.version !== 2 || target?.kind !== record.kind || target.mergedInto) {
        throw new Error('云端资料含有无效的合并记录。')
      }
      continue
    }
    if (record?.kind !== 'tab' || record.removed || !record.fields?.groupId) continue
    const parent = records[record.fields.groupId]
    if (parent?.kind !== 'group' || parent.removed || parent.mergedInto) throw new Error('云端资料含有无效的标签组归属。')
  }
  return { version: raw.version, libraryId: id(raw.libraryId), commit: id(raw.commit), records }
}

const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right)
const shape = (record: DavRecord | undefined) => record && [
  record.kind, record.mergedInto ?? null, record.removed ? [record.removed.id, record.removed.at, record.removed.expires] : null,
  record.fields && (record.kind === 'group'
    ? [record.fields.title, record.fields.color, record.fields.order]
    : [record.fields.title, record.fields.url, record.fields.order, record.fields.groupId]),
]
const meaning = (record: DavRecord | undefined) => record?.removed ? shape({ ...record, fields: undefined }) : shape(record)
export const equalRecord = (left: DavRecord | undefined, right: DavRecord | undefined) => same(shape(left), shape(right))

export function equalRecords(left: Records, right: Records) {
  const keys = Object.keys(left)
  return keys.length === Object.keys(right).length && keys.every(key => equalRecord(left[key], right[key]))
}

export function compactRecords(records: Records, now: number): Records {
  return Object.fromEntries(Object.entries(records).map(([key, record]) => [
    key, record?.removed && record.removed.expires <= now ? { ...record, fields: undefined } : record,
  ]))
}

export function mergeRecords(base: Records, local: Records, cloud: Records, choices: Partial<Record<string, DavChoice>>) {
  const records: Records = {}
  const conflicts: DavConflict[] = []
  const keys = [...new Set([...Object.keys(base), ...Object.keys(local), ...Object.keys(cloud)])].sort()

  function choose<T>(id: string, title: string, field: string, left: T, right: T, evidence: unknown): T {
    const key = `${id}/${field}`
    const signature = JSON.stringify(evidence)
    const choice = choices[key]
    if (choice?.signature === signature) return choice.use === 'local' ? left : right
    conflicts.push({ key, title, field, signature, local: left, cloud: right })
    return left
  }

  for (const key of keys) {
    const old = base[key]
    // Only an explicit deletion marker can remove a known record.
    const left = local[key] ?? old
    const right = cloud[key] ?? old
    if (!left || !right) {
      records[key] = left ?? right
      continue
    }
    if (same(meaning(left), meaning(right))) {
      records[key] = left.fields ? left : right
      continue
    }
    if (same(meaning(left), meaning(old))) {
      records[key] = right
      continue
    }
    if (same(meaning(right), meaning(old))) {
      records[key] = left
      continue
    }
    if (left.kind === right.kind && left.removed && right.removed) {
      // Both devices deleted the record. Preserve the longer recovery window,
      // or keep the existing cloud batch when both deadlines match.
      records[key] = left.removed.expires > right.removed.expires ? left : right
      continue
    }

    const title = left.fields?.title || right.fields?.title || '保存记录'
    if (!old || left.removed || right.removed || old.removed || left.kind !== right.kind || left.kind !== old.kind) {
      records[key] = choose(key, title, 'record', left, right, [meaning(old), meaning(left), meaning(right)])
      continue
    }
    const names = left.kind === 'group' ? groupFields : tabFields
    const a = left.fields as unknown as Record<string, unknown>
    const b = right.fields as unknown as Record<string, unknown>
    const ancestor = old.fields as unknown as Record<string, unknown>
    const fields = Object.fromEntries(names.map((name) => {
      const x = a[name]
      const y = b[name]
      const previous = ancestor[name]
      const value = same(x, y) || same(y, previous) ? x
        : same(x, previous) ? y : choose(key, title, name, x, y, [previous, x, y])
      return [name, value]
    }))
    records[key] = { id: key, kind: left.kind, fields } as DavRecord
  }

  const orphanGroups = new Map<string, string[]>()
  for (const record of Object.values(records)) {
    if (record?.kind !== 'tab' || record.removed || !record.fields?.groupId) continue
    const parentId = record.fields.groupId
    const parent = records[parentId]
    if (parent?.kind === 'group' && !parent.removed) continue
    const members = orphanGroups.get(parentId) ?? []
    members.push(record.id)
    orphanGroups.set(parentId, members)
  }
  for (const [parentId, members] of orphanGroups) {
    const left = local[parentId] ?? base[parentId]
    const right = cloud[parentId] ?? base[parentId]
    if (!!left?.removed !== !!right?.removed) {
      const chosen = choose(parentId, left?.fields?.title || right?.fields?.title || '标签组',
        'members', left, right, [meaning(left), meaning(right), members])
      if (chosen) records[parentId] = chosen
    }
    if (!records[parentId] || records[parentId]?.removed) {
      for (const id of members) {
        const tab = records[id]
        if (tab?.kind === 'tab' && tab.fields) records[id] = { ...tab, fields: { ...tab.fields, groupId: null } }
      }
    }
  }
  return { records, conflicts }
}
