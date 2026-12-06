/**
 * Paired backends, kept in expo-secure-store under `hq.backends.v1` (G10, SR-19).
 *
 * A record holds identifiers only: origin, device id, label, status and the key aliases' local
 * id. No secret is stored (SR-1): the pairing secret is gone after redeem, and the "credential"
 * is the non-exportable Keystore key, which is the refresh credential by design (B.2.3 step 5).
 */
export type BackendStatus = 'pending' | 'active' | 'revoked'

export interface BackendRecord {
  /** Local id (random); names the Keystore aliases hq.t.<id> / hq.a.<id>. Never sent. */
  id: string
  origin: string
  deviceId: string
  /** The label the backend gave this device (may differ from the name we sent). */
  label: string
  /** The name this phone sent at pairing. */
  name: string
  profile: string
  status: BackendStatus
  pairedAt: number
  /** First 16 RFC 7638 thumbprint chars, grouped; matches `hermes hq devices`. */
  fingerprint: string
  securityLevel: string
  approvalKey: boolean
  /** A7 (AC-8): what this phone calls the backend. Never sent. Absent = its host. */
  displayName?: string
  /** A7 (AC-8): a BACKEND_COLORS key chosen on this phone. Absent = assigned by pairing order. */
  color?: string
  /**
   * HQ D11 (A-V2): set only for a device enrolled through Muchiround Visa. The role comes from the
   * tenant token's scope via the connector's 201 (and `capabilities.auth.role` afterwards).
   * Absent = CLI/QR-paired, which keeps full operator scope (pairing.md 10, spec 3.1).
   */
  role?: 'owner' | 'staff' | 'viewer'
  /** Who confirms a pending Visa device: Muchiround ops (first owner phone), the owner, or nobody
   *  — a recovery (AC-104) becomes the owner phone by itself after 72 h. */
  approver?: 'ops' | 'owner' | 'recovery'
  /** Unix seconds: a pending Visa device not confirmed by then counts as denied. */
  pendingUntil?: number
  /** The Visa organization id and its display name (the business). Identifiers only. */
  visaOrg?: string
  business?: string
}

export const BACKENDS_KEY = 'hq.backends.v1'

export interface KeyValueStore {
  getItemAsync(key: string): Promise<string | null>
  setItemAsync(key: string, value: string): Promise<void>
  deleteItemAsync(key: string): Promise<void>
}

function isRecord(value: unknown): value is BackendRecord {
  const r = value as Partial<BackendRecord> | null
  return (
    !!r &&
    typeof r.id === 'string' &&
    typeof r.origin === 'string' &&
    typeof r.deviceId === 'string' &&
    typeof r.label === 'string' &&
    (r.status === 'pending' || r.status === 'active' || r.status === 'revoked')
  )
}

export class BackendStore {
  private readonly kv: KeyValueStore
  constructor(kv: KeyValueStore) {
    this.kv = kv
  }

  async list(): Promise<BackendRecord[]> {
    const raw = await this.kv.getItemAsync(BACKENDS_KEY)
    if (!raw) return []
    try {
      const parsed = JSON.parse(raw) as unknown
      return Array.isArray(parsed) ? parsed.filter(isRecord) : []
    } catch {
      return []
    }
  }

  async get(id: string): Promise<BackendRecord | undefined> {
    return (await this.list()).find((b) => b.id === id)
  }

  async put(record: BackendRecord): Promise<void> {
    const all = (await this.list()).filter((b) => b.id !== record.id)
    all.push(record)
    await this.kv.setItemAsync(BACKENDS_KEY, JSON.stringify(all))
  }

  async update(id: string, patch: Partial<Omit<BackendRecord, 'id'>>): Promise<BackendRecord | undefined> {
    const current = await this.get(id)
    if (!current) return undefined
    const next = { ...current, ...patch }
    await this.put(next)
    return next
  }

  async remove(id: string): Promise<void> {
    const all = (await this.list()).filter((b) => b.id !== id)
    if (all.length) await this.kv.setItemAsync(BACKENDS_KEY, JSON.stringify(all))
    else await this.kv.deleteItemAsync(BACKENDS_KEY)
  }
}
