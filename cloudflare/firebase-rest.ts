const FIREBASE_PROJECT_ID = 'audinoo'
const FIREBASE_API_KEY = 'AIzaSyCGMhGs0sXgnd4Frv7TZL8dJnn2hAPskYk'
const TOKEN_ISSUER = 'https://securetoken.google.com/audinoo'
const CERT_URL = 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com'
type CertificateCache = { keys: Map<string, CryptoKey>; until: number }
let certCache: CertificateCache | undefined

const b64url = (value: ArrayBuffer | ArrayBufferView) => {
  const bytes = value instanceof ArrayBuffer
    ? new Uint8Array(value)
    : new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
  return btoa(String.fromCharCode(...bytes)).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_')
}
const decodePart = (part: string): Record<string, any> => JSON.parse(atob(part.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - part.length % 4) % 4)))
const encode = (value: unknown) => b64url(new TextEncoder().encode(JSON.stringify(value)))

async function googleKeys() {
  if (certCache && certCache.until > Date.now()) return certCache.keys
  const response = await fetch(CERT_URL)
  if (!response.ok) throw new Error('firebase-auth-unavailable')
  const body = await response.json()
  const keys = new Map()
  for (const jwk of body.keys || []) keys.set(jwk.kid, await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']))
  const maxAge = Number(response.headers.get('cache-control')?.match(/max-age=(\d+)/)?.[1] || 3600)
  certCache = { keys, until: Date.now() + maxAge * 1000 }
  return keys
}

export async function verifyFirebaseToken(token: string, env: Record<string, string | undefined>) {
  const parts = token.split('.')
  if (parts.length !== 3) throw new Error('invalid-token')
  const header = decodePart(parts[0])
  const claims = decodePart(parts[1])
  if (header.alg !== 'RS256' || !header.kid || claims.aud !== FIREBASE_PROJECT_ID || claims.iss !== TOKEN_ISSUER || typeof claims.sub !== 'string' || !claims.sub || claims.sub.length > 128) throw new Error('invalid-token')
  const now = Math.floor(Date.now() / 1000)
  if (!Number.isFinite(claims.exp) || claims.exp <= now || !Number.isFinite(claims.iat) || claims.iat > now + 60 || !Number.isFinite(claims.auth_time) || claims.auth_time > now + 60) throw new Error('invalid-token')
  const key = (await googleKeys()).get(header.kid)
  if (!key) throw new Error('invalid-token')
  const valid = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, Uint8Array.from(atob(parts[2].replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - parts[2].length % 4) % 4)), c => c.charCodeAt(0)), new TextEncoder().encode(parts[0] + '.' + parts[1]))
  if (!valid) throw new Error('invalid-token')
  const lookup = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${env.FIREBASE_WEB_API_KEY || FIREBASE_API_KEY}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ idToken: token }) })
  if (!lookup.ok) {
    const lookupBody = await lookup.json().catch(() => ({}))
    const lookupError = lookupBody.error || {}
    if (lookup.status === 429 || lookupError.status === 'RESOURCE_EXHAUSTED' || /quota exceeded|resource exhausted/i.test(String(lookupError.message || ''))) {
      const error = new Error('firebase-quota-exceeded')
      error.status = 429
      error.service = 'firebase-auth'
      error.firebaseStatus = lookupError.status || ''
      throw error
    }
    throw new Error('invalid-token')
  }
  const account = (await lookup.json()).users?.[0]
  if (!account || account.localId !== claims.sub || account.disabled === true) throw new Error('invalid-token')
  if (account.validSince && Number(account.validSince) > Number(claims.auth_time)) throw new Error('invalid-token')
  return { uid: claims.sub, ...claims }
}

function toFirestore(value: any): any {
  if (value === null) return { nullValue: null }
  if (typeof value === 'boolean') return { booleanValue: value }
  if (typeof value === 'string') return { stringValue: value }
  if (typeof value === 'number') return Number.isInteger(value) ? { integerValue: String(value) } : { doubleValue: value }
  if (Array.isArray(value)) return { arrayValue: { values: value.map(toFirestore) } }
  if (value instanceof Date) return { timestampValue: value.toISOString() }
  if (value && value.__serverTimestamp) return { timestampValue: new Date().toISOString() }
  return { mapValue: { fields: Object.fromEntries(Object.entries(value || {}).map(([k, v]) => [k, toFirestore(v)])) } }
}
function fromFirestore(value: any = {}): any {
  if ('nullValue' in value) return null
  if ('stringValue' in value) return value.stringValue
  if ('booleanValue' in value) return value.booleanValue
  if ('integerValue' in value) return Number(value.integerValue)
  if ('doubleValue' in value) return value.doubleValue
  if ('timestampValue' in value) return new Date(value.timestampValue)
  if ('arrayValue' in value) return (value.arrayValue.values || []).map(fromFirestore)
  if ('mapValue' in value) return fromFields(value.mapValue.fields || {})
  return null
}
function fromFields(fields: Record<string, any> = {}): Record<string, any> { return Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, fromFirestore(v)])) }
function docPath(path: string): string { return `projects/${FIREBASE_PROJECT_ID}/databases/(default)/documents/${path}` }
function resourceName(path: string): string { return docPath(path) }

declare global {
  interface Error {
    status?: number;
    service?: string;
    firebaseStatus?: string;
    code?: string | number;
    firestoreStatus?: string;
    identityStatusText?: string;
  }
}

type FirestoreDocumentRef = { path: string }
type FirestoreSnapshot =
  | { exists: true; data: Record<string, any>; name?: string }
  | { exists: false; data: null; name?: string }
type FirestoreQueryRow = { document?: { name?: string; fields?: Record<string, any> }; [key: string]: any }
type FirestoreTransactionSnapshot =
  | { exists: true; data: () => Record<string, any>; id: string }
  | { exists: false; data: () => null; id: string }
export type FirestoreTransaction = {
  get(ref: FirestoreDocumentRef): Promise<FirestoreTransactionSnapshot>
  create(ref: FirestoreDocumentRef, data: Record<string, any>): number
  update(ref: FirestoreDocumentRef, data: Record<string, any>): number
  delete(ref: FirestoreDocumentRef): number
}

export interface FirestoreRest {
  runTransaction<T>(callback: (transaction: FirestoreTransaction) => Promise<T>): Promise<T>;
  begin(): Promise<string>;
  commit(writes: Record<string, any>[], transaction?: string): Promise<unknown>;
  rollback(transaction: string): Promise<void>;
  runQuery(query: Record<string, any>, parent?: string): Promise<FirestoreQueryRow[]>;
  writeSet(path: string, data: Record<string, any>, update?: boolean): Record<string, any>;
  get(path: string, transaction?: string): Promise<FirestoreSnapshot>;
  doc(path: string): { path: string };
  collection(path: string): any;
  set(path: string, data: Record<string, any>, merge?: boolean): Promise<void>;
  getDocument(path: string): Promise<any>;
}

export class FirestoreRest {
  private env: Record<string, string | undefined>
  private tokens = new Map<string, { value: string; expiry: number }>()
  constructor(env: Record<string, string | undefined>) { this.env = env }
  async accessToken(scope = 'https://www.googleapis.com/auth/datastore') {
    const cached = this.tokens.get(scope)
    if (cached && cached.expiry > Date.now() + 60000) return cached.value
    const account = JSON.parse(this.env.FIREBASE_SERVICE_ACCOUNT_JSON || '{}')
    if (!account.client_email || !account.private_key) throw new Error('firebase-admin-not-configured')
    const now = Math.floor(Date.now() / 1000)
    const head = encode({ alg: 'RS256', typ: 'JWT' })
    const body = encode({ iss: account.client_email, scope, aud: account.token_uri || 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 })
    const keyData = account.private_key.replace(/-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----|\s/g, '')
    const binary = Uint8Array.from(atob(keyData), c => c.charCodeAt(0))
    const key = await crypto.subtle.importKey('pkcs8', binary, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign'])
    const unsigned = head + '.' + body
    const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(unsigned))
    const assertion = unsigned + '.' + b64url(signature)
    const response = await fetch(account.token_uri || 'https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }) })
    const result = await response.json()
    if (!response.ok || !result.access_token) throw new Error('firebase-admin-not-configured')
    this.tokens.set(scope, { value: result.access_token, expiry: Date.now() + Number(result.expires_in || 3600) * 1000 })
    return result.access_token
  }
  async request(path: string, init: RequestInit = {}) {
    const headers = { authorization: 'Bearer ' + await this.accessToken(), 'content-type': 'application/json', ...(init.headers || {}) }
    const retryableQuery = path.endsWith(':runQuery') && (!init.method || init.method === 'POST')
    for (let attempt = 0; ; attempt++) {
      const response = await fetch('https://firestore.googleapis.com/v1/' + path, { ...init, headers })
      const rawBody = await response.text()
      let body: any = {}
      try { body = rawBody ? JSON.parse(rawBody) : {} } catch {}
      if (!response.ok) {
        if (retryableQuery && response.status === 429 && body.error?.status !== 'RESOURCE_EXHAUSTED' && !/quota exceeded/i.test(String(body.error?.message || '')) && attempt < 2) {
          const retryAfter = Number(response.headers.get('retry-after') || 0)
          const delay = retryAfter > 0 ? Math.min(retryAfter * 1000, 2500) : 300 * (2 ** attempt)
          await new Promise(resolve => setTimeout(resolve, delay))
          continue
        }
        const detail = body.error?.message || rawBody.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 180)
        const error = new Error(detail || 'firestore-request-failed-' + response.status)
        error.status = response.status
        error.code = body.error?.code || response.status
        error.firestoreStatus = body.error?.status || ''
        throw error
      }
      return body
    }
  }
  async get(path: string, transaction?: string): Promise<FirestoreSnapshot> {
    const suffix = transaction ? '?transaction=' + encodeURIComponent(transaction) : ''
    try { const d = await this.request(docPath(path) + suffix); return { exists: true, data: fromFields(d.fields), name: d.name } }
    catch (e) { if (e instanceof Error && e.status === 404) return { exists: false, data: null }; throw e }
  }
  async begin() { return (await this.request(docPath('') .replace(/documents\/$/, 'documents:beginTransaction'), { method: 'POST', body: JSON.stringify({ options: { readWrite: {} } }) })).transaction }
  async commit(writes: any[], transaction?: string) {
    return this.request(docPath('').replace(/documents\/$/, 'documents:commit'), { method: 'POST', body: JSON.stringify({ writes, ...(transaction ? { transaction } : {}) }) })
  }
  async rollback(transaction: string) {
    try { await this.request(docPath('').replace(/documents\/$/, 'documents:rollback'), { method: 'POST', body: JSON.stringify({ transaction }) }) } catch {}
  }
  async runQuery(structuredQuery: Record<string, any>, parent = ''): Promise<FirestoreQueryRow[]> {
    const result: unknown = await this.request(docPath(parent).replace(/\/$/, '') + ':runQuery', { method: 'POST', body: JSON.stringify({ structuredQuery }) })
    return Array.isArray(result) ? result as FirestoreQueryRow[] : []
  }
  async identityRequest(path: string, init: RequestInit = {}) {
    const token = await this.accessToken('https://www.googleapis.com/auth/identitytoolkit')
    const response = await fetch('https://identitytoolkit.googleapis.com/v1/' + path, { ...init, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', ...(init.headers || {}) } })
    const body = await response.json().catch(() => ({}))
    if (!response.ok) {
      const error = new Error(body.error?.message || 'firebase-auth-admin-failed')
      error.status = response.status
      error.code = body.error?.code || response.status
      error.identityStatusText = body.error?.status || ''
      throw error
    }
    return body
  }
  writeSet(path: string, data: Record<string, any>, update = false) {
    const fields = Object.fromEntries(Object.entries(data).filter(([,v]) => !(v && v.__serverTimestamp)).map(([k,v]) => [k, toFirestore(v)]))
    const transforms = Object.entries(data).filter(([,v]) => v && v.__serverTimestamp).map(([fieldPath]) => ({ fieldPath, setToServerValue: 'REQUEST_TIME' }))
    const write: any = update
      ? { update: { name: resourceName(path), fields }, updateMask: { fieldPaths: Object.keys(fields) } }
      : { update: { name: resourceName(path), fields }, currentDocument: { exists: false } }
    if (transforms.length) write.updateTransforms = transforms
    return write
  }
}

export const SERVER_TIMESTAMP = Object.freeze({ __serverTimestamp: true })
export { fromFields, toFirestore, docPath }

FirestoreRest.prototype.runTransaction = async function<T>(this: FirestoreRest, callback: (transaction: FirestoreTransaction) => Promise<T>): Promise<T> {
  const tx = await this.begin()
  const writes: Record<string, any>[] = []
  const transaction = {
    get: async (ref: FirestoreDocumentRef): Promise<FirestoreTransactionSnapshot> => {
      const snap = await this.get(ref.path, tx)
      const id = ref.path.split('/').pop() || ''
      return snap.exists
        ? { exists: true, data: () => snap.data, id }
        : { exists: false, data: () => null, id }
    },
    create: (ref: FirestoreDocumentRef, data: Record<string, any>) => writes.push(this.writeSet(ref.path, data, false)),
    update: (ref: FirestoreDocumentRef, data: Record<string, any>) => writes.push(this.writeSet(ref.path, data, true)),
    delete: (ref: FirestoreDocumentRef) => writes.push({ delete: resourceName(ref.path) })
  }
  try {
    const result = await callback(transaction)
    if (writes.length) await this.commit(writes, tx)
    else await this.rollback(tx)
    return result
  } catch (error) {
    await this.rollback(tx)
    throw error
  }
}
FirestoreRest.prototype.doc = function(path) { return { path } }
FirestoreRest.prototype.collection = function(path) {
  const db = this
  return {
    doc(id: string) { return db.doc(path + '/' + id) },
    async orderBy(field: string, direction: 'asc' | 'desc' = 'asc') {
      return {
        limit(n: number) {
          return {
            async get() {
              const result = await db.runQuery({ from: [{ collectionId: path.split('/').pop() }], orderBy: [{ field: { fieldPath: field }, direction: direction === 'desc' ? 'DESCENDING' : 'ASCENDING' }], limit: n })
              const docs = (result || []).filter((x: any) => x.document).map((x: any) => ({ id: x.document.name.split('/').pop(), data: () => fromFields(x.document.fields || {}) }))
              return { docs }
            }
          }
        }
      }
    }
  }
}
FirestoreRest.prototype.set = async function(path, data, merge = false) {
  const fields = Object.fromEntries(Object.entries(data).filter(([,v]) => !(v && v.__serverTimestamp)).map(([k,v]) => [k, toFirestore(v)]))
  const transforms = Object.entries(data).filter(([,v]) => v && v.__serverTimestamp).map(([fieldPath]) => ({ fieldPath, setToServerValue: 'REQUEST_TIME' }))
  const write: any = { update: { name: resourceName(path), fields }, ...(merge ? { updateMask: { fieldPaths: Object.keys(fields) } } : {}) }
  if (transforms.length) write.updateTransforms = transforms
  await this.commit([write])
}
FirestoreRest.prototype.getDocument = async function(path) { return this.get(path) }
