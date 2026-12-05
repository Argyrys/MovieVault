import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, Navigate } from 'react-router-dom';
import { adminApi, authApi } from '../lib/api.js';
import { useAuth } from '../context/AuthContext.jsx';
import useDocTitle from '../lib/useDocTitle.js';
import './Admin.css';

function Toggle({ checked, onChange, label }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      className={`admin-toggle ${checked ? 'on' : ''}`}
      onClick={onChange}
    >
      <span className="admin-toggle-knob" />
    </button>
  );
}

function timeAgo(iso) {
  if (!iso) return 'never';
  const ms = Date.now() - Date.parse(iso);
  if (!Number.isFinite(ms)) return '—';
  const mins = Math.round(ms / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

export default function Admin() {
  useDocTitle('Admin');
  const { user, ready, logout } = useAuth();

  const [dash, setDash] = useState(null);
  const [providers, setProviders] = useState([]);
  const [rows, setRows] = useState([]);
  const [users, setUsers] = useState([]);
  const [mon, setMon] = useState(null);
  const [monBusy, setMonBusy] = useState(false);
  const [dbMissing, setDbMissing] = useState(false);
  const [panelError, setPanelError] = useState(null);
  const [flash, setFlash] = useState(null);
  const originalsRef = useRef({});

  const [pwCurrent, setPwCurrent] = useState('');
  const [pwNext, setPwNext] = useState('');
  const [pwConfirm, setPwConfirm] = useState('');
  const [pwError, setPwError] = useState(null);
  const [pwBusy, setPwBusy] = useState(false);

  const showFlash = useCallback((msg) => {
    setFlash(msg);
    setTimeout(() => setFlash((cur) => (cur === msg ? null : cur)), 2500);
  }, []);

  const loadPanel = useCallback(async () => {
    setPanelError(null);
    setDbMissing(false);
    try {
      const [d, p, r, u] = await Promise.all([
        adminApi.dashboard(),
        adminApi.providers(),
        adminApi.homeRows(),
        adminApi.users(),
      ]);
      setDash(d);
      setProviders(p.providers);
      setRows(r.rows);
      setUsers(u.users);
      originalsRef.current = Object.fromEntries(r.rows.map((row) => [row.id, row.label]));
    } catch (err) {
      if (err.status === 401 || err.status === 403) return;
      if (err.status === 503) setDbMissing(true);
      setPanelError(err.message);
    }
    // Health monitor loads on its own so a failure never blanks the panel.
    adminApi.monitor().then(setMon).catch(() => {});
  }, []);

  useEffect(() => {
    if (user?.role === 'admin') loadPanel();
  }, [user, loadPanel]);

  const toggleProvider = async (p) => {
    try {
      const res = await adminApi.updateProvider(p.id, { enabled: !p.enabled });
      setProviders((list) => list.map((x) => (x.id === p.id ? res.provider : x)));
      showFlash(`${p.name} ${res.provider.enabled ? 'enabled' : 'disabled'}`);
    } catch (err) {
      showFlash(err.message);
    }
  };

  const savePriority = async (p, value) => {
    const next = Number(value);
    if (!Number.isInteger(next) || next < 1 || next > 1000 || next === p.priority) return;
    try {
      const res = await adminApi.updateProvider(p.id, { priority: next });
      setProviders((list) => list.map((x) => (x.id === p.id ? res.provider : x)));
      showFlash(`${p.name} priority → ${next}`);
    } catch (err) {
      showFlash(err.message);
    }
  };

  const toggleRow = async (r) => {
    try {
      await adminApi.updateHomeRow(r.id, { enabled: !r.enabled });
      setRows((list) => list.map((x) => (x.id === r.id ? { ...x, enabled: !x.enabled } : x)));
      showFlash(`“${r.label}” ${r.enabled ? 'hidden' : 'shown'}`);
    } catch (err) {
      showFlash(err.message);
    }
  };

  const moveRow = async (r, dir) => {
    const idx = rows.findIndex((x) => x.id === r.id);
    const target = rows[idx + dir];
    if (!target) return;
    try {
      await adminApi.updateHomeRow(r.id, { sortOrder: target.sortOrder + (dir < 0 ? -1 : 1) });
      const fresh = await adminApi.homeRows();
      setRows(fresh.rows);
      showFlash(`Moved “${r.label}” ${dir < 0 ? 'up' : 'down'}`);
    } catch (err) {
      showFlash(err.message);
    }
  };

  const editLabel = (id, label) => {
    setRows((list) => list.map((x) => (x.id === id ? { ...x, label } : x)));
  };

  const saveLabel = async (r) => {
    const original = originalsRef.current[r.id];
    if (!r.label.trim() || r.label === original) return;
    try {
      const res = await adminApi.updateHomeRow(r.id, { label: r.label.trim() });
      setRows((list) => list.map((x) => (x.id === r.id ? res.row : x)));
      originalsRef.current[r.id] = res.row.label;
      showFlash('Label saved');
    } catch (err) {
      showFlash(err.message);
    }
  };

  const setUserRole = async (u, role) => {
    try {
      const res = await adminApi.updateUser(u.id, { role });
      setUsers((list) => list.map((x) => (x.id === u.id ? res.user : x)));
      showFlash(`${u.email} is now ${role}`);
    } catch (err) {
      showFlash(err.message);
    }
  };

  const removeUser = async (u) => {
    if (!window.confirm(`Delete ${u.email}? This cannot be undone.`)) return;
    try {
      await adminApi.deleteUser(u.id);
      setUsers((list) => list.filter((x) => x.id !== u.id));
      showFlash(`${u.email} deleted`);
    } catch (err) {
      showFlash(err.message);
    }
  };

  const changePassword = async (e) => {
    e.preventDefault();
    setPwError(null);
    if (pwNext !== pwConfirm) {
      setPwError('New passwords do not match.');
      return;
    }
    setPwBusy(true);
    try {
      await authApi.changePassword(pwCurrent, pwNext);
      setPwCurrent('');
      setPwNext('');
      setPwConfirm('');
      showFlash('Password changed');
    } catch (err) {
      setPwError(err.message);
    } finally {
      setPwBusy(false);
    }
  };

  const runSweep = async () => {
    setMonBusy(true);
    try {
      const out = await adminApi.runMonitor();
      if (out.locked) showFlash('A sweep is already running');
      else if (out.throttled) showFlash('Sweep throttled — try again shortly');
      else {
        showFlash(
          `Checked ${out.processed} titles · ${out.healthy} healthy · ${out.broken} broken` +
            (out.deep ? ` · ${out.deep} deep-probed` : '')
        );
      }
      setMon(await adminApi.monitor());
    } catch (err) {
      showFlash(err.message);
    } finally {
      setMonBusy(false);
    }
  };

  const reinstateTitle = async (t) => {
    try {
      await adminApi.resetMonitor(t.type, t.id);
      showFlash(`${t.type}/${t.id} rejoined the sitemap`);
      setMon(await adminApi.monitor());
    } catch (err) {
      showFlash(err.message);
    }
  };

  if (!ready) return <div className="page-state">Checking session…</div>;

  if (!user) {
    return <Navigate to="/login?next=%2Fadmin" replace />;
  }

  if (user.role !== 'admin') {
    return (
      <div className="admin">
        <div className="auth-denied">
          <h1>Admins only</h1>
          <p>You’re signed in as {user.email}, which doesn’t have admin access.</p>
          <Link to="/" className="admin-primary">
            Back to home
          </Link>
        </div>
      </div>
    );
  }

  return (
    <div className="admin">
      <div className="admin-head">
        <div>
          <span className="admin-badge">Admin</span>
          <h1>Control Panel</h1>
          <p className="admin-sub">{user.displayName || user.email}</p>
        </div>
        <button type="button" className="admin-ghost" onClick={logout}>
          Log out
        </button>
      </div>

      {flash && <div className="admin-flash">{flash}</div>}

      {dbMissing && (
        <div className="admin-banner">
          Database not connected on this deployment — set <code>DATABASE_URL</code> to enable the
          panel. Everything below is read-only until then.
        </div>
      )}
      {panelError && !dbMissing && <div className="admin-banner">{panelError}</div>}

      <section className="admin-section">
        <h2>Overview</h2>
        <div className="admin-stats">
          <div className="admin-stat">
            <strong>{dbMissing ? '—' : dash ? 'Up' : '…'}</strong>
            <span>Database</span>
          </div>
          <div className="admin-stat">
            <strong>{dash ? `${dash.providersEnabled}/${dash.providers}` : '—'}</strong>
            <span>Providers on</span>
          </div>
          <div className="admin-stat">
            <strong>{dash ? `${dash.rowsEnabled}/${dash.rows}` : '—'}</strong>
            <span>Home rows on</span>
          </div>
          <div className="admin-stat">
            <strong>{dash ? dash.users : '—'}</strong>
            <span>Users</span>
          </div>
          <div className="admin-stat">
            <strong>{dash ? dash.downloads24h : '—'}</strong>
            <span>Downloads 24h</span>
          </div>
          <div className="admin-stat">
            <strong>{dash ? dash.titles : '—'}</strong>
            <span>Titles in DB</span>
          </div>
        </div>
      </section>

      <section className="admin-section">
        <h2>Users</h2>
        <p className="admin-hint">Everyone who signs up becomes a user. Promote accounts to premium or admin here.</p>
        <div className="admin-list">
          {users.map((u) => (
            <div className="admin-item" key={u.id}>
              <div className="admin-item-main admin-user-main">
                <strong>
                  {u.displayName}
                  {u.id === user.id ? ' (you)' : ''}
                </strong>
                <small>{u.email}</small>
              </div>
              <span className={`admin-role ${u.isPrime ? 'prime' : u.role}`}>
                {u.isPrime ? 'prime' : u.role}
              </span>
              {u.role === 'user' && (
                <button
                  type="button"
                  className="admin-role-btn"
                  disabled={u.id === user.id || u.isPrime}
                  onClick={() => setUserRole(u, 'premium')}
                  title={
                    u.isPrime
                      ? 'Prime admin is protected'
                      : u.id === user.id
                        ? 'You cannot change your own role'
                        : undefined
                  }
                >
                  Make premium
                </button>
              )}
              {u.role !== 'admin' && (
                <button
                  type="button"
                  className="admin-role-btn"
                  disabled={u.id === user.id || u.isPrime}
                  onClick={() => setUserRole(u, 'admin')}
                  title={
                    u.isPrime
                      ? 'Prime admin is protected'
                      : u.id === user.id
                        ? 'You cannot change your own role'
                        : undefined
                  }
                >
                  Make admin
                </button>
              )}
              {u.role !== 'user' && (
                <button
                  type="button"
                  className="admin-role-btn"
                  disabled={u.id === user.id || u.isPrime}
                  onClick={() => setUserRole(u, 'user')}
                  title={
                    u.isPrime
                      ? 'Prime admin is protected'
                      : u.id === user.id
                        ? 'You cannot change your own role'
                        : undefined
                  }
                >
                  Demote to user
                </button>
              )}
              <button
                type="button"
                className="admin-role-btn admin-del"
                disabled={u.id === user.id || u.isPrime}
                onClick={() => removeUser(u)}
                title={
                  u.isPrime
                    ? 'Prime admin cannot be deleted'
                    : u.id === user.id
                      ? 'You cannot delete yourself'
                      : undefined
                }
              >
                Delete
              </button>
            </div>
          ))}
          {users.length === 0 && !panelError && <p className="admin-empty">Loading…</p>}
        </div>
      </section>

      <section className="admin-section">
        <h2>Stream Providers</h2>
        <p className="admin-hint">Lower priority number = tried first. Toggles apply to new stream lookups instantly.</p>
        <div className="admin-list">
          {providers.map((p) => (
            <div className="admin-item" key={p.id}>
              <div className="admin-item-main">
                <strong>{p.name}</strong>
                <span className={`admin-type ${p.type}`}>{p.type}</span>
              </div>
              <label className="admin-prio">
                Priority
                <input
                  type="number"
                  min="1"
                  max="1000"
                  defaultValue={p.priority}
                  onBlur={(e) => savePriority(p, e.target.value)}
                />
              </label>
              <Toggle
                checked={p.enabled}
                onChange={() => toggleProvider(p)}
                label={`${p.name} enabled`}
              />
            </div>
          ))}
          {providers.length === 0 && !panelError && <p className="admin-empty">Loading…</p>}
        </div>
      </section>

      <section className="admin-section">
        <h2>Playback Health</h2>
        <p className="admin-hint">
          Every title is swept on a rotating cursor: metadata resolves → servers available → streams answer.
          Three consecutive failures hide a title from the sitemap; nothing is removed permanently.
        </p>
        <div className="admin-stats">
          <div className="admin-stat">
            <strong>{mon ? `${mon.totals.page_ok}/${mon.totals.entries}` : '—'}</strong>
            <span>Pages resolving</span>
          </div>
          <div className="admin-stat">
            <strong>{mon ? mon.totals.streams_ok : '—'}</strong>
            <span>With servers</span>
          </div>
          <div className="admin-stat">
            <strong>{mon ? mon.totals.broken : '—'}</strong>
            <span>Broken now</span>
          </div>
          <div className="admin-stat">
            <strong>{mon ? mon.totals.excluded : '—'}</strong>
            <span>Hidden from sitemap</span>
          </div>
          <div className="admin-stat">
            <strong>{mon && mon.totals.entries ? `${Math.round((mon.cursor / mon.totals.entries) * 100)}%` : '—'}</strong>
            <span>Sweep progress</span>
          </div>
          <div className="admin-stat">
            <strong>{mon ? timeAgo(mon.lastRunAt) : '—'}</strong>
            <span>Last run</span>
          </div>
        </div>

        {(mon?.broken.length > 0 || mon?.excluded.length > 0) && (
          <div className="admin-list">
            {mon.broken.map((b) => (
              <div className="admin-item" key={`broken-${b.type}-${b.id}`}>
                <div className="admin-item-main">
                  <strong>
                    {b.type}/{b.id}
                    <span className="admin-type embed"> no servers</span>
                  </strong>
                  <small>
                    {b.detail}
                    {b.playback ? ` · ${b.playback}` : ''}
                  </small>
                </div>
                <span className="admin-role premium">{b.streak}×</span>
                <button type="button" className="admin-role-btn" onClick={() => reinstateTitle(b)}>
                  Recheck
                </button>
              </div>
            ))}
            {mon.excluded.map((x) => (
              <div className="admin-item" key={`excluded-${x.type}-${x.id}`}>
                <div className="admin-item-main">
                  <strong>
                    {x.type}/{x.id}
                    <span className="admin-type"> not found</span>
                  </strong>
                  <small>
                    {x.detail} · missing {x.streak}×
                  </small>
                </div>
                <span className="admin-role admin">hidden</span>
                <button type="button" className="admin-role-btn" onClick={() => reinstateTitle(x)}>
                  Reinstate
                </button>
              </div>
            ))}
          </div>
        )}

        {mon && mon.providers.length > 0 && (
          <div className="admin-list">
            {mon.providers.map((p) => (
              <div className="admin-item" key={`prov-${p.id}`}>
                <div className="admin-item-main">
                  <strong>{p.id}</strong>
                  <small>
                    {p.checks} probes · {p.failures} failed
                    {p.lastFailureDetail ? ` · ${p.lastFailureDetail}` : ''}
                  </small>
                </div>
                <span className={`admin-role ${p.rate > 0.4 ? 'admin' : 'premium'}`}>
                  {Math.round((1 - p.rate) * 100)}% alive
                </span>
              </div>
            ))}
          </div>
        )}

        <button type="button" className="admin-primary" onClick={runSweep} disabled={monBusy}>
          {monBusy ? 'Sweeping…' : 'Run sweep now'}
        </button>
      </section>

      <section className="admin-section">
        <h2>Home Page Rows</h2>
        <p className="admin-hint">Reorder, rename or hide rows on the home page. Changes appear immediately.</p>
        <div className="admin-list">
          {rows.map((r, i) => (
            <div className="admin-item" key={r.id}>
              <div className="admin-move">
                <button type="button" disabled={i === 0} onClick={() => moveRow(r, -1)} aria-label={`Move ${r.label} up`}>
                  ▲
                </button>
                <button
                  type="button"
                  disabled={i === rows.length - 1}
                  onClick={() => moveRow(r, 1)}
                  aria-label={`Move ${r.label} down`}
                >
                  ▼
                </button>
              </div>
              <div className="admin-item-main admin-row-main">
                <input
                  className="admin-label-input"
                  value={r.label}
                  maxLength={60}
                  onChange={(e) => editLabel(r.id, e.target.value)}
                  onBlur={() => saveLabel(r)}
                  aria-label="Row label"
                />
                <small>
                  {r.key}
                  {r.mediaType ? ` · ${r.mediaType}` : ''}
                </small>
              </div>
              <Toggle checked={r.enabled} onChange={() => toggleRow(r)} label={`${r.label} visible`} />
            </div>
          ))}
          {rows.length === 0 && !panelError && <p className="admin-empty">Loading…</p>}
        </div>
      </section>

      {user.isPrime && (
        <section className="admin-section">
          <h2>Security</h2>
          <p className="admin-hint">Only the prime admin can change passwords.</p>
          <form className="admin-pwform" onSubmit={changePassword}>
          <label>
            Current password
            <input
              type="password"
              autoComplete="current-password"
              value={pwCurrent}
              onChange={(e) => setPwCurrent(e.target.value)}
              required
            />
          </label>
          <label>
            New password
            <input
              type="password"
              autoComplete="new-password"
              value={pwNext}
              onChange={(e) => setPwNext(e.target.value)}
              minLength={8}
              required
            />
          </label>
          <label>
            Confirm new password
            <input
              type="password"
              autoComplete="new-password"
              value={pwConfirm}
              onChange={(e) => setPwConfirm(e.target.value)}
              minLength={8}
              required
            />
          </label>
          {pwError && <p className="admin-error" role="alert">{pwError}</p>}
          <button type="submit" className="admin-primary" disabled={pwBusy}>
            {pwBusy ? 'Saving…' : 'Change password'}
          </button>
        </form>
        </section>
      )}
    </div>
  );
}
