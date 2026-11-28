let queue = Promise.resolve()

export function enqueue<T>(work: (receivedAt: number) => Promise<T>): Promise<T> {
  const receivedAt = Date.now()
  const result = queue.then(() => work(receivedAt))
  queue = result.then(
    () => {},
    (error: unknown) => console.error('TabNest background task failed', error),
  )
  return result
}

export const browserSession = (async () => {
  const saved = await chrome.storage.session.get(['browserSessionId', 'browserSessionStartedAt'])
  const id = typeof saved.browserSessionId === 'string' ? saved.browserSessionId : crypto.randomUUID()
  const startedAt = typeof saved.browserSessionStartedAt === 'number' ? saved.browserSessionStartedAt : Date.now()
  if (id !== saved.browserSessionId || startedAt !== saved.browserSessionStartedAt) {
    await chrome.storage.session.set({ browserSessionId: id, browserSessionStartedAt: startedAt })
  }
  return { id, startedAt }
})()

export const browserSessionId = browserSession.then(({ id }) => id)
