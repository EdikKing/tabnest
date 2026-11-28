export interface LogicalGroup {
  id: string
  title: string
  color: chrome.tabGroups.TabGroup['color']
  collapsed: boolean
  order: number
  deletionId?: string
}

export interface LogicalTab {
  id: string
  groupId: string | null
  url: string
  title: string
  order: number
  lastAccessed: number | null
  deletionId?: string
}

export type TabStatus = 'OPEN' | 'PARKED' | 'UNMAPPED' | 'PENDING_RESTORE'
export type CloseReason = 'AUTO_IDLE' | 'EXTENSION_ARCHIVE' | 'EXTENSION_GROUP_ARCHIVE' | 'EXTENSION_DELETE' | 'WINDOW_CLOSE' | 'GROUPED_CLOSE' | 'UNKNOWN'

export type IdleThreshold = number | 'never' | null

export interface IdleSettings {
  enabled: boolean
  thresholdMinutes: number
  graceMinutes: number
  maxPerBatch: number
  includeUngrouped: boolean
  excludedDomains: string[]
}

export interface IdleTabView {
  threshold: IdleThreshold
  lastUsedAt?: number
  eligibleAt?: number
  protection?: string
}

export interface IdleBatchView {
  id: string
  at: number
  tabs: Array<{ id: string; title: string; restorable: boolean }>
}

export interface SavedTab extends LogicalTab {
  status: 'OPEN' | 'PARKED'
  nativeId?: number
  reviewAt?: number
  closeReason?: CloseReason
  closePending?: boolean
  syncedUrlPending?: boolean
  idle: IdleTabView
}

export const needsCloseReview = (tab: { status: TabStatus; reviewAt?: number }) =>
  tab.status === 'PARKED' && tab.reviewAt !== undefined

export interface SavedGroup extends LogicalGroup {
  nativeId?: number
  tabs: SavedTab[]
  idleThreshold: number | null
}

interface Candidate {
  nativeId: number
  title: string
  windowId: number
  matches: { id: string; title: string; tabCount?: number }[]
}

export interface LibraryView {
  preview: boolean
  groups: SavedGroup[]
  ungrouped: SavedTab[]
  candidates: (Candidate & { kind: 'group' | 'tab' })[]
  trash: TrashItem[]
  settings: DeletionSettings
  idle: { settings: IdleSettings; acknowledged: boolean; graceUntil: number; batches: IdleBatchView[] }
}

export interface DeletionSettings {
  retentionDays: 7 | 30 | 90
  batchCount: number
  batchPercent: number
}

export interface RecordTarget {
  kind: 'group' | 'tab'
  id: string
}

export interface DeletePreview {
  target: RecordTarget
  signature: string
  title: string
  count: number
  openCount: number
  requiresBatchConfirmation: boolean
}

export interface TrashItem {
  id: string
  kind: 'group' | 'tab'
  title: string
  count: number
  openCount: number
  canRetryClose: boolean
  remotePages?: { id: string; title: string }[]
  deletedAt: number
  expiresAt: number
}

export type LibraryRequest =
  | { type: 'library.view' | 'library.import' }
  | { type: 'library.focus'; id: string }
  | { type: 'library.restore'; id: string; kind: 'group' | 'tab'; approved: string[]; windowId?: number }
  | { type: 'library.resolve'; kind: 'group' | 'tab'; nativeId: number; id?: string }
  | { type: 'library.archive' | 'library.deletePreview'; target: RecordTarget }
  | { type: 'library.delete'; target: RecordTarget; signature: string; batchConfirmed: boolean }
  | { type: 'library.trashTab'; id: string }
  | { type: 'library.trashReviews'; ids: string[] }
  | { type: 'library.keep'; id: string }
  | { type: 'library.trashRestore' | 'library.trashRetry'; id: string }
  | { type: 'library.deletionSettings'; settings: DeletionSettings }
  | { type: 'library.idleSettings'; settings: IdleSettings; acknowledged: boolean }
  | { type: 'library.idleRule'; target: RecordTarget; threshold: IdleThreshold }
  | { type: 'library.idleSnooze'; id: string }
  | { type: 'library.idleRestore'; batchId: string; approved: string[]; windowId?: number }

export type LibraryResponse =
  | { ok: true; view: LibraryView; warning?: string; deletion?: DeletePreview; undo?: { id: string; until: number } }
  | { ok: false; error: string }
