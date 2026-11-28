import { openDB, type DBSchema } from 'idb'
import type { CaptureEvent, GroupSample, TabSample } from '../model'

type SampleKey = [browserSessionId: string, nativeId: number]
type StoredEvent = Omit<CaptureEvent, 'seq'>
type StoredTab = TabSample & { browserSessionId: string }
type StoredGroup = GroupSample & { browserSessionId: string }

export interface CloseIntent {
  browserSessionId: string
  tabId: number
  intentId: string
  expiresAt: number
}

interface CaptureDatabase extends DBSchema {
  events: { key: number; value: StoredEvent }
  tabs: { key: SampleKey; value: StoredTab }
  groups: { key: SampleKey; value: StoredGroup }
  intents: { key: SampleKey; value: CloseIntent }
}

export function openCaptureDatabase() {
  return openDB<CaptureDatabase>('tabnest-m0', 1, {
    upgrade(db) {
      db.createObjectStore('events', { autoIncrement: true })
      db.createObjectStore('tabs', { keyPath: ['browserSessionId', 'id'] })
      db.createObjectStore('groups', { keyPath: ['browserSessionId', 'id'] })
      db.createObjectStore('intents', { keyPath: ['browserSessionId', 'tabId'] })
    },
  })
}

export async function readEvents(db: Awaited<ReturnType<typeof openCaptureDatabase>>, limit?: number) {
  const events: CaptureEvent[] = []
  let cursor = await db.transaction('events').store.openCursor(null, 'prev')
  while (cursor && (limit === undefined || events.length < limit)) {
    events.push({ seq: cursor.primaryKey, ...cursor.value })
    cursor = await cursor.continue()
  }
  return events.reverse()
}
