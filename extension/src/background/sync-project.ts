import type { LogicalGroup, LogicalTab } from '../library-model'
import type { Fields, Operation, RecordKind, SyncState } from '../sync-model'
import type { Library } from './library-db'

export const recordKey = (kind: RecordKind, id: string) => `${kind}/${id}`
const equivalent = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right)

export const groupFields = ({ title, color, order }: LogicalGroup) => ({ title, color, order })
export const tabFields = ({ title, url, order, groupId }: LogicalTab) => ({ title, url, order: Math.max(0, order), groupId })

interface Projected {
  kind: RecordKind
  id: string
  fields: Fields
}

function project(state: Library) {
  const records = new Map<string, Projected>()
  const add = (kind: RecordKind, id: string, fields: Fields) =>
    records.set(recordKey(kind, id), { kind, id, fields })
  for (const group of state.groups.values()) {
    if (!group.deletionId) add('group', group.id, groupFields(group))
  }
  for (const tab of state.tabs.values()) {
    if (!tab.deletionId) add('tab', tab.id, tabFields(tab))
  }
  const { thresholdMinutes, excludedDomains, includeUngrouped } = state.idleSettings
  add('settings', 'idle', { thresholdMinutes, excludedDomains, includeUngrouped })
  for (const rule of state.idleRules.values()) {
    if (rule.threshold !== null) add('rule', rule.id, { threshold: rule.threshold })
  }
  return records
}

export function patch(sync: SyncState, kind: RecordKind, id: string, fields: Fields, create = false): Operation {
  const shadow = sync.shadow[recordKey(kind, id)]
  const base: NonNullable<Operation['base']> = {}
  const after: NonNullable<Operation['after']> = {}
  for (const key of Object.keys(fields)) {
    base[key] = shadow?.revisions[key] ?? 0
    const prior = [...sync.outbox].reverse().find((operation) => operation.kind === kind && operation.entityId === id
      && operation.fields && Object.hasOwn(operation.fields, key))
    if (prior) after[key] = prior.id
  }
  return { id: crypto.randomUUID(), type: create ? 'create' : 'patch', kind, entityId: id, fields, base, after }
}

function tracked(sync: SyncState, kind: RecordKind, id: string) {
  return !!sync.shadow[recordKey(kind, id)]
    || sync.outbox.some((op) => op.kind === kind && op.entityId === id && op.type === 'create')
}

export function seedOutbox(state: Library, sync: SyncState) {
  for (const entry of project(state).values()) {
    if (!tracked(sync, entry.kind, entry.id)) {
      sync.outbox.push(patch(sync, entry.kind, entry.id, entry.fields, true))
    }
  }
}

export function queueLibraryChanges(previous: Library, state: Library) {
  if (!state.sync) return
  const sync = { ...state.sync, outbox: [...state.sync.outbox] }
  const count = sync.outbox.length
  const current = project(state)
  const before = project(previous)
  const restored = new Set<string>()
  for (const entry of previous.trash.values()) {
    if (state.trash.has(entry.id)) continue
    const kind = entry.group ? 'group' : 'tab'
    const id = entry.group?.id ?? entry.tabs[0].id
    const key = recordKey(kind, id)
    if (!current.has(key) || !tracked(sync, kind, id)) continue
    sync.outbox.push({ id: crypto.randomUUID(), type: 'restore', kind, entityId: id, deletionId: entry.id })
    restored.add(key)
    for (const tab of entry.tabs) restored.add(recordKey('tab', tab.id))
  }
  for (const [key, record] of current) {
    if (restored.has(key)) continue
    const { kind, id, fields } = record
    const old = before.get(key)
    if (old && equivalent(old.fields, fields)) continue
    const exists = tracked(sync, kind, id)
    if (kind === 'tab' && typeof fields.groupId === 'string' && !tracked(sync, 'group', fields.groupId)) continue
    if (kind === 'rule') {
      const [targetKind, targetId] = id.split(':') as ['group' | 'tab', string]
      if (!tracked(sync, targetKind, targetId)) continue
    }
    // Existing records left on this device during pairing stay private.
    if (!exists && kind !== 'settings' && (old || (kind === 'group' && previous.groups.get(id)?.deletionId)
      || (kind === 'tab' && previous.tabs.get(id)?.deletionId))) continue
    const changes = Object.fromEntries(Object.entries(fields).filter(([field, value]) =>
      !exists || !old || !equivalent(value, old.fields[field])))
    if (Object.keys(changes).length) sync.outbox.push(patch(sync, kind, id, changes, !exists))
  }
  for (const [key, rule] of before) {
    if (rule.kind === 'rule' && !current.has(key) && tracked(sync, 'rule', rule.id)) {
      sync.outbox.push(patch(sync, 'rule', rule.id, { threshold: null }))
    }
  }
  for (const entry of state.trash.values()) {
    if (previous.trash.has(entry.id)) continue
    const kind = entry.group ? 'group' : 'tab'
    const id = entry.group?.id ?? entry.tabs[0].id
    if (!tracked(sync, kind, id)) continue
    const members = entry.tabs.filter((tab) => tracked(sync, 'tab', tab.id)).map((tab) => tab.id)
    sync.outbox.push({ id: entry.id, type: 'delete', kind, entityId: id, members,
      retentionDays: state.settings.retentionDays })
  }
  if (count !== sync.outbox.length) state.sync = sync
}

export function optimistic(sync: SyncState) {
  const records = { ...sync.shadow }
  for (const op of sync.outbox) {
    const key = recordKey(op.kind, op.entityId)
    const record = records[key]
    if (op.fields && !record?.deletionId) {
      records[key] = { ...(record ?? { kind: op.kind, id: op.entityId, revisions: {} }),
        fields: { ...record?.fields, ...op.fields } }
    }
    if (op.type === 'delete' && record && !record.deletionId) {
      for (const target of [key, ...(op.members ?? []).map((id) => recordKey('tab', id))]) {
        if (records[target]) records[target] = { ...records[target], deletionId: op.id }
      }
    }
    if (op.type === 'restore') {
      for (const [key, item] of Object.entries(records)) {
        if (item.deletionId === op.deletionId) records[key] = { ...item, deletionId: undefined }
      }
    }
  }
  return records
}
