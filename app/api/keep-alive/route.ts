import { supabaseServer } from '@/lib/supabase-server'
import { getCurrentCycleInfo, ROTATION_ORDER } from '@/lib/data'
import { notifyGroup, appUrl } from '@/lib/notify'

// Never prerender or cache this — a cached response would never reach Postgres,
// which would defeat the entire point of the ping.
export const dynamic = 'force-dynamic'
export const revalidate = 0

// Marker row in member_profiles recording the last cycle we announced, so the
// daily cron only texts the group once per fortnight instead of every morning.
const LAST_NOTIFIED_KEY = '__app_last_notified_cycle__'
const DETONATE_OVERRIDE_KEY = '__app_detonate_override__'

/**
 * Daily cron: keeps the Supabase project alive and announces a new rotation.
 *
 * Supabase pauses free-tier projects after ~7 days without database activity.
 * When that happens the project's DNS record is removed, every query fails, and
 * the app renders empty history/leaderboard with no visible error. This route is
 * hit daily by a Vercel cron (see vercel.json) so the project never goes idle.
 *
 * The query must actually reach Postgres — returning a static "ok" would not
 * count as activity.
 */
export async function GET(request: Request) {
  // Vercel attaches `Authorization: Bearer $CRON_SECRET` when CRON_SECRET is set.
  // If it isn't set we still allow the request, otherwise a missing env var would
  // silently 401 every ping and the project would pause anyway — the exact failure
  // this route exists to prevent.
  const cronSecret = process.env.CRON_SECRET
  if (cronSecret && request.headers.get('authorization') !== `Bearer ${cronSecret}`) {
    return Response.json({ ok: false, error: 'Unauthorized' }, { status: 401 })
  }

  const startedAt = Date.now()

  // --- 1. Keep-alive: a real query, cheapest form that still opens a connection.
  const { count, error } = await supabaseServer
    .from('events')
    .select('id', { count: 'exact', head: true })

  if (error) {
    // Return 500 so the failure is visible in Vercel's cron/log history rather
    // than disappearing the way the client-side fetches currently do.
    console.error('[keep-alive] Supabase unreachable:', error.message)
    return Response.json(
      { ok: false, error: error.message, durationMs: Date.now() - startedAt },
      { status: 500 },
    )
  }

  // --- 2. Announce the new organiser, at most once per cycle.
  const notified = await announceCycleIfNew()

  const durationMs = Date.now() - startedAt
  console.log(`[keep-alive] ok — events=${count} in ${durationMs}ms, announced=${notified.announced}`)

  return Response.json({ ok: true, events: count, durationMs, ...notified })
}

async function announceCycleIfNew(): Promise<{
  announced: boolean
  cycle?: number
  organiser?: string
  reason?: string
}> {
  const { cycleNumber, currentOrganiserIndex, daysRemaining } = getCurrentCycleInfo()

  // A detonated turn overrides whose week it is, so honour it here too.
  const { data: markers } = await supabaseServer
    .from('member_profiles')
    .select('name, avatar_url')
    .in('name', [LAST_NOTIFIED_KEY, DETONATE_OVERRIDE_KEY])

  const rows = markers ?? []
  const lastNotified = rows.find((r) => r.name === LAST_NOTIFIED_KEY)?.avatar_url
  const overrideRaw = rows.find((r) => r.name === DETONATE_OVERRIDE_KEY)?.avatar_url

  let organiser = ROTATION_ORDER[currentOrganiserIndex]
  let cycleTag = String(cycleNumber)

  if (overrideRaw) {
    try {
      const parsed = JSON.parse(overrideRaw)
      if (parsed?.organiser && parsed?.endDate && new Date(parsed.endDate) >= new Date()) {
        organiser = parsed.organiser
        // Tag the override separately so the real cycle still announces later.
        cycleTag = `override:${parsed.organiser}:${parsed.endDate}`
      }
    } catch {
      // Malformed override — fall back to the plain rotation.
    }
  }

  if (lastNotified === cycleTag) {
    return { announced: false, reason: 'already announced this cycle' }
  }

  const { error: markErr } = await supabaseServer
    .from('member_profiles')
    .upsert({ name: LAST_NOTIFIED_KEY, avatar_url: cycleTag })

  // Record the marker before texting. If the SMS fails we would rather miss one
  // announcement than text everyone every morning for a fortnight.
  if (markErr) {
    console.error('[keep-alive] could not record cycle marker:', markErr.message)
    return { announced: false, reason: 'failed to record marker' }
  }

  await notifyGroup({
    body: `IT'S YOUR WEEK, ${organiser}. You're on organiser duty — ${daysRemaining} days to lock in a date or face the tribunal. ${appUrl()}`,
    only: [organiser],
  })

  await notifyGroup({
    body: `IT'S ${organiser} WEEK. They're on organiser duty for the next ${daysRemaining} days. ${appUrl()}`,
    exclude: [organiser],
  })

  return { announced: true, cycle: cycleNumber, organiser }
}
