import { pool } from './db.js'

// Push notifications through Expo's free push service (which delivers via Google's FCM on Android).
const EXPO_PUSH = 'https://exp.host/--/api/v2/push/send'

// Alerts every phone signed in to a staff account of the given providers. It never throws,
// so a notification problem can never stop an SOS from being created.
export async function pushToProviders(providerIds, sosId, extra = '') {
  try {
    const ids = [...new Set((providerIds || []).map(Number))].filter(Boolean)
    if (!ids.length) return
    const { rows } = await pool.query(
      `SELECT t.token, s.ref, s.kind, s.category, round((ST_Distance(p.location, s.location) / 1000)::numeric, 1) AS km
       FROM sos_requests s
       JOIN providers p ON p.id = ANY($1::int[])
       JOIN users u ON u.provider_id = p.id
       JOIN push_tokens t ON t.user_id = u.id
       WHERE s.id = $2`, [ids, sosId])
    if (!rows.length) return
    const messages = rows.map((r) => ({
      to: r.token, sound: 'default', priority: 'high', channelId: 'sos',
      title: r.kind === 'request' ? 'New service request' : '🚨 Emergency SOS',
      body: [r.category || (r.kind === 'request' ? 'Request' : 'Road accident'), r.km != null ? `${r.km} km from you` : null, extra || null].filter(Boolean).join(' · '),
      data: { sosId, kind: r.kind, ref: r.ref },
    }))
    for (let i = 0; i < messages.length; i += 100) {
      const chunk = messages.slice(i, i + 100)
      const res = await fetch(EXPO_PUSH, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(chunk), signal: AbortSignal.timeout(5000),
      })
      const out = await res.json().catch(() => null)
      // Forget phones that no longer have the app installed.
      const dead = (out?.data || []).map((d, k) => (d.status === 'error' && d.details?.error === 'DeviceNotRegistered' ? chunk[k].to : null)).filter(Boolean)
      if (dead.length) await pool.query('DELETE FROM push_tokens WHERE token = ANY($1::text[])', [dead])
    }
  } catch (e) { console.error('push failed:', e.message) }
}
