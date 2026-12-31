import { FirestoreRest, SERVER_TIMESTAMP, verifyFirebaseToken, fromFields, type FirestoreTransaction } from './firebase-rest.ts'

type R2Bucket = {
  put: (...args: any[]) => Promise<any>
  get: (...args: any[]) => Promise<any>
  list: (...args: any[]) => Promise<any>
  delete: (...args: any[]) => Promise<any>
}
type Fetcher = { fetch: (request: Request) => Promise<Response> }
interface WorkerEnv extends Record<string, any> {
  AUDIO_BUCKET?: R2Bucket
  ASSETS?: Fetcher
  FEDAPAY_ENVIRONMENT?: string
  FEDAPAY_SECRET_KEY?: string
  PUBLIC_BASE_URL?: string
  SUNOAPI_KEY?: string
}

type AuthenticatedUser = Record<string, any> & { uid: string; email?: string }

const response = (status: number, data: unknown, extraHeaders: Record<string, string> = {}) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...extraHeaders } })
const FREE_CREDIT_CAMPAIGN_ID = 'audinoo-free-credit-v1'
const SUNO_GENERATE_URL = 'https://api.sunoapi.org/api/v1/generate'
const SUNO_STATUS_URL = 'https://api.sunoapi.org/api/v1/generate/record-info'
const SUNO_CREDIT_URL = 'https://api.sunoapi.org/api/v1/generate/credit'
const SUNO_VIDEO_GENERATE_URL = 'https://api.sunoapi.org/api/v1/mp4/generate'
const SUNO_VIDEO_STATUS_URL = 'https://api.sunoapi.org/api/v1/mp4/record-info'
const FAILED = new Set(['CREATE_TASK_FAILED','GENERATE_AUDIO_FAILED','CALLBACK_EXCEPTION','SENSITIVE_WORD_ERROR'])
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000
const LIBRARY_CACHE_TTL_MS = 12000
const libraryResponseCache = new Map()
const FREE_GENERATION_LIMIT = 50
async function ensureFreeGenerationCounter(db: FirestoreRest): Promise<void> {
  const settingsPath = 'settings/credits'
  const settings = await db.get(settingsPath)
  const settingsData = settings.data || {}
  if (settings.exists && typeof settingsData.freeGenerationCount === 'number' && typeof settingsData.freeGenerationReservations === 'number' && Object.hasOwn(settingsData, 'freeGenerationCampaignId')) return
  const rows: any[] = await db.runQuery({ from: [{ collectionId: 'generations', allDescendants: true }], limit: 1000 })
  const existingFreeGenerations = (rows || []).filter(row => {
    const parts = row.document?.name?.split('/documents/')[1]?.split('/') || []
    if (parts.length !== 4 || parts[0] !== 'users' || parts[2] !== 'generations') return false
    return fromFields(row.document.fields || {}).paidCreditUsed !== true
  }).length
  const seededCount = Math.min(FREE_GENERATION_LIMIT, existingFreeGenerations)
  await db.runTransaction(async (tx: FirestoreTransaction) => {
    const current = await tx.get(db.doc(settingsPath))
    if (!current.exists) {
      tx.create(db.doc(settingsPath), {
        enabled: seededCount < FREE_GENERATION_LIMIT,
        activeCampaignId: seededCount < FREE_GENERATION_LIMIT ? FREE_CREDIT_CAMPAIGN_ID : null,
        freeGenerationCount: seededCount,
        freeGenerationReservations: 0,
        freeGenerationCampaignId: FREE_CREDIT_CAMPAIGN_ID,
        ...(seededCount >= FREE_GENERATION_LIMIT ? { freeOfferExhausted: true } : {})
      })
      return
    }
    const data = current.data() || {}
    const updates = {
      ...(typeof data.freeGenerationCount !== 'number' ? { freeGenerationCount: seededCount } : {}),
      ...(typeof data.freeGenerationReservations !== 'number' ? { freeGenerationReservations: 0 } : {}),
      ...(!Object.hasOwn(data, 'freeGenerationCampaignId') ? { freeGenerationCampaignId: data.activeCampaignId || null } : {}),
      ...(seededCount >= FREE_GENERATION_LIMIT && data.enabled === true ? { enabled: false, activeCampaignId: null, freeOfferExhausted: true, freeOfferDisabledAt: SERVER_TIMESTAMP } : {})
    }
    if (Object.keys(updates).length) tx.update(db.doc(settingsPath), updates)
  })
}
async function releaseGenerationReservation(db: FirestoreRest, lockPath: string, requestId: string): Promise<void> {
  await db.runTransaction(async (tx: FirestoreTransaction) => {
    const policyRef = db.doc('settings/credits')
    const lock = await tx.get(db.doc(lockPath))
    const lockData = lock.data()
    if (!lock.exists || !lockData || lockData.requestId !== requestId) return
    const profileRef = lockData.creditType === 'discovery' ? db.doc('users/' + lockData.uid) : null
    const [policy, profile] = await Promise.all([
      tx.get(policyRef),
      profileRef ? tx.get(profileRef) : Promise.resolve(null)
    ])
    const policyData = policy.data() || {}
    if (lockData.creditType === 'free' && policy.exists && policyData.freeGenerationCampaignId === lockData.campaignId) {
      tx.update(policyRef, { freeGenerationReservations: Math.max(0, Number(policyData.freeGenerationReservations || 0) - 1) })
    }
    if (lockData.creditType === 'discovery' && profileRef && profile?.exists && profile.data()) {
      const data = profile.data() || {}
      const plan = data.discoverySubscription || {}
      const expiry = plan.expiresAt instanceof Date ? plan.expiresAt.getTime() : new Date(plan.expiresAt || 0).getTime()
      if (plan.status === 'active' && Number.isFinite(expiry) && expiry > Date.now()) {
        tx.update(profileRef, { discoveryCredits: Math.max(0, Number(data.discoveryCredits || 0)) + 1, updatedAt: SERVER_TIMESTAMP })
      }
    }
    tx.delete(db.doc(lockPath))
  })
}
async function archiveTracks(env: WorkerEnv, db: FirestoreRest, path: string, tracks: Record<string, any>[], uid: string, taskId: string): Promise<Record<string, any>[]> {
  if (!env.AUDIO_BUCKET || !Array.isArray(tracks)) return tracks || []
  const saved: Record<string, any>[] = []
  for (let i = 0; i < tracks.length; i++) {
    const track = tracks[i] || {}
    if (!track.r2Key && !/^https?:\/\//i.test(track.audioUrl || '')) { saved.push(track); continue }
    try {
      let audioKey = track.r2Key || ''
      if (!audioKey) {
        const source = await fetch(track.audioUrl, { signal: AbortSignal.timeout(60000) })
        if (!source.ok || !source.body) { saved.push(track); continue }
        audioKey = 'private/' + uid + '/' + taskId + '/' + i + '.audio'
        await env.AUDIO_BUCKET.put(audioKey, source.body, { httpMetadata: { contentType: source.headers.get('content-type') || 'audio/mpeg', cacheControl: 'private, no-store' }, customMetadata: { uid, taskId } })
      }
      let coverKey = track.coverKey || ''
      if (!coverKey && /^https?:\/\//i.test(track.imageUrl || '')) {
        try {
          const coverResponse = await fetch(track.imageUrl, { signal: AbortSignal.timeout(20000), headers: { accept: 'image/avif,image/webp,image/png,image/jpeg,*/*;q=0.8' } })
          const contentType = coverResponse.headers.get('content-type') || ''
          if (coverResponse.ok && coverResponse.body && contentType.startsWith('image/')) {
            coverKey = 'private/' + uid + '/' + taskId + '/' + i + '.cover'
            await env.AUDIO_BUCKET.put(coverKey, coverResponse.body, { httpMetadata: { contentType, cacheControl: 'private, max-age=86400' }, customMetadata: { uid, taskId } })
          } else console.warn('[Audinoo cover archive] provider returned', coverResponse.status, contentType)
        } catch (coverError) { console.warn('[Audinoo cover archive]', coverError) }
      }
      saved.push({ ...track, ...(coverKey ? { coverKey } : {}), r2Key: audioKey, archivedAt: track.archivedAt || new Date().toISOString() })
    } catch (error) {
      console.error('[Audinoo R2 archive]', error)
      saved.push(track)
    }
  }
  if (saved.some((track, i) => track.r2Key !== tracks[i]?.r2Key || track.coverKey !== tracks[i]?.coverKey || track.imageUrl !== tracks[i]?.imageUrl)) await db.set(path, { tracks: saved }, true)
  return saved
}


async function userFrom(request: Request, env: WorkerEnv): Promise<AuthenticatedUser | null> {
  const token = request.headers.get('authorization')?.match(/^Bearer\s+(.+)$/i)?.[1]
  return token ? verifyFirebaseToken(token, env) : null
}
function tracksIn(value: any, output: Record<string, any>[] = [], depth = 0): Record<string, any>[] {
  if (depth > 12 || value == null) return output
  if (Array.isArray(value)) { for (const x of value) tracksIn(x, output, depth + 1); return output }
  if (typeof value !== 'object') return output
  const firstUrl = (...candidates: unknown[]): string => candidates.find((candidate): candidate is string => typeof candidate === 'string' && /^https?:\/\//i.test(candidate.trim()))?.trim() || ''
  const audioCandidate = firstUrl(value.audio_url, value.audioUrl, value.source_audio_url, value.sourceAudioUrl, value.stream_audio_url, value.streamAudioUrl)
  const imageCandidate = firstUrl(value.image_url, value.imageUrl, value.source_image_url, value.sourceImageUrl, value.cover_url, value.coverUrl, value.thumbnail_url, value.thumbnailUrl, value.image, value.cover)
  if (audioCandidate || imageCandidate) {
    const id = String(value.id || value.song_id || value.songId || '')
    const existing = output.findIndex(track => (id && track.id === id) || (audioCandidate && track.audioUrl === audioCandidate))
    const track = {
      ...(existing >= 0 ? output[existing] : {}),
      ...(id ? { id } : {}),
      title: String(value.title || value.song_title || value.songTitle || (existing >= 0 ? output[existing].title : '')),
      ...(audioCandidate ? { audioUrl: audioCandidate } : {}),
      ...(imageCandidate ? { imageUrl: imageCandidate, sourceImageUrl: imageCandidate } : {}),
      duration: Number.isFinite(Number(value.duration)) ? Number(value.duration) : (existing >= 0 ? output[existing].duration : null)
    }
    if (existing >= 0) output[existing] = track
    else output.push(track)
    return output
  }
  Object.values(value).forEach(x => tracksIn(x, output, depth + 1))
  return output
}
const CREDIT_PRICE_XOF = 300
const CREDIT_QUANTITY = 1
function fedapayBase(env: WorkerEnv): string {
  return env.FEDAPAY_ENVIRONMENT === 'sandbox' ? 'https://sandbox-api.fedapay.com/v1' : 'https://api.fedapay.com/v1'
}
function fedapayObject(body: Record<string, any>, key: string): any {
  return body?.[key] || body?.data?.[key] || body?.transaction || body?.token || body?.data || body
}
function fedapayCheckoutUrl(body: Record<string, any>): string {
  const payload = body?.['v1/token'] || body?.data?.['v1/token'] || body?.data || body
  return payload?.url || payload?.token?.url || ''
}
async function fedapayRequest(env: WorkerEnv, path: string, options: RequestInit = {}): Promise<any> {
  if (!env.FEDAPAY_SECRET_KEY) throw new Error('fedapay-not-configured')
  const result = await fetch(fedapayBase(env) + path, {
    ...options,
    headers: { authorization: 'Bearer ' + env.FEDAPAY_SECRET_KEY, accept: 'application/json', ...(options.body ? { 'content-type': 'application/json' } : {}), ...options.headers },
    signal: AbortSignal.timeout(20000)
  })
  const body = await result.json().catch(() => ({}))
  if (!result.ok) {
    console.error('[Audinoo FedaPay]', result.status, body)
    throw new Error('fedapay-request-failed')
  }
  return body
}
async function createCreditPayment(request: Request, env: WorkerEnv, db: FirestoreRest, user: AuthenticatedUser): Promise<Response> {
  if (request.method !== 'POST') return response(405, { error: 'method-not-allowed' })
  if (!env.FEDAPAY_SECRET_KEY) return response(503, { error: 'fedapay-not-configured' })
  const profile = await db.get('users/' + user.uid)
  if (!profile.exists || !profile.data) return response(404, { error: 'profile-not-found' })
  const profileData = profile.data
  const email = typeof user.email === 'string' && user.email ? user.email : (typeof profileData.email === 'string' ? profileData.email : '')
  if (!email) return response(400, { error: 'customer-email-required' })
  const origin = new URL(request.url).origin
  const transactionBody = {
    description: 'Audinoo — 1 crédit de génération musicale',
    amount: CREDIT_PRICE_XOF,
    currency: { iso: 'XOF' },
    callback_url: origin + '/?payment_return=credits',
    customer: { email }
  }
  const created = await fedapayRequest(env, '/transactions', { method: 'POST', body: JSON.stringify(transactionBody) })
  const transaction = fedapayObject(created, 'v1/transaction')
  const transactionId = String(transaction?.id || '')
  if (!/^\d+$/.test(transactionId)) throw new Error('fedapay-invalid-transaction')
  await db.set('fedapayOrders/' + transactionId, {
    uid: user.uid, transactionId, amount: CREDIT_PRICE_XOF, currency: 'XOF',
    credits: CREDIT_QUANTITY, status: 'pending', credited: false, createdAt: SERVER_TIMESTAMP
  })
  const tokenResponse = await fedapayRequest(env, '/transactions/' + encodeURIComponent(transactionId) + '/token', { method: 'POST', body: '{}' })
  const checkoutUrl = fedapayCheckoutUrl(tokenResponse)
  if (typeof checkoutUrl !== 'string' || !/^https:\/\//i.test(checkoutUrl)) throw new Error('fedapay-checkout-unavailable')
  return response(200, { checkoutUrl, transactionId })
}
async function createTrackPurchase(request: Request, env: WorkerEnv, db: FirestoreRest, user: AuthenticatedUser): Promise<Response> {
  if (request.method !== 'POST') return response(405, { error: 'method-not-allowed' })
  if (!env.FEDAPAY_SECRET_KEY) return response(503, { error: 'fedapay-not-configured' })
  const body = await request.json().catch(() => ({}))
  const taskId = String(body.taskId || '')
  const trackIndex = Number(body.trackIndex)
  if (!/^[a-zA-Z0-9_-]{6,120}$/.test(taskId) || !Number.isInteger(trackIndex) || trackIndex < 0) return response(400, { error: 'invalid-track' })
  const generationPath = 'users/' + user.uid + '/generations/' + taskId
  const generation = await db.get(generationPath)
  const track = generation.data?.tracks?.[trackIndex]
  if (!generation.exists || !track) return response(404, { error: 'track-not-found' })
  if (track.downloadPurchased === true || generation.data.downloadIncluded === true) return response(200, { alreadyPurchased: true })
  if (!track.r2Key && !/^https?:\/\//i.test(track.audioUrl || '')) return response(409, { error: 'audio-not-ready' })
  const profile = await db.get('users/' + user.uid)
  if (!profile.exists) return response(404, { error: 'profile-not-found' })
  const email = typeof user.email === 'string' && user.email ? user.email : (typeof profile.data?.email === 'string' ? profile.data.email : '')
  if (!email) return response(400, { error: 'customer-email-required' })
  const origin = new URL(request.url).origin
  const transactionBody = {
    description: 'Audinoo — téléchargement MP3 : ' + String(track.title || generation.data.title || 'Chanson').slice(0, 80),
    amount: CREDIT_PRICE_XOF,
    currency: { iso: 'XOF' },
    callback_url: origin + '/?payment_return=track',
    customer: { email }
  }
  const created = await fedapayRequest(env, '/transactions', { method: 'POST', body: JSON.stringify(transactionBody) })
  const transaction = fedapayObject(created, 'v1/transaction')
  const transactionId = String(transaction?.id || '')
  if (!/^\d+$/.test(transactionId)) throw new Error('fedapay-invalid-transaction')
  await db.set('fedapayOrders/' + transactionId, {
    uid: user.uid, transactionId, amount: CREDIT_PRICE_XOF, currency: 'XOF',
    kind: 'track_download', taskId, trackIndex, status: 'pending', credited: false, createdAt: SERVER_TIMESTAMP
  })
  const tokenResponse = await fedapayRequest(env, '/transactions/' + encodeURIComponent(transactionId) + '/token', { method: 'POST', body: '{}' })
  const checkoutUrl = fedapayCheckoutUrl(tokenResponse)
  if (typeof checkoutUrl !== 'string' || !/^https:\/\//i.test(checkoutUrl)) throw new Error('fedapay-checkout-unavailable')
  return response(200, { checkoutUrl, transactionId })
}
async function confirmTrackPurchase(env: WorkerEnv, db: FirestoreRest, transactionId: string, expectedUid = ''): Promise<Record<string, any>> {
  if (!env.FEDAPAY_SECRET_KEY) throw new Error('fedapay-not-configured')
  if (!/^\d+$/.test(String(transactionId || ''))) throw new Error('invalid-transaction-id')
  const orderRef = db.doc('fedapayOrders/' + transactionId)
  const order = await db.get(orderRef.path)
  if (!order.exists || order.data.kind !== 'track_download' || (expectedUid && order.data.uid !== expectedUid)) throw new Error('payment-order-not-found')
  if (order.data.credited === true) return { status: 'approved', purchased: true, taskId: order.data.taskId, trackIndex: order.data.trackIndex }
  if (order.data.status === 'failed' && ['canceled', 'cancelled', 'declined', 'failed', 'rejected', 'expired'].includes(String(order.data.providerStatus || '').toLowerCase())) {
    return { status: String(order.data.providerStatus).toLowerCase(), failed: true, purchased: false }
  }
  const responseBody = await fedapayRequest(env, '/transactions/' + encodeURIComponent(transactionId) + '?include=currency', { method: 'GET' })
  const transaction = fedapayObject(responseBody, 'v1/transaction')
  const status = String(transaction?.status || '').toLowerCase()
  if (['canceled', 'cancelled', 'declined', 'failed', 'rejected', 'expired'].includes(status)) {
    await db.set(orderRef.path, { status: 'failed', providerStatus: status, failedAt: SERVER_TIMESTAMP }, true)
    return { status, failed: true, purchased: false }
  }
  if (status !== 'approved') return { status: status || 'pending', purchased: false }
  const amount = Number(transaction.amount)
  const currency = String(transaction.currency?.iso || transaction.currency?.name || transaction.currency || '').toUpperCase()
  if (amount !== Number(order.data.amount) || currency !== 'XOF') throw new Error('payment-amount-mismatch')
  const generationRef = db.doc('users/' + order.data.uid + '/generations/' + order.data.taskId)
  await db.runTransaction(async (tx: FirestoreTransaction) => {
    const [currentOrder, generation] = await Promise.all([tx.get(orderRef), tx.get(generationRef)])
    if (!currentOrder.exists || !generation.exists) throw new Error('payment-account-not-found')
    if (currentOrder.data().credited === true) return
    const tracks = Array.isArray(generation.data().tracks) ? generation.data().tracks : []
    const index = Number(currentOrder.data().trackIndex)
    if (!tracks[index]) throw new Error('track-not-found')
    tracks[index] = { ...tracks[index], downloadPurchased: true, downloadPurchasedAt: new Date().toISOString() }
    tx.update(generationRef, { tracks })
    tx.update(orderRef, { status: 'approved', credited: true, creditedAt: SERVER_TIMESTAMP })
  })
  return { status: 'approved', purchased: true, taskId: order.data.taskId, trackIndex: order.data.trackIndex }
}

const DISCOVERY_PRICE_XOF = 1000
const DISCOVERY_CREDITS = 3
const DISCOVERY_DURATION_MS = 30 * 24 * 60 * 60 * 1000
const VOICE_PACK_PRICE_XOF = 1000
const VOICE_REACTIVATION_PRICE_XOF = 500
const VOICE_PACK_SIZE = 2
const SUNO_VOICE_VALIDATE_URL = 'https://api.sunoapi.org/api/v1/voice/validate'
const SUNO_VOICE_VALIDATE_INFO_URL = 'https://api.sunoapi.org/api/v1/voice/validate-info'
const SUNO_VOICE_GENERATE_URL = 'https://api.sunoapi.org/api/v1/voice/generate'
const SUNO_VOICE_RECORD_URL = 'https://api.sunoapi.org/api/v1/voice/record-info'
const SUNO_VOICE_CHECK_URL = 'https://api.sunoapi.org/api/v1/voice/check-voice'
function isDiscoverySubscriptionActive(plan: Record<string, any>, now: number = Date.now()): boolean {
  const expires = plan?.expiresAt instanceof Date ? plan.expiresAt.getTime() : new Date(plan?.expiresAt || 0).getTime()
  return plan?.status === 'active' && Number.isFinite(expires) && expires > now
}
async function splitLegacyDiscoveryCredits(db: FirestoreRest, uid: string, profileData: Record<string, any>): Promise<Record<string, any> | null> {
  const plan = profileData.discoverySubscription || {}
  const startedAt = plan.startedAt instanceof Date ? plan.startedAt.getTime() : new Date(plan.startedAt || 0).getTime()
  if (!Number.isFinite(startedAt) || startedAt <= 0) return null
  const [orderRows, grantRows, generationRows]: [{ document?: { fields?: Record<string, any> } }[], { document?: { fields?: Record<string, any> } }[], { document?: { name?: string; fields?: Record<string, any> } }[]] = await Promise.all([
    db.runQuery({ from: [{ collectionId: 'fedapayOrders' }], limit: 1000 }),
    db.runQuery({ from: [{ collectionId: 'adminCreditGrants' }], limit: 1000 }),
    db.runQuery({ from: [{ collectionId: 'generations', allDescendants: true }], limit: 1000 })
  ])
  if ([orderRows, grantRows, generationRows].some(rows => (rows || []).length >= 1000)) return null
  const timestamp = (value: unknown): number => value instanceof Date ? value.getTime() : new Date(typeof value === 'string' || typeof value === 'number' ? value : 0).getTime()
  const orders = (orderRows || []).filter(row => row.document).map(row => fromFields(row.document?.fields || {})).filter(item => item.uid === uid && item.credited === true)
  const grants = (grantRows || []).filter((row): row is { document: { fields?: Record<string, any> } } => Boolean(row.document)).map(row => fromFields(row.document.fields || {})).filter(item => item.uid === uid)
  const generations = (generationRows || []).filter(row => row.document?.name?.includes('/documents/users/' + uid + '/generations/')).map(row => fromFields(row.document?.fields || {}))
  const discoveryBefore = orders.filter(item => item.kind === 'discovery_subscription' && item.transactionId !== plan.lastTransactionId && timestamp(item.createdAt) < startedAt).reduce((sum, item) => sum + Math.max(0, Number(item.credits || DISCOVERY_CREDITS)), 0)
  const issuedBefore = orders.filter(item => item.kind !== 'discovery_subscription' && item.kind !== 'track_download' && timestamp(item.createdAt) < startedAt).reduce((sum, item) => sum + Math.max(0, Number(item.credits || 0)), 0)
    + grants.filter(item => timestamp(item.createdAt) < startedAt).reduce((sum, item) => sum + Math.max(0, Number(item.credits || 0)), 0)
  const usedBefore = generations.filter(item => item.paidCreditUsed === true && timestamp(item.createdAt) < startedAt).length
  const paidBalanceBefore = Math.max(0, issuedBefore - discoveryBefore - usedBefore)
  const issuedAfter = orders.filter(item => item.kind !== 'discovery_subscription' && item.kind !== 'track_download' && timestamp(item.createdAt) >= startedAt).reduce((sum, item) => sum + Math.max(0, Number(item.credits || 0)), 0)
    + grants.filter(item => timestamp(item.createdAt) >= startedAt).reduce((sum, item) => sum + Math.max(0, Number(item.credits || 0)), 0)
  const discoveryIssuedAfter = plan.source === 'admin-test'
    ? DISCOVERY_CREDITS
    : orders.filter(item => item.kind === 'discovery_subscription' && (item.transactionId === plan.lastTransactionId || timestamp(item.createdAt) >= startedAt)).reduce((sum, item) => sum + Math.max(0, Number(item.credits || DISCOVERY_CREDITS)), 0)
  const usedAfter = generations.filter(item => item.paidCreditUsed === true && timestamp(item.createdAt) >= startedAt).length
  const currentBalance = Math.max(0, Number(profileData.paidCredits || 0))
  const expectedLegacyBalance = Math.max(0, paidBalanceBefore + issuedAfter + discoveryIssuedAfter - usedAfter)
  if (expectedLegacyBalance !== currentBalance) return null
  const paidBalancePreserved = Math.min(currentBalance, paidBalanceBefore + issuedAfter)
  const discoveryBalance = Math.min(discoveryIssuedAfter, Math.max(0, currentBalance - paidBalancePreserved))
  return { paidCredits: paidBalancePreserved, discoveryCredits: discoveryBalance, ledgerEntries: orders.length + grants.length + generations.length }
}
async function accountPlan(request: Request, db: FirestoreRest, user: AuthenticatedUser): Promise<Response> {
  if (request.method !== 'GET') return response(405, { error: 'method-not-allowed' })
  let profile = await db.get('users/' + user.uid)
  const plan = profile.data?.discoverySubscription || {}
  const active = isDiscoverySubscriptionActive(plan)
  if (profile.exists && profile.data && active && !Object.hasOwn(profile.data, 'discoveryCredits')) {
    const split = await splitLegacyDiscoveryCredits(db, user.uid, profile.data)
    const profileRef = db.doc('users/' + user.uid)
    if (split) {
      await db.runTransaction(async (tx: FirestoreTransaction) => {
        const current = await tx.get(profileRef)
        if (!current.exists || Object.hasOwn(current.data(), 'discoveryCredits')) return
        const currentPlan = current.data().discoverySubscription || {}
        if (!isDiscoverySubscriptionActive(currentPlan)) return
        tx.update(profileRef, { paidCredits: split.paidCredits, discoveryCredits: split.discoveryCredits, discoveryCreditLedgerMigratedAt: SERVER_TIMESTAMP, updatedAt: SERVER_TIMESTAMP })
      })
    }
    profile = await db.get(profileRef.path)
  }
  const currentPlan = profile.data?.discoverySubscription || {}
  const currentActive = isDiscoverySubscriptionActive(currentPlan)
  const expires = currentPlan.expiresAt instanceof Date ? currentPlan.expiresAt : new Date(currentPlan.expiresAt || 0)
  const now = Date.now()
  const storedVoices = Array.isArray(profile.data?.voiceProfiles) ? profile.data.voiceProfiles : (profile.data?.voiceProfile?.voiceId ? [profile.data.voiceProfile] : [])
  const allPacks: Record<string, any>[] = Array.isArray(profile.data?.voicePacks) ? profile.data.voicePacks : []
  const packExpiry = (pack: Record<string, any>): number => pack?.expiresAt instanceof Date ? pack.expiresAt.getTime() : new Date(pack?.expiresAt || 0).getTime()
  const voicePacks = allPacks.filter(pack => Number.isFinite(packExpiry(pack)) && packExpiry(pack) > now).map(pack => ({
    packId: String(pack.packId || ''),
    used: Math.max(0, Number(pack.used || 0)),
    reserved: Math.max(0, Number(pack.reserved || 0)),
    expiresAt: pack.expiresAt instanceof Date ? pack.expiresAt.toISOString() : pack.expiresAt
  }))
  const activePackIds = new Set(voicePacks.map(pack => pack.packId))
  const voiceProfiles = storedVoices.filter(item => {
    if (!item?.voiceId) return false
    const expiry = item.expiresAt ? new Date(item.expiresAt).getTime() : (currentActive ? now + 1 : 0)
    if (!Number.isFinite(expiry) || expiry <= now) return false
    return item.packId ? activePackIds.has(String(item.packId)) : currentActive
  }).map(item => ({ voiceId: String(item.voiceId), name: String(item.name || 'Ma voix'), createdAt: item.createdAt || null, expiresAt: item.expiresAt || null, packId: item.packId || null }))
  // Keep expired voice metadata in Firestore so a 500 FCFA reactivation can restore the same voices.
  const expiredPacks = allPacks.filter(pack => Number.isFinite(packExpiry(pack)) && packExpiry(pack) <= now && Number(pack.used || 0) > 0)
    .sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime())
  const reactivationPack = expiredPacks.find(pack => storedVoices.some(voice => String(voice.packId || '') === String(pack.packId || '') && voice.voiceId))
  const expiredVoiceProfiles = reactivationPack
    ? storedVoices.filter(voice => String(voice.packId || '') === String(reactivationPack.packId || '') && voice.voiceId)
      .map(item => ({ voiceId: String(item.voiceId), name: String(item.name || 'Ma voix'), createdAt: item.createdAt || null, expiresAt: item.expiresAt || null, packId: item.packId || null }))
    : []
  const requestedVoiceId = Object.prototype.hasOwnProperty.call(profile.data || {}, 'selectedVoiceId') ? String(profile.data?.selectedVoiceId || '') : String(profile.data?.voiceProfile?.voiceId || '')
  const selectedVoice = voiceProfiles.find(item => item.voiceId === requestedVoiceId) || null
  const voiceSlotsRemaining = voicePacks.reduce((sum, pack) => sum + Math.max(0, VOICE_PACK_SIZE - pack.used - pack.reserved), 0)
  if (selectedVoice?.voiceId !== requestedVoiceId) {
    await db.set('users/' + user.uid, { selectedVoiceId: selectedVoice?.voiceId || '', voiceProfile: selectedVoice }, true)
  }
  return response(200, {
    plan: currentActive ? 'discovery' : 'unit',
    active: currentActive,
    expiresAt: currentActive ? expires.toISOString() : null,
    discoveryCredits: currentActive ? Math.max(0, Number(profile.data?.discoveryCredits || 0)) : 0,
    paidCredits: Math.max(0, Number(profile.data?.paidCredits || 0)),
    voiceProfile: selectedVoice ? { name: selectedVoice.name || 'Ma voix', ready: true } : null,
    voiceProfiles,
    expiredVoiceProfiles,
    voiceReactivationAvailable: expiredVoiceProfiles.length > 0,
    voiceReactivationPackId: reactivationPack?.packId || null,
    voicePacks,
    voiceSlotsRemaining,
    voiceAccessActive: voicePacks.length > 0,
    selectedVoiceId: selectedVoice?.voiceId || ''
  })
}
async function createDiscoveryPayment(request: Request, env: WorkerEnv, db: FirestoreRest, user: AuthenticatedUser): Promise<Response> {
  if (request.method !== 'POST') return response(405, { error: 'method-not-allowed' })
  if (!env.FEDAPAY_SECRET_KEY) return response(503, { error: 'fedapay-not-configured' })
  const profile = await db.get('users/' + user.uid)
  if (!profile.exists) return response(404, { error: 'profile-not-found' })
  const email = typeof user.email === 'string' && user.email ? user.email : (typeof profile.data?.email === 'string' ? profile.data.email : '')
  if (!email) return response(400, { error: 'customer-email-required' })
  const origin = new URL(request.url).origin
  const created = await fedapayRequest(env, '/transactions', { method: 'POST', body: JSON.stringify({
    description: 'Audinoo — Abonnement Découverte (30 jours)',
    amount: DISCOVERY_PRICE_XOF, currency: { iso: 'XOF' },
    callback_url: origin + '/?payment_return=discovery',
    customer: { email }
  }) })
  const transaction = fedapayObject(created, 'v1/transaction')
  const transactionId = String(transaction?.id || '')
  if (!/^\d+$/.test(transactionId)) throw new Error('fedapay-invalid-transaction')
  await db.set('fedapayOrders/' + transactionId, {
    uid: user.uid, transactionId, amount: DISCOVERY_PRICE_XOF, currency: 'XOF',
    kind: 'discovery_subscription', credits: DISCOVERY_CREDITS,
    status: 'pending', credited: false, createdAt: SERVER_TIMESTAMP
  })
  const tokenResponse = await fedapayRequest(env, '/transactions/' + encodeURIComponent(transactionId) + '/token', { method: 'POST', body: '{}' })
  const checkoutUrl = fedapayCheckoutUrl(tokenResponse)
  if (typeof checkoutUrl !== 'string' || !/^https:\/\//i.test(checkoutUrl)) throw new Error('fedapay-checkout-unavailable')
  return response(200, { checkoutUrl, transactionId })
}
async function createVoicePackPayment(request: Request, env: WorkerEnv, db: FirestoreRest, user: AuthenticatedUser): Promise<Response> {
  if (request.method !== 'POST') return response(405, { error: 'method-not-allowed' })
  if (!env.FEDAPAY_SECRET_KEY) return response(503, { error: 'fedapay-not-configured' })
  const profile = await db.get('users/' + user.uid)
  if (!profile.exists) return response(404, { error: 'profile-not-found' })
  const email = typeof user.email === 'string' && user.email ? user.email : (typeof profile.data?.email === 'string' ? profile.data.email : '')
  if (!email) return response(400, { error: 'customer-email-required' })
  const origin = new URL(request.url).origin
  const created = await fedapayRequest(env, '/transactions', { method: 'POST', body: JSON.stringify({
    description: 'Audinoo — Pack de 2 voix personnalisées (30 jours)',
    amount: VOICE_PACK_PRICE_XOF, currency: { iso: 'XOF' },
    callback_url: origin + '/?payment_return=voice',
    customer: { email }
  }) })
  const transaction = fedapayObject(created, 'v1/transaction')
  const transactionId = String(transaction?.id || '')
  if (!/^\d+$/.test(transactionId)) throw new Error('fedapay-invalid-transaction')
  await db.set('fedapayOrders/' + transactionId, {
    uid: user.uid, transactionId, amount: VOICE_PACK_PRICE_XOF, currency: 'XOF',
    kind: 'voice_pack', voiceSlots: VOICE_PACK_SIZE,
    status: 'pending', credited: false, createdAt: SERVER_TIMESTAMP
  })
  const tokenResponse = await fedapayRequest(env, '/transactions/' + encodeURIComponent(transactionId) + '/token', { method: 'POST', body: '{}' })
  const checkoutUrl = fedapayCheckoutUrl(tokenResponse)
  if (typeof checkoutUrl !== 'string' || !/^https:\/\//i.test(checkoutUrl)) throw new Error('fedapay-checkout-unavailable')
  return response(200, { checkoutUrl, transactionId })
}
async function confirmVoicePackPayment(env: WorkerEnv, db: FirestoreRest, transactionId: string, expectedUid = ''): Promise<Record<string, any>> {
  if (!env.FEDAPAY_SECRET_KEY) throw new Error('fedapay-not-configured')
  if (!/^\d+$/.test(String(transactionId || ''))) throw new Error('invalid-transaction-id')
  const orderRef = db.doc('fedapayOrders/' + transactionId)
  const order = await db.get(orderRef.path)
  if (!order.exists || order.data.kind !== 'voice_pack' || (expectedUid && order.data.uid !== expectedUid)) throw new Error('payment-order-not-found')
  if (order.data.credited === true) {
    const profile = await db.get('users/' + order.data.uid)
    const packs = Array.isArray(profile.data?.voicePacks) ? profile.data.voicePacks : []
    const remaining = packs.filter(pack => new Date(pack.expiresAt || 0).getTime() > Date.now()).reduce((sum, pack) => sum + Math.max(0, VOICE_PACK_SIZE - Number(pack.used || 0) - Number(pack.reserved || 0)), 0)
    return { status: 'approved', purchased: true, voiceSlotsRemaining: remaining }
  }
  const providerResponse = await fedapayRequest(env, '/transactions/' + encodeURIComponent(transactionId) + '?include=currency', { method: 'GET' })
  const transaction = fedapayObject(providerResponse, 'v1/transaction')
  const status = String(transaction?.status || '').toLowerCase()
  if (['canceled', 'cancelled', 'declined', 'failed', 'rejected', 'expired'].includes(status)) {
    await db.set(orderRef.path, { status: 'failed', providerStatus: status, failedAt: SERVER_TIMESTAMP }, true)
    return { status, failed: true, purchased: false }
  }
  if (status !== 'approved') return { status: status || 'pending', purchased: false }
  const currency = String(transaction.currency?.iso || transaction.currency?.name || transaction.currency || '').toUpperCase()
  if (Number(transaction.amount) !== VOICE_PACK_PRICE_XOF || currency !== 'XOF') throw new Error('payment-amount-mismatch')
  const profileRef = db.doc('users/' + order.data.uid)
  await db.runTransaction(async (tx: FirestoreTransaction) => {
    const [currentOrder, profile] = await Promise.all([tx.get(orderRef), tx.get(profileRef)])
    if (!currentOrder.exists || !profile.exists) throw new Error('payment-account-not-found')
    if (currentOrder.data().credited === true) return
    const now = Date.now()
    const pack = {
      packId: String(transactionId),
      used: 0,
      reserved: 0,
      createdAt: new Date(now),
      expiresAt: new Date(now + RETENTION_MS),
      transactionId: String(transactionId)
    }
    const packs = Array.isArray(profile.data().voicePacks) ? profile.data().voicePacks : []
    tx.update(profileRef, { voicePacks: [...packs.filter(item => String(item.packId || '') !== String(transactionId)), pack], updatedAt: SERVER_TIMESTAMP })
    tx.update(orderRef, { status: 'approved', credited: true, creditedAt: SERVER_TIMESTAMP })
  })
  const refreshed = await db.get(profileRef.path)
  const packs = Array.isArray(refreshed.data?.voicePacks) ? refreshed.data.voicePacks : []
  const remaining = packs.filter(pack => new Date(pack.expiresAt || 0).getTime() > Date.now()).reduce((sum, pack) => sum + Math.max(0, VOICE_PACK_SIZE - Number(pack.used || 0) - Number(pack.reserved || 0)), 0)
  return { status: 'approved', purchased: true, voiceSlotsRemaining: remaining }
}
async function createVoiceReactivationPayment(request: Request, env: WorkerEnv, db: FirestoreRest, user: AuthenticatedUser): Promise<Response> {
  if (request.method !== 'POST') return response(405, { error: 'method-not-allowed' })
  if (!env.FEDAPAY_SECRET_KEY) throw new Error('fedapay-not-configured')
  const profile = await db.get('users/' + user.uid)
  if (!profile.exists) throw new Error('profile-not-found')
  const packs = Array.isArray(profile.data?.voicePacks) ? profile.data.voicePacks : []
  const voices = Array.isArray(profile.data?.voiceProfiles) ? profile.data.voiceProfiles : (profile.data?.voiceProfile?.voiceId ? [profile.data.voiceProfile] : [])
  const now = Date.now()
  const expiredPack = packs.filter(pack => {
    const expiry = pack.expiresAt instanceof Date ? pack.expiresAt.getTime() : new Date(pack.expiresAt || 0).getTime()
    return Number.isFinite(expiry) && expiry <= now && Number(pack.used || 0) > 0 && voices.some(voice => String(voice.packId || '') === String(pack.packId || '') && voice.voiceId)
  }).sort((a,b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime())[0]
  if (!expiredPack) throw new Error('voice-reactivation-unavailable')
  const email = typeof user.email === 'string' && user.email ? user.email : (typeof profile.data?.email === 'string' ? profile.data.email : '')
  if (!email) throw new Error('customer-email-required')
  const origin = new URL(request.url).origin
  const created = await fedapayRequest(env, '/transactions', { method: 'POST', body: JSON.stringify({
    description: 'Audinoo — Réactivation de deux voix personnalisées (30 jours)',
    amount: VOICE_REACTIVATION_PRICE_XOF, currency: { iso: 'XOF' },
    callback_url: origin + '/?payment_return=voice_reactivation',
    customer: { email }
  }) })
  const transaction = fedapayObject(created, 'v1/transaction')
  const transactionId = String(transaction?.id || '')
  if (!/^\d+$/.test(transactionId)) throw new Error('fedapay-invalid-transaction')
  await db.set('fedapayOrders/' + transactionId, {
    uid: user.uid, transactionId, amount: VOICE_REACTIVATION_PRICE_XOF, currency: 'XOF',
    kind: 'voice_reactivation', voicePackId: String(expiredPack.packId),
    status: 'pending', credited: false, createdAt: SERVER_TIMESTAMP
  })
  const tokenResponse = await fedapayRequest(env, '/transactions/' + encodeURIComponent(transactionId) + '/token', { method: 'POST', body: '{}' })
  const checkoutUrl = fedapayCheckoutUrl(tokenResponse)
  if (typeof checkoutUrl !== 'string' || !/^https:\/\//i.test(checkoutUrl)) throw new Error('fedapay-checkout-unavailable')
  return response(200, { checkoutUrl, transactionId })
}
async function confirmVoiceReactivationPayment(env: WorkerEnv, db: FirestoreRest, transactionId: string, expectedUid = ''): Promise<Record<string, any>> {
  if (!env.FEDAPAY_SECRET_KEY) throw new Error('fedapay-not-configured')
  if (!/^\d+$/.test(String(transactionId || ''))) throw new Error('invalid-transaction-id')
  const orderRef = db.doc('fedapayOrders/' + transactionId)
  const order = await db.get(orderRef.path)
  if (!order.exists || order.data.kind !== 'voice_reactivation' || (expectedUid && order.data.uid !== expectedUid)) throw new Error('payment-order-not-found')
  if (order.data.credited === true) return { status: 'approved', reactivated: true }
  const providerResponse = await fedapayRequest(env, '/transactions/' + encodeURIComponent(transactionId) + '?include=currency', { method: 'GET' })
  const transaction = fedapayObject(providerResponse, 'v1/transaction')
  const status = String(transaction?.status || '').toLowerCase()
  if (['canceled', 'cancelled', 'declined', 'failed', 'rejected', 'expired'].includes(status)) {
    await db.set(orderRef.path, { status: 'failed', providerStatus: status, failedAt: SERVER_TIMESTAMP }, true)
    return { status, failed: true, reactivated: false }
  }
  if (status !== 'approved') return { status: status || 'pending', reactivated: false }
  const currency = String(transaction.currency?.iso || transaction.currency?.name || transaction.currency || '').toUpperCase()
  if (Number(transaction.amount) !== VOICE_REACTIVATION_PRICE_XOF || currency !== 'XOF') throw new Error('payment-amount-mismatch')
  const profileRef = db.doc('users/' + order.data.uid)
  await db.runTransaction(async (tx: FirestoreTransaction) => {
    const [currentOrder, profile] = await Promise.all([tx.get(orderRef), tx.get(profileRef)])
    if (!currentOrder.exists || !profile.exists) throw new Error('payment-account-not-found')
    if (currentOrder.data().credited === true) return
    const packId = String(currentOrder.data().voicePackId || '')
    const packs = Array.isArray(profile.data().voicePacks) ? [...profile.data().voicePacks] : []
    const packIndex = packs.findIndex(pack => String(pack.packId || '') === packId)
    if (packIndex < 0) throw new Error('voice-reactivation-unavailable')
    const voices = Array.isArray(profile.data().voiceProfiles) ? [...profile.data().voiceProfiles] : (profile.data().voiceProfile?.voiceId ? [profile.data().voiceProfile] : [])
    const restoredVoices = voices.filter(voice => String(voice.packId || '') === packId && voice.voiceId)
    if (!restoredVoices.length) throw new Error('voice-reactivation-unavailable')
    const expiresAt = new Date(Date.now() + RETENTION_MS)
    packs[packIndex] = { ...packs[packIndex], expiresAt, reactivatedAt: new Date(), reactivationCount: Math.max(0, Number(packs[packIndex].reactivationCount || 0)) + 1, lastReactivationTransactionId: String(transactionId) }
    const nextVoices = voices.map(voice => String(voice.packId || '') === packId ? { ...voice, expiresAt: expiresAt.toISOString() } : voice)
    const selectedId = String(profile.data().selectedVoiceId || '')
    const selected = nextVoices.find(voice => String(voice.voiceId) === selectedId && String(voice.packId || '') === packId) || nextVoices.find(voice => String(voice.packId || '') === packId)
    tx.update(profileRef, { voicePacks: packs, voiceProfiles: nextVoices, selectedVoiceId: selected.voiceId, voiceProfile: selected, updatedAt: SERVER_TIMESTAMP })
    tx.update(orderRef, { status: 'approved', credited: true, creditedAt: SERVER_TIMESTAMP, reactivatedAt: SERVER_TIMESTAMP })
  })
  return { status: 'approved', reactivated: true, expiresAt: new Date(Date.now() + RETENTION_MS).toISOString() }
}
async function confirmDiscoveryPayment(env: WorkerEnv, db: FirestoreRest, transactionId: string, expectedUid = ''): Promise<Record<string, any>> {
  if (!env.FEDAPAY_SECRET_KEY) throw new Error('fedapay-not-configured')
  if (!/^\d+$/.test(String(transactionId || ''))) throw new Error('invalid-transaction-id')
  const orderRef = db.doc('fedapayOrders/' + transactionId)
  const order = await db.get(orderRef.path)
  if (!order.exists || order.data.kind !== 'discovery_subscription' || (expectedUid && order.data.uid !== expectedUid)) throw new Error('payment-order-not-found')
  if (order.data.credited === true) {
    const profile = await db.get('users/' + order.data.uid)
    return { status: 'approved', active: true, expiresAt: profile.data?.discoverySubscription?.expiresAt || null }
  }
  const providerResponse = await fedapayRequest(env, '/transactions/' + encodeURIComponent(transactionId) + '?include=currency', { method: 'GET' })
  const transaction = fedapayObject(providerResponse, 'v1/transaction')
  const status = String(transaction?.status || '').toLowerCase()
  if (['canceled', 'cancelled', 'declined', 'failed', 'rejected', 'expired'].includes(status)) {
    await db.set(orderRef.path, { status: 'failed', providerStatus: status, failedAt: SERVER_TIMESTAMP }, true)
    return { status, failed: true, active: false }
  }
  if (status !== 'approved') return { status: status || 'pending', active: false }
  const currency = String(transaction.currency?.iso || transaction.currency?.name || transaction.currency || '').toUpperCase()
  if (Number(transaction.amount) !== DISCOVERY_PRICE_XOF || currency !== 'XOF') throw new Error('payment-amount-mismatch')
  const profileRef = db.doc('users/' + order.data.uid)
  await db.runTransaction(async (tx: FirestoreTransaction) => {
    const [currentOrder, profile] = await Promise.all([tx.get(orderRef), tx.get(profileRef)])
    if (!currentOrder.exists || !profile.exists) throw new Error('payment-account-not-found')
    if (currentOrder.data().credited === true) return
    const now = Date.now()
    const existing = profile.data().discoverySubscription || {}
    const oldExpiry = existing.expiresAt instanceof Date ? existing.expiresAt.getTime() : new Date(existing.expiresAt || 0).getTime()
    const start = Number.isFinite(oldExpiry) && oldExpiry > now ? oldExpiry : now
    const expiresAt = new Date(start + DISCOVERY_DURATION_MS)
    const currentPlanActive = isDiscoverySubscriptionActive(existing, now)
    tx.update(profileRef, {
      discoveryCredits: (currentPlanActive ? Math.max(0, Number(profile.data().discoveryCredits || 0)) : 0) + DISCOVERY_CREDITS,
      discoverySubscription: { status: 'active', startedAt: new Date(now), expiresAt, updatedAt: SERVER_TIMESTAMP, source: 'fedapay', lastTransactionId: transactionId },
      updatedAt: SERVER_TIMESTAMP
    })
    tx.update(orderRef, { status: 'approved', credited: true, creditedAt: SERVER_TIMESTAMP })
  })
  const refreshed = await db.get(profileRef.path)
  return { status: 'approved', active: true, expiresAt: refreshed.data?.discoverySubscription?.expiresAt || null }
}
async function adminActivateDiscovery(request: Request, db: FirestoreRest, user: AuthenticatedUser): Promise<Response> {
  if (request.method !== 'POST') return response(405, { error: 'method-not-allowed' })
  if (!(await adminAllowed(db, user.uid))) return response(403, { error: 'admin-required' })
  const profileRef = db.doc('users/' + user.uid)
  const now = Date.now()
  await db.runTransaction(async (tx: FirestoreTransaction) => {
    const profile = await tx.get(profileRef)
    if (!profile.exists) throw new Error('profile-not-found')
    const current = profile.data().discoverySubscription || {}
    if (isDiscoverySubscriptionActive(current, now)) return
    tx.update(profileRef, {
      discoveryCredits: DISCOVERY_CREDITS,
      discoverySubscription: { status: 'active', startedAt: new Date(now), expiresAt: new Date(now + DISCOVERY_DURATION_MS), source: 'admin-test', updatedAt: SERVER_TIMESTAMP },
      updatedAt: SERVER_TIMESTAMP
    })
  })
  const updated = await db.get(profileRef.path)
  return response(200, { active: true, expiresAt: updated.data?.discoverySubscription?.expiresAt ?? null, discoveryCredits: Math.max(0, Number(updated.data?.discoveryCredits || 0)) })
}
async function adminCancelDiscovery(request, db, user) {
  if (request.method !== 'POST') return response(405, { error: 'method-not-allowed' })
  if (!(await adminAllowed(db, user.uid))) return response(403, { error: 'admin-required' })
  const profileRef = db.doc('users/' + user.uid)
  const lockRef = db.doc('generationLocks/' + user.uid)
  let cancelled = false
  try {
    await db.runTransaction(async (tx: FirestoreTransaction) => {
      const [profile, lock] = await Promise.all([tx.get(profileRef), tx.get(lockRef)])
      if (!profile.exists) throw new Error('profile-not-found')
      if (lock.exists) throw new Error('generation-in-progress')
      const data = profile.data()
      const current = data.discoverySubscription || {}
      if (!isDiscoverySubscriptionActive(current)) {
        if (Number(data.discoveryCredits || 0) !== 0) tx.update(profileRef, { discoveryCredits: 0, updatedAt: SERVER_TIMESTAMP })
        return
      }
      let paidCredits = Math.max(0, Number(data.paidCredits || 0))
      if (!Object.hasOwn(data, 'discoveryCredits')) {
        const split = await splitLegacyDiscoveryCredits(db, user.uid, data)
        if (split) paidCredits = split.paidCredits
      }
      tx.update(profileRef, {
        paidCredits,
        discoveryCredits: 0,
        discoverySubscription: { ...current, status: 'cancelled', cancelledAt: new Date(), updatedAt: SERVER_TIMESTAMP },
        updatedAt: SERVER_TIMESTAMP,
        ...(!Object.hasOwn(data, 'discoveryCredits') ? { discoveryCreditLedgerMigratedAt: SERVER_TIMESTAMP } : {})
      })
      cancelled = true
    })
  } catch (error) {
    if (error instanceof Error && error.message === 'generation-in-progress') return response(409, { error: 'generation-in-progress' })
    throw error
  }
  const updated = await db.get(profileRef.path)
  return response(200, {
    cancelled,
    active: false,
    discoveryCredits: 0,
    paidCredits: Math.max(0, Number(updated.data?.paidCredits || 0))
  })
}
async function hasAvailableVoicePackSlot(db, uid) {
  const profile = await db.get('users/' + uid)
  const packs = Array.isArray(profile.data?.voicePacks) ? profile.data.voicePacks : []
  const now = Date.now()
  return packs.some(pack => {
    const expiry = pack.expiresAt instanceof Date ? pack.expiresAt.getTime() : new Date(pack.expiresAt || 0).getTime()
    return Number.isFinite(expiry) && expiry > now && Math.max(0, Number(pack.used || 0)) + Math.max(0, Number(pack.reserved || 0)) < VOICE_PACK_SIZE
  })
}
function voiceApiHeaders(env) {
  if (!env.SUNOAPI_KEY) throw new Error('music-provider-not-configured')
  return { authorization: 'Bearer ' + env.SUNOAPI_KEY, 'content-type': 'application/json', accept: 'application/json' }
}
async function voiceUpload(request, env, db, user) {
  if (request.method !== 'POST') return response(405, { error: 'method-not-allowed' })
  if (!(await hasAvailableVoicePackSlot(db, user.uid))) return response(402, { error: 'voice-pack-required' })
  if (!env.AUDIO_BUCKET) return response(503, { error: 'voice-storage-not-configured' })
  const form = await request.formData()
  const audio = form.get('audio')
  const kind = String(form.get('kind') || '')
  if (!(audio instanceof File) || !audio.type.startsWith('audio/') || audio.size < 1024 || audio.size > 15 * 1024 * 1024 || !['sample', 'verification'].includes(kind)) return response(400, { error: 'invalid-voice-audio' })
  const token = Array.from(crypto.getRandomValues(new Uint8Array(24))).map(x => x.toString(16).padStart(2, '0')).join('')
  const extension = audio.type.includes('wav') ? 'wav' : audio.type.includes('ogg') ? 'ogg' : audio.type.includes('mp4') ? 'm4a' : 'mp3'
  const key = 'voice-private/' + user.uid + '/' + crypto.randomUUID() + '.' + extension
  await env.AUDIO_BUCKET.put(key, await audio.arrayBuffer(), { httpMetadata: { contentType: audio.type, cacheControl: 'private, no-store' }, customMetadata: { uid: user.uid, kind } })
  await db.set('voiceFileTokens/' + token, { uid: user.uid, key, contentType: audio.type, expiresAt: new Date(Date.now() + 60 * 60 * 1000), createdAt: SERVER_TIMESTAMP })
  return response(200, { token, url: new URL('/api/voice-file/' + token, request.url).toString() })
}
async function publicVoiceFile(request, env, db, token) {
  if (request.method !== 'GET' || !/^[a-f0-9]{48}$/.test(token || '')) return response(404, { error: 'voice-file-not-found' })
  const record = await db.get('voiceFileTokens/' + token)
  const expiry = record.data?.expiresAt instanceof Date ? record.data.expiresAt.getTime() : new Date(record.data?.expiresAt || 0).getTime()
  if (!record.exists || !record.data?.key || !Number.isFinite(expiry) || expiry <= Date.now()) return response(404, { error: 'voice-file-not-found' })
  const object = await env.AUDIO_BUCKET?.get(record.data.key)
  if (!object) return response(404, { error: 'voice-file-not-found' })
  return new Response(object.body, { headers: { 'content-type': record.data.contentType || 'audio/mpeg', 'cache-control': 'public, max-age=300', 'access-control-allow-origin': '*' , 'x-content-type-options': 'nosniff' } })
}
async function voiceValidate(request, env, db, user) {
  if (request.method !== 'POST') return response(405, { error: 'method-not-allowed' })
  if (!(await hasAvailableVoicePackSlot(db, user.uid))) return response(402, { error: 'voice-pack-required' })
  const body = await request.json().catch(() => ({}))
  const token = String(body.token || '')
  const voiceName = String(body.voiceName || 'Ma voix').trim().slice(0, 40)
  const start = Number(body.vocalStartS ?? 0), end = Number(body.vocalEndS ?? 15)
  const source = await db.get('voiceFileTokens/' + token)
  if (!source.exists || source.data.uid !== user.uid || !Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start || end - start < 5 || end - start > 120) return response(400, { error: 'invalid-voice-source' })
  const origin = new URL(request.url).origin
  const result = await fetch(SUNO_VOICE_VALIDATE_URL, { method: 'POST', headers: voiceApiHeaders(env), body: JSON.stringify({ voiceUrl: origin + '/api/voice-file/' + token, vocalStartS: start, vocalEndS: end, language: 'fr' }), signal: AbortSignal.timeout(25000) })
  const payload = await result.json().catch(() => ({}))
  if (!result.ok || payload.code !== 200 || !payload.data?.taskId) return response(502, { error: 'voice-validation-rejected', providerMessage: String(payload.msg || '') })
  const taskId = String(payload.data.taskId)
  await db.set('users/' + user.uid + '/voiceTasks/' + taskId, { taskId, voiceName, stage: 'validating', sourceToken: token, createdAt: SERVER_TIMESTAMP })
  return response(200, { taskId })
}
async function voiceValidateInfo(request, env, db, user, url) {
  if (request.method !== 'GET') return response(405, { error: 'method-not-allowed' })
  const taskId = url.searchParams.get('taskId') || ''
  const task = await db.get('users/' + user.uid + '/voiceTasks/' + taskId)
  if (!task.exists) return response(404, { error: 'voice-task-not-found' })
  const result = await fetch(SUNO_VOICE_VALIDATE_INFO_URL + '?taskId=' + encodeURIComponent(taskId), { headers: { authorization: 'Bearer ' + env.SUNOAPI_KEY, accept: 'application/json' }, signal: AbortSignal.timeout(20000) })
  const payload = await result.json().catch(() => ({}))
  if (!result.ok || payload.code !== 200) return response(502, { error: 'voice-status-unavailable' })
  if (payload.data?.validateInfo) await db.set('users/' + user.uid + '/voiceTasks/' + taskId, { validateInfo: String(payload.data.validateInfo), stage: String(payload.data.status || 'wait_validating') }, true)
  return response(200, { taskId, status: payload.data?.status || 'processing', validateInfo: payload.data?.validateInfo || '', errorMessage: payload.data?.errorMessage || '' })
}
async function releaseVoicePackReservation(db, uid, taskId) {
  const profileRef = db.doc('users/' + uid)
  const taskRef = db.doc('users/' + uid + '/voiceTasks/' + taskId)
  await db.runTransaction(async (tx: FirestoreTransaction) => {
    const [profile, task] = await Promise.all([tx.get(profileRef), tx.get(taskRef)])
    if (!profile.exists || !task.exists || task.data().slotReserved !== true) return
    const packId = String(task.data().voicePackId || '')
    const packs = Array.isArray(profile.data().voicePacks) ? [...profile.data().voicePacks] : []
    const index = packs.findIndex(pack => String(pack.packId || '') === packId)
    if (index >= 0) packs[index] = { ...packs[index], reserved: Math.max(0, Number(packs[index].reserved || 0) - 1) }
    tx.update(profileRef, { voicePacks: packs, updatedAt: SERVER_TIMESTAMP })
    tx.update(taskRef, { slotReserved: false, stage: 'wait_validating' })
  })
}
async function voiceCreate(request, env, db, user) {
  if (request.method !== 'POST') return response(405, { error: 'method-not-allowed' })
  const body = await request.json().catch(() => ({}))
  const taskId = String(body.taskId || ''), token = String(body.token || '')
  const requestedVoiceName = String(body.voiceName || 'Ma voix').trim().slice(0, 40) || 'Ma voix'
  const taskRef = db.doc('users/' + user.uid + '/voiceTasks/' + taskId)
  const profileRef = db.doc('users/' + user.uid)
  const verify = await db.get('voiceFileTokens/' + token)
  const verifyExpiry = verify.data?.expiresAt instanceof Date ? verify.data.expiresAt.getTime() : new Date(verify.data?.expiresAt || 0).getTime()
  if (!verify.exists || verify.data.uid !== user.uid || !Number.isFinite(verifyExpiry) || verifyExpiry <= Date.now()) return response(400, { error: 'voice-verification-not-ready' })
  let reservedPackId = ''
  try {
    await db.runTransaction(async (tx: FirestoreTransaction) => {
      const [profile, task] = await Promise.all([tx.get(profileRef), tx.get(taskRef)])
      if (!profile.exists || !task.exists || task.data().stage !== 'wait_validating') throw new Error('voice-verification-not-ready')
      const now = Date.now()
      const packs = Array.isArray(profile.data().voicePacks) ? profile.data().voicePacks : []
      const index = packs.findIndex(pack => {
        const expiry = pack.expiresAt instanceof Date ? pack.expiresAt.getTime() : new Date(pack.expiresAt || 0).getTime()
        return Number.isFinite(expiry) && expiry > now && Math.max(0, Number(pack.used || 0)) + Math.max(0, Number(pack.reserved || 0)) < VOICE_PACK_SIZE
      })
      if (index < 0) throw new Error('voice-pack-required')
      const nextPacks = [...packs]
      const pack = { ...nextPacks[index] }
      pack.reserved = Math.max(0, Number(pack.reserved || 0)) + 1
      reservedPackId = String(pack.packId)
      nextPacks[index] = pack
      tx.update(profileRef, { voicePacks: nextPacks, updatedAt: SERVER_TIMESTAMP })
      tx.update(taskRef, { voiceName: requestedVoiceName, stage: 'creating-requested', voicePackId: reservedPackId, slotReserved: true },)
    })
  } catch (error) {
    if (error instanceof Error && error.message === 'voice-pack-required') return response(402, { error: 'voice-pack-required' })
    if (error instanceof Error && error.message === 'voice-verification-not-ready') return response(409, { error: error.message })
    throw error
  }
  let result, payload
  try {
    result = await fetch(SUNO_VOICE_GENERATE_URL, { method: 'POST', headers: voiceApiHeaders(env), body: JSON.stringify({ taskId, verifyUrl: new URL('/api/voice-file/' + token, request.url).toString(), voiceName: requestedVoiceName, description: 'Voix personnalisée créée par son propriétaire sur Audinoo', style: 'French singing voice', singerSkillLevel: 'beginner' }), signal: AbortSignal.timeout(25000) })
    payload = await result.json().catch(() => ({}))
  } catch (error) {
    await releaseVoicePackReservation(db, user.uid, taskId)
    throw error
  }
  if (!result.ok || payload.code !== 200 || !payload.data?.taskId) {
    await releaseVoicePackReservation(db, user.uid, taskId)
    return response(502, {
      error: 'voice-creation-rejected',
      providerMessage: String(payload.msg || payload.data?.errorMessage || 'Le fournisseur a refusé la création de la voix.'),
      providerCode: payload.code ?? null,
      providerDetails: String(payload.data?.errorMessage || '').slice(0, 240)
    })
  }
  await db.set(taskRef.path, { stage: 'creating', creationTaskId: String(payload.data.taskId), verificationToken: token }, true)
  return response(200, { taskId, creationTaskId: String(payload.data.taskId) })
}
async function selectVoiceProfile(request, db, user) {
  if (request.method !== 'POST') return response(405, { error: 'method-not-allowed' })
  const body = await request.json().catch(() => ({}))
  const voiceId = body.voiceId == null ? '' : String(body.voiceId).trim()
  if (voiceId.length > 200) return response(400, { error: 'invalid-voice-id' })
  const profileRef = db.doc('users/' + user.uid)
  let selected = null
  await db.runTransaction(async (tx: FirestoreTransaction) => {
    const profile = await tx.get(profileRef)
    if (!profile.exists) throw new Error('profile-not-found')
    const data = profile.data()
    const voices = Array.isArray(data.voiceProfiles) ? data.voiceProfiles : (data.voiceProfile?.voiceId ? [data.voiceProfile] : [])
    const now = Date.now()
    const activePackIds = new Set((Array.isArray(data.voicePacks) ? data.voicePacks : []).filter(pack => {
      const expiry = pack.expiresAt instanceof Date ? pack.expiresAt.getTime() : new Date(pack.expiresAt || 0).getTime()
      return Number.isFinite(expiry) && expiry > now
    }).map(pack => String(pack.packId)))
    if (voiceId) {
      selected = voices.find(item => String(item.voiceId || '') === voiceId && (item.packId ? activePackIds.has(String(item.packId)) : isDiscoverySubscriptionActive(data.discoverySubscription, now))) || null
      if (!selected) throw new Error('voice-profile-not-found')
      tx.update(profileRef, { selectedVoiceId: voiceId, voiceProfile: selected, updatedAt: SERVER_TIMESTAMP })
    } else {
      tx.update(profileRef, { selectedVoiceId: '', voiceProfile: null, updatedAt: SERVER_TIMESTAMP })
    }
  })
  return response(200, { selectedVoiceId: voiceId, name: selected?.name || null })
}
async function voiceStatus(request, env, db, user, url) {
  if (request.method !== 'GET') return response(405, { error: 'method-not-allowed' })
  const taskId = url.searchParams.get('taskId') || ''
  const task = await db.get('users/' + user.uid + '/voiceTasks/' + taskId)
  if (!task.exists || !task.data.creationTaskId) return response(404, { error: 'voice-task-not-found' })
  if (task.data.stage === 'success' && task.data.voiceId) return response(200, { status: 'success', ready: true, voiceId: task.data.voiceId, voiceName: task.data.voiceName || 'Ma voix' })
  const result = await fetch(SUNO_VOICE_RECORD_URL + '?taskId=' + encodeURIComponent(task.data.creationTaskId), { headers: { authorization: 'Bearer ' + env.SUNOAPI_KEY, accept: 'application/json' }, signal: AbortSignal.timeout(20000) })
  const payload = await result.json().catch(() => ({}))
  if (!result.ok || payload.code !== 200) return response(502, {
    error: 'voice-status-unavailable',
    providerMessage: String(payload.msg || payload.data?.errorMessage || 'Le fournisseur ne renvoie pas le statut de la voix.'),
    providerCode: payload.code ?? null,
    providerDetails: String(payload.data?.errorMessage || '').slice(0, 240)
  })
  const state = String(payload.data?.status || 'processing').toLowerCase()
  if (['fail', 'failed', 'processing_validate_fail'].includes(state) && task.data.slotReserved === true) await releaseVoicePackReservation(db, user.uid, taskId)
  let ready = false
  const voiceId = String(payload.data?.voiceId || '')
  if (state === 'success' && voiceId) {
    const check = await fetch(SUNO_VOICE_CHECK_URL, { method: 'POST', headers: voiceApiHeaders(env), body: JSON.stringify({ task_id: task.data.creationTaskId }), signal: AbortSignal.timeout(20000) })
    const checkPayload = await check.json().catch(() => ({}))
    if (!check.ok || checkPayload.code !== 200) return response(502, {
      error: 'voice-availability-check-failed',
      providerMessage: String(checkPayload.msg || checkPayload.data?.errorMessage || 'Impossible de confirmer la disponibilité de la voix.'),
      providerCode: checkPayload.code ?? null,
      providerDetails: String(checkPayload.data?.errorMessage || '').slice(0, 240)
    })
    ready = checkPayload.data?.isAvailable === true
    if (ready) {
      const profileRef = db.doc('users/' + user.uid)
      const taskRef = db.doc('users/' + user.uid + '/voiceTasks/' + taskId)
      let packExpired = false
      await db.runTransaction(async (tx: FirestoreTransaction) => {
        const [profile, currentTask] = await Promise.all([tx.get(profileRef), tx.get(taskRef)])
        if (!profile.exists || !currentTask.exists) throw new Error('voice-task-not-found')
        if (currentTask.data().stage === 'success') return
        const current = profile.data()
        const packs = Array.isArray(current.voicePacks) ? [...current.voicePacks] : []
        const packIndex = packs.findIndex(item => String(item.packId || '') === String(currentTask.data().voicePackId || ''))
        if (packIndex < 0) throw new Error('voice-pack-required')
        const pack = { ...packs[packIndex] }
        const expiry = pack.expiresAt instanceof Date ? pack.expiresAt.getTime() : new Date(pack.expiresAt || 0).getTime()
        if (!Number.isFinite(expiry) || expiry <= Date.now()) {
          packExpired = true
          pack.reserved = Math.max(0, Number(pack.reserved || 0) - 1)
          packs[packIndex] = pack
          tx.update(profileRef, { voicePacks: packs, updatedAt: SERVER_TIMESTAMP })
          tx.update(taskRef, { stage: 'expired', slotReserved: false })
          return
        }
        pack.reserved = Math.max(0, Number(pack.reserved || 0) - 1)
        pack.used = Math.min(VOICE_PACK_SIZE, Math.max(0, Number(pack.used || 0)) + 1)
        packs[packIndex] = pack
        const voices = Array.isArray(current.voiceProfiles) ? current.voiceProfiles : (current.voiceProfile?.voiceId ? [current.voiceProfile] : [])
        const createdAt = new Date().toISOString()
        const expiresAt = pack.expiresAt instanceof Date ? pack.expiresAt.toISOString() : new Date(pack.expiresAt).toISOString()
        const nextVoices = [...voices.filter(item => String(item.voiceId || '') !== voiceId), { voiceId, name: task.data.voiceName || 'Ma voix', createdAt, expiresAt, taskId, packId: pack.packId }]
        const nextSelected = nextVoices[nextVoices.length - 1]
        tx.update(profileRef, { voicePacks: packs, voiceProfiles: nextVoices, selectedVoiceId: voiceId, voiceProfile: nextSelected, updatedAt: SERVER_TIMESTAMP })
        tx.update(taskRef, { stage: 'success', voiceId, slotReserved: false })
      })
      if (packExpired) return response(410, { error: 'voice-pack-expired' })
    }
  }
  return response(200, {
    status: state,
    ready,
    voiceId: voiceId || null,
    voiceName: task.data.voiceName || 'Ma voix',
    errorCode: payload.data?.errorCode ?? null,
    errorMessage: String(payload.data?.errorMessage || ''),
    providerMessage: String(payload.msg || '')
  })
}

async function confirmCreditPayment(env, db, transactionId) {
  if (!env.FEDAPAY_SECRET_KEY) throw new Error('fedapay-not-configured')
  if (!/^\d+$/.test(String(transactionId || ''))) throw new Error('invalid-transaction-id')
  const orderRef = db.doc('fedapayOrders/' + transactionId)
  const order = await db.get(orderRef.path)
  if (!order.exists) throw new Error('payment-order-not-found')
  if (order.data.credited === true) {
    const profile = await db.get('users/' + order.data.uid)
    return { status: 'approved', credited: true, paidCredits: Number(profile.data?.paidCredits || 0) }
  }
  if (order.data.status === 'failed' && ['canceled', 'cancelled', 'declined', 'failed', 'rejected', 'expired'].includes(String(order.data.providerStatus || '').toLowerCase())) {
    return { status: String(order.data.providerStatus).toLowerCase(), failed: true, credited: false }
  }
  const responseBody = await fedapayRequest(env, '/transactions/' + encodeURIComponent(transactionId) + '?include=currency', { method: 'GET' })
  const transaction = fedapayObject(responseBody, 'v1/transaction')
  const status = String(transaction?.status || '').toLowerCase()
  if (['canceled', 'cancelled', 'declined', 'failed', 'rejected', 'expired'].includes(status)) {
    await db.set(orderRef.path, { status: 'failed', providerStatus: status, failedAt: SERVER_TIMESTAMP }, true)
    return { status, failed: true, credited: false }
  }
  if (status !== 'approved') return { status: status || 'pending', credited: false }
  const amount = Number(transaction.amount)
  const currency = String(transaction.currency?.iso || transaction.currency?.name || transaction.currency || '').toUpperCase()
  if (amount !== Number(order.data.amount) || currency !== 'XOF') throw new Error('payment-amount-mismatch')
  await db.runTransaction(async (tx: FirestoreTransaction) => {
    const [currentOrder, profile] = await Promise.all([tx.get(orderRef), tx.get(db.doc('users/' + order.data.uid))])
    if (!currentOrder.exists || !profile.exists) throw new Error('payment-account-not-found')
    if (currentOrder.data().credited === true) return
    tx.update(db.doc('users/' + order.data.uid), { paidCredits: Math.max(0, Number(profile.data().paidCredits || 0)) + Number(currentOrder.data().credits || CREDIT_QUANTITY), updatedAt: SERVER_TIMESTAMP })
    tx.update(orderRef, { status: 'approved', credited: true, creditedAt: SERVER_TIMESTAMP })
  })
  const refreshed = await db.get('users/' + order.data.uid)
  return { status: 'approved', credited: true, paidCredits: Number(refreshed.data?.paidCredits || 0) }
}
async function fedapayWebhook(request, env, db) {
  if (request.method !== 'POST') return response(405, { error: 'method-not-allowed' })
  const payload = await request.json().catch(() => ({}))
  const event = payload?.name || payload?.event || ''
  const transactionId = String(payload?.entity?.id || payload?.data?.entity?.id || payload?.data?.id || payload?.entity?.id || '')
  if (!['transaction.approved', 'transaction.canceled', 'transaction.declined'].includes(event) || !/^\d+$/.test(transactionId)) return response(200, { received: true, ignored: true })
  try {
    const order = await db.get('fedapayOrders/' + transactionId)
    if (order.exists && order.data.kind === 'track_download') await confirmTrackPurchase(env, db, transactionId)
    else if (order.exists && order.data.kind === 'discovery_subscription') await confirmDiscoveryPayment(env, db, transactionId)
    else if (order.exists && order.data.kind === 'voice_pack') await confirmVoicePackPayment(env, db, transactionId)
    else if (order.exists && order.data.kind === 'voice_reactivation') await confirmVoiceReactivationPayment(env, db, transactionId)
    else await confirmCreditPayment(env, db, transactionId)
    return response(200, { received: true })
  } catch (error) {
    console.error('[Audinoo FedaPay webhook]', error)
    return response(400, { error: 'payment-confirmation-failed' })
  }
}
async function generate(request, env, db, user) {
  if (request.method !== 'POST') return response(405, { error: 'method-not-allowed' })
  if (!env.SUNOAPI_KEY) return response(503, { error: 'music-provider-not-configured' })
  let body
  try { body = await request.json() } catch { return response(400, { error: 'invalid-json' }) }
  const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : ''
  const customMode = body.customMode === true
  const style = typeof body.style === 'string' ? body.style.trim() : ''
  const title = typeof body.title === 'string' ? body.title.trim() : ''
  let voiceId = ''
  if (prompt.length < 10) return response(400, { error: 'prompt-too-short' })
  if (customMode && (prompt.length > 5000 || style.length > 1000 || title.length > 80)) return response(400, { error: 'prompt-too-long' })
  if (customMode && !style) return response(400, { error: 'advanced-fields-required' })
  if (!customMode && prompt.length > 400) return response(400, { error: 'prompt-too-long' })
  await ensureFreeGenerationCounter(db)
  const priorGenerationRows = await db.runQuery({ from: [{ collectionId: 'generations' }], limit: 1 }, 'users/' + user.uid)
  const isFirstGenerationForAccount = (priorGenerationRows || []).length === 0
  const profile = 'users/' + user.uid, lock = 'generationLocks/' + user.uid, requestId = crypto.randomUUID()
  let campaign = null
  try {
    await db.runTransaction(async (tx: FirestoreTransaction) => {
      const policyRef = db.doc('settings/credits')
      const [p, policy, l] = await Promise.all([tx.get(db.doc(profile)), tx.get(policyRef), tx.get(db.doc(lock))])
      if (!p.exists) throw new Error('profile-not-found')
      if (l.exists) throw new Error('generation-already-running')
      const data = p.data(), rules = policy.exists ? policy.data() : { enabled: true, activeCampaignId: FREE_CREDIT_CAMPAIGN_ID, freeGenerationCount: 0, freeGenerationReservations: 0, freeGenerationCampaignId: FREE_CREDIT_CAMPAIGN_ID }
      campaign = data.freeCreditCampaignId || (!data.freeCreditPolicyAssigned ? FREE_CREDIT_CAMPAIGN_ID : null)
      const counterMatchesCampaign = rules.freeGenerationCampaignId === rules.activeCampaignId
      const freeCount = counterMatchesCampaign ? Math.max(0, Number(rules.freeGenerationCount || 0)) : 0
      const reservations = counterMatchesCampaign ? Math.max(0, Number(rules.freeGenerationReservations || 0)) : 0
      const hasFreeSlot = freeCount + reservations < FREE_GENERATION_LIMIT
      const hasFreeCredit = Boolean(rules.enabled && hasFreeSlot && campaign && campaign === rules.activeCampaignId && data.freeCreditUsed !== true)
      const discoveryPlan = data.discoverySubscription || {}
      const discoveryIsActive = isDiscoverySubscriptionActive(discoveryPlan)
      const hasDiscoveryCredit = discoveryIsActive && Number(data.discoveryCredits || 0) > 0
      const hasPaidCredit = Number(data.paidCredits || 0) > 0
      const creditType = hasFreeCredit ? 'free' : hasDiscoveryCredit ? 'discovery' : hasPaidCredit ? 'paid' : ''
      if (!creditType) throw new Error('no-free-credit')
      {
        const now = Date.now()
        const voices = Array.isArray(data.voiceProfiles) ? data.voiceProfiles : (data.voiceProfile?.voiceId ? [data.voiceProfile] : [])
        const activePackIds = new Set((Array.isArray(data.voicePacks) ? data.voicePacks : []).filter(pack => {
          const expiry = pack.expiresAt instanceof Date ? pack.expiresAt.getTime() : new Date(pack.expiresAt || 0).getTime()
          return Number.isFinite(expiry) && expiry > now
        }).map(pack => String(pack.packId)))
        const selectedVoiceId = Object.prototype.hasOwnProperty.call(data, 'selectedVoiceId') ? String(data.selectedVoiceId || '') : String(data.voiceProfile?.voiceId || '')
        const selectedVoice = voices.find(item => String(item.voiceId || '') === selectedVoiceId && (item.packId ? activePackIds.has(String(item.packId)) : discoveryIsActive && (!item.expiresAt || new Date(item.expiresAt).getTime() > now)))
        voiceId = String(selectedVoice?.voiceId || '')
      }
      if (creditType === 'free') tx.update(policyRef, { freeGenerationReservations: reservations + 1 })
      if (creditType === 'discovery') tx.update(db.doc(profile), { discoveryCredits: Math.max(0, Number(data.discoveryCredits || 0) - 1), updatedAt: SERVER_TIMESTAMP })
      tx.create(db.doc(lock), { requestId, uid: user.uid, creditType, campaignId: creditType === 'free' ? campaign : null, createdAt: SERVER_TIMESTAMP })
    })
  } catch (error) {
    const mapped = { 'profile-not-found': [404, 'profile-not-found'], 'generation-already-running': [409, 'generation-already-running'], 'no-free-credit': [402, 'no-free-credit'] }[error.message]
    if (mapped) return response(mapped[0], { error: mapped[1] })
    throw error
  }
  // En mode Simple, l'utilisateur fournit un thème, pas des paroles.
  // SunoAPI.org reste responsable de composer les paroles et la musique.
  // On reformule uniquement la consigne pour lui demander explicitement
  // d'inventer la chanson au lieu de reprendre la phrase de départ.
  const generationPrompt = customMode
    ? prompt
    : ('Crée une chanson originale complète. Invente toi-même les paroles et le refrain. Ne répète pas la demande. Thème : ' + prompt).slice(0, 500)
  const generationStyle = style
  const generationTitle = title
  const providerCustomMode = customMode
  let provider, result
  try {
    provider = await fetch(SUNO_GENERATE_URL, { method: 'POST', headers: { authorization: 'Bearer ' + env.SUNOAPI_KEY, 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify({ prompt: generationPrompt, ...(providerCustomMode ? { style: generationStyle, ...(generationTitle ? { title: generationTitle } : {}) } : {}), ...(voiceId ? { personaId: voiceId, personaModel: 'voice_persona' } : {}), customMode: providerCustomMode, instrumental: false, model: 'V6', callBackUrl: (env.PUBLIC_BASE_URL || new URL(request.url).origin) + '/api/suno-callback' }), signal: AbortSignal.timeout(25000) })
    result = await provider.json().catch(() => ({}))
  } catch (error) {
    await releaseGenerationReservation(db, lock, requestId)
    console.error('[Audinoo generation provider]', error)
    return response(502, { error: 'music-provider-unavailable' })
  }
  if (!provider.ok || result.code !== 200 || !result.data?.taskId) {
    await releaseGenerationReservation(db, lock, requestId)
    return response(502, { error: 'music-provider-rejected-request', providerCode: Number(result.code), providerMessage: typeof result.msg === 'string' ? result.msg : '' })
  }
  const taskId = String(result.data.taskId)
  const expiresAt = new Date(Date.now() + RETENTION_MS)
  await db.runTransaction(async (tx: FirestoreTransaction) => {
    const policyRef = db.doc('settings/credits')
    const [p,l,policy] = await Promise.all([tx.get(db.doc(profile)),tx.get(db.doc(lock)),tx.get(policyRef)])
    if (!p.exists || !l.exists || l.data().requestId !== requestId) throw new Error('generation-reservation-lost')
    if (l.data().creditType === 'paid') {
      const remaining = Number(p.data().paidCredits || 0)
      if (remaining < 1) throw new Error('no-free-credit')
      tx.update(db.doc(profile), { paidCredits: remaining - 1, updatedAt: SERVER_TIMESTAMP })
    } else if (l.data().creditType === 'free') {
      tx.update(db.doc(profile), { freeCreditUsed: true, freeCreditUsedAt: SERVER_TIMESTAMP })
      if (policy.exists && policy.data().freeGenerationCampaignId === l.data().campaignId) {
        const freeGenerationCount = Math.min(FREE_GENERATION_LIMIT, Math.max(0, Number(policy.data().freeGenerationCount || 0)) + 1)
        const freeGenerationReservations = Math.max(0, Number(policy.data().freeGenerationReservations || 0) - 1)
        tx.update(policyRef, {
          freeGenerationCount,
          freeGenerationReservations,
          ...(freeGenerationCount >= FREE_GENERATION_LIMIT ? { enabled: false, activeCampaignId: null, freeOfferExhausted: true, freeOfferDisabledAt: SERVER_TIMESTAMP } : {})
        })
      }
    }
    tx.delete(db.doc(lock))
    const paidCreditUsed = l.data().creditType === 'paid'
    const downloadIncluded = paidCreditUsed || l.data().creditType === 'discovery'
    tx.create(db.doc(profile + '/generations/' + taskId), { taskId, uid: user.uid, title: generationTitle.slice(0,80) || 'Sans titre', prompt: generationPrompt.slice(0,5000), ...(generationStyle ? { style: generationStyle.slice(0,1000) } : {}), ...(!customMode ? { originalIdea: prompt.slice(0,400) } : {}), state: 'PENDING', paidCreditUsed, downloadIncluded, welcomeVideoEligible: isFirstGenerationForAccount && paidCreditUsed, createdAt: SERVER_TIMESTAMP, expiresAt })
  })
  libraryResponseCache.delete(user.uid)
  return response(202, { taskId, status: 'PENDING', freeCreditUsed: true,  })
}
async function releaseVideoCredit(db, uid, lockPath) {
  const profileRef = db.doc('users/' + uid), lockRef = db.doc(lockPath), policyRef = db.doc('settings/credits')
  const initialLock = await db.get(lockPath)
  const generationRef = initialLock.exists ? db.doc('users/' + uid + '/generations/' + initialLock.data.taskId) : null
  await db.runTransaction(async (tx: FirestoreTransaction) => {
    const [profile, lock, policy, generation] = await Promise.all([tx.get(profileRef), tx.get(lockRef), tx.get(policyRef), generationRef ? tx.get(generationRef) : Promise.resolve(null)])
    if (!lock.exists || lock.data().uid !== uid) return
    const creditType = String(lock.data().creditType || 'paid')
    if (creditType === 'paid' && profile.exists) tx.update(profileRef, { paidCredits: Math.max(0, Number(profile.data().paidCredits || 0)) + 1, updatedAt: SERVER_TIMESTAMP })
    if (creditType === 'discovery' && profile.exists) {
      const plan = profile.data().discoverySubscription || {}
      if (isDiscoverySubscriptionActive(plan)) tx.update(profileRef, { discoveryCredits: Math.max(0, Number(profile.data().discoveryCredits || 0)) + 1, updatedAt: SERVER_TIMESTAMP })
    }
    if (creditType === 'free' && policy.exists && policy.data().freeGenerationCampaignId === lock.data().campaignId) {
      tx.update(policyRef, { freeGenerationReservations: Math.max(0, Number(policy.data().freeGenerationReservations || 0) - 1) })
    }
    if (creditType === 'welcome') {
      tx.update(profileRef, { welcomeVideoClaimed: false, welcomeVideoClaimedAt: null, updatedAt: SERVER_TIMESTAMP })
      if (generation?.exists) tx.update(generationRef, { welcomeVideoEligible: true, welcomeVideoClaimed: false })
    }
    tx.delete(lockRef)
  })
  libraryResponseCache.delete(uid)
}
async function welcomeSongOffer(request, db, user) {
  if (request.method !== 'GET') return response(405, { error: 'method-not-allowed' })
  const [profile, rows] = await Promise.all([
    db.get('users/' + user.uid),
    db.runQuery({ from: [{ collectionId: 'generations' }], limit: 1000 }, 'users/' + user.uid)
  ])
  if (!profile.exists) return response(404, { error: 'profile-not-found' })
  const generations = (rows || []).map(row => fromFields(row.document?.fields || {}))
  const hasPendingWelcomeSong = generations.some(item => item.welcomeVideoEligible === true)
  const eligible = profile.data?.welcomeVideoClaimed !== true && (generations.length === 0 || hasPendingWelcomeSong)
  return response(200, { eligible, hasCreatedSong: generations.length > 0, hasPendingWelcomeSong, videoOffer: eligible ? { price: 0, currency: 'XOF', firstSongPrice: 300 } : null })
}
async function createVideoForTrack(request, env, db, user) {
  if (request.method !== 'POST') return response(405, { error: 'method-not-allowed' })
  if (!env.SUNOAPI_KEY) return response(503, { error: 'music-provider-not-configured' })
  if (!env.AUDIO_BUCKET) return response(503, { error: 'video-storage-not-configured' })
  const body = await request.json().catch(() => ({}))
  const taskId = String(body.taskId || ''), trackIndex = Number(body.trackIndex)
  if (!/^[a-zA-Z0-9_-]{6,120}$/.test(taskId) || !Number.isInteger(trackIndex) || trackIndex < 0 || trackIndex > 1) return response(400, { error: 'invalid-video-request' })
  const path = 'users/' + user.uid + '/generations/' + taskId
  const profileRef = db.doc('users/' + user.uid), generationRef = db.doc(path)
  const lockPath = 'videoGenerationLocks/' + user.uid + '_' + taskId + '_' + trackIndex, lockRef = db.doc(lockPath)
  const policyRef = db.doc('settings/credits')
  await ensureFreeGenerationCounter(db)
  let existingVideoTaskId = '', sourceTrack = null, alreadyArchived = false
  try {
    await db.runTransaction(async (tx: FirestoreTransaction) => {
      const [profile, generation, lock, policy] = await Promise.all([tx.get(profileRef), tx.get(generationRef), tx.get(lockRef), tx.get(policyRef)])
      if (!profile.exists || !generation.exists) throw new Error('generation-not-found')
      const tracks = Array.isArray(generation.data().tracks) ? generation.data().tracks : []
      sourceTrack = tracks[trackIndex] || null
      if (!sourceTrack || sourceTrack.deleted === true || !sourceTrack.id) throw new Error('video-source-not-ready')
      if (sourceTrack.videoKey) { alreadyArchived = true; return }
      if (sourceTrack.videoTaskId && !['FAILED','GENERATE_MP4_FAILED','CREATE_TASK_FAILED'].includes(String(sourceTrack.videoStatus || '').toUpperCase())) { existingVideoTaskId = String(sourceTrack.videoTaskId); return }
      if (lock.exists) throw new Error('video-generation-running')
      if (sourceTrack.videoTaskId) {
        const retryTracks = [...tracks]
        sourceTrack = { ...sourceTrack, lastVideoTaskId: sourceTrack.videoTaskId, videoTaskId: '', videoStatus: '', videoSourceUrl: '', videoError: '', videoCreditRefunded: false }
        retryTracks[trackIndex] = sourceTrack
        tx.update(generationRef, { tracks: retryTracks })
      }
      const data = profile.data(), rules = policy.exists ? policy.data() : { enabled: true, activeCampaignId: FREE_CREDIT_CAMPAIGN_ID, freeGenerationCount: 0, freeGenerationReservations: 0, freeGenerationCampaignId: FREE_CREDIT_CAMPAIGN_ID }
      const campaign = data.freeCreditCampaignId || (!data.freeCreditPolicyAssigned ? FREE_CREDIT_CAMPAIGN_ID : null)
      const sameCampaign = rules.freeGenerationCampaignId === rules.activeCampaignId
      const freeCount = sameCampaign ? Math.max(0, Number(rules.freeGenerationCount || 0)) : 0
      const reservations = sameCampaign ? Math.max(0, Number(rules.freeGenerationReservations || 0)) : 0
      const hasFreeCredit = Boolean(rules.enabled && freeCount + reservations < FREE_GENERATION_LIMIT && campaign && campaign === rules.activeCampaignId && data.freeCreditUsed !== true)
      const discoveryActive = isDiscoverySubscriptionActive(data.discoverySubscription || {})
      const hasDiscoveryCredit = discoveryActive && Number(data.discoveryCredits || 0) > 0
      const hasPaidCredit = Number(data.paidCredits || 0) > 0
      const welcomeVideoAvailable = generation.data().welcomeVideoEligible === true && generation.data().paidCreditUsed === true && data.welcomeVideoClaimed !== true
      const creditType = welcomeVideoAvailable ? 'welcome' : hasFreeCredit ? 'free' : hasDiscoveryCredit ? 'discovery' : hasPaidCredit ? 'paid' : ''
      if (!creditType) throw new Error('video-credit-required')
      if (creditType === 'free') tx.update(policyRef, { freeGenerationReservations: reservations + 1 })
      if (creditType === 'discovery') tx.update(profileRef, { discoveryCredits: Math.max(0, Number(data.discoveryCredits || 0) - 1), updatedAt: SERVER_TIMESTAMP })
      if (creditType === 'paid') tx.update(profileRef, { paidCredits: Math.max(0, Number(data.paidCredits || 0) - 1), updatedAt: SERVER_TIMESTAMP })
      if (creditType === 'welcome') {
        tx.update(profileRef, { welcomeVideoClaimed: true, welcomeVideoClaimedAt: SERVER_TIMESTAMP, updatedAt: SERVER_TIMESTAMP })
        tx.update(generationRef, { welcomeVideoEligible: false, welcomeVideoClaimed: true })
      }
      tx.create(lockRef, { uid: user.uid, taskId, trackIndex, creditType, campaignId: creditType === 'free' ? campaign : null, createdAt: SERVER_TIMESTAMP })
    })
  } catch (error) {
    const mapped = { 'generation-not-found':[404,'generation-not-found'], 'video-source-not-ready':[409,'video-source-not-ready'], 'video-generation-running':[409,'video-generation-running'], 'video-credit-required':[402,'video-credit-required'] }[error.message]
    if (mapped) return response(mapped[0], { error: mapped[1] })
    throw error
  }
  if (alreadyArchived) return response(200, { status: 'SUCCESS', videoUrl: '/api/my-video?taskId=' + encodeURIComponent(taskId) + '&track=' + trackIndex })
  if (existingVideoTaskId) return response(200, { status: 'PENDING', videoTaskId: existingVideoTaskId })
  let upstream, payload
  try {
    upstream = await fetch(SUNO_VIDEO_GENERATE_URL, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + env.SUNOAPI_KEY, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ taskId, audioId: String(sourceTrack.id), callBackUrl: new URL('/api/video-callback', request.url).toString(), author: 'Audinoo', domainName: 'audinoo.com' }),
      signal: AbortSignal.timeout(25000)
    })
    payload = await upstream.json().catch(() => ({}))
  } catch (error) {
    await releaseVideoCredit(db, user.uid, lockPath)
    console.error('[Audinoo video provider]', error)
    return response(502, { error: 'video-provider-unavailable' })
  }
  if (!upstream.ok || payload.code !== 200 || !payload.data?.taskId) {
    await releaseVideoCredit(db, user.uid, lockPath)
    return response(payload.code === 429 ? 402 : 502, { error: payload.code === 429 ? 'video-provider-credit-limit' : 'video-provider-rejected-request', providerMessage: String(payload.msg || '').slice(0, 240) })
  }
  const videoTaskId = String(payload.data.taskId)
  await db.runTransaction(async (tx: FirestoreTransaction) => {
    const [generation, lock, profile, policy] = await Promise.all([tx.get(generationRef), tx.get(lockRef), tx.get(profileRef), tx.get(policyRef)])
    if (!generation.exists || !lock.exists || !profile.exists) throw new Error('video-generation-reservation-lost')
    if (lock.data().creditType === 'free') {
      const rules = policy.exists ? policy.data() : {}
      if (rules.freeGenerationCampaignId === lock.data().campaignId) {
        const freeGenerationCount = Math.min(FREE_GENERATION_LIMIT, Math.max(0, Number(rules.freeGenerationCount || 0)) + 1)
        const freeGenerationReservations = Math.max(0, Number(rules.freeGenerationReservations || 0) - 1)
        tx.update(policyRef, { freeGenerationCount, freeGenerationReservations, ...(freeGenerationCount >= FREE_GENERATION_LIMIT ? { enabled: false, activeCampaignId: null, freeOfferExhausted: true, freeOfferDisabledAt: SERVER_TIMESTAMP } : {}) })
      }
      tx.update(profileRef, { freeCreditUsed: true, freeCreditUsedAt: SERVER_TIMESTAMP, updatedAt: SERVER_TIMESTAMP })
    }
    const tracks = Array.isArray(generation.data().tracks) ? [...generation.data().tracks] : []
    tracks[trackIndex] = { ...tracks[trackIndex], videoTaskId, videoStatus: 'PENDING', videoCreatedAt: new Date().toISOString(), videoCreditRefunded: false, videoCreditType: lock.data().creditType, videoCampaignId: lock.data().campaignId || null }
    tx.update(generationRef, { tracks })
    tx.create(db.doc('videoTasks/' + videoTaskId), { uid: user.uid, taskId, trackIndex, createdAt: SERVER_TIMESTAMP })
    tx.delete(lockRef)
  })
  libraryResponseCache.delete(user.uid)
  return response(202, { status: 'PENDING', videoTaskId })
}
async function refundFailedVideo(db, uid, path, trackIndex, providerTaskId, message) {
  const profileRef = db.doc('users/' + uid), generationRef = db.doc(path), policyRef = db.doc('settings/credits')
  await db.runTransaction(async (tx: FirestoreTransaction) => {
    const [profile, generation, policy] = await Promise.all([tx.get(profileRef), tx.get(generationRef), tx.get(policyRef)])
    if (!profile.exists || !generation.exists) return
    const tracks = Array.isArray(generation.data().tracks) ? [...generation.data().tracks] : []
    const track = tracks[trackIndex]
    if (!track || String(track.videoTaskId || '') !== String(providerTaskId) || track.videoCreditRefunded === true) return
    const creditType = String(track.videoCreditType || 'paid')
    if (creditType === 'paid') tx.update(profileRef, { paidCredits: Math.max(0, Number(profile.data().paidCredits || 0)) + 1, updatedAt: SERVER_TIMESTAMP })
    if (creditType === 'discovery' && isDiscoverySubscriptionActive(profile.data().discoverySubscription || {})) tx.update(profileRef, { discoveryCredits: Math.max(0, Number(profile.data().discoveryCredits || 0)) + 1, updatedAt: SERVER_TIMESTAMP })
    if (creditType === 'welcome') {
      tx.update(profileRef, { welcomeVideoClaimed: false, welcomeVideoClaimedAt: null, updatedAt: SERVER_TIMESTAMP })
      tx.update(generationRef, { welcomeVideoEligible: true, welcomeVideoClaimed: false })
    }
    if (creditType === 'free') {
      tx.update(profileRef, { freeCreditUsed: false, freeCreditUsedAt: null, updatedAt: SERVER_TIMESTAMP })
      if (policy.exists && policy.data().freeGenerationCampaignId === track.videoCampaignId) {
        const count = Math.max(0, Number(policy.data().freeGenerationCount || 0) - 1)
        const restoreExhaustedOffer = policy.data().freeOfferExhausted === true && count < FREE_GENERATION_LIMIT
        tx.update(policyRef, { freeGenerationCount: count, ...(restoreExhaustedOffer ? { enabled: true, activeCampaignId: track.videoCampaignId, freeOfferExhausted: false, freeOfferRestoredAt: SERVER_TIMESTAMP } : {}) })
      }
    }
    tracks[trackIndex] = { ...track, lastVideoTaskId: providerTaskId, videoTaskId: '', videoStatus: 'FAILED', videoError: String(message || 'La génération vidéo a échoué.'), videoCreditRefunded: true }
    tx.update(generationRef, { tracks })
  })
}
async function videoStatus(request, env, db, user, url) {
  if (request.method !== 'GET') return response(405, { error: 'method-not-allowed' })
  const taskId = url.searchParams.get('taskId') || '', trackIndex = Number(url.searchParams.get('track') || 0)
  if (!/^[a-zA-Z0-9_-]{6,120}$/.test(taskId) || !Number.isInteger(trackIndex) || trackIndex < 0 || trackIndex > 1) return response(400, { error: 'invalid-video-request' })
  const path = 'users/' + user.uid + '/generations/' + taskId, generation = await db.get(path)
  const track = generation.data?.tracks?.[trackIndex]
  if (!generation.exists || !track) return response(404, { error: 'generation-not-found' })
  if (track.videoKey) return response(200, { status: 'SUCCESS', completed: true, videoUrl: '/api/my-video?taskId=' + encodeURIComponent(taskId) + '&track=' + trackIndex })
  if (!track.videoTaskId) return response(404, { error: 'video-task-not-found' })
  let videoUrl = String(track.videoSourceUrl || ''), state = String(track.videoStatus || 'PENDING').toUpperCase()
  if (!videoUrl || state === 'PENDING') {
    const upstream = await fetch(SUNO_VIDEO_STATUS_URL + '?taskId=' + encodeURIComponent(track.videoTaskId), { headers: { authorization: 'Bearer ' + env.SUNOAPI_KEY, accept: 'application/json' }, signal: AbortSignal.timeout(20000) })
    const payload = await upstream.json().catch(() => ({}))
    if (!upstream.ok || payload.code !== 200) return response(502, { error: 'video-status-unavailable' })
    const data = payload.data || {}
    state = String(data.response?.successFlag || data.successFlag || data.status || 'PENDING').toUpperCase()
    videoUrl = String(data.response?.videoUrl || data.response?.video_url || data.videoUrl || data.video_url || videoUrl)
    if (videoUrl || state !== 'PENDING') {
      const tracks = [...generation.data.tracks]
      tracks[trackIndex] = { ...track, videoStatus: state, ...(videoUrl ? { videoSourceUrl: videoUrl } : {}), ...(state.includes('FAILED') || state === 'CALLBACK_EXCEPTION' ? { videoError: String(data.response?.errorMessage || data.errorMessage || 'La génération vidéo a échoué.') } : {}) }
      await db.set(path, { tracks }, true)
    }
  }
  if (state === 'SUCCESS' && videoUrl) {
    try {
      const remote = await fetch(videoUrl, { signal: AbortSignal.timeout(90000) })
      const contentType = remote.headers.get('content-type') || 'video/mp4'
      if (!remote.ok || !remote.body || !(contentType.toLowerCase().includes('video') || contentType.toLowerCase().includes('octet-stream'))) throw new Error('video-download-failed')
      const videoKey = 'private/' + user.uid + '/' + taskId + '/' + trackIndex + '.video.mp4'
      await env.AUDIO_BUCKET.put(videoKey, remote.body, { httpMetadata: { contentType: 'video/mp4', cacheControl: 'private, no-store' }, customMetadata: { uid: user.uid, taskId, trackIndex: String(trackIndex) } })
      const latest = await db.get(path), tracks = [...(latest.data?.tracks || [])]
      tracks[trackIndex] = { ...tracks[trackIndex], videoKey, videoStatus: 'SUCCESS', videoArchivedAt: new Date().toISOString(), videoSourceUrl: '' }
      await db.set(path, { tracks }, true)
      return response(200, { status: 'SUCCESS', completed: true, videoUrl: '/api/my-video?taskId=' + encodeURIComponent(taskId) + '&track=' + trackIndex })
    } catch (error) {
      console.error('[Audinoo video archive]', error)
      return response(502, { error: 'video-archive-failed' })
    }
  }
  if (state.includes('FAILED') || state === 'CALLBACK_EXCEPTION') {
    await refundFailedVideo(db, user.uid, path, trackIndex, track.videoTaskId, track.videoError || 'La génération vidéo a échoué.')
    return response(200, { status: 'FAILED', failed: true, message: track.videoError || 'La création du clip a échoué. Ton crédit a été restitué.' })
  }
  return response(200, { status: 'PENDING', completed: false })
}
async function sunoHealth(request, env) {
  if (request.method !== 'GET') return response(405, { connected: false, error: 'method-not-allowed' })
  if (!env.SUNOAPI_KEY) return response(503, { connected: false, error: 'music-provider-not-configured' })

  const cache = (globalThis.caches as CacheStorage & { default?: Cache } | undefined)?.default
  const cacheKey = new Request(new URL('/__internal/suno-health', request.url).toString())
  try {
    const cached = cache ? await cache.match(cacheKey) : null
    if (cached) return cached
  } catch (error) { console.warn('[Audinoo Suno health cache]', error) }

  try {
    const upstream = await fetch(SUNO_CREDIT_URL, {
      headers: { authorization: 'Bearer ' + env.SUNOAPI_KEY, accept: 'application/json' },
      signal: AbortSignal.timeout(10000)
    })
    const result = await upstream.json().catch(() => ({}))
    if (!upstream.ok || result.code !== 200) return response(502, { connected: false, error: 'music-provider-unavailable' })

    const checked = response(200, { connected: true })
    if (cache) {
      try {
        const cacheEntry = response(200, { connected: true })
        cacheEntry.headers.set('cache-control', 'public, max-age=60')
        await cache.put(cacheKey, cacheEntry)
      } catch (error) { console.warn('[Audinoo Suno health cache]', error) }
    }
    return checked
  } catch (error) {
    console.error('[Audinoo Suno health]', error)
    return response(502, { connected: false, error: 'music-provider-unavailable' })
  }
}
async function generationStatus(request, env, db, user) {
  if (request.method !== 'GET') return response(405, { error: 'method-not-allowed' })
  if (!env.SUNOAPI_KEY) return response(503, { error: 'music-provider-not-configured' })
  const taskId = new URL(request.url).searchParams.get('taskId') || ''
  if (!/^[a-zA-Z0-9_-]{6,120}$/.test(taskId)) return response(400, { error: 'invalid-task-id' })
  const path = 'users/' + user.uid + '/generations/' + taskId
  const generation = await db.get(path)
  if (!generation.exists) return response(404, { error: 'generation-not-found' })
  const r = await fetch(SUNO_STATUS_URL + '?taskId=' + encodeURIComponent(taskId), { headers: { authorization: 'Bearer ' + env.SUNOAPI_KEY, accept: 'application/json' }, signal: AbortSignal.timeout(15000) })
  const body = await r.json().catch(() => ({}))
  if (!r.ok || body.code !== 200) return response(502, { error: 'music-status-unavailable' })
  const data = body.data || {}, state = String(data.status || data.taskStatus || body.status || 'PENDING').toUpperCase()
  // SunoAPI record-info returns tracks under data.response.sunoData.
  // Keep a fallback for callback/legacy payload shapes.
  let tracks = tracksIn(data.response?.sunoData || data.response || data)
  if (!tracks.length) tracks = (await db.get(path)).data?.tracks || []
  if (tracks.length) tracks = await archiveTracks(env, db, path, tracks, user.uid, taskId)
  await db.set(path, { state, ...(tracks.length ? { tracks } : {}) }, true)
  const clientTracks = tracks.map((track, index) => ({ ...track, downloadPurchased: track.downloadPurchased === true || generation.data.downloadIncluded === true, audioUrl: track.r2Key ? '/api/my-audio?taskId=' + encodeURIComponent(taskId) + '&track=' + index : track.audioUrl }))
  return response(200, { taskId, status: state, completed: ['SUCCESS','COMPLETE','COMPLETED'].includes(state), failed: FAILED.has(state), tracks: clientTracks })
}

async function adminAllowed(db, uid) {
  const admin = await db.get('admins/' + uid)
  return admin.exists && admin.data?.enabled === true
}
async function privateMedia(request, env, db, user, kind = 'audio', admin = false) {
  const url = new URL(request.url), uid = admin ? url.searchParams.get('uid') : user.uid, taskId = url.searchParams.get('taskId'), index = Number(url.searchParams.get('track') || 0)
  if (admin && !(await adminAllowed(db, user.uid))) return response(403, { error: 'admin-required' })
  if (!/^[a-zA-Z0-9_-]{6,120}$/.test(taskId || '') || !Number.isInteger(index) || index < 0) return response(400, { error: 'invalid-media-request' })
  const snap = await db.get('users/' + uid + '/generations/' + taskId)
  const track = snap.data?.tracks?.[index]
  if (!snap.exists || (!admin && snap.data.uid !== user.uid)) return response(404, { error: 'media-not-found' })
  if (kind === 'download' && track?.downloadPurchased !== true && snap.data.downloadIncluded !== true) return response(403, { error: 'download-purchase-required' })
  const key = kind === 'cover' ? track?.coverKey : kind === 'video' ? track?.videoKey : track?.r2Key
  if (key) {
    const object = await env.AUDIO_BUCKET?.get(key)
    if (object) return new Response(object.body, { headers: { 'content-type': object.httpMetadata?.contentType || (kind === 'cover' ? 'image/jpeg' : kind === 'video' ? 'video/mp4' : 'audio/mpeg'), 'cache-control': 'private, no-store', ...(kind === 'download' ? { 'content-disposition': 'attachment; filename="audinoo-' + encodeURIComponent(String(track.title || 'chanson').replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 60)) + '.mp3"' } : kind === 'video' && url.searchParams.get('download') === '1' ? { 'content-disposition': 'attachment; filename="audinoo-' + encodeURIComponent(String(track.title || 'clip').replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 60)) + '.mp4"' } : {}), ...(kind === 'audio' ? { 'accept-ranges': 'bytes' } : {}) } })
  }
  // Legacy/unarchived tracks can still be listened to by an authenticated administrator.
  // Publishing will archive this provider URL into R2 before making it public.
  if (admin && kind === 'audio' && /^https?:\/\//i.test(track?.audioUrl || '')) {
    const remote = await fetch(track.audioUrl, { signal: AbortSignal.timeout(60000) })
    if (remote.ok && remote.body) return new Response(remote.body, { headers: { 'content-type': remote.headers.get('content-type') || 'audio/mpeg', 'cache-control': 'private, no-store', 'accept-ranges': 'bytes' } })
  }
  if (kind === 'cover' && /^https?:\/\//i.test(track?.imageUrl || '')) {
    try {
      const remote = await fetch(track.imageUrl, { signal: AbortSignal.timeout(20000), headers: { accept: 'image/avif,image/webp,image/png,image/jpeg,*/*;q=0.8' } })
      const type = remote.headers.get('content-type') || ''
      if (remote.ok && remote.body && type.startsWith('image/')) {
        if (env.AUDIO_BUCKET && !track.coverKey) {
          const coverKey = 'private/' + uid + '/' + taskId + '/' + index + '.cover'
          await env.AUDIO_BUCKET.put(coverKey, remote.body, { httpMetadata: { contentType: type, cacheControl: 'private, max-age=86400' }, customMetadata: { uid, taskId } })
          await db.set('users/' + uid + '/generations/' + taskId, { tracks: snap.data.tracks.map((item, i) => i === index ? { ...item, coverKey } : item) }, true)
          const stored = await env.AUDIO_BUCKET.get(coverKey)
          if (stored) return new Response(stored.body, { headers: { 'content-type': type, 'cache-control': 'private, max-age=86400', 'x-content-type-options': 'nosniff' } })
        }
        return new Response(remote.body, { headers: { 'content-type': type, 'cache-control': 'private, max-age=3600', 'x-content-type-options': 'nosniff' } })
      }
      console.warn('[Audinoo cover fetch]', remote.status, type)
    } catch (error) { console.warn('[Audinoo cover fetch]', error) }
  }
  return response(404, { error: 'media-not-found' })
}

async function grantAdminCredits(request, db, user) {
  if (request.method !== 'POST') return response(405, { error: 'method-not-allowed' })
  if (!(await adminAllowed(db, user.uid))) return response(403, { error: 'admin-required' })
  const body = await request.json().catch(() => ({}))
  const uid = typeof body.uid === 'string' ? body.uid.trim() : ''
  const credits = Number(body.credits)
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(uid) || !Number.isInteger(credits) || credits < 1 || credits > 1000) {
    return response(400, { error: 'invalid-credit-grant' })
  }
  const profileRef = db.doc('users/' + uid)
  let paidCredits = 0
  try {
    await db.runTransaction(async (tx: FirestoreTransaction) => {
      const profile = await tx.get(profileRef)
      if (!profile.exists) throw new Error('credit-recipient-not-found')
      const current = Math.max(0, Math.floor(Number(profile.data().paidCredits || 0)))
      paidCredits = current + credits
      tx.update(profileRef, { paidCredits, updatedAt: SERVER_TIMESTAMP })
      tx.create(db.doc('adminCreditGrants/' + crypto.randomUUID()), {
        uid, credits, balanceAfter: paidCredits, grantedBy: user.uid, createdAt: SERVER_TIMESTAMP
      })
    })
  } catch (error) {
    if (error.message === 'credit-recipient-not-found') return response(404, { error: 'credit-recipient-not-found' })
    throw error
  }
  return response(200, { granted: credits, paidCredits })
}
async function adminGenerations(request, db, user) {
  if (request.method !== 'GET') return response(405, { error: 'method-not-allowed' })
  if (!(await adminAllowed(db, user.uid))) return response(403, { error: 'admin-required' })
  // Avoid an orderBy index dependency: retrieve the collection group, then sort in memory.
  // This also includes older generation documents that may not have a createdAt field.
  const [rows, publishedRows] = await Promise.all([
    db.runQuery({ from: [{ collectionId: 'generations', allDescendants: true }], limit: 1000 }),
    db.runQuery({ from: [{ collectionId: 'publishedTracks' }], limit: 1000 })
  ])
  const publishedTrackRows = (publishedRows || []).filter(row => row.document).map(row => fromFields(row.document.fields || {}))
  const publishedIds = new Set(publishedTrackRows.filter(track => track.published === true).map(track => String(track.id || '')))
  const reviewedIds = new Set(publishedTrackRows.map(track => String(track.id || '')))
  const generations = (rows || []).filter(row => row.document?.name?.includes('/documents/users/'))
    .map(row => {
      const d = fromFields(row.document.fields || {})
      const parts = row.document.name.split('/documents/')[1].split('/')
      if (parts.length !== 4 || parts[0] !== 'users' || parts[2] !== 'generations') return null
      const uid = parts[1], taskId = d.taskId || parts[3]
      const sourceTracks = Array.isArray(d.tracks) ? d.tracks : []
      const legacyPublishedIndex = sourceTracks.findIndex((_, i) => reviewedIds.has(taskId + '-' + i))
      const createdAt = d.createdAt instanceof Date ? d.createdAt.toISOString() : typeof d.createdAt === 'string' ? d.createdAt : null
      return {
        uid, taskId, title: d.title || 'Création Audinoo', status: d.state || 'PENDING', createdAt,
        reviewed: d.publicationReviewed === true || legacyPublishedIndex >= 0,
        publishedTrackIndex: Number.isInteger(d.publishedTrackIndex) ? d.publishedTrackIndex : legacyPublishedIndex >= 0 ? legacyPublishedIndex : null,
        tracks: sourceTracks.map((t, i) => ({
          title: t.title || d.title || 'Création Audinoo',
          imageUrl: t.imageUrl || t.image_url || t.sourceImageUrl || t.coverUrl || t.cover_url || '',
          archived: !!t.r2Key, deleted: t.deleted === true, trackIndex: i,
          published: publishedIds.has(taskId + '-' + i),
          publishedTrackId: publishedIds.has(taskId + '-' + i) ? taskId + '-' + i : '',
          audioUrl: (t.deleted !== true && (t.r2Key || /^https?:\/\//i.test(t.audioUrl || '')))
            ? '/api/admin-audio?uid=' + encodeURIComponent(uid) + '&taskId=' + encodeURIComponent(taskId) + '&track=' + i : ''
        }))
      }
    }).filter(Boolean)
    .sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime())
    .slice(0, 1000)
  return response(200, { generations })
}
function firestoreRows(rows) { return (rows || []).filter(row => row.document).map(row => ({ name: row.document.name, data: fromFields(row.document.fields || {}) })) }
function firestoreDocPath(name) { return name.split('/documents/')[1] || '' }
async function queryByField(db, collectionId, field, value, limit = 1000) {
  const rows = await db.runQuery({ from: [{ collectionId }], where: { fieldFilter: { field: { fieldPath: field }, op: 'EQUAL', value: typeof value === 'string' ? { stringValue: value } : { booleanValue: value } } }, limit })
  return firestoreRows(rows)
}
async function deleteFirestoreDocs(db, paths) {
  const unique = [...new Set(paths.filter(Boolean))]
  for (let i = 0; i < unique.length; i += 400) await db.commit(unique.slice(i, i + 400).map(path => ({ delete: 'projects/audinoo/databases/(default)/documents/' + path })))
  return unique.length
}
async function adminRevenue(request, db, user) {
  if (request.method !== 'GET' && request.method !== 'POST') return response(405, { error: 'method-not-allowed' })
  if (!(await adminAllowed(db, user.uid))) return response(403, { error: 'admin-required' })
  if (request.method === 'POST') {
    const body = await request.json().catch(() => ({}))
    if (body.confirmation !== 'RESET REVENUS') return response(400, { error: 'revenue-reset-confirmation-mismatch' })
    const resetAt = new Date()
    await db.set('adminSettings/revenue', { resetAt, updatedAt: SERVER_TIMESTAMP, updatedBy: user.uid }, true)
    return response(200, { reset: true, resetAt: resetAt.toISOString() })
  }
  const [ordersRaw, generationsRaw, revenueSettings] = await Promise.all([
    db.runQuery({ from: [{ collectionId: 'fedapayOrders' }], limit: 1000 }),
    db.runQuery({ from: [{ collectionId: 'generations', allDescendants: true }], limit: 1000 }),
    db.get('adminSettings/revenue')
  ])
  const resetAt = revenueSettings.data?.resetAt || null
  const timestamp = value => value instanceof Date ? value.getTime() : typeof value === 'string' ? new Date(value).getTime() : Number.NaN
  const orders = firestoreRows(ordersRaw).map(({ data }) => data)
    .filter(order => order.status === 'approved' && order.credited === true && (!resetAt || timestamp(order.creditedAt || order.createdAt) >= timestamp(resetAt)))
    .map(order => ({
      uid: order.uid || '',
      transactionId: String(order.transactionId || ''),
      amount: Number(order.amount || 0),
      currency: order.currency || 'XOF',
      kind: order.kind || 'credit',
      credits: Math.max(0, Number(order.credits || 0)),
      voiceSlots: Math.max(0, Number(order.voiceSlots || 0)),
      taskId: String(order.taskId || ''),
      trackIndex: order.trackIndex != null && Number.isInteger(Number(order.trackIndex)) ? Number(order.trackIndex) : null,
      paidAt: order.creditedAt || order.createdAt || null
    }))
  const generations = firestoreRows(generationsRaw).flatMap(({ name, data }) => {
    const parts = firestoreDocPath(name).split('/')
    if (parts.length !== 4 || parts[0] !== 'users' || parts[2] !== 'generations') return []
    const date = data.createdAt || null
    if (resetAt && (!date || timestamp(date) < timestamp(resetAt))) return []
    const tracks = Array.isArray(data.tracks) ? data.tracks : []
    const completedVideos = tracks.filter(track => Boolean(track.videoKey) || (track.videoTaskId && String(track.videoStatus || '').toUpperCase() === 'SUCCESS'))
    return [{
      uid: parts[1],
      createdAt: date,
      paidCredit: data.paidCreditUsed === true || data.downloadIncluded === true,
      trackCount: tracks.length,
      videoCount: completedVideos.length,
      paidVideoCount: completedVideos.filter(track => track.videoCreditType === 'paid').length,
      freeVideoCount: completedVideos.filter(track => track.videoCreditType === 'free').length,
      discoveryVideoCount: completedVideos.filter(track => track.videoCreditType === 'discovery').length
    }]
  })
  const ids = [...new Set([...orders, ...generations].map(item => item.uid).filter(Boolean))]
  const profiles = new Map()
  for (let i = 0; i < ids.length; i += 20) {
    const results = await Promise.all(ids.slice(i, i + 20).map(async uid => [uid, await db.get('users/' + uid)]))
    results.forEach(([uid, snap]) => profiles.set(uid, snap.data || {}))
  }
  const countryFields = item => {
    const profile = profiles.get(item.uid) || {}
    return { countryCode: String(profile.countryCode || '').toUpperCase(), country: profile.country || '' }
  }
  const iso = value => value instanceof Date ? value.toISOString() : typeof value === 'string' ? value : null
  return response(200, {
    orders: orders.map(item => ({ ...item, ...countryFields(item), paidAt: iso(item.paidAt) })),
    generations: generations.map(item => ({ ...item, ...countryFields(item), createdAt: iso(item.createdAt) })),
    resetAt: iso(resetAt),
    limited: ordersRaw?.length >= 1000 || generationsRaw?.length >= 1000
  })
}
async function adminAuthUsers(request, db, user) {
  if (request.method !== 'GET') return response(405, { error: 'method-not-allowed' })
  const uids = []
  let nextPageToken = ''
  let pages = 0
  try {
    // Firestore authorizes the administrator before Authentication is queried.
    // Keep this check inside the diagnostic boundary so Firestore quota failures
    // are never mislabeled as generic Firebase Authentication failures.
    if (!(await adminAllowed(db, user.uid))) return response(403, { error: 'admin-required' })
    do {
      const query = new URLSearchParams({ maxResults: '1000', ...(nextPageToken ? { nextPageToken } : {}) })
      const result = await db.identityRequest('projects/audinoo/accounts:batchGet?' + query.toString())
      for (const account of result.users || []) {
        if (typeof account.localId === 'string' && account.localId) uids.push(account.localId)
      }
      nextPageToken = result.nextPageToken || ''
      pages += 1
      if (pages >= 50 && nextPageToken) return response(503, { error: 'firebase-auth-list-limit-reached' })
    } while (nextPageToken)
    return response(200, { uids, count: uids.length })
  } catch (error) {
    const details = String(error?.message || 'unknown-firebase-error').slice(0, 240)
    const status = Number(error?.status || 0)
    const isQuota = status === 429 || /RESOURCE_EXHAUSTED|quota exceeded/i.test(details)
    console.error('[Audinoo admin auth list]', status, details)
    if (error.message === 'firebase-admin-not-configured') return response(503, { error: 'backend-not-configured', service: 'firebase-config', details })
    if (isQuota) {
      const service = error.firestoreStatus ? 'firestore' : 'firebase-auth'
      const upstreamStatusText = error.firestoreStatus || error.identityStatusText || ''
      return response(429, { error: 'firebase-quota-exceeded', service, details, upstreamStatus: status || 429, upstreamCode: error.code || 429, upstreamStatusText }, { 'retry-after': '60' })
    }
    if (status === 403) return response(503, { error: error.firestoreStatus ? 'firestore-permission-required' : 'firebase-auth-list-permission-required', service: error.firestoreStatus ? 'firestore' : 'firebase-auth', details })
    return response(status >= 500 ? status : 502, { error: error.firestoreStatus ? 'firestore-admin-check-failed' : 'firebase-auth-list-failed', service: error.firestoreStatus ? 'firestore' : 'firebase-auth', details, upstreamStatus: status })
  }
}
async function adminDeleteUser(request, env, db, user) {
  if (request.method !== 'POST') return response(405, { error: 'method-not-allowed' })
  if (!(await adminAllowed(db, user.uid))) return response(403, { error: 'admin-required' })
  const body = await request.json().catch(() => ({}))
  const uid = typeof body.uid === 'string' ? body.uid.trim() : ''
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(uid) || uid === user.uid) return response(400, { error: 'invalid-delete-target' })
  const [profile, adminRecord] = await Promise.all([db.get('users/' + uid), db.get('admins/' + uid)])
  if (!profile.exists) return response(404, { error: 'user-not-found' })
  if (adminRecord.exists) return response(409, { error: 'admin-account-protected' })
  const expectedConfirmation = String(profile.data.email || uid).trim()
  if (typeof body.confirmation !== 'string' || body.confirmation.trim() !== expectedConfirmation) return response(400, { error: 'delete-confirmation-mismatch' })
  if (!env.AUDIO_BUCKET) return response(503, { error: 'user-media-storage-not-configured' })
  const [generationsRaw, orders, published, reads, grants] = await Promise.all([
    db.runQuery({ from: [{ collectionId: 'generations' }], limit: 1000 }, 'users/' + uid),
    queryByField(db, 'fedapayOrders', 'uid', uid), queryByField(db, 'publishedTracks', 'uid', uid),
    queryByField(db, 'notificationReads', 'userId', uid), queryByField(db, 'adminCreditGrants', 'uid', uid)
  ])
  if ((generationsRaw || []).length >= 1000 || [orders, published, reads, grants].some(rows => rows.length >= 1000)) return response(409, { error: 'user-data-limit-reached' })
  const generations = firestoreRows(generationsRaw).filter(row => firestoreDocPath(row.name).startsWith('users/' + uid + '/generations/'))
  const paths = [
    'users/' + uid, ...generations.map(row => firestoreDocPath(row.name)),
    ...orders.map(row => firestoreDocPath(row.name)), ...published.map(row => firestoreDocPath(row.name)),
    ...reads.map(row => firestoreDocPath(row.name)), ...grants.map(row => firestoreDocPath(row.name))
  ]
  if (profile.data.username) paths.push('usernames/' + String(profile.data.username))
  // Delete Firebase Auth first, so a permission/configuration error never erases the profile or media.
  try {
    await db.identityRequest('accounts:delete', { method: 'POST', body: JSON.stringify({ localId: uid, targetProjectId: 'audinoo' }) })
  } catch (error) {
    console.error('[Audinoo admin auth delete]', error.status || '', error.message)
    return response(error.status === 403 ? 503 : 502, { error: error.status === 403 ? 'firebase-auth-delete-permission-required' : 'firebase-auth-delete-failed' })
  }
  await deleteFirestoreDocs(db, paths)
  const publicKeys = published.map(row => row.data.r2Key).filter(Boolean)
  if (env.AUDIO_BUCKET) {
    let cursor
    do {
      const listing = await env.AUDIO_BUCKET.list({ prefix: 'private/' + uid + '/', limit: 1000, ...(cursor ? { cursor } : {}) })
      const keys = (listing.objects || []).map(object => object.key)
      if (keys.length) await env.AUDIO_BUCKET.delete(keys)
      cursor = listing.truncated ? listing.cursor : null
    } while (cursor)
    if (publicKeys.length) await env.AUDIO_BUCKET.delete(publicKeys)
  }
  return response(200, { deleted: true, firestoreDocuments: paths.length, mediaObjects: 'removed' })
}
async function adminAcquisition(request, db, user) {
  if (request.method !== 'GET' && request.method !== 'POST') return response(405, { error: 'method-not-allowed' })
  if (!(await adminAllowed(db, user.uid))) return response(403, { error: 'admin-required' })
  if (request.method === 'GET') {
    const settings = await db.get('adminSettings/acquisition')
    return response(200, { resetAt: settings.data?.resetAt || null })
  }
  const body = await request.json().catch(() => ({}))
  if (body.confirmation !== 'RESET ACQUISITION') return response(400, { error: 'acquisition-reset-confirmation-mismatch' })
  const [visitorsRaw, eventsRaw] = await Promise.all([
    db.runQuery({ from: [{ collectionId: 'visitorSessions' }], limit: 1000 }),
    db.runQuery({ from: [{ collectionId: 'acquisitionEvents' }], limit: 1000 })
  ])
  const visitors = firestoreRows(visitorsRaw)
  const events = firestoreRows(eventsRaw)
  if (visitors.length >= 1000 || events.length >= 1000) return response(409, { error: 'acquisition-data-limit-reached' })
  const deletedVisitors = await deleteFirestoreDocs(db, visitors.map(row => firestoreDocPath(row.name)))
  const deletedEvents = await deleteFirestoreDocs(db, events.map(row => firestoreDocPath(row.name)))
  const resetAt = new Date()
  await db.set('adminSettings/acquisition', { resetAt, updatedAt: SERVER_TIMESTAMP, updatedBy: user.uid }, true)
  return response(200, { reset: true, resetAt: resetAt.toISOString(), deletedVisitors, deletedEvents })
}
async function publishTrack(request, env, db, user) {
  if (request.method !== 'POST') return response(405, { error: 'method-not-allowed' })
  if (!(await adminAllowed(db, user.uid))) return response(403, { error: 'admin-required' })
  const body = await request.json().catch(() => ({}))
  const uid = String(body.uid || ''), taskId = String(body.taskId || ''), index = Number(body.trackIndex)
  if (!uid || uid.length > 128 || !/^[a-zA-Z0-9_-]{6,120}$/.test(taskId) || !Number.isInteger(index) || index < 0) return response(400, { error: 'invalid-publish-request' })
  const path = 'users/' + uid + '/generations/' + taskId, snap = await db.get(path), track = snap.data?.tracks?.[index]
  if (!snap.exists || !track || track.deleted === true) return response(409, { error: 'audio-not-available' })
  if (snap.data.publicationReviewed === true && Number(snap.data.publishedTrackIndex) !== index) return response(409, { error: 'generation-already-reviewed' })
  const id = taskId + '-' + index
  let source = track.r2Key ? await env.AUDIO_BUCKET?.get(track.r2Key) : null
  if (!source && /^https?:\/\//i.test(track.audioUrl || '')) {
    const remote = await fetch(track.audioUrl, { signal: AbortSignal.timeout(60000) })
    if (remote.ok && remote.body && env.AUDIO_BUCKET) {
      const privateKey = 'private/' + uid + '/' + taskId + '/' + index + '.audio'
      await env.AUDIO_BUCKET.put(privateKey, remote.body, { httpMetadata: { contentType: remote.headers.get('content-type') || 'audio/mpeg', cacheControl: 'private, no-store' }, customMetadata: { uid, taskId } })
      await db.set(path, { tracks: snap.data.tracks.map((item, i) => i === index ? { ...item, r2Key: privateKey } : item) }, true)
      source = await env.AUDIO_BUCKET.get(privateKey)
    }
  }
  if (!source) return response(404, { error: 'audio-not-found-or-not-archived' })
  const publicKey = 'public/' + id + '.audio'
  await env.AUDIO_BUCKET.put(publicKey, source.body, { httpMetadata: { contentType: source.httpMetadata?.contentType || 'audio/mpeg', cacheControl: 'public, max-age=3600' }, customMetadata: { publishedTrackId: id } })
  const allowedGenres = new Set(['Pop','Afrobeat','Hip-Hop','R&B','Gospel','Électro','Rock','Autre'])
  const genre = allowedGenres.has(String(body.genre || '')) ? String(body.genre) : 'Autre'
  const existing = await db.get('publishedTracks/' + id)
  const palettes = ['violet', 'ocean', 'sunset', 'electric', 'rose', 'lime']
  const paletteSeed = track.id || track.audioUrl || id
  const coverPalette = existing.data?.coverPalette || palettes[(index + (String(paletteSeed).length % palettes.length)) % palettes.length]
  const imageUrl = track.imageUrl || track.image_url || track.sourceImageUrl || track.coverUrl || track.cover_url || existing.data?.imageUrl || ''
  const creatorProfile = await db.get('users/' + uid)
  const creatorName = String(creatorProfile.data?.displayName || '').trim().slice(0, 60) || 'Créateur Audinoo'
  await db.set('publishedTracks/' + id, {
    id, uid, taskId, trackIndex: index,
    title: track.title || snap.data.title || 'Création Audinoo',
    creatorName, imageUrl, coverPalette, genre,
    duration: track.duration || track.durationSeconds || null,
    r2Key: publicKey, published: true,
    publishedAt: existing.data?.publishedAt || new Date(),
    likesCount: Math.max(0, Number(existing.data?.likesCount || 0)),
    playCount: Math.max(0, Number(existing.data?.playCount || 0))
  })
  await db.set(path, { publicationReviewed: true, publishedTrackIndex: index, publicationReviewedAt: new Date(), publicationReviewedBy: user.uid }, true)
  return response(200, { published: true, reviewed: true, id, coverPalette })
}
async function unpublishTrack(request, db, user) {
  if (request.method !== 'POST') return response(405, { error: 'method-not-allowed' })
  if (!(await adminAllowed(db, user.uid))) return response(403, { error: 'admin-required' })
  const body = await request.json().catch(() => ({}))
  const id = String(body.trackId || '')
  if (!/^[a-zA-Z0-9_-]{1,200}$/.test(id)) return response(400, { error: 'invalid-track' })
  const path = 'publishedTracks/' + id
  const track = await db.get(path)
  if (!track.exists) return response(404, { error: 'track-not-found' })
  if (track.data.published !== true) return response(409, { error: 'track-already-unpublished' })
  await db.set(path, { published: false, unpublishedAt: new Date(), unpublishedBy: user.uid }, true)
  return response(200, { unpublished: true, id })
}
async function deleteGenerationTrack(request, env, db, user) {
  if (request.method !== 'POST') return response(405, { error: 'method-not-allowed' })
  if (!(await adminAllowed(db, user.uid))) return response(403, { error: 'admin-required' })
  const body = await request.json().catch(() => ({}))
  const uid = String(body.uid || ''), taskId = String(body.taskId || ''), index = Number(body.trackIndex)
  if (!uid || uid.length > 128 || !/^[a-zA-Z0-9_-]{6,120}$/.test(taskId) || !Number.isInteger(index) || index < 0) return response(400, { error: 'invalid-delete-request' })
  const path = 'users/' + uid + '/generations/' + taskId
  const snap = await db.get(path)
  const track = snap.data?.tracks?.[index]
  if (!snap.exists || !track) return response(404, { error: 'track-not-found' })
  if (track.deleted === true) return response(200, { deleted: true })
  if (snap.data.publicationReviewed === true && Number(snap.data.publishedTrackIndex) === index) return response(409, { error: 'track-is-approved' })
  const id = taskId + '-' + index
  const published = await db.get('publishedTracks/' + id)
  if (published.exists && published.data.published === true) return response(409, { error: 'track-is-published' })
  if (track.r2Key && env.AUDIO_BUCKET) await env.AUDIO_BUCKET.delete(track.r2Key)
  const tracks = snap.data.tracks.map((item, i) => i === index ? { ...item, deleted: true, deletedAt: new Date(), deletedBy: user.uid, r2Key: null } : item)
  await db.set(path, { tracks }, true)
  return response(200, { deleted: true, id })
}
async function publicTracks(request, db, user = null) {
  const [rows, settings] = await Promise.all([
    db.runQuery({ from: [{ collectionId: 'publishedTracks' }], orderBy: [{ field: { fieldPath: 'publishedAt' }, direction: 'DESCENDING' }], limit: 100 }),
    db.get('publicHomeSettings/engagement')
  ])
  const displayMode = settings.data?.displayMode === 'custom' ? 'custom' : 'real'
  const tracks = (rows || []).filter(x => x.document).map(x => fromFields(x.document.fields || {})).filter(track => track.published === true)

  // One collection-group query replaces one Firestore read per published track.
  // This keeps the public catalogue comfortably below the Workers Free subrequest limit.
  const likedTrackIds = new Set()
  if (user) {
    // Avoid a collection-group field filter here: Firestore requires a
    // collection-group index for uid, which may not exist in every deployment.
    // Read a bounded page and filter locally so the public catalogue still loads.
    const likeRows = await db.runQuery({
      from: [{ collectionId: 'likes', allDescendants: true }],
      limit: 1000
    })
    for (const row of likeRows || []) {
      const path = String(row.document?.name || '').split('/documents/')[1]?.split('/') || []
      const like = fromFields(row.document?.fields || {})
      if (path.length === 4 && path[0] === 'publishedTracks' && path[2] === 'likes' && like.uid === user.uid) likedTrackIds.add(path[1])
    }
  }

  const enriched = tracks.map(track => {
    const realLikes = Math.max(0, Number(track.likesCount || 0))
    const realPlays = Math.max(0, Number(track.playCount || 0))
    return {
      id: track.id, title: track.title, creatorName: String(track.creatorName || 'Créateur Audinoo'), imageUrl: track.imageUrl || '',
      isAudinooVerified: track.isAudinooVerified === true, isAdminUpload: track.isAdminUpload === true, homePosition: Math.max(0, Number(track.homePosition || 0)),
      coverPalette: track.coverPalette || 'violet', genre: track.genre || 'Autre', duration: track.duration || null,
      likesCount: displayMode === 'custom' ? Math.max(0, Number(track.customLikesCount ?? realLikes)) : realLikes,
      playCount: displayMode === 'custom' ? Math.max(0, Number(track.customPlayCount ?? realPlays)) : realPlays,
      likedByMe: user ? likedTrackIds.has(String(track.id)) : false,
      audioUrl: '/api/public-audio?id=' + encodeURIComponent(track.id), publishedAt: track.publishedAt || null
    }
  })
  enriched.sort((a, b) => { const ap = Number(a.homePosition || 0), bp = Number(b.homePosition || 0); if (ap > 0 && bp > 0) return ap - bp || (b.likesCount * 3 + b.playCount) - (a.likesCount * 3 + a.playCount); if (ap > 0) return -1; if (bp > 0) return 1; return (b.likesCount * 3 + b.playCount) - (a.likesCount * 3 + a.playCount) || new Date(b.publishedAt || 0).getTime() - new Date(a.publishedAt || 0).getTime() })
  return new Response(JSON.stringify({ tracks: enriched.slice(0, 40), displayMode }), { status: 200, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'access-control-allow-origin': '*', 'x-content-type-options': 'nosniff' } })
}
async function trackEngagement(request, db, user) {
  if (request.method !== 'POST') return response(405, { error: 'method-not-allowed' })
  const body = await request.json().catch(() => ({}))
  const id = String(body.trackId || '')
  const action = String(body.action || '')
  if (!/^[a-zA-Z0-9_-]{1,200}$/.test(id) || !['like','unlike','play'].includes(action)) return response(400, { error: 'invalid-engagement' })
  const trackPath = 'publishedTracks/' + id
  const likePath = trackPath + '/likes/' + user.uid
  const settings = await db.get('publicHomeSettings/engagement')
  const displayMode = settings.data?.displayMode === 'custom' ? 'custom' : 'real'
  return await db.runTransaction(async (tx: FirestoreTransaction) => {
    const [track, like] = await Promise.all([tx.get(db.doc(trackPath)), tx.get(db.doc(likePath))])
    if (!track.exists || track.data().published !== true) return { error: 'track-not-found' }
    const data = track.data()
    let likesCount = Math.max(0, Number(data.likesCount || 0))
    let playCount = Math.max(0, Number(data.playCount || 0))
    let likedByMe = like.exists
    if (action === 'like' && !like.exists) {
      tx.create(db.doc(likePath), { uid: user.uid, createdAt: SERVER_TIMESTAMP })
      likesCount++
      likedByMe = true
    } else if (action === 'unlike' && like.exists) {
      tx.delete(db.doc(likePath))
      likesCount = Math.max(0, likesCount - 1)
      likedByMe = false
    } else if (action === 'play') {
      playCount++
    }
    tx.update(db.doc(trackPath), { likesCount, playCount })
    return {
      likedByMe,
      likesCount: displayMode === 'custom' ? Math.max(0, Number(data.customLikesCount ?? likesCount)) : likesCount,
      playCount: displayMode === 'custom' ? Math.max(0, Number(data.customPlayCount ?? playCount)) : playCount
    }
  }).then(result => result.error ? response(404, { error: result.error }) : response(200, result))
}
async function claimWhatsNewDisplay(request, db, user) {
  if (request.method !== 'POST') return response(405, { error: 'method-not-allowed' })
  const body = await request.json().catch(() => ({}))
  const day = String(body.day || '')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return response(400, { error: 'invalid-day' })
  const path = 'users/' + user.uid
  const result = await db.runTransaction(async (tx: FirestoreTransaction) => {
    const profile = await tx.get(db.doc(path))
    if (!profile.exists) return { show: false, count: 0 }
    const data = profile.data()
    const count = data.whatsNewVoiceShownDay === day ? Math.max(0, Number(data.whatsNewVoiceShownCount || 0)) : 0
    if (count >= 5) return { show: false, count: 5 }
    const nextCount = count + 1
    tx.update(db.doc(path), {
      whatsNewVoiceShownDay: day,
      whatsNewVoiceShownCount: nextCount,
      whatsNewVoiceShownAt: SERVER_TIMESTAMP
    })
    return { show: true, count: nextCount }
  })
  return response(200, result)
}
async function adminHomeEngagement(request, db, user) {
  if (request.method !== 'GET' && request.method !== 'POST') return response(405, { error: 'method-not-allowed' })
  if (!(await adminAllowed(db, user.uid))) return response(403, { error: 'admin-required' })
  if (request.method === 'GET') {
    const [settings, rows] = await Promise.all([
      db.get('publicHomeSettings/engagement'),
      db.runQuery({ from: [{ collectionId: 'publishedTracks' }], orderBy: [{ field: { fieldPath: 'publishedAt' }, direction: 'DESCENDING' }], limit: 100 })
    ])
    const tracks = (rows || []).filter(row => row.document).map(row => {
      const track = fromFields(row.document.fields || {})
      return {
        id: track.id, title: track.title || 'Création Audinoo',
        likesCount: Math.max(0, Number(track.likesCount || 0)),
        playCount: Math.max(0, Number(track.playCount || 0)),
        customLikesCount: Math.max(0, Number(track.customLikesCount ?? track.likesCount ?? 0)),
        customPlayCount: Math.max(0, Number(track.customPlayCount ?? track.playCount ?? 0))
      }
    })
    return response(200, { displayMode: settings.data?.displayMode === 'custom' ? 'custom' : 'real', tracks })
  }
  const body = await request.json().catch(() => ({}))
  if (body.displayMode !== undefined) {
    if (!['real', 'custom'].includes(body.displayMode)) return response(400, { error: 'invalid-display-mode' })
    await db.set('publicHomeSettings/engagement', { displayMode: body.displayMode, updatedAt: new Date(), updatedBy: user.uid }, true)
  }
  if (body.trackId !== undefined) {
    const id = String(body.trackId || '')
    const likes = Number(body.customLikesCount)
    const plays = Number(body.customPlayCount)
    if (!/^[a-zA-Z0-9_-]{1,200}$/.test(id) || !Number.isSafeInteger(likes) || likes < 0 || likes > 1000000000 || !Number.isSafeInteger(plays) || plays < 0 || plays > 1000000000) return response(400, { error: 'invalid-custom-engagement' })
    const path = 'publishedTracks/' + id
    const existing = await db.get(path)
    if (!existing.exists || existing.data.published !== true) return response(404, { error: 'track-not-found' })
    await db.set(path, { customLikesCount: likes, customPlayCount: plays, statsUpdatedAt: new Date(), statsUpdatedBy: user.uid }, true)
  }
  return response(200, { saved: true })
}
async function loadAdminHomeSongRows(db) {
  const rows = await db.runQuery({ from: [{ collectionId: 'publishedTracks' }], orderBy: [{ field: { fieldPath: 'publishedAt' }, direction: 'DESCENDING' }], limit: 1000 })
  return (rows || []).filter(row => row.document).map(row => {
    const song = fromFields(row.document.fields || {})
    song.id = song.id || row.document.name.split('/').pop()
    return song
  }).filter(song => song.isAdminUpload === true)
}
async function adminSongVerification(request, db, user) {
  if (request.method !== 'GET' && request.method !== 'POST') return response(405, { error: 'method-not-allowed' })
  if (!(await adminAllowed(db, user.uid))) return response(403, { error: 'admin-required' })
  if (request.method === 'GET') {
    const rows = await db.runQuery({ from: [{ collectionId: 'publishedTracks' }], orderBy: [{ field: { fieldPath: 'publishedAt' }, direction: 'DESCENDING' }], limit: 1000 })
    const songs = (rows || []).filter(row => row.document).map(row => {
      const song = fromFields(row.document.fields || {})
      song.id = song.id || row.document.name.split('/').pop()
      return song
    }).filter(song => song.published === true).map(song => ({ id: song.id, title: song.title || 'Chanson sans titre', isAdminUpload: song.isAdminUpload === true, isAudinooVerified: song.isAudinooVerified === true }))
    return response(200, { songs })
  }
  const body = await request.json().catch(() => ({}))
  const id = String(body.trackId || '')
  if (!/^[a-zA-Z0-9_-]{1,200}$/.test(id) || typeof body.verified !== 'boolean') return response(400, { error: 'invalid-verification-request' })
  const path = 'publishedTracks/' + id
  const track = await db.get(path)
  if (!track.exists || track.data.published !== true) return response(404, { error: 'track-not-found' })
  await db.set(path, { isAudinooVerified: body.verified, verifiedAt: body.verified ? new Date() : null, verifiedBy: body.verified ? user.uid : null }, true)
  return response(200, { saved: true, trackId: id, verified: body.verified })
}
async function adminHomeSongs(request, env, db, user) {
  if (request.method !== 'GET' && request.method !== 'POST') return response(405, { error: 'method-not-allowed' })
  if (!(await adminAllowed(db, user.uid))) return response(403, { error: 'admin-required' })
  if (request.method === 'GET') {
    const songs = await loadAdminHomeSongRows(db)
    return response(200, { songs: songs.map(song => ({
      id: song.id, title: song.title || 'Chanson sans titre', genre: song.genre || 'Autre',
      homePosition: Math.max(0, Number(song.homePosition || 0)), published: song.published === true,
      likesCount: Math.max(0, Number(song.likesCount || 0)), playCount: Math.max(0, Number(song.playCount || 0))
    })) })
  }
  if (!env.AUDIO_BUCKET) return response(503, { error: 'audio-storage-not-configured' })
  const form = await request.formData()
  const file = form.get('audio')
  const title = String(form.get('title') || '').trim()
  const position = Number(form.get('position'))
  const genreValue = String(form.get('genre') || 'Autre')
  const allowedGenres = new Set(['Pop','Afrobeat','Hip-Hop','R&B','Gospel','Électro','Rock','Autre'])
  if (title.length < 2 || title.length > 100) return response(400, { error: 'invalid-song-title' })
  if (!Number.isInteger(position) || position < 1 || position > 1000) return response(400, { error: 'invalid-song-position' })
  if (!file || typeof file.stream !== 'function' || !Number.isFinite(file.size) || file.size < 1) return response(400, { error: 'audio-file-required' })
  if (file.size > 50 * 1024 * 1024) return response(413, { error: 'audio-file-too-large' })
  const extension = String(file.name || '').split('.').pop().toLowerCase()
  const mimeByExtension = { mp3: 'audio/mpeg', m4a: 'audio/mp4', mp4: 'audio/mp4', wav: 'audio/wav', ogg: 'audio/ogg', aac: 'audio/aac', flac: 'audio/flac', opus: 'audio/opus', webm: 'audio/webm' }
  const contentType = String(file.type || '').toLowerCase().startsWith('audio/') ? file.type : mimeByExtension[extension]
  if (!contentType) return response(415, { error: 'unsupported-audio-format' })
  const id = 'admin-' + crypto.randomUUID().replace(/-/g, '')
  const key = 'public/admin/' + id + '.audio'
  const songs = await loadAdminHomeSongRows(db)
  const writes = []
  songs.filter(song => song.published === true && Number(song.homePosition || 0) >= position).forEach(song => {
    writes.push(db.writeSet('publishedTracks/' + song.id, { homePosition: Number(song.homePosition || 0) + 1 }, true))
  })
  const palettes = ['violet', 'ocean', 'sunset', 'electric', 'rose', 'lime']
  const song = {
    id, title, creatorName: 'Généré sur Audinoo', isAdminUpload: true, isAudinooVerified: form.get('verified') === 'true',
    imageUrl: '', coverPalette: palettes[songs.length % palettes.length],
    genre: allowedGenres.has(genreValue) ? genreValue : 'Autre',
    r2Key: key, published: true, publishedAt: new Date(),
    homePosition: position, likesCount: 0, playCount: 0
  }
  await env.AUDIO_BUCKET.put(key, file.stream(), {
    httpMetadata: { contentType, cacheControl: 'public, max-age=3600' },
    customMetadata: { uploadedBy: user.uid, title: title.slice(0, 100), source: 'admin-home-song' }
  })
  try {
    writes.push(db.writeSet('publishedTracks/' + id, song, false))
    await db.commit(writes)
  } catch (error) {
    try { await env.AUDIO_BUCKET.delete(key) } catch {}
    throw error
  }
  return response(200, { published: true, id, title, position, genre: song.genre })
}
async function updateAdminHomeSongPosition(request, db, user) {
  if (request.method !== 'POST') return response(405, { error: 'method-not-allowed' })
  if (!(await adminAllowed(db, user.uid))) return response(403, { error: 'admin-required' })
  const body = await request.json().catch(() => ({}))
  const id = String(body.trackId || '')
  const position = Number(body.position)
  if (!/^[a-zA-Z0-9_-]{1,200}$/.test(id) || !Number.isInteger(position) || position < 1 || position > 1000) return response(400, { error: 'invalid-song-position' })
  const songs = await loadAdminHomeSongRows(db)
  const target = songs.find(song => song.id === id)
  if (!target || target.published !== true) return response(404, { error: 'track-not-found' })
  const current = Math.max(0, Number(target.homePosition || 0))
  const writes = []
  songs.filter(song => song.published === true && song.id !== id).forEach(song => {
    const oldPosition = Math.max(0, Number(song.homePosition || 0))
    if (!oldPosition) return
    let nextPosition = oldPosition
    if (!current && oldPosition >= position) nextPosition = oldPosition + 1
    else if (current && position < current && oldPosition >= position && oldPosition < current) nextPosition = oldPosition + 1
    else if (current && position > current && oldPosition > current && oldPosition <= position) nextPosition = oldPosition - 1
    if (nextPosition !== oldPosition) writes.push(db.writeSet('publishedTracks/' + song.id, { homePosition: nextPosition }, true))
  })
  writes.push(db.writeSet('publishedTracks/' + id, { homePosition: position, positionUpdatedAt: new Date(), positionUpdatedBy: user.uid }, true))
  await db.commit(writes)
  return response(200, { saved: true, trackId: id, position })
}
async function publicAudio(request, env, db) {
  const id = new URL(request.url).searchParams.get('id')
  if (!id || id.length > 200) return response(400, { error: 'invalid-track' })
  const snap = await db.get('publishedTracks/' + id)
  if (!snap.exists || snap.data.published !== true || !snap.data.r2Key) return response(404, { error: 'track-not-found' })
  const object = await env.AUDIO_BUCKET?.get(snap.data.r2Key)
  if (!object) return response(404, { error: 'track-not-found' })
  return new Response(object.body, { headers: { 'content-type': object.httpMetadata?.contentType || 'audio/mpeg', 'cache-control': 'public, max-age=3600', 'accept-ranges': 'bytes', 'access-control-allow-origin': '*' } })
}
async function library(request, env, db, user) {
  if (request.method !== 'GET') return response(405, { error: 'method-not-allowed' })
  const now = Date.now()
  const cached = libraryResponseCache.get(user.uid)
  if (cached && cached.expiresAt > now) return response(200, { generations: cached.generations })
  // Ne lire que les créations conservées (30 jours) et limiter le volume par appel.
  // Le filtre et le tri utilisent le champ créé automatiquement par Firestore.
  const cutoff = now - RETENTION_MS
  const rows = await db.runQuery({
    from: [{ collectionId: 'generations' }],
    where: { fieldFilter: { field: { fieldPath: 'createdAt' }, op: 'GREATER_THAN_OR_EQUAL', value: { timestampValue: new Date(cutoff).toISOString() } } },
    orderBy: [{ field: { fieldPath: 'createdAt' }, direction: 'DESCENDING' }],
    limit: 100
  }, 'users/' + user.uid)
  const owned = (rows || [])
    .filter(row => row.document?.name?.includes('/users/' + user.uid + '/generations/'))
  // Older library entries may have been saved before cover extraction was fixed.
  // Refresh a small batch from the official Suno record-info endpoint when cover URLs are missing.
  if (env.SUNOAPI_KEY) {
    let refreshed = 0
    for (const row of owned) {
      if (refreshed >= 2) break
      const current = fromFields(row.document.fields || {})
      if (!current.taskId || !Array.isArray(current.tracks) || !current.tracks.length || current.tracks.every(track => /^https?:\/\//i.test(track.imageUrl || '') || track.coverKey)) continue
      refreshed++
      try {
        const remote = await fetch(SUNO_STATUS_URL + '?taskId=' + encodeURIComponent(current.taskId), { headers: { authorization: 'Bearer ' + env.SUNOAPI_KEY, accept: 'application/json' }, signal: AbortSignal.timeout(12000) })
        const payload = await remote.json().catch(() => ({}))
        const fresh = tracksIn(payload?.data?.response?.sunoData || payload?.data?.response || payload?.data || {})
        if (!remote.ok || payload.code !== 200 || !fresh.length) continue
        const merged = current.tracks.map((track, index) => {
          const latest = fresh[index] || {}
          return { ...track, ...latest, r2Key: track.r2Key || latest.r2Key || '', coverKey: track.coverKey || latest.coverKey || '', imageUrl: latest.imageUrl || track.imageUrl || '' }
        })
        await db.set('users/' + user.uid + '/generations/' + current.taskId, { tracks: merged }, true)
        current.tracks = merged
      } catch (error) { console.warn('[Audinoo library cover refresh]', current.taskId, error) }
    }
  }
  const generations = owned.map(row => {
    const x = fromFields(row.document.fields || {})
    const createdAt = x.createdAt instanceof Date ? x.createdAt : null
    return { taskId:x.taskId, title:x.title || '', prompt:x.prompt || '', status:x.state || 'PENDING', downloadIncluded:x.downloadIncluded === true, welcomeVideoEligible:x.welcomeVideoEligible === true, tracks:Array.isArray(x.tracks) ? x.tracks.map((track,index) => ({ ...track, downloadPurchased:track.downloadPurchased === true || x.downloadIncluded === true, coverImageUrl:track.imageUrl || '', audioUrl:track.r2Key ? '/api/my-audio?taskId=' + encodeURIComponent(x.taskId) + '&track=' + index : track.audioUrl, videoTaskId:track.videoTaskId || '', videoStatus:track.videoStatus || '', videoUrl:track.videoKey ? '/api/my-video?taskId=' + encodeURIComponent(x.taskId) + '&track=' + index : '', videoError:track.videoError || '' })) : [], createdAt:createdAt?.toISOString() || null, expiresAt:x.expiresAt instanceof Date ? x.expiresAt.toISOString() : null }
  }).filter(item => item.createdAt && Date.parse(item.createdAt) > cutoff)
  libraryResponseCache.set(user.uid, { generations, expiresAt: Date.now() + LIBRARY_CACHE_TTL_MS })
  if (libraryResponseCache.size > 500) {
    for (const [key, value] of libraryResponseCache) if (value.expiresAt <= Date.now()) libraryResponseCache.delete(key)
    if (libraryResponseCache.size > 500) libraryResponseCache.delete(libraryResponseCache.keys().next().value)
  }
  return response(200, { generations })
}
async function profilePhoto(request, env, user, url) {
  const uidPattern = /^[A-Za-z0-9_-]{1,128}$/
  if (request.method === 'GET') {
    const uid = url.searchParams.get('uid') || ''
    if (!uidPattern.test(uid)) return response(400, { error: 'invalid-user' })
    if (!env.AUDIO_BUCKET) return response(503, { error: 'profile-storage-not-configured' })
    const object = await env.AUDIO_BUCKET.get('avatars/' + uid + '/profile')
    if (!object) return response(404, { error: 'profile-photo-not-found' })
    return new Response(object.body, {
      headers: {
        'content-type': object.httpMetadata?.contentType || 'application/octet-stream',
        'cache-control': 'public, max-age=300',
        'x-content-type-options': 'nosniff',
      }
    })
  }
  if (!user) return response(401, { error: 'authentication-required' })
  if (!env.AUDIO_BUCKET) return response(503, { error: 'profile-storage-not-configured' })
  if (request.method === 'DELETE') {
    await env.AUDIO_BUCKET.delete('avatars/' + user.uid + '/profile')
    return response(200, { deleted: true })
  }
  if (request.method !== 'POST') return response(405, { error: 'method-not-allowed' })
  const contentType = (request.headers.get('content-type') || '').toLowerCase().split(';')[0].trim()
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(contentType)) return response(415, { error: 'unsupported-image-type' })
  const declaredSize = Number(request.headers.get('content-length') || 0)
  if (declaredSize > 5 * 1024 * 1024) return response(413, { error: 'image-too-large' })
  const bytes = await request.arrayBuffer()
  if (!bytes.byteLength || bytes.byteLength > 5 * 1024 * 1024) return response(413, { error: 'image-too-large-or-empty' })
  const view = new Uint8Array(bytes)
  const isJpeg = contentType === 'image/jpeg' && view[0] === 0xff && view[1] === 0xd8 && view[2] === 0xff
  const isPng = contentType === 'image/png' && view[0] === 0x89 && view[1] === 0x50 && view[2] === 0x4e && view[3] === 0x47
  const isWebp = contentType === 'image/webp' && String.fromCharCode(...view.slice(0, 4)) === 'RIFF' && String.fromCharCode(...view.slice(8, 12)) === 'WEBP'
  if (!isJpeg && !isPng && !isWebp) return response(415, { error: 'invalid-image-content' })
  await env.AUDIO_BUCKET.put('avatars/' + user.uid + '/profile', bytes, {
    httpMetadata: { contentType, cacheControl: 'public, max-age=300' },
    customMetadata: { uid: user.uid, purpose: 'profile-photo' }
  })
  const photoURL = new URL('/api/profile-photo?uid=' + encodeURIComponent(user.uid), request.url).toString()
  return response(200, { photoURL })
}

export default {
  async scheduled(controller, env) {
    if (!env.AUDIO_BUCKET) return
    const db = new FirestoreRest(env)
    const rows = await db.runQuery({ from: [{ collectionId: 'generations', allDescendants: true }], limit: 1000 })
    const cutoff = Date.now() - RETENTION_MS
    for (const row of rows || []) {
      if (!row.document) continue
      const data = fromFields(row.document.fields || {})
      if (!(data.createdAt instanceof Date) || data.createdAt.getTime() > cutoff) continue
      for (const track of data.tracks || []) {
        for (const key of [track.r2Key, track.videoKey]) if (key) { try { await env.AUDIO_BUCKET.delete(key) } catch (error) { console.error('[Audinoo cleanup R2]', error) } }
      }
      try { await db.commit([{ delete: { name: row.document.name } }]) } catch (error) { console.error('[Audinoo cleanup Firestore]', error) }
    }
    // Archive les clips terminés dans R2, même si l'utilisateur a quitté sa bibliothèque.
    if (env.SUNOAPI_KEY) {
      const videoRows = await db.runQuery({ from: [{ collectionId: 'videoTasks' }], limit: 1000 })
      let checkedVideos = 0
      for (const row of videoRows || []) {
        if (checkedVideos >= 25 || !row.document?.name) break
        const providerTaskId = row.document.name.split('/documents/videoTasks/')[1]
        const videoTask = fromFields(row.document.fields || {})
        if (!providerTaskId || videoTask.archived === true || videoTask.failed === true || !videoTask.uid || !videoTask.taskId) continue
        checkedVideos++
        const path = 'users/' + videoTask.uid + '/generations/' + videoTask.taskId
        try {
          const generation = await db.get(path)
          const trackIndex = Number(videoTask.trackIndex)
          const track = generation.data?.tracks?.[trackIndex]
          if (!generation.exists || !track) {
            await db.set('videoTasks/' + providerTaskId, { failed: true, finishedAt: SERVER_TIMESTAMP }, true)
            continue
          }
          if (track.videoKey) {
            await db.set('videoTasks/' + providerTaskId, { archived: true, archivedAt: SERVER_TIMESTAMP }, true)
            continue
          }
          let videoUrl = String(track.videoSourceUrl || '')
          let state = String(track.videoStatus || 'PENDING').toUpperCase()
          if (!videoUrl || state === 'PENDING') {
            const statusResponse = await fetch(SUNO_VIDEO_STATUS_URL + '?taskId=' + encodeURIComponent(providerTaskId), {
              headers: { authorization: 'Bearer ' + env.SUNOAPI_KEY, accept: 'application/json' },
              signal: AbortSignal.timeout(15000)
            })
            const payload = await statusResponse.json().catch(() => ({}))
            if (!statusResponse.ok || payload.code !== 200) continue
            const data = payload.data || {}
            state = String(data.response?.successFlag || data.successFlag || data.status || 'PENDING').toUpperCase()
            videoUrl = String(data.response?.videoUrl || data.response?.video_url || data.videoUrl || data.video_url || videoUrl)
          }
          if (state === 'SUCCESS' && videoUrl) {
            const remote = await fetch(videoUrl, { signal: AbortSignal.timeout(60000) })
            const contentType = remote.headers.get('content-type') || 'video/mp4'
            if (!remote.ok || !remote.body || !(contentType.toLowerCase().includes('video') || contentType.toLowerCase().includes('octet-stream'))) continue
            const videoKey = 'private/' + videoTask.uid + '/' + videoTask.taskId + '/' + trackIndex + '.video.mp4'
            await env.AUDIO_BUCKET.put(videoKey, remote.body, { httpMetadata: { contentType: 'video/mp4', cacheControl: 'private, no-store' }, customMetadata: { uid: videoTask.uid, taskId: videoTask.taskId, trackIndex: String(trackIndex) } })
            const latest = await db.get(path)
            const tracks = Array.isArray(latest.data?.tracks) ? [...latest.data.tracks] : []
            if (tracks[trackIndex]) {
              tracks[trackIndex] = { ...tracks[trackIndex], videoKey, videoStatus: 'SUCCESS', videoArchivedAt: new Date().toISOString(), videoSourceUrl: '' }
              await db.set(path, { tracks }, true)
              await db.set('videoTasks/' + providerTaskId, { archived: true, archivedAt: SERVER_TIMESTAMP }, true)
            }
          } else if (state.includes('FAILED') || state === 'CALLBACK_EXCEPTION') {
            await refundFailedVideo(db, videoTask.uid, path, trackIndex, providerTaskId, 'La génération vidéo a échoué.')
            await db.set('videoTasks/' + providerTaskId, { failed: true, finishedAt: SERVER_TIMESTAMP }, true)
          } else if (videoUrl) {
            const latest = await db.get(path)
            const tracks = Array.isArray(latest.data?.tracks) ? [...latest.data.tracks] : []
            if (tracks[trackIndex]) {
              tracks[trackIndex] = { ...tracks[trackIndex], videoStatus: state, videoSourceUrl: videoUrl }
              await db.set(path, { tracks }, true)
            }
          }
        } catch (error) {
          console.warn('[Audinoo scheduled video archive]', providerTaskId, error)
        }
      }
    }
    // Expired custom voices are hidden by accountPlan but retained for paid reactivation.
  },
  async fetch(request, env) {
    const url = new URL(request.url)

    // Normalize the public editorial page URL and serve its HTML file directly.
    // This avoids relying on implicit directory-index redirects for Googlebot.
    if (url.pathname === '/a-propos') {
      url.pathname = '/a-propos/'
      return Response.redirect(url.toString(), 308)
    }
    if (url.pathname === '/a-propos/') {
      url.pathname = '/a-propos/index.html'
      return env.ASSETS ? env.ASSETS.fetch(new Request(url.toString(), request)) : new Response('Not Found', { status: 404 })
    }

    if (!url.pathname.startsWith('/api/')) return env.ASSETS ? env.ASSETS.fetch(request) : new Response('Not Found',{status:404})
    if (url.pathname === '/api/public-tracks') {
      const db = new FirestoreRest(env)
      let viewer = null
      try { viewer = await userFrom(request, env) } catch (error) { console.warn('[Audinoo public-tracks auth]', error?.message || error) }
      try {
        return await publicTracks(request, db, viewer)
      } catch (error) {
        const detail = String(error?.message || 'unknown-public-tracks-error').replace(/[\\r\\n]+/g, ' ').slice(0, 240)
        const code = String(error?.code || error?.firestoreStatus || '').slice(0, 80)
        const status = Number(error?.status) || 500
        console.error('[Audinoo public-tracks] Failed:', { detail, code, status, stack: error?.stack })
        return new Response(JSON.stringify({ error: 'public-tracks-failed', message: detail, code, upstreamStatus: status }), {
          status: status >= 400 && status < 600 ? status : 500,
          headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' }
        })
      }
    }
    if (url.pathname === '/api/public-audio') { const db = new FirestoreRest(env); return await publicAudio(request, env, db) }
    const voiceFileMatch = url.pathname.match(/^\/api\/voice-file\/([a-f0-9]{48})$/)
    if (voiceFileMatch) return await publicVoiceFile(request, env, new FirestoreRest(env), voiceFileMatch[1])
    if (url.pathname === '/api/profile-photo' && request.method === 'GET') return await profilePhoto(request, env, null, url)
    if (url.pathname === '/api/suno-callback') {
      if (request.method !== 'POST') return response(405,{error:'method-not-allowed'})
      let payload
      try { payload = await request.json() } catch { return response(400,{error:'invalid-json'}) }
      const callbackData = payload?.data || {}
      const taskId = String(callbackData.task_id || callbackData.taskId || '')
      if (!/^[a-zA-Z0-9_-]{6,120}$/.test(taskId)) return response(200,{received:true,ignored:true})
      const callbackDb = new FirestoreRest(env)
      const rows = await callbackDb.runQuery({ from: [{ collectionId: 'generations', allDescendants: true }], where: { fieldFilter: { field: { fieldPath: 'taskId' }, op: 'EQUAL', value: { stringValue: taskId } } }, limit: 1 })
      const doc = rows?.[0]?.document
      const match = doc?.name?.match(/\/documents\/users\/([^/]+)\/generations\/([^/]+)$/)
      if (!match || match[2] !== taskId) return response(200,{received:true,ignored:true})
      const uid = match[1], path = 'users/' + uid + '/generations/' + taskId
      const callbackType = String(callbackData.callbackType || '').toLowerCase()
      const tracks = tracksIn(callbackData.data || [])
      const state = payload.code === 200 ? (callbackType === 'complete' ? 'SUCCESS' : callbackType === 'first' ? 'FIRST_SUCCESS' : callbackType === 'text' ? 'TEXT_SUCCESS' : 'SUCCESS') : 'GENERATE_AUDIO_FAILED'
      const existing = (await callbackDb.get(path)).data || {}
      const merged = tracks.length ? tracks.map((track,index) => ({ ...(existing.tracks?.[index] || {}), ...track, imageUrl: track.imageUrl || track.sourceImageUrl || existing.tracks?.[index]?.imageUrl || '' })) : (existing.tracks || [])
      await callbackDb.set(path,{ state, ...(merged.length ? { tracks: merged } : {}), callbackType, callbackMessage: String(payload.msg || '') },true)
      return response(200,{received:true,savedTracks:merged.length})
    }
    if (url.pathname === '/api/video-callback') {
      if (request.method !== 'POST') return response(405, { error: 'method-not-allowed' })
      const payload = await request.json().catch(() => ({})), data = payload?.data || {}
      const providerTaskId = String(data.task_id || data.taskId || ''), videoUrl = String(data.video_url || data.videoUrl || '')
      if (!/^[a-zA-Z0-9_-]{6,120}$/.test(providerTaskId)) return response(200, { received: true, ignored: true })
      const callbackDb = new FirestoreRest(env)
      const videoTask = await callbackDb.get('videoTasks/' + providerTaskId)
      if (videoTask.exists) {
        const path = 'users/' + videoTask.data.uid + '/generations/' + videoTask.data.taskId
        const generation = await callbackDb.get(path)
        const tracks = Array.isArray(generation.data?.tracks) ? [...generation.data.tracks] : []
        const index = Number(videoTask.data.trackIndex)
        if (generation.exists && tracks[index] && String(tracks[index].videoTaskId || '') === providerTaskId) {
          tracks[index] = { ...tracks[index], videoStatus: payload.code === 200 ? 'SUCCESS' : 'FAILED', ...(videoUrl ? { videoSourceUrl: videoUrl } : {}), ...(payload.code !== 200 ? { videoError: String(payload.msg || 'La génération vidéo a échoué.') } : {}) }
          await callbackDb.set(path, { tracks }, true)
        }
      }
      return response(200, { received: true })
    }
    if (url.pathname === '/api/fedapay-webhook') return await fedapayWebhook(request,env,new FirestoreRest(env))
    if (url.pathname === '/api/suno-health') return await sunoHealth(request,env)
    if (url.pathname === '/api/session-check') {
      if (request.method !== 'GET') return response(405,{error:'method-not-allowed'})
      try { const u = await userFrom(request,env); return u ? response(200,{authenticated:true,uid:u.uid}) : response(401,{error:'authentication-required'}) } catch { return response(401,{error:'invalid-session'}) }
    }
    let user
    try {
      user = await userFrom(request,env)
      if (!user) return response(401,{error:'authentication-required'})
      const db = new FirestoreRest(env)
      if (url.pathname === '/api/profile-photo') return await profilePhoto(request, env, user, url)
      if (url.pathname === '/api/welcome-song-offer') return await welcomeSongOffer(request,db,user)
      if (url.pathname === '/api/credits/purchase') return await createCreditPayment(request,env,db,user)
      if (url.pathname === '/api/plan') return await accountPlan(request,db,user)
      if (url.pathname === '/api/discovery/purchase') return response(403,{error:'discovery-not-available'})
      if (url.pathname === '/api/discovery/confirm') { if (request.method !== 'GET') return response(405,{error:'method-not-allowed'}); return response(200, await confirmDiscoveryPayment(env,db,url.searchParams.get('transaction_id') || '',user.uid)) }
      if (url.pathname === '/api/admin/discovery/activate-test') return response(403,{error:'discovery-not-available'})
      if (url.pathname === '/api/admin/discovery/cancel') return response(403,{error:'discovery-not-available'})
      if (url.pathname === '/api/voice/purchase') return await createVoicePackPayment(request,env,db,user)
      if (url.pathname === '/api/voice/reactivate') return await createVoiceReactivationPayment(request,env,db,user)
      if (url.pathname === '/api/voice/reactivate-confirm') {
        if (request.method !== 'GET') return response(405,{error:'method-not-allowed'})
        return response(200, await confirmVoiceReactivationPayment(env,db,url.searchParams.get('transaction_id') || '',user.uid))
      }
      if (url.pathname === '/api/voice/confirm') {
        if (request.method !== 'GET') return response(405,{error:'method-not-allowed'})
        return response(200, await confirmVoicePackPayment(env,db,url.searchParams.get('transaction_id') || '',user.uid))
      }
      if (url.pathname === '/api/voice/upload') return await voiceUpload(request,env,db,user)
      if (url.pathname === '/api/voice/validate') return await voiceValidate(request,env,db,user)
      if (url.pathname === '/api/voice/validate-info') return await voiceValidateInfo(request,env,db,user,url)
      if (url.pathname === '/api/voice/create') return await voiceCreate(request,env,db,user)
      if (url.pathname === '/api/voice/status') return await voiceStatus(request,env,db,user,url)
      if (url.pathname === '/api/voice/select') return await selectVoiceProfile(request,db,user)
      if (url.pathname === '/api/tracks/purchase') return await createTrackPurchase(request,env,db,user)
      if (url.pathname === '/api/tracks/confirm') {
        if (request.method !== 'GET') return response(405,{error:'method-not-allowed'})
        return response(200, await confirmTrackPurchase(env,db,url.searchParams.get('transaction_id') || '',user.uid))
      }
      if (url.pathname === '/api/credits/confirm') {
        if (request.method !== 'GET') return response(405,{error:'method-not-allowed'})
        const transactionId = url.searchParams.get('transaction_id') || ''
        const order = await db.get('fedapayOrders/' + transactionId)
        if (!order.exists || order.data.uid !== user.uid) return response(404,{error:'payment-order-not-found'})
        return response(200, await confirmCreditPayment(env,db,transactionId))
      }
      if (url.pathname === '/api/video/create') return await createVideoForTrack(request,env,db,user)
      if (url.pathname === '/api/video/status') return await videoStatus(request,env,db,user,url)
      if (url.pathname === '/api/my-video') return await privateMedia(request,env,db,user,'video')
      if (url.pathname === '/api/generate') return await generate(request,env,db,user)
      if (url.pathname === '/api/generation-status') return await generationStatus(request,env,db,user)
      if (url.pathname === '/api/my-library') return await library(request,env,db,user)
      if (url.pathname === '/api/my-audio') return await privateMedia(request,env,db,user,'audio')
      if (url.pathname === '/api/my-download') return await privateMedia(request,env,db,user,'download')
      if (url.pathname === '/api/my-cover') return await privateMedia(request,env,db,user,'cover')
      if (url.pathname === '/api/admin-audio') return await privateMedia(request,env,db,user,'audio',true)
      if (url.pathname === '/api/admin/credits/grant') return await grantAdminCredits(request,db,user)
      if (url.pathname === '/api/admin/generations') return await adminGenerations(request,db,user)
      if (url.pathname === '/api/admin/revenue') return await adminRevenue(request,db,user)
      if (url.pathname === '/api/admin/users/auth-list') return await adminAuthUsers(request,db,user)
      if (url.pathname === '/api/admin/users/delete') return await adminDeleteUser(request,env,db,user)
      if (url.pathname === '/api/admin/acquisition') return await adminAcquisition(request,db,user)
      if (url.pathname === '/api/whats-new/claim') return await claimWhatsNewDisplay(request,db,user)
      if (url.pathname === '/api/admin/home-engagement') return await adminHomeEngagement(request,db,user)
      if (url.pathname === '/api/admin/home-songs') return await adminHomeSongs(request,env,db,user)
      if (url.pathname === '/api/admin/song-verification') return await adminSongVerification(request,db,user)
      if (url.pathname === '/api/admin/home-songs/position') return await updateAdminHomeSongPosition(request,db,user)
      if (url.pathname === '/api/tracks/engagement') return await trackEngagement(request, db, user)
      if (url.pathname === '/api/admin/publish') return await publishTrack(request,env,db,user)
      if (url.pathname === '/api/admin/unpublish') return await unpublishTrack(request,db,user)
      if (url.pathname === '/api/admin/delete-generation-track') return await deleteGenerationTrack(request,env,db,user)
      return response(404,{error:'not-found'})
    } catch (caughtError) {
      const e = caughtError as Error & {
        status?: number
        code?: string | number
        service?: string
        firebaseStatus?: string
        firestoreStatus?: string
        providerMessage?: string
        providerCode?: string | number
        providerDetails?: string
        identityStatusText?: string
      }
      const status = e.message === 'firebase-admin-not-configured' || e.message === 'fedapay-not-configured' ? 503 : e.message === 'invalid-token' ? 401 : e.status === 429 ? 429 : 500
      if (status >= 500) console.error('[Audinoo Cloudflare]',e)
      if (url.pathname.startsWith('/api/credits/')) {
        const allowedPaymentErrors = new Set(['fedapay-not-configured','fedapay-request-failed','fedapay-invalid-transaction','fedapay-checkout-unavailable','payment-order-not-found','payment-amount-mismatch','payment-account-not-found','invalid-transaction-id'])
        return response(status, { error: allowedPaymentErrors.has(e.message) ? e.message : 'payment-processing-failed' })
      }
      if (url.pathname === '/api/profile-photo') return response(status, { error: status === 401 ? 'invalid-session' : 'profile-photo-operation-failed' })
      if (url.pathname.startsWith('/api/admin/home-songs')) return response(status, { error: String(e?.message || 'home-song-operation-failed').slice(0, 120) })
      if (url.pathname.startsWith('/api/tracks/')) {
        const allowedTrackPaymentErrors = new Set([
          'fedapay-not-configured','fedapay-request-failed','fedapay-invalid-transaction','fedapay-checkout-unavailable',
          'payment-order-not-found','payment-amount-mismatch','payment-account-not-found','invalid-transaction-id',
          'invalid-track','track-not-found','audio-not-ready','profile-not-found','customer-email-required'
        ])
        const error = allowedTrackPaymentErrors.has(e.message) ? e.message : 'track-purchase-failed'
        return response(status, { error })
      }
      if (url.pathname.startsWith('/api/voice/')) {
        const voiceError = status === 401 ? 'invalid-session' : String(e?.message || 'voice-operation-failed').slice(0, 160)
        return response(status, { error: voiceError, providerMessage: String(e?.providerMessage || '').slice(0, 240) })
      }
      if (url.pathname.startsWith('/api/video/')) {
        const videoErrors = new Set(['video-credit-required','video-provider-credit-limit','video-generation-running','video-source-not-ready','video-storage-not-configured','generation-not-found','video-task-not-found','video-provider-unavailable','video-provider-rejected-request','video-status-unavailable','video-archive-failed','invalid-video-request'])
        return response(status, { error: videoErrors.has(e.message) ? e.message : 'video-generation-failed', providerMessage: String(e?.providerMessage || '').slice(0, 240) })
      }
      const quotaDetails = [e?.firestoreStatus, e?.firebaseStatus, e?.message].filter(Boolean).join(' · ')
      const isFirebaseQuota = e?.service === 'firebase-auth' || e?.firestoreStatus === 'RESOURCE_EXHAUSTED' || e?.firebaseStatus === 'RESOURCE_EXHAUSTED' || /RESOURCE_EXHAUSTED|quota exceeded/i.test(quotaDetails)
      if (isFirebaseQuota && url.pathname !== '/api/my-library') {
        const isFirestore = Boolean(e?.firestoreStatus) || /firestore/i.test(String(e?.message || ''))
        return response(429, {
          error: isFirestore ? 'firestore-quota-exceeded' : 'firebase-quota-exceeded',
          service: isFirestore ? 'firestore' : 'firebase-auth',
          retryable: false
        }, { 'retry-after': '60' })
      }
      if (url.pathname === '/api/my-library') {
        const rawDetails = String(e?.message || 'firestore-library-query-failed').slice(0, 200)
        const details = [e?.firestoreStatus, rawDetails].filter(Boolean).join(' · ')
        const isQuota = status === 429 || /RESOURCE_EXHAUSTED|quota exceeded/i.test(details)
        const quotaService = e?.service === 'firebase-auth' ? 'firebase-auth' : 'firestore'
        return response(isQuota ? 429 : status, {
          error: isQuota ? (quotaService === 'firebase-auth' ? 'firebase-quota-exceeded' : 'firestore-quota-exceeded') : 'library-load-failed',
          service: quotaService,
          details,
          upstreamCode: e?.code || status,
          upstreamStatusText: e?.firestoreStatus || '',
          ...(isQuota ? { retryable: true, retryAfterSeconds: 60 } : {})
        }, isQuota ? { 'retry-after': '60' } : {})
      }
      const adminErrors = new Set(['firebase-auth-delete-permission-required','firebase-auth-delete-failed','user-media-storage-not-configured','user-data-limit-reached','user-not-found','admin-account-protected','invalid-delete-target','delete-confirmation-mismatch','reset-confirmation-mismatch','acquisition-data-limit-reached','acquisition-reset-confirmation-mismatch'])
      const err = adminErrors.has(e.message) ? e.message : status === 503 ? 'backend-not-configured' : status === 401 ? 'invalid-session' : url.pathname === '/api/my-library' ? 'library-load-failed' : 'generation-failed'
      return response(status,{error:err})
    }
  }
}
