import type { LogicalGroup, LogicalTab } from '../library-model'
import type { Change, SharedRecord, Snapshot } from '../sync-model'
import { copyLibrary, saveLibrary, type Library, type TrashRecord } from './library-db'
import { getLiveTabs } from './live-tabs'
import { mappedGroup } from './reconcile'
import { restoreTabs } from './restore'
import { optimistic, recordKey, seedOutbox } from './sync-project'

export function applySnapshot(state: Library, snapshot: Snapshot) {
  const old = state.sync!
  if (old.credentials.libraryId !== snapshot.libraryId) throw new Error('服务器资料库已变化，请重新配对。')
  const changedGeneration = old.generation !== undefined && old.generation !== snapshot.generation
    || (old.cursor !== null && (old.cursor > snapshot.seq || (!old.generation && snapshot.restored)))
  const sync = {
    ...old, generation: snapshot.generation, cursor: snapshot.seq,
    pendingOpens: changedGeneration ? [] : old.pendingOpens,
    recoveryOutbox: changedGeneration ? [...(old.recoveryOutbox ?? []), ...old.outbox] : old.recoveryOutbox,
    shadow: Object.fromEntries(snapshot.records.map((record) => [recordKey(record.kind, record.id), record])),
    conflicts: Object.fromEntries(snapshot.conflicts.map((conflict) => [conflict.id, conflict])),
    outbox: changedGeneration ? [] : [...old.outbox],
  }
  if (old.cursor === null && old.uploadExisting) seedOutbox(state, sync)
  state.sync = sync
  materialize(state, old.shadow)
}

export function applyChanges(state: Library, changes: Change[], openGroups: ReadonlySet<string>) {
  const old = state.sync!
  const sync = { ...old, shadow: { ...old.shadow }, conflicts: { ...old.conflicts }, pendingOpens: [...old.pendingOpens] }
  const received = new Set<string>()
  for (const change of changes) {
    if (change.seq <= (sync.cursor ?? 0)) continue
    if (change.seq !== (sync.cursor ?? 0) + 1) throw new Error('同步游标不连续，需要重新读取资料库。')
    sync.cursor = change.seq
    if (change.deviceId === sync.credentials.deviceId) received.add(change.opId)
    for (const record of change.records ?? []) {
      const key = recordKey(record.kind, record.id)
      const parent = record.fields.groupId
      if (!sync.shadow[key] && !state.tabs.has(record.id) && record.kind === 'tab' && !record.deletionId
        && !change.historical && typeof parent === 'string' && openGroups.has(parent) && sync.autoOpen
        && change.deviceId !== sync.credentials.deviceId) {
        sync.pendingOpens.push(record.id)
      }
      sync.shadow[key] = record
    }
    if (change.conflict) sync.conflicts[change.conflict.id] = change.conflict
    if (change.resolved) delete sync.conflicts[change.resolved]
  }
  sync.outbox = sync.outbox.filter((op) => !received.has(op.id))
  state.sync = sync
  materialize(state, old.shadow)
}

export function materialize(state: Library, former: Record<string, SharedRecord>) {
  const sync = state.sync!
  const records = optimistic(sync)
  const trash = new Map<string, TrashRecord>()
  const formerTrash = new Set(Object.values(former).flatMap((record) => record.deletionId ? [record.deletionId] : []))

  for (const record of Object.values(records)) {
    const { id, kind, fields, deletionId } = record
    if (kind === 'settings') {
      state.idleSettings = { ...state.idleSettings, ...fields }
      continue
    }
    if (kind === 'rule') {
      const threshold = fields.threshold as number | 'never' | null
      const snoozedUntil = state.idleRules.get(id)?.snoozedUntil
      if (threshold !== null || snoozedUntil) state.idleRules.set(id, { id, threshold, snoozedUntil })
      else state.idleRules.delete(id)
      continue
    }
    // Incomplete optimistic patches with a missing server target stay in the local library.
    if (kind === 'group' && typeof fields.color !== 'string'
      || kind === 'tab' && typeof fields.url !== 'string') continue
    const expired = deletionId && record.expiresAt && Date.now() >= record.expiresAt
      && !state.trash.has(deletionId) && !state.deviceTabs.get(id)?.nativeId
    if (expired) continue
    const entry = deletionId ? trash.get(deletionId) ?? {
      id: deletionId, tabs: [], targets: state.trash.get(deletionId)?.targets ?? [],
      deletedAt: record.deletedAt ?? state.trash.get(deletionId)?.deletedAt ?? Date.now(),
      expiresAt: record.expiresAt ?? state.trash.get(deletionId)?.expiresAt ?? Date.now(),
    } : undefined

    if (kind === 'group') {
      const group: LogicalGroup = {
        id, ...fields as Pick<LogicalGroup, 'order' | 'title' | 'color'>,
        collapsed: state.groups.get(id)?.collapsed ?? false,
      }
      state.groups.set(id, { ...group, deletionId })
      if (entry) entry.group = group
    } else {
      const tab: LogicalTab = {
        id, ...fields as Pick<LogicalTab, 'order' | 'title' | 'url' | 'groupId'>,
        lastAccessed: state.tabs.get(id)?.lastAccessed ?? null,
      }
      state.tabs.set(id, { ...tab, deletionId })
      if (entry) entry.tabs.push(tab)
    }
    if (entry) trash.set(entry.id, entry)
  }
  for (const entry of state.trash.values()) {
    if (trash.has(entry.id)) continue
    const active = entry.group ? records[recordKey('group', entry.group.id)] : records[recordKey('tab', entry.tabs[0].id)]
    if (formerTrash.has(entry.id) || active) state.trash.delete(entry.id)
  }
  for (const entry of trash.values()) state.trash.set(entry.id, entry)
}

export async function applyNative(state: Library, epoch: string) {
  let previous = copyLibrary(state)
  const checkpoint = async () => {
    await saveLibrary(previous, state, false)
    previous = copyLibrary(state)
  }
  const live = await getLiveTabs()
  for (const link of state.deviceGroups.values()) {
    const current = state.groups.get(link.id)
    const actual = mappedGroup(state, live, epoch, link.id)
    if (!actual || !current || current.deletionId || !link.observed || link.configure) continue
    if (actual.color !== link.observed.color || (actual.title ?? '') !== link.observed.title) continue
    if (actual.color === current.color && (actual.title ?? '') === current.title) continue
    try {
      const update = await chrome.tabGroups.update(actual.id, { title: current.title, color: current.color })
      state.deviceGroups.set(link.id, { ...link, observed: { ...link.observed, title: update?.title ?? current.title, color: update?.color ?? current.color } })
      await checkpoint()
    } catch {
      // Chrome may have closed the native group in the meantime. Its shared record stays intact.
    }
  }

  const sync = state.sync!
  for (const id of sync.pendingOpens) {
    const tab = state.tabs.get(id)
    if (!sync.autoOpen || !tab?.groupId || tab.deletionId || !mappedGroup(state, live, epoch, tab.groupId)) continue
    const current = state.deviceTabs.get(id)
    if (current?.status === 'OPEN' && current.epoch === epoch) continue
    try {
      await restoreTabs(state, [tab], epoch, undefined, checkpoint)
    } catch {
      // The saved page can still be opened from the sidebar.
    }
  }
  if (sync.pendingOpens.length) {
    state.sync = { ...sync, pendingOpens: [] }
    await checkpoint()
  }
}
