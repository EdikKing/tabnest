import { browserSessionId, enqueue } from './queue'
import { openCaptureDatabase, readEvents, type CloseIntent } from './db'
import type {
  CaptureEvent,
  CaptureRequest,
  CaptureResponse,
  GroupSample,
  Snapshot,
  TabSample,
} from '../model'

const fixtureUrl = /^http:\/\/127\.0\.0\.1:4178\/m0\/([a-z0-9-]+)$/
const workerId = crypto.randomUUID()
const ungrouped = chrome.tabGroups.TAB_GROUP_ID_NONE
const visibleEvents = 80
const context = enqueue(async (receivedAt) => {
  const sessionId = await browserSessionId
  const db = await openCaptureDatabase()
  const event = (
    type: string,
    receivedAt: number,
    details: CaptureEvent['details'],
  ): Omit<CaptureEvent, 'seq'> => ({ type, receivedAt, workerId, browserSessionId: sessionId, details })
  await db.add('events', event('worker.started', receivedAt, {}))
  return { db, event, browserSessionId: sessionId }
})

function sampleTab(tab: chrome.tabs.Tab): TabSample | undefined {
  const page = fixtureUrl.exec(tab.url || tab.pendingUrl || '')?.[1]
  if (!page || tab.incognito || tab.id === undefined) return undefined

  return {
    id: tab.id,
    windowId: tab.windowId,
    groupId: tab.groupId,
    index: tab.index,
    active: tab.active,
    page,
    lastAccessed: tab.lastAccessed ?? null,
  }
}

function sampleGroup(group: chrome.tabGroups.TabGroup): GroupSample {
  return {
    id: group.id,
    windowId: group.windowId,
    title: group.title ?? '',
    color: group.color,
    collapsed: group.collapsed,
  }
}

async function getLiveTab(tabId: number) {
  const tab = await chrome.tabs.get(tabId).catch(() => undefined)
  return tab && sampleTab(tab)
}

async function getSnapshot(): Promise<Snapshot> {
  const [browserTabs, browserGroups, focusedWindow] = await Promise.all([
    chrome.tabs.query({ windowType: 'normal' }),
    chrome.tabGroups.query({}),
    chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => undefined),
  ])
  const tabs = browserTabs.map(sampleTab).filter((tab) => tab !== undefined)
  const groupIds = new Set(tabs.map((tab) => tab.groupId))
  const groups = browserGroups.filter((group) => groupIds.has(group.id)).map(sampleGroup)
  return { tabs, groups, focusedWindowId: focusedWindow?.id ?? chrome.windows.WINDOW_ID_NONE }
}

async function recordTabEvent(
  type: string,
  receivedAt: number,
  tab: TabSample,
  details: CaptureEvent['details'],
  confirmedTab: TabSample | null = tab,
) {
  const { db, event, browserSessionId } = await context
  const tx = db.transaction(['tabs', 'events'], 'readwrite')
  const previous = await tx.objectStore('tabs').get([browserSessionId, tab.id])
  if (confirmedTab) {
    await tx.objectStore('tabs').put({ ...confirmedTab, browserSessionId })
  }
  await tx.objectStore('events').add(event(type, receivedAt, {
    ...details,
    tab,
    previous: previous ?? null,
    mappingUpdated: confirmedTab !== null,
  }))
  await tx.done
}

chrome.tabs.onCreated.addListener((tab) => {
  const sample = sampleTab(tab)
  if (sample) void enqueue((at) => recordTabEvent('tabs.onCreated', at, sample, {}))
})

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  const sample = sampleTab(tab)
  if (sample) {
    void enqueue(async (at) => {
      const { url: _url, favIconUrl: _icon, ...fields } = changeInfo
      let confirmed = sample
      if (changeInfo.groupId !== undefined) {
        const live = await getLiveTab(tabId)
        // The event payload remains useful even if the tab is already gone.
        if (!live || live.groupId !== sample.groupId) {
          await recordTabEvent('tabs.onUpdated', at, sample, { changeInfo: fields }, null)
          return
        }
        confirmed = live
      }
      await recordTabEvent('tabs.onUpdated', at, sample, { changeInfo: fields }, confirmed)
    })
  } else if (changeInfo.url !== undefined) {
    void enqueue(async (at) => {
      const { db, event, browserSessionId } = await context
      const key: [string, number] = [browserSessionId, tabId]
      const tx = db.transaction(['tabs', 'events'], 'readwrite')
      const previous = await tx.objectStore('tabs').get(key)
      if (previous) {
        await tx.objectStore('tabs').delete(key)
        await tx.objectStore('events').add(event('tabs.leftScope', at, { previous }))
      }
      await tx.done
    })
  }
})

chrome.tabs.onActivated.addListener((activeInfo) => {
  void enqueue(async (at) => {
    const tab = await getLiveTab(activeInfo.tabId)
    if (tab) await recordTabEvent('tabs.onActivated', at, tab, { activeInfo })
  })
})

chrome.tabs.onRemoved.addListener((tabId, removeInfo) => {
  void enqueue(async (at) => {
    const { db, event, browserSessionId } = await context
    const tx = db.transaction(['tabs', 'intents', 'events'], 'readwrite')
    const key: [string, number] = [browserSessionId, tabId]
    const previous = await tx.objectStore('tabs').get(key)
    const intent = await tx.objectStore('intents').get(key)
    if (previous || intent) {
      let observation = 'unknown'
      if (intent) observation = at <= intent.expiresAt ? 'extension_archive' : 'expired_intent'
      else if (removeInfo.isWindowClosing) observation = 'window_closing'
      else if (previous && previous.groupId !== ungrouped) observation = 'grouped_close'
      else if (previous) observation = 'ungrouped_close_candidate'

      await tx.objectStore('events').add(event('tabs.onRemoved', at, {
        tabId, removeInfo, previous: previous ?? null, intent: intent ?? null, observation,
      }))
      await tx.objectStore('tabs').delete(key)
      await tx.objectStore('intents').delete(key)
    }
    await tx.done
  })
})

async function recordGroupEvent(type: string, group: chrome.tabGroups.TabGroup, at: number) {
  const { db, event, browserSessionId } = await context
  const removed = type === 'tabGroups.onRemoved'
  const currentTabs = removed ? [] : await chrome.tabs.query({ groupId: group.id })
  const members = currentTabs.map(sampleTab).filter((tab) => tab !== undefined)
  const tx = db.transaction(['groups', 'events'], 'readwrite')
  const key: [string, number] = [browserSessionId, group.id]
  const previous = await tx.objectStore('groups').get(key)
  if (members.length || previous) {
    const sample = sampleGroup(group)
    if (removed) await tx.objectStore('groups').delete(key)
    else await tx.objectStore('groups').put({ ...sample, browserSessionId })
    await tx.objectStore('events').add(event(type, at, {
      group: sample, memberIds: members.map((tab) => tab.id), previous: previous ?? null,
    }))
  }
  await tx.done
}

chrome.tabGroups.onCreated.addListener((group) => {
  void enqueue((at) => recordGroupEvent('tabGroups.onCreated', group, at))
})
chrome.tabGroups.onUpdated.addListener((group) => {
  void enqueue((at) => recordGroupEvent('tabGroups.onUpdated', group, at))
})
chrome.tabGroups.onRemoved.addListener((group) => {
  void enqueue((at) => recordGroupEvent('tabGroups.onRemoved', group, at))
})

chrome.windows.onFocusChanged.addListener((windowId) => {
  void enqueue(async (at) => {
    const { db, event } = await context
    await db.add('events', event('windows.onFocusChanged', at, { windowId }))
  })
})
chrome.windows.onRemoved.addListener((windowId) => {
  void enqueue(async (at) => {
    const { db, event } = await context
    await db.add('events', event('windows.onRemoved', at, { windowId }))
  })
})

async function archive(tabId: number, at: number) {
  const { db, event, browserSessionId } = await context
  const tab = await getLiveTab(tabId)
  if (!tab) throw new Error('只能收纳本地 M0 测试页。')

  const intent: CloseIntent = {
    browserSessionId, tabId, intentId: crypto.randomUUID(), expiresAt: Date.now() + 30_000,
  }
  const tx = db.transaction(['tabs', 'intents', 'events'], 'readwrite')
  await tx.objectStore('tabs').put({ ...tab, browserSessionId })
  await tx.objectStore('intents').put(intent)
  await tx.objectStore('events').add(event('archive.intent', at, { tab, intent }))
  await tx.done

  try {
    const current = await getLiveTab(tabId)
    if (current?.page !== tab.page) throw new Error('测试页已变化，收纳取消。')
    await chrome.tabs.remove(tabId)
  } catch (error) {
    const recovery = db.transaction(['intents', 'events'], 'readwrite')
    await recovery.objectStore('intents').delete([browserSessionId, tabId])
    await recovery.objectStore('events').add(event('archive.failed', Date.now(), {
      tabId, intentId: intent.intentId, error: String(error),
    }))
    await recovery.done
    throw error
  }
}

async function handleRequest(request: CaptureRequest, at: number) {
  const { db, event, browserSessionId } = await context
  if (request.type === 'export') return readEvents(db)

  if (request.type === 'mark') {
    const label = request.label.trim().slice(0, 120)
    if (!label) throw new Error('请输入用例标记。')
    await db.add('events', event('test.mark', at, { label }))
  }
  if (request.type === 'archive') await archive(request.tabId, at)

  const snapshot = await getSnapshot()
  if (request.type === 'snapshot') {
    const tx = db.transaction(['tabs', 'groups', 'events'], 'readwrite')
    for (const tab of snapshot.tabs) {
      await tx.objectStore('tabs').put({ ...tab, browserSessionId })
    }
    for (const group of snapshot.groups) {
      await tx.objectStore('groups').put({ ...group, browserSessionId })
    }
    const label = request.label.trim().slice(0, 120)
    await tx.objectStore('events').add(event('snapshot', at, { label, ...snapshot }))
    await tx.done
  }
  return { snapshot, events: await readEvents(db, visibleEvents) }
}

chrome.runtime.onMessage.addListener((request: CaptureRequest, _sender, sendResponse: (response: CaptureResponse) => void) => {
  if (!request || !['snapshot', 'mark', 'archive', 'export'].includes(request.type)) return
  void enqueue((at) => handleRequest(request, at)).then(
    (data) => sendResponse({ ok: true, data }),
    (error: unknown) => sendResponse({ ok: false, error: error instanceof Error ? error.message : String(error) }),
  )
  return true
})
