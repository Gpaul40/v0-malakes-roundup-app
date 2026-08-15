/**
 * SMS notifications via the Twilio REST API.
 *
 * Server-only — never import this from a client component. It reads secrets from
 * the environment and would leak them into the browser bundle.
 *
 * Uses plain fetch rather than the Twilio SDK — the API is a single form-encoded
 * POST and the SDK would add ~4MB to the bundle for no benefit.
 *
 * Phone numbers deliberately live in the MEMBER_PHONES environment variable and
 * NOT in the database. The app reads Supabase from the client with the anon key,
 * so anything stored in `member_profiles` is readable by anyone who opens
 * devtools. Numbers are PII and stay server-side only.
 *
 * Required environment variables:
 *   TWILIO_ACCOUNT_SID   ACxxxxxxxx...
 *   TWILIO_AUTH_TOKEN    (from the Twilio console)
 *   TWILIO_SENDER        "MALAKES" (alphanumeric sender ID) or "+61..." number
 *   MEMBER_PHONES        {"GABE":"0412345678","ZAK":"+61423456789", ...}
 */

const TWILIO_API = 'https://api.twilio.com/2010-04-01'

/** Convert Australian local formats to E.164, which is all Twilio accepts. */
export function toE164(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null

  // Strip everything except digits and a leading +
  const cleaned = trimmed.replace(/(?!^\+)\D/g, '')

  if (cleaned.startsWith('+')) {
    return /^\+\d{8,15}$/.test(cleaned) ? cleaned : null
  }
  // 0412345678 -> +61412345678
  if (cleaned.startsWith('0')) {
    const national = cleaned.slice(1)
    return /^\d{9}$/.test(national) ? `+61${national}` : null
  }
  // 61412345678 -> +61412345678
  if (cleaned.startsWith('61')) {
    return /^61\d{9}$/.test(cleaned) ? `+${cleaned}` : null
  }
  // 412345678 -> +61412345678
  if (/^\d{9}$/.test(cleaned)) return `+61${cleaned}`

  return null
}

/** Parse MEMBER_PHONES into an uppercase-name -> E.164 map. Never throws. */
function getMemberPhones(): Record<string, string> {
  const raw = process.env.MEMBER_PHONES
  if (!raw) return {}

  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    console.error('[notify] MEMBER_PHONES is not valid JSON — no SMS will be sent')
    return {}
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    console.error('[notify] MEMBER_PHONES must be a JSON object of name -> number')
    return {}
  }

  const map: Record<string, string> = {}
  for (const [name, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value !== 'string') continue
    const e164 = toE164(value)
    if (!e164) {
      console.error(`[notify] Skipping ${name}: "${value}" is not a valid phone number`)
      continue
    }
    map[name.trim().toUpperCase()] = e164
  }
  return map
}

function isConfigured(): boolean {
  return Boolean(
    process.env.TWILIO_ACCOUNT_SID &&
      process.env.TWILIO_AUTH_TOKEN &&
      process.env.TWILIO_SENDER,
  )
}

async function sendOne(to: string, body: string): Promise<void> {
  const accountSid = process.env.TWILIO_ACCOUNT_SID!
  const authToken = process.env.TWILIO_AUTH_TOKEN!
  const sender = process.env.TWILIO_SENDER!

  const res = await fetch(`${TWILIO_API}/Accounts/${accountSid}/Messages.json`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${Buffer.from(`${accountSid}:${authToken}`).toString('base64')}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({ To: to, From: sender, Body: body }),
  })

  if (!res.ok) {
    const detail = await res.text().catch(() => '')
    throw new Error(`Twilio ${res.status}: ${detail.slice(0, 200)}`)
  }
}

export interface NotifyOptions {
  /** Message body. Keep under 160 chars to stay a single billed segment. */
  body: string
  /** Names to skip — normally whoever triggered the action. */
  exclude?: string[]
  /** Only notify these names. Defaults to everyone in MEMBER_PHONES. */
  only?: string[]
}

/**
 * Fire an SMS to the group. Never throws and never rejects — a notification
 * failure must not roll back or break the user action that triggered it.
 * Returns how many messages were sent and how many failed.
 */
export async function notifyGroup(
  options: NotifyOptions,
): Promise<{ sent: number; failed: number; skipped: boolean }> {
  if (!isConfigured()) {
    console.warn('[notify] Twilio env vars not set — skipping SMS')
    return { sent: 0, failed: 0, skipped: true }
  }

  const phones = getMemberPhones()
  const exclude = new Set((options.exclude ?? []).map((n) => n.trim().toUpperCase()))
  const only = options.only?.map((n) => n.trim().toUpperCase())

  const recipients = Object.entries(phones).filter(([name]) => {
    if (exclude.has(name)) return false
    if (only && !only.includes(name)) return false
    return true
  })

  if (recipients.length === 0) return { sent: 0, failed: 0, skipped: true }

  const results = await Promise.allSettled(
    recipients.map(([, phone]) => sendOne(phone, options.body)),
  )

  let sent = 0
  let failed = 0
  results.forEach((result, i) => {
    if (result.status === 'fulfilled') {
      sent++
    } else {
      failed++
      console.error(`[notify] Failed to SMS ${recipients[i][0]}:`, result.reason?.message ?? result.reason)
    }
  })

  console.log(`[notify] sent=${sent} failed=${failed}`)
  return { sent, failed, skipped: false }
}

/** Public app URL, used to deep-link people straight into the app. */
export function appUrl(): string {
  return process.env.NEXT_PUBLIC_APP_URL ?? 'https://v0-malakes-roundup-app.vercel.app'
}
