import { useCallback, useEffect, useState } from 'react'
import { api, session } from './api.js'

const STATUSES = ['new', 'dispatched', 'en_route', 'on_scene', 'resolved', 'cancelled']
const when = (v) => (v ? new Date(v).toLocaleString() : '')
const pos = (a, b) => (a == null ? '' : `${Number(a).toFixed(4)}, ${Number(b).toFixed(4)}`)
const Badge = ({ s }) => <span className={`badge s-${s}`}>{String(s).replace('_', ' ')}</span>

// Loads data now and again every 5 s while `live` is on.
function useLoad(path, live) {
  const [state, setState] = useState({ data: null, error: '' })
  const load = useCallback(async () => {
    if (!path) return
    try { setState({ data: await api('GET', path), error: '' }) }
    catch (e) { setState((s) => ({ ...s, error: e.message })) }
  }, [path])
  useEffect(() => {
    load()
    if (!live) return
    const t = setInterval(load, 5000)
    return () => clearInterval(t)
  }, [load, live])
  return { ...state, reload: load }
}

function Table({ head, children, empty }) {
  const rows = Array.isArray(children) ? children : [children]
  if (!rows.length) return <p className="empty">{empty}</p>
  return (
    <div className="wrap"><table>
      <thead><tr>{head.map((h) => <th key={h}>{h}</th>)}</tr></thead>
      <tbody>{children}</tbody>
    </table></div>
  )
}

function Incidents({ live }) {
  const { data, error, reload } = useLoad('/incidents', live)
  const [pick, setPick] = useState({})
  const save = async (i) => {
    try { await api('PATCH', `/incidents/${i.id}/status`, { status: pick[i.id] || i.status }); reload() }
    catch (e) { alert(e.message) }
  }
  if (error && !data) return <p className="msg err">{error}</p>
  if (!data) return <p className="empty">Loading…</p>
  return (
    <>
      <h2>Incidents</h2>
      <Table head={['#', 'Status', 'Severity', 'Reporter', 'Ambulance', 'Location', 'Raised', 'Change status']} empty='No incidents yet. They appear here as soon as someone raises an SOS in the app.'>
        {data.map((i) => (
          <tr key={i.id}>
            <td>{i.id}</td><td><Badge s={i.status} /></td><td className={`sev-${i.severity}`}>{i.severity}</td>
            <td>{i.reporter}<br /><small>{i.phone}</small></td>
            <td>{i.callsign || 'not assigned'}</td><td>{pos(i.lat, i.lng)}</td><td>{when(i.created_at)}</td>
            <td><div className="acts">
              <select aria-label={`New status for incident ${i.id}`} value={pick[i.id] || i.status} onChange={(e) => setPick({ ...pick, [i.id]: e.target.value })}>
                {STATUSES.map((s) => <option key={s}>{s}</option>)}
              </select>
              <button className="small" onClick={() => save(i)}>Save status</button>
            </div></td>
          </tr>
        ))}
      </Table>
    </>
  )
}

function Units({ live }) {
  const { data, error } = useLoad('/units', live)
  if (error && !data) return <p className="msg err">{error}</p>
  if (!data) return <p className="empty">Loading…</p>
  return (
    <>
      <h2>Ambulances</h2>
      <Table head={['Callsign', 'Provider', 'Type', 'Status', 'Location', 'Updated']} empty="No ambulances found.">
        {data.map((u) => (
          <tr key={u.id}><td><b>{u.callsign}</b></td><td>{u.provider}</td><td>{u.type}</td><td><Badge s={u.status} /></td><td>{pos(u.lat, u.lng)}</td><td>{when(u.updated_at)}</td></tr>
        ))}
      </Table>
    </>
  )
}

function Providers() {
  const { data, error } = useLoad('/providers', false)
  if (error && !data) return <p className="msg err">{error}</p>
  if (!data) return <p className="empty">Loading…</p>
  return (
    <>
      <h2>Providers</h2>
      <Table head={['Name', 'Type', 'Phone', 'Location']} empty="No providers found.">
        {data.map((v) => <tr key={v.id}><td>{v.name}</td><td>{v.type}</td><td>{v.phone}</td><td>{pos(v.lat, v.lng)}</td></tr>)}
      </Table>
    </>
  )
}

function Users() {
  const { data, error, reload } = useLoad('/admin/users', false)
  const { data: providers } = useLoad('/providers', false)
  const blank = { name: '', email: '', phone: '', role: 'dispatcher', password: '', unit_callsign: '', provider_id: '' }
  const [f, setF] = useState(blank)
  const [msg, setMsg] = useState(null)
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value })
  const orgs = (providers || []).filter((p) => p.type === f.role)
  const create = async () => {
    setMsg(null)
    try {
      const body = { ...f }
      if (!body.unit_callsign) delete body.unit_callsign
      if (!body.provider_id) delete body.provider_id
      const u = await api('POST', '/admin/users', body)
      setMsg({ text: `Created ${u.role} account for ${u.email}` })
      setF({ ...blank, role: f.role }); reload()
    } catch (e) { setMsg({ text: e.message, err: true }) }
  }
  const reset = async (u) => {
    const pw = window.prompt(`New password for ${u.email} (10+ characters)`)
    if (!pw) return
    try { await api('PATCH', `/admin/users/${u.id}/password`, { password: pw }); window.alert('Password changed') } catch (e) { window.alert(e.message) }
  }
  const del = async (u) => {
    if (!window.confirm(`Delete ${u.email}?`)) return
    try { await api('DELETE', `/admin/users/${u.id}`); reload() } catch (e) { window.alert(e.message) }
  }
  return (
    <>
      <h2>Team members</h2>
      {error && !data ? <p className="msg err">{error}</p> : null}
      {data && (
        <Table head={['Name', 'Email', 'Role', 'Ambulance / organisation', 'Actions']} empty="No staff accounts.">
          {data.map((u) => (
            <tr key={u.id}><td>{u.name}</td><td>{u.email}</td><td>{u.role}</td><td>{u.callsign || u.provider || ''}</td>
              <td><div className="acts"><button className="small" onClick={() => reset(u)}>Reset password</button>
                <button className="small ghost" style={{ color: 'var(--red)', borderColor: 'var(--line)' }} onClick={() => del(u)}>Delete</button></div></td></tr>
          ))}
        </Table>
      )}
      <h2 style={{ marginTop: 24 }}>Add a team member</h2>
      <div className="row">
        <div><label htmlFor="un">Full name</label><input id="un" value={f.name} onChange={set('name')} /></div>
        <div><label htmlFor="ue">Email</label><input id="ue" type="email" value={f.email} onChange={set('email')} /></div>
        <div><label htmlFor="ur">Role</label>
          <select id="ur" value={f.role} onChange={(e) => setF({ ...f, role: e.target.value, provider_id: '', unit_callsign: '' })}>
            {['admin', 'dispatcher', 'ambulance', 'police', 'insurer', 'lawyer', 'mechanic', 'hospital', 'towing', 'fire', 'other'].map((r) => <option key={r}>{r}</option>)}
          </select></div>
        <div><label htmlFor="up">Password (10+ characters)</label><PasswordField id="up" autoComplete="new-password" value={f.password} onChange={set('password')} /></div>
        <div><label htmlFor="uph">Phone (optional)</label><input id="uph" value={f.phone} onChange={set('phone')} /></div>
        {f.role === 'ambulance' && <div><label htmlFor="uc">Ambulance callsign (e.g. AAR-01)</label><input id="uc" value={f.unit_callsign} onChange={set('unit_callsign')} /></div>}
        {orgs.length > 0 && <div><label htmlFor="uo">Organisation</label>
          <select id="uo" value={f.provider_id} onChange={set('provider_id')}><option value="">None</option>{orgs.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}</select></div>}
      </div>
      <p><button onClick={create}>Add team member</button></p>
      {msg && <p className={`msg${msg.err ? ' err' : ''}`}>{msg.text}</p>}
    </>
  )
}

const TYPES = ['ambulance', 'hospital', 'police', 'insurer', 'lawyer', 'mechanic', 'towing', 'fire', 'other']
const makePw = () => Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => 'abcdefghjkmnpqrstuvwxyz23456789'[b % 31]).join('')
const dur = (s) => (s == null ? 'no response' : s < 60 ? `${s}s` : `${Math.round(s / 60)} min`)

function SosDetail({ id, reload }) {
  const { data: d, reload: again } = useLoad(`/admin/sos/${id}`, true)
  const { data: provs } = useLoad('/admin/providers', false)
  const [pid, setPid] = useState('')
  const run = async (fn) => { try { await fn(); again(); reload() } catch (e) { window.alert(e.message) } }
  if (!d) return <p className="empty">Loading…</p>
  return (
    <>
      <div className="acts" style={{ margin: '12px 0' }}>
        <select aria-label="Provider to assign" value={pid} onChange={(e) => setPid(e.target.value)} style={{ width: 'auto' }}>
          <option value="">Choose a provider…</option>{(provs || []).filter((p) => p.active).map((p) => <option key={p.id} value={p.id}>{p.name} ({p.type})</option>)}
        </select>
        <button className="small" disabled={!pid} onClick={() => run(() => api('POST', `/admin/sos/${id}/assign`, { provider_id: Number(pid) }))}>Assign</button>
        <button className="small" onClick={() => run(() => api('POST', `/admin/sos/${id}/escalate`))}>Escalate (re-broadcast)</button>
        <button className="small" style={{ background: 'var(--red)' }} onClick={() => window.confirm('Close this SOS?') && run(() => api('POST', `/admin/sos/${id}/close`))}>Close</button>
      </div>
      <h3>Provider responses</h3>
      <Table head={['Provider', 'Response', 'Status', 'Response time', 'Note']} empty="No provider has responded yet.">
        {d.responses.map((x) => <tr key={x.id}><td>{x.provider}</td><td>{x.action}</td><td>{x.status}</td><td>{dur(Number(x.response_s))}</td><td>{x.reason || ''}</td></tr>)}
      </Table>
      <h3>Notified ({d.notified.length})</h3>
      <p className="empty" style={{ padding: 0 }}>{d.notified.map((n) => `${n.provider}${n.viewed_at ? ' (viewed)' : ''}`).join(', ')}</p>
      <h3>Audit history</h3>
      <ul style={{ margin: 0, paddingLeft: 18 }}>{d.events.map((e) => <li key={e.id}>{new Date(e.created_at).toLocaleTimeString()} · {e.type}{e.provider ? ` · ${e.provider}` : ''}{e.note ? ` · ${e.note}` : ''}</li>)}</ul>
    </>
  )
}

function SosMonitor() {
  const { data, error, reload } = useLoad('/admin/sos', true)
  const [sel, setSel] = useState(null)
  if (error && !data) return <p className="msg err">{error}</p>
  if (!data) return <p className="empty">Loading…</p>
  return (
    <>
      <h2>Broadcast SOS</h2>
      <Table head={['Reference', 'Status', 'Category', 'Raised', 'Notified', 'Viewed', 'Accepted', 'Declined', 'Waiting', 'First response']} empty="No SOS yet.">
        {data.map((s) => (
          <tr key={s.id} onClick={() => setSel(s.id)} style={{ cursor: 'pointer', background: sel === s.id ? 'var(--paper)' : undefined }}>
            <td><b>{s.ref}</b></td><td><Badge s={s.status === 'open' ? 'new' : s.status === 'accepted' ? 'dispatched' : 'cancelled'} /></td><td>{s.category || ''}</td>
            <td>{when(s.created_at)}</td><td>{s.notified}</td><td>{s.viewed}</td><td>{s.accepted}</td><td>{s.declined}</td><td>{s.notified - s.accepted - s.declined}</td><td>{dur(s.first_response_s == null ? null : Number(s.first_response_s))}</td>
          </tr>
        ))}
      </Table>
      {sel && <SosDetail id={sel} reload={reload} key={sel} />}
    </>
  )
}

function ProvidersAdmin() {
  const { data, error, reload } = useLoad('/admin/providers', false)
  const blank = () => ({ name: '', type: 'ambulance', phone: '', email: '', password: makePw(), lat: '', lng: '' })
  const [f, setF] = useState(blank)
  const [msg, setMsg] = useState(null)
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value })
  const gps = () => navigator.geolocation ? navigator.geolocation.getCurrentPosition(
    (p) => setF({ ...f, lat: p.coords.latitude.toFixed(5), lng: p.coords.longitude.toFixed(5) }), () => setMsg({ text: 'Could not read GPS. Type the latitude and longitude.', err: true })) : null
  const create = async () => {
    setMsg(null)
    try {
      const r = await api('POST', '/admin/providers', { ...f, lat: Number(f.lat), lng: Number(f.lng) })
      setMsg({ text: `Created. Sign-in: ${r.email} / ${f.password} (copy this now, it is not shown again)` }); setF(blank()); reload()
    } catch (e) { setMsg({ text: e.message, err: true }) }
  }
  const toggle = async (p) => { try { await api('PATCH', `/admin/providers/${p.id}`, { active: !p.active }); reload() } catch (e) { window.alert(e.message) } }
  return (
    <>
      <h2>Provider organisations</h2>
      {error && !data ? <p className="msg err">{error}</p> : null}
      {data && <Table head={['Name', 'Type', 'Phone', 'Location', 'Status', '']} empty="No providers.">
        {data.map((p) => <tr key={p.id}><td>{p.name}</td><td>{p.type}</td><td>{p.phone || ''}</td><td>{pos(p.lat, p.lng)}</td>
          <td>{p.active ? 'Active' : 'Off'}</td><td><button className="small ghost" onClick={() => toggle(p)}>{p.active ? 'Turn off' : 'Turn on'}</button></td></tr>)}
      </Table>}
      <h2 style={{ marginTop: 24 }}>Add an organisation</h2>
      <p className="empty" style={{ padding: 0 }}>It joins every future SOS broadcast. Its sign-in account is created with it.</p>
      <div className="row">
        <div><label htmlFor="pn">Organisation name</label><input id="pn" value={f.name} onChange={set('name')} /></div>
        <div><label htmlFor="pt">Type</label><select id="pt" value={f.type} onChange={set('type')}>{TYPES.map((t) => <option key={t}>{t}</option>)}</select></div>
        <div><label htmlFor="pe">Sign-in email</label><input id="pe" type="email" value={f.email} onChange={set('email')} /></div>
        <div><label htmlFor="pp">Password (10+ characters)</label><input id="pp" value={f.password} onChange={set('password')} /></div>
        <div><label htmlFor="pph">Phone</label><input id="pph" value={f.phone} onChange={set('phone')} /></div>
        <div><label htmlFor="pla">Latitude</label><input id="pla" value={f.lat} onChange={set('lat')} /></div>
        <div><label htmlFor="pln">Longitude</label><input id="pln" value={f.lng} onChange={set('lng')} /></div>
      </div>
      <p className="acts"><button className="small ghost" style={{ color: 'var(--ink)', borderColor: 'var(--line)' }} onClick={gps}>Capture GPS here</button><button onClick={create}>Create organisation</button></p>
      {msg && <p className={`msg${msg.err ? ' err' : ''}`}>{msg.text}</p>}
    </>
  )
}

function PasswordField({ id, value, onChange, autoComplete }) {
  const [show, setShow] = useState(false)
  return (
    <div style={{ position: 'relative' }}>
      <input id={id} type={show ? 'text' : 'password'} autoComplete={autoComplete} value={value} onChange={onChange} style={{ paddingRight: 64 }} />
      <button type="button" onClick={() => setShow(!show)} aria-label={show ? 'Hide password' : 'Show password'}
        style={{ position: 'absolute', right: 6, top: '50%', transform: 'translateY(-50%)', background: 'transparent', color: 'var(--blue)', border: 0, padding: '4px 8px', fontWeight: 600 }}>
        {show ? 'Hide' : 'Show'}
      </button>
    </div>
  )
}

function Login({ onDone }) {
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const submit = async (e) => {
    e.preventDefault(); setError('')
    try {
      const d = await api('POST', '/auth/login', { email, password })
      if (!['admin', 'dispatcher'].includes(d.user.role)) return setError('This dashboard is for the admin account only.')
      session.save(d.token, d.user); onDone()
    }
    catch (err) { setError(err.message) }
  }
  return (
    <div className="login-shell">
      <aside className="login-hero">
        <div className="login-rings" aria-hidden="true"><span /><span /><span /></div>
        <div className="login-brand">
          <img src="/logo-512.png" alt="" onError={(e) => { e.currentTarget.style.display = 'none' }} />
          <div><b>CrashAid</b><small>Kenya</small></div>
        </div>
        <h1>WELCOME <em>BACK.</em></h1>
        <p className="login-tag">Pick up where you left off and keep every emergency moving.</p>
        <ul className="login-points">
          <li><span className="ic">🚑</span><div><b>Respond faster</b><small>SOS alerts and crews together on one live map.</small></div></li>
          <li><span className="ic">📍</span><div><b>Stay connected</b><small>Ambulance, police, hospital and recovery partners in one place.</small></div></li>
          <li><span className="ic">📊</span><div><b>Keep improving</b><small>Reports and insights to see how every response went.</small></div></li>
        </ul>
      </aside>
      <form className="login-form" onSubmit={submit}>
        <h2>Welcome back to <span>CrashAid</span></h2>
        <p className="login-sub">Sign in with your admin account.</p>
        <label htmlFor="email">Email address</label>
        <input id="email" type="email" placeholder="you@example.com" autoComplete="username" value={email} onChange={(e) => setEmail(e.target.value)} />
        <label htmlFor="pw">Password</label>
        <PasswordField id="pw" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} />
        <button type="submit" className="login-btn">Sign in <span aria-hidden="true">→</span></button>
        {error && <p className="msg err">{error}</p>}
        <p className="login-foot">Admin and dispatcher accounts only.</p>
      </form>
    </div>
  )
}

const COLORS = ['#3b82f6', '#22c55e', '#a855f7', '#f59e0b', '#ef4444', '#06b6d4']
const ICONS = { created: '🚨', broadcast: '📡', accept: '✅', decline: '✖️', review: '⏳', refer: '↪️', viewed: '👁️', assigned: '📌', escalated: '⬆️', closed: '🔒', en_route: '🚗', on_scene: '📍', done: '🏁' }

function Spark({ data }) {
  const max = Math.max(1, ...data)
  const pts = data.map((v, i) => `${(i / Math.max(1, data.length - 1)) * 100},${30 - (v / max) * 26}`).join(' ')
  return <svg viewBox="0 0 100 32" className="spark" preserveAspectRatio="none"><polyline points={pts} fill="none" stroke="rgba(255,255,255,.9)" strokeWidth="2" vectorEffect="non-scaling-stroke" /></svg>
}
const Kpi = ({ icon, label, value, sub, tone, spark }) => (
  <div className={`kpi ${tone}`}>
    <div className="kpi-top"><span className="kpi-ic">{icon}</span><div><b>{value}</b><small>{label}</small></div></div>
    {spark ? <Spark data={spark} /> : null}
    <em>{sub}</em>
  </div>
)
function Donut({ items }) {
  const total = items.reduce((a, b) => a + b.value, 0), r = 40, c = 2 * Math.PI * r
  let acc = 0
  return (
    <div className="donut">
      <svg viewBox="0 0 100 100" width="150" height="150">
        <circle cx="50" cy="50" r={r} fill="none" stroke="rgba(255,255,255,.08)" strokeWidth="14" />
        {items.map((it) => {
          const len = (it.value / (total || 1)) * c
          const el = <circle key={it.label} cx="50" cy="50" r={r} fill="none" stroke={it.color} strokeWidth="14" strokeDasharray={`${len} ${c - len}`} strokeDashoffset={-acc} transform="rotate(-90 50 50)" />
          acc += len
          return el
        })}
        <text x="50" y="49" textAnchor="middle" className="d-num">{total}</text>
        <text x="50" y="61" textAnchor="middle" className="d-lbl">Total SOS</text>
      </svg>
      <ul>{items.length ? items.map((it) => <li key={it.label}><i style={{ background: it.color }} />{it.label}<b>{it.value}</b></li>) : <li className="empty">No SOS yet</li>}</ul>
    </div>
  )
}
function Bars({ items }) {
  const max = Math.max(1, ...items.map((i) => i.value))
  return <div className="bars">{items.map((i, k) => <div key={i.label} className="bar"><span>{i.value}</span><i style={{ height: `${Math.max(4, (i.value / max) * 100)}%`, background: COLORS[k % COLORS.length] }} /><small>{i.label}</small></div>)}</div>
}

function Dashboard({ sos, provs, act, go }) {
  const list = sos || []
  const days = Array.from({ length: 7 }, (_, i) => { const x = new Date(); x.setDate(x.getDate() - (6 - i)); return x })
  const perDay = days.map((x) => ({ label: x.toLocaleDateString([], { weekday: 'short' }), value: list.filter((s) => new Date(s.created_at).toDateString() === x.toDateString()).length }))
  const answered = list.filter((s) => s.first_response_s != null)
  const avg = answered.length ? Math.round(answered.reduce((a, s) => a + Number(s.first_response_s), 0) / answered.length) : null
  const catMap = list.reduce((m, s) => { const k = s.category || 'Other'; m[k] = (m[k] || 0) + 1; return m }, {})
  const cats = Object.entries(catMap).map(([label, value], i) => ({ label, value, color: COLORS[i % COLORS.length] }))
  const active = list.filter((s) => s.status !== 'closed').length
  const pv = provs || []
  const hour = new Date().getHours()
  const name = session.user?.name || 'Admin'
  return (
    <>
      <section className="hero">
        <img src="/logo-512.png" alt="" onError={(e) => { e.currentTarget.style.display = 'none' }} />
        <div>
          <h1>CrashAid Kenya</h1>
          <p>Emergency Response Command Centre</p>
          <small>One tap. Every response.</small>
        </div>
        <div className="hero-r">
          <small>{new Date().toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })}</small>
          <b>Good {hour < 12 ? 'morning' : hour < 17 ? 'afternoon' : 'evening'}, {name}</b>
          <small>{session.user?.role}</small>
        </div>
      </section>
      <div className="kpis">
        <Kpi tone="blue" icon="🚨" label="Total SOS" value={list.length} sub={`${perDay[6].value} today`} spark={perDay.map((x) => x.value)} />
        <Kpi tone="green" icon="📡" label="Active now" value={active} sub="open or accepted" />
        <Kpi tone="purple" icon="⏱️" label="Avg first response" value={avg == null ? '—' : dur(avg)} sub={`${answered.length} answered`} />
        <Kpi tone="amber" icon="🏢" label="Providers active" value={`${pv.filter((p) => p.active).length}/${pv.length}`} sub="in the broadcast network" />
      </div>
      <div className="grid2">
        <section className="panel"><h3>SOS by category</h3><Donut items={cats} /></section>
        <section className="panel"><h3>SOS in the last 7 days</h3><Bars items={perDay} /></section>
      </div>
      <div className="grid2">
        <section className="panel">
          <h3>Recent activity <button className="link" onClick={() => go('sos')}>View all</button></h3>
          <ul className="feed">
            {(act || []).slice(0, 8).map((e) => (
              <li key={e.id}><span>{ICONS[e.type] || '•'}</span><div><b>{e.ref} · {String(e.type).replace('_', ' ')}</b><small>{e.provider || e.note || ''}</small></div><time>{new Date(e.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</time></li>
            ))}
            {!(act || []).length && <li className="empty">Nothing yet. Activity appears here when an SOS is raised.</li>}
          </ul>
        </section>
        <section className="panel">
          <h3>Quick actions</h3>
          <div className="quick">
            <button onClick={() => go('providers')}><span>🏢</span>Add provider</button>
            <button onClick={() => go('users')}><span>👥</span>Add team member</button>
            <button onClick={() => go('sos')}><span>🚨</span>All SOS</button>
            <button onClick={() => go('incidents')}><span>🕘</span>Old incidents</button>
          </div>
        </section>
      </div>
    </>
  )
}

const NAV = [['dash', 'Dashboard', '▦'], ['sos', 'Broadcast SOS', '🚨'], ['providers', 'Providers', '🏢'], ['users', 'Team', '👥'], ['incidents', 'Old incidents', '🕘'], ['units', 'Ambulances', '🚑']]

export default function App() {
  const [authed, setAuthed] = useState(!!session.token)
  const [tab, setTab] = useState('dash')
  const [health, setHealth] = useState(null)
  const sosL = useLoad(authed ? '/admin/sos' : null, true)
  const provL = useLoad(authed ? '/admin/providers' : null, true)
  const actL = useLoad(authed ? '/admin/activity' : null, true)

  useEffect(() => {
    const check = () => api('GET', '/health').then((d) => setHealth(d.db ? 'ok' : 'db'), () => setHealth('down'))
    check()
    const t = setInterval(check, 15000)
    return () => clearInterval(t)
  }, [])

  const signOut = async () => { try { await api('POST', '/auth/logout') } catch {} session.clear(); setAuthed(false) }
  const label = { ok: 'Connected', db: 'Database not reachable', down: 'API not reachable' }[health] || 'Checking…'
  const open = (sosL.data || []).filter((s) => s.status !== 'closed').length
  const last = (actL.data || [])[0]
  const user = session.user

  if (!authed) return <div className="auth"><Login onDone={() => setAuthed(true)} /></div>
  return (
    <div className="shell">
      <aside className="side">
        <div className="brand"><img src="/logo-512.png" alt="" onError={(e) => { e.currentTarget.style.display = 'none' }} /><div><b>CrashAid</b><small>Kenya</small></div></div>
        <nav>
          {NAV.map(([k, v, ic]) => <button key={k} className={tab === k ? 'on' : ''} onClick={() => setTab(k)}><span>{ic}</span>{v}{k === 'sos' && open > 0 ? <em>{open}</em> : null}</button>)}
        </nav>
        <div className="side-foot"><span className="health"><span className={`dot ${health || ''}`} />{label}</span><button className="link" onClick={signOut}>Sign out</button></div>
      </aside>
      <div className="mainwrap">
        <div className="topbar">
          <div className="ticker"><span className="tag">Live</span>{last ? `${last.ref} · ${String(last.type).replace('_', ' ')}${last.provider ? ' · ' + last.provider : ''}` : 'Waiting for the first SOS…'}</div>
          <span className="grow" />
          <button className="bell" onClick={() => setTab('sos')} aria-label="Open SOS">🔔{open > 0 ? <em>{open}</em> : null}</button>
          <div className="profile"><i>{(user?.name || 'A').slice(0, 1).toUpperCase()}</i><div><b>{user?.name}</b><small>{user?.role}</small></div></div>
        </div>
        <main>
          {tab === 'dash' && <Dashboard sos={sosL.data} provs={provL.data} act={actL.data} go={setTab} />}
          {tab !== 'dash' && (
            <div className="card">
              {tab === 'incidents' && <Incidents live />}
              {tab === 'units' && <Units live />}
              {tab === 'providers' && <ProvidersAdmin />}
              {tab === 'sos' && <SosMonitor />}
              {tab === 'users' && <Users />}
            </div>
          )}
        </main>
      </div>
    </div>
  )
}
