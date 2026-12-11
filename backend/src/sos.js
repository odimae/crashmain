import { Router } from 'express'
import crypto from 'crypto'
import rateLimit from 'express-rate-limit'
import bcrypt from 'bcryptjs'
import { pool } from './db.js'
import { pushToProviders } from './push.js'
import { requireAuth, verify } from './auth.js'

const TYPES = ['ambulance', 'hospital', 'police', 'insurer', 'lawyer', 'mechanic', 'towing', 'fire', 'other'] // a provider's staff role = its type
const PROVIDER_ROLES = TYPES
const ACTIONS = ['accept', 'decline', 'review', 'refer']
const km = (a, b) => {
  const R = 6371, rad = (x) => (x * Math.PI) / 180
  const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2
  return 2 * R * Math.asin(Math.sqrt(h))
}
// Rough estimate: straight-line distance x 1.4 for road bends, at 30 km/h.
const etaMin = (distKm) => Math.max(1, Math.round(((distKm * 1.4) / 30) * 60))
const ev = (c, sos, provider, user, type, note) =>
  c.query('INSERT INTO sos_events (sos_id,provider_id,user_id,type,note) VALUES ($1,$2,$3,$4,$5)', [sos, provider ?? null, user ?? null, type, note ?? null])

async function access(req, id) {
  const { rows: [s] } = await pool.query(
    `SELECT id, ref, kind, status, category, description, client_id, tracking_token, created_at,
            ST_Y(location::geometry) AS lat, ST_X(location::geometry) AS lng FROM sos_requests WHERE id=$1`, [id])
  if (!s) return null
  let ok = !!req.query.token && req.query.token === s.tracking_token
  if (!ok) {
    try {
      const u = await verify((req.headers.authorization || '').replace('Bearer ', ''))
      ok = u.role === 'admin' || u.role === 'dispatcher' || s.client_id === Number(u.sub)
    } catch {}
  }
  return ok ? s : null
}

export function sosRouter() {
  const r = Router()
  const provider = requireAuth(...PROVIDER_ROLES)
  const staff = requireAuth('admin', 'dispatcher')
  const sosLimit = rateLimit({ windowMs: 10 * 60 * 1000, limit: 5, standardHeaders: true, legacyHeaders: false,
    message: { error: 'Too many SOS requests from this device. If this is an emergency, call 999 or 112.' } })
  const myProvider = async (req, res) => {
    const { rows: [u] } = await pool.query('SELECT provider_id FROM users WHERE id=$1', [req.user.sub])
    if (!u?.provider_id) { res.status(400).json({ error: 'This account is not linked to an organisation' }); return null }
    return u.provider_id
  }

  // ---- Client: raise an SOS (works without signing in) and broadcast it to every active, verified provider
  r.post('/sos', sosLimit, async (req, res) => {
    let user = null
    const t = (req.headers.authorization || '').replace('Bearer ', '')
    if (t) { try { user = await verify(t) } catch {} }
    const { lat, lng, name, category, description } = req.body || {}
    let phone = String(req.body?.phone || '').trim()
    if (!(Math.abs(lat) <= 90 && Math.abs(lng) <= 180) || lat == null || lng == null) return res.status(400).json({ error: 'GPS location is required' })
    if (user && !phone) phone = (await pool.query('SELECT phone FROM users WHERE id=$1', [user.sub])).rows[0]?.phone || ''
    if (!user && phone.replace(/\D/g, '').length < 9) return res.status(400).json({ error: 'A contact phone number is required' })
    if (phone) {
      const { rows: [n] } = await pool.query("SELECT count(*)::int AS n FROM sos_requests WHERE guest_phone=$1 AND created_at > now()-interval '10 minutes'", [phone])
      if (n.n >= 3) return res.status(429).json({ error: 'An SOS from this number was just sent. Providers are already notified.' })
    }
    const token = crypto.randomBytes(16).toString('hex')
    const ref = 'SOS-' + new Date().toISOString().slice(0, 10).replace(/-/g, '') + '-' + crypto.randomBytes(3).toString('hex').toUpperCase()
    const c = await pool.connect()
    try {
      await c.query('BEGIN')
      const { rows: [s] } = await c.query(
        `INSERT INTO sos_requests (ref,client_id,guest_name,guest_phone,tracking_token,category,description,location)
         VALUES ($1,$2,$3,$4,$5,$6,$7,ST_MakePoint($9,$8)::geography) RETURNING id, ref`,
        [ref, user ? Number(user.sub) : null, String(name || user?.name || '').slice(0, 80) || null, phone || null, token,
         String(category || '').slice(0, 40) || null, String(description || '').slice(0, 500) || null, Number(lat), Number(lng)])
      const { rows: sent, rowCount } = await c.query(
        'INSERT INTO sos_notifications (sos_id, provider_id) SELECT $1, id FROM providers WHERE active AND verified RETURNING provider_id', [s.id])
      await ev(c, s.id, null, user?.sub, 'created', user ? 'Raised by a signed-in client' : 'Raised by a guest')
      await ev(c, s.id, null, null, 'broadcast', `Sent to ${rowCount} providers`)
      await c.query('COMMIT')
      await pushToProviders(sent.map((x) => x.provider_id), s.id)
      res.status(201).json({ id: s.id, ref: s.ref, token, notified: rowCount })
    } catch (e) { await c.query('ROLLBACK'); throw e } finally { c.release() }
  })

  r.get('/sos/current', requireAuth('victim'), async (req, res) => {
    const { rows: [s] } = await pool.query(
      "SELECT id FROM sos_requests WHERE client_id=$1 AND status<>'closed' AND created_at > now()-interval '12 hours' ORDER BY created_at DESC LIMIT 1", [req.user.sub])
    res.json(s || null)
  })

  // Everything this client has open: emergencies and service requests (an SOS is never blocked by a request).
  r.get('/sos/active', requireAuth('victim'), async (req, res) => {
    const { rows } = await pool.query("SELECT id, ref, kind FROM sos_requests WHERE client_id=$1 AND status<>'closed' AND created_at > now()-interval '24 hours' ORDER BY (kind='sos') DESC, created_at DESC", [req.user.sub])
    res.json(rows)
  })

  // ---- Client: non-emergency service request, sent only to the chosen provider (or every active provider of the chosen type)
  r.get('/requests/providers', requireAuth('victim'), async (req, res) => {
    const type = String(req.query.type || ''), lat = Number(req.query.lat), lng = Number(req.query.lng)
    if (!TYPES.includes(type) || !(Math.abs(lat) <= 90 && Math.abs(lng) <= 180)) return res.status(400).json({ error: 'Valid type, lat and lng required' })
    const { rows } = await pool.query(
      'SELECT id, name, type, ST_Distance(location, ST_MakePoint($3,$2)::geography) AS distance_m FROM providers WHERE active AND verified AND type=$1 ORDER BY distance_m LIMIT 50', [type, lat, lng])
    res.json(rows)
  })
  const requestLimit = rateLimit({ windowMs: 10 * 60 * 1000, limit: 10, standardHeaders: true, legacyHeaders: false, message: { error: 'Too many requests. Try again in a few minutes.' } })
  r.post('/requests', requireAuth('victim'), requestLimit, async (req, res) => {
    const { type, provider_id, lat, lng, description } = req.body || {}
    if (!TYPES.includes(type)) return res.status(400).json({ error: `Type must be one of: ${TYPES.join(', ')}` })
    if (lat == null || lng == null || !(Math.abs(lat) <= 90 && Math.abs(lng) <= 180)) return res.status(400).json({ error: 'Your location is required' })
    const { rows: targets } = provider_id
      ? await pool.query('SELECT id FROM providers WHERE id=$1 AND active AND verified AND type=$2', [Number(provider_id), type])
      : await pool.query('SELECT id FROM providers WHERE active AND verified AND type=$1', [type])
    if (!targets.length) return res.status(400).json({ error: `No active ${type} provider is available yet` })
    const { rows: [u] } = await pool.query('SELECT name, phone FROM users WHERE id=$1', [req.user.sub])
    const token = crypto.randomBytes(16).toString('hex')
    const ref = 'REQ-' + new Date().toISOString().slice(0, 10).replace(/-/g, '') + '-' + crypto.randomBytes(3).toString('hex').toUpperCase()
    const c = await pool.connect()
    try {
      await c.query('BEGIN')
      const { rows: [q] } = await c.query(
        `INSERT INTO sos_requests (ref,client_id,guest_name,guest_phone,tracking_token,category,description,location,kind,requested_type)
         VALUES ($1,$2,$3,$4,$5,$6,$7,ST_MakePoint($9,$8)::geography,'request',$6) RETURNING id, ref`,
        [ref, Number(req.user.sub), u?.name || null, u?.phone || null, token, type, String(description || '').slice(0, 500) || null, Number(lat), Number(lng)])
      await c.query('INSERT INTO sos_notifications (sos_id, provider_id) SELECT $1, unnest($2::int[])', [q.id, targets.map((x) => x.id)])
      await ev(c, q.id, null, req.user.sub, 'created', `Service request for ${type}`)
      await ev(c, q.id, null, null, 'broadcast', `Sent to ${targets.length} ${type} provider(s)`)
      await c.query('COMMIT')
      await pushToProviders(targets.map((x) => x.id), q.id)
      res.status(201).json({ id: q.id, ref: q.ref, notified: targets.length })
    } catch (e) { await c.query('ROLLBACK'); throw e } finally { c.release() }
  })

  r.post('/push/register', requireAuth(), async (req, res) => {
    const token = String(req.body?.token || '')
    if (!/^Expo(nent)?PushToken\[.+\]$/.test(token)) return res.status(400).json({ error: 'Invalid push token' })
    await pool.query("INSERT INTO push_tokens (user_id, token, platform) VALUES ($1,$2,'android') ON CONFLICT (token) DO UPDATE SET user_id=$1, updated_at=now()", [req.user.sub, token])
    res.json({ ok: true })
  })
  r.delete('/push/register', requireAuth(), async (req, res) => {
    await pool.query('DELETE FROM push_tokens WHERE token=$1 AND user_id=$2', [String(req.body?.token || ''), req.user.sub])
    res.json({ ok: true })
  })

  // ---- Client / guest: progress, who was notified, who accepted, with live positions
  r.get('/sos/:id/track', async (req, res) => {
    const s = await access(req, Number(req.params.id))
    if (!s) return res.status(404).json({ error: 'SOS not found' })
    const { rows } = await pool.query(
      `SELECT p.id, p.name, p.type, p.phone, n.viewed_at, rs.action, rs.status, rs.responder_updated_at, rs.reason,
              COALESCE(rs.responder_lat, ST_Y(p.location::geometry)) AS lat, COALESCE(rs.responder_lng, ST_X(p.location::geometry)) AS lng
       FROM sos_notifications n JOIN providers p ON p.id=n.provider_id
       LEFT JOIN sos_responses rs ON rs.sos_id=n.sos_id AND rs.provider_id=n.provider_id WHERE n.sos_id=$1`, [s.id])
    const me = { lat: Number(s.lat), lng: Number(s.lng) }
    const responders = rows.filter((x) => x.action === 'accept').map((x) => {
      const d = x.lat == null ? null : km(me, { lat: Number(x.lat), lng: Number(x.lng) })
      return { id: x.id, name: x.name, type: x.type, phone: x.phone, status: x.status, lat: x.lat, lng: x.lng, note: x.reason,
        distance_m: d == null ? null : Math.round(d * 1000), eta_minutes: d == null ? null : etaMin(d) }
    }).sort((a, b) => (a.distance_m ?? 1e9) - (b.distance_m ?? 1e9))
    const count = (f) => rows.filter(f).length
    delete s.tracking_token; delete s.client_id
    res.json({ ...s, responders, declined: rows.filter((x) => x.action === 'decline').map((x) => x.name),
      counts: { notified: rows.length, viewed: count((x) => x.viewed_at), accepted: responders.length,
        declined: count((x) => x.action === 'decline'), review: count((x) => x.action === 'review'), waiting: count((x) => !x.action) } })
  })

  r.post('/sos/:id/cancel', async (req, res) => {
    const s = await access(req, Number(req.params.id))
    if (!s) return res.status(404).json({ error: 'SOS not found' })
    await pool.query("UPDATE sos_requests SET status='closed' WHERE id=$1", [s.id])
    await ev(pool, s.id, null, null, 'closed', 'Cancelled by the client')
    res.json({ ok: true })
  })

  // ---- Providers: Incoming SOS
  r.get('/provider/sos', provider, async (req, res) => {
    const pid = await myProvider(req, res); if (!pid) return
    const { rows } = await pool.query(
      `SELECT s.id, s.ref, s.kind, s.category, s.description, s.status, s.created_at,
              ST_Y(s.location::geometry) AS lat, ST_X(s.location::geometry) AS lng, ST_Distance(s.location, p.location) AS distance_m,
              n.viewed_at, rs.action, rs.status AS my_status, rs.reason,
              CASE WHEN rs.action='accept' THEN s.guest_phone END AS phone, CASE WHEN rs.action='accept' THEN s.guest_name END AS client_name,
              (SELECT count(*)::int FROM sos_responses x WHERE x.sos_id=s.id AND x.action='accept') AS accepted_by
       FROM sos_notifications n JOIN sos_requests s ON s.id=n.sos_id JOIN providers p ON p.id=n.provider_id
       LEFT JOIN sos_responses rs ON rs.sos_id=s.id AND rs.provider_id=n.provider_id
       WHERE n.provider_id=$1 AND s.created_at > now()-interval '24 hours' ORDER BY (s.kind = 'sos') DESC, s.created_at DESC LIMIT 50`, [pid])
    await pool.query(
      `WITH u AS (UPDATE sos_notifications SET viewed_at=now() WHERE provider_id=$1 AND viewed_at IS NULL AND sos_id = ANY($2::int[]) RETURNING sos_id)
       INSERT INTO sos_events (sos_id,provider_id,user_id,type) SELECT sos_id,$1,$3,'viewed' FROM u`, [pid, rows.map((x) => x.id), req.user.sub])
    // Who else is already responding, so providers can coordinate and decline if help is covered.
    const { rows: rsp } = rows.length ? await pool.query(
      `SELECT rs.sos_id, p.id AS pid, p.name, p.type, rs.status,
              COALESCE(rs.responder_lat, ST_Y(p.location::geometry)) AS lat, COALESCE(rs.responder_lng, ST_X(p.location::geometry)) AS lng
       FROM sos_responses rs JOIN providers p ON p.id=rs.provider_id WHERE rs.action='accept' AND rs.sos_id = ANY($1::int[])`, [rows.map((x) => x.id)]) : { rows: [] }
    for (const x of rows) {
      x.responding = rsp.filter((y) => y.sos_id === x.id && y.pid !== pid).map((y) => ({
        name: y.name, type: y.type, status: y.status, eta_minutes: etaMin(km({ lat: x.lat, lng: x.lng }, { lat: Number(y.lat), lng: Number(y.lng) })) }))
    }
    res.json(rows)
  })

  r.post('/provider/sos/:id/respond', provider, async (req, res) => {
    const pid = await myProvider(req, res); if (!pid) return
    const id = Number(req.params.id)
    const { action, reason, refer_to_provider_id } = req.body || {}
    if (!ACTIONS.includes(action)) return res.status(400).json({ error: `Action must be one of: ${ACTIONS.join(', ')}` })
    const { rows: [s] } = await pool.query(
      'SELECT s.status FROM sos_requests s JOIN sos_notifications n ON n.sos_id=s.id AND n.provider_id=$2 WHERE s.id=$1', [id, pid])
    if (!s) return res.status(404).json({ error: 'SOS not found' })
    if (s.status === 'closed') return res.status(409).json({ error: 'This SOS is closed' })
    let target = null
    if (action === 'refer') {
      target = Number(refer_to_provider_id)
      if (!target || target === pid || !(await pool.query('SELECT 1 FROM providers WHERE id=$1 AND active', [target])).rowCount)
        return res.status(400).json({ error: 'Choose another active provider to refer to' })
    }
    const c = await pool.connect()
    try {
      await c.query('BEGIN')
      await c.query(
        `INSERT INTO sos_responses (sos_id,provider_id,user_id,action,status,reason,referred_to_provider_id) VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (sos_id,provider_id) DO UPDATE SET user_id=$3, action=$4, status=$5, reason=$6, referred_to_provider_id=$7, updated_at=now()`,
        [id, pid, req.user.sub, action, action === 'accept' ? 'accepted' : action, reason ? String(reason).slice(0, 300) : null, target])
      if (target) await c.query('INSERT INTO sos_notifications (sos_id,provider_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [id, target])
      if (action === 'accept') await c.query("UPDATE sos_requests SET status='accepted' WHERE id=$1 AND status='open'", [id])
      await ev(c, id, pid, req.user.sub, action, reason || (target ? `Referred to provider ${target}` : null))
      await c.query('COMMIT')
      if (target) await pushToProviders([target], id, 'Referred to you')
      res.json({ ok: true })
    } catch (e) { await c.query('ROLLBACK'); throw e } finally { c.release() }
  })

  r.post('/provider/sos/:id/status', provider, async (req, res) => {
    const pid = await myProvider(req, res); if (!pid) return
    const status = req.body?.status
    if (!['en_route', 'on_scene', 'done'].includes(status)) return res.status(400).json({ error: 'Status must be en_route, on_scene or done' })
    const { rowCount } = await pool.query("UPDATE sos_responses SET status=$3, updated_at=now() WHERE sos_id=$1 AND provider_id=$2 AND action='accept'", [Number(req.params.id), pid, status])
    if (!rowCount) return res.status(404).json({ error: 'Accept this SOS first' })
    await ev(pool, Number(req.params.id), pid, req.user.sub, status)
    res.json({ ok: true })
  })

  r.post('/provider/sos/:id/location', provider, async (req, res) => {
    const pid = await myProvider(req, res); if (!pid) return
    const lat = Number(req.body?.lat), lng = Number(req.body?.lng)
    if (!(Math.abs(lat) <= 90 && Math.abs(lng) <= 180)) return res.status(400).json({ error: 'Valid lat/lng required' })
    await pool.query(
      "UPDATE sos_responses SET responder_lat=$3, responder_lng=$4, responder_updated_at=now(), user_id=$5 WHERE sos_id=$1 AND provider_id=$2 AND action='accept' AND status IN ('accepted','en_route','on_scene')",
      [Number(req.params.id), pid, lat, lng, req.user.sub])
    // Arrival is automatic: within 80 m of the scene (ignored when the GPS reading is poor), the job becomes "on scene".
    const acc = Number(req.body?.acc)
    let status = null
    if (!(acc > 60)) {
      const { rows } = await pool.query(
        `UPDATE sos_responses rs SET status='on_scene', updated_at=now() FROM sos_requests s
         WHERE rs.sos_id=$1 AND rs.provider_id=$2 AND s.id=rs.sos_id AND rs.action='accept' AND rs.status IN ('accepted','en_route')
           AND ST_Distance(s.location, ST_MakePoint($4,$3)::geography) <= 80 RETURNING rs.id`,
        [Number(req.params.id), pid, lat, lng])
      if (rows.length) { status = 'on_scene'; await ev(pool, Number(req.params.id), pid, req.user.sub, 'on_scene', 'Arrival detected automatically') }
    }
    res.json({ ok: true, status })
  })

  // ---- Admin / dispatcher: monitoring and manual control
  r.get('/admin/sos', staff, async (_req, res) => {
    const { rows } = await pool.query(
      `SELECT s.id, s.ref, s.status, s.category, s.description, s.guest_name, s.guest_phone, s.created_at,
              (SELECT count(*)::int FROM sos_notifications n WHERE n.sos_id=s.id) AS notified,
              (SELECT count(*)::int FROM sos_notifications n WHERE n.sos_id=s.id AND n.viewed_at IS NOT NULL) AS viewed,
              (SELECT count(*)::int FROM sos_responses x WHERE x.sos_id=s.id AND x.action='accept') AS accepted,
              (SELECT count(*)::int FROM sos_responses x WHERE x.sos_id=s.id AND x.action='decline') AS declined,
              (SELECT count(*)::int FROM sos_responses x WHERE x.sos_id=s.id AND x.action IN ('review','refer')) AS pending_review,
              (SELECT round(extract(epoch FROM min(x.created_at) - s.created_at)) FROM sos_responses x WHERE x.sos_id=s.id) AS first_response_s
       FROM sos_requests s ORDER BY s.created_at DESC LIMIT 100`)
    res.json(rows)
  })
  r.get('/admin/sos/:id', staff, async (req, res) => {
    const id = Number(req.params.id)
    const [responses, notified, events] = await Promise.all([
      pool.query('SELECT rs.*, p.name AS provider, round(extract(epoch FROM rs.created_at - s.created_at)) AS response_s FROM sos_responses rs JOIN providers p ON p.id=rs.provider_id JOIN sos_requests s ON s.id=rs.sos_id WHERE rs.sos_id=$1', [id]),
      pool.query('SELECT p.name AS provider, n.notified_at, n.viewed_at FROM sos_notifications n JOIN providers p ON p.id=n.provider_id WHERE n.sos_id=$1 ORDER BY p.name', [id]),
      pool.query('SELECT e.*, p.name AS provider FROM sos_events e LEFT JOIN providers p ON p.id=e.provider_id WHERE e.sos_id=$1 ORDER BY e.created_at', [id])])
    res.json({ responses: responses.rows, notified: notified.rows, events: events.rows })
  })
  r.post('/admin/sos/:id/assign', staff, async (req, res) => {
    const id = Number(req.params.id), pid = Number(req.body?.provider_id)
    if (!(await pool.query('SELECT 1 FROM providers WHERE id=$1', [pid])).rowCount) return res.status(400).json({ error: 'Unknown provider' })
    await pool.query('INSERT INTO sos_notifications (sos_id,provider_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [id, pid])
    await pool.query(
      `INSERT INTO sos_responses (sos_id,provider_id,user_id,action,status,reason) VALUES ($1,$2,$3,'accept','accepted','Assigned by admin')
       ON CONFLICT (sos_id,provider_id) DO UPDATE SET action='accept', status='accepted', reason='Assigned by admin', updated_at=now()`, [id, pid, req.user.sub])
    await pool.query("UPDATE sos_requests SET status='accepted' WHERE id=$1 AND status='open'", [id])
    await ev(pool, id, pid, req.user.sub, 'assigned', 'Assigned by admin')
    await pushToProviders([pid], id, 'Assigned to you')
    res.json({ ok: true })
  })
  r.post('/admin/sos/:id/close', staff, async (req, res) => {
    await pool.query("UPDATE sos_requests SET status='closed' WHERE id=$1", [Number(req.params.id)])
    await ev(pool, Number(req.params.id), null, req.user.sub, 'closed', 'Closed by admin')
    res.json({ ok: true })
  })
  r.get('/admin/activity', staff, async (_req, res) => {
    const { rows } = await pool.query(
      `SELECT e.id, e.type, e.note, e.created_at, s.ref, p.name AS provider
       FROM sos_events e JOIN sos_requests s ON s.id=e.sos_id LEFT JOIN providers p ON p.id=e.provider_id
       ORDER BY e.created_at DESC LIMIT 15`)
    res.json(rows)
  })
  r.post('/admin/sos/:id/escalate', staff, async (req, res) => {
    const id = Number(req.params.id)
    const { rowCount } = await pool.query('INSERT INTO sos_notifications (sos_id,provider_id) SELECT $1, id FROM providers WHERE active AND verified ON CONFLICT DO NOTHING', [id])
    await ev(pool, id, null, req.user.sub, 'escalated', `Re-broadcast to all active providers: ${rowCount} newly notified`)
    const { rows: waiting } = await pool.query('SELECT n.provider_id FROM sos_notifications n LEFT JOIN sos_responses r ON r.sos_id=n.sos_id AND r.provider_id=n.provider_id WHERE n.sos_id=$1 AND r.id IS NULL', [id])
    await pushToProviders(waiting.map((x) => x.provider_id), id, 'Still waiting for a response')
    res.json({ ok: true, newly_notified: rowCount })
  })

  // ---- Admin: provider organisations (with their first staff login) and an on/off switch
  r.get('/admin/providers', staff, async (_req, res) => {
    const { rows } = await pool.query('SELECT id, name, type, phone, active, verified, ST_Y(location::geometry) AS lat, ST_X(location::geometry) AS lng FROM providers ORDER BY name')
    res.json(rows)
  })
  r.post('/admin/providers', requireAuth('admin'), async (req, res) => {
    const { name, type, phone, lat, lng, email, password } = req.body || {}
    if (!name || !TYPES.includes(type)) return res.status(400).json({ error: `Name and a type (${TYPES.join(', ')}) are required` })
    if (lat == null || lng == null || !(Math.abs(lat) <= 90 && Math.abs(lng) <= 180)) return res.status(400).json({ error: 'A valid location (latitude and longitude) is required' })
    if (!email || String(password || '').length < 10) return res.status(400).json({ error: 'An email and a password of 10+ characters are required' })
    const c = await pool.connect()
    try {
      await c.query('BEGIN')
      const { rows: [p] } = await c.query('INSERT INTO providers (name,phone,type,location) VALUES ($1,$2,$3,ST_MakePoint($5,$4)::geography) RETURNING id', [name, phone || null, type, Number(lat), Number(lng)])
      await c.query('INSERT INTO users (name,email,phone,password_hash,role,provider_id) VALUES ($1,lower($2),$3,$4,$5,$6)', [name, email, phone || null, await bcrypt.hash(String(password), 12), type, p.id])
      await c.query('COMMIT')
      res.status(201).json({ id: p.id, email: String(email).toLowerCase() })
    } catch (e) {
      await c.query('ROLLBACK')
      if (e.code === '23505') return res.status(409).json({ error: 'That email already has an account' })
      throw e
    } finally { c.release() }
  })
  r.patch('/admin/providers/:id', requireAuth('admin'), async (req, res) => {
    await pool.query('UPDATE providers SET active=$2 WHERE id=$1', [Number(req.params.id), !!req.body?.active])
    res.json({ ok: true })
  })
  return r
}
