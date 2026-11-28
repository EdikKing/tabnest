export interface TabSample {
  id: number
  windowId: number
  groupId: number
  index: number
  active: boolean
  page: string
  lastAccessed: number | null
}

export interface GroupSample {
  id: number
  windowId: number
  title: string
  color: chrome.tabGroups.TabGroup['color']
  collapsed: boolean
}

export interface Snapshot {
  focusedWindowId: number
  groups: GroupSample[]
  tabs: TabSample[]
}

export interface ViewState {
  snapshot: Snapshot
  events: CaptureEvent[]
}

export interface CaptureEvent {
  seq: number
  receivedAt: number
  workerId: string
  browserSessionId: string
  type: string
  details: Record<string, unknown>
}

export type CaptureRequest =
  | { type: 'snapshot'; label: string }
  | { type: 'mark'; label: string }
  | { type: 'archive'; tabId: number }
  | { type: 'export' }

export type CaptureResponse =
  | { ok: true; data: ViewState | CaptureEvent[] }
  | { ok: false; error: string }
