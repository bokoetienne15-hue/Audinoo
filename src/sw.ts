type InstallWorkerEvent = Event & { waitUntil(promise: Promise<unknown>): void }
type FetchWorkerEvent = InstallWorkerEvent & {
  request: Request
  respondWith(response: Response | Promise<Response>): void
}

const worker = self as unknown as {
  location: Location
  clients: { claim(): Promise<void> }
  skipWaiting(): Promise<void>
  addEventListener(type: string, listener: (event: any) => void): void
}

const CACHE_NAME = 'audinoo-shell-v1'
const APP_SHELL = ['/', '/favicon.svg']

worker.addEventListener('install', (event: InstallWorkerEvent) => {
  event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL)).then(() => worker.skipWaiting()))
})

worker.addEventListener('activate', (event: InstallWorkerEvent) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((key) => key.startsWith('audinoo-shell-') && key !== CACHE_NAME).map((key) => caches.delete(key))))
      .then(() => worker.clients.claim())
  )
})

worker.addEventListener('fetch', (event: FetchWorkerEvent) => {
  const request = event.request
  const url = new URL(request.url)
  if (request.method !== 'GET' || url.origin !== worker.location.origin) return
  // Never intercept audio, authenticated API calls, Firebase or generated media.
  if (url.pathname.startsWith('/api/') || /\.(mp3|wav|m4a|ogg|aac|webm)$/i.test(url.pathname)) return
  if (request.mode === 'navigate') {
    event.respondWith(fetch(request).then((response) => {
      if (response.ok) void caches.open(CACHE_NAME).then((cache) => cache.put('/', response.clone()))
      return response
    }).catch(async () => (await caches.match('/')) || Response.error()))
    return
  }
  if (url.pathname === '/favicon.svg') {
    event.respondWith(caches.match(request).then((cached) => cached || fetch(request)))
  }
})
