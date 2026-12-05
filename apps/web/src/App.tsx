import { useEffect, useState } from 'react';
import { Link, Navigate, Route, Routes, useNavigate, useSearchParams } from 'react-router-dom';
import { api, getSession, login, setSession, type Session } from './api';

const DEMO = [
  { label: 'Candidate', login: 'APP-DEMO-0000001', password: 'candidate123' },
  { label: 'Board admin', login: 'admin@pariksha.local', password: 'admin123' },
  { label: 'Finance', login: 'finance@pariksha.local', password: 'finance123' },
  { label: 'Scanning agency', login: 'scanning@pariksha.local', password: 'scanning123' },
  { label: 'Subject expert', login: 'expert@pariksha.local', password: 'expert123' },
  { label: 'Department', login: 'dept-01@pariksha.local', password: 'dept123' },
];

function Shell({ session, children }: { session: Session; children: React.ReactNode }) {
  const navigate = useNavigate();
  const home =
    session.user.role === 'candidate'
      ? '/candidate'
      : session.user.role === 'department'
        ? '/department'
        : '/admin';
  return (
    <div className="shell">
      <header className="topbar">
        <Link to={home} className="brand">
          <span className="brand-mark">प</span>
          <span>
            ParikshaHub
            <small>Saptagiri State Recruitment Board</small>
          </span>
        </Link>
        <nav>
          <span className="who">
            {session.user.name} · {session.user.role}
          </span>
          <button
            className="ghost"
            onClick={() => {
              setSession(null);
              navigate('/login');
            }}
          >
            Sign out
          </button>
        </nav>
      </header>
      <main>{children}</main>
      <footer className="footer">
        Demo system · synthetic data only · all times controlled by the platform clock
      </footer>
    </div>
  );
}

function LoginPage({ onLogin }: { onLogin: (session: Session) => void }) {
  const [loginValue, setLoginValue] = useState('admin@pariksha.local');
  const [password, setPassword] = useState('admin123');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const navigate = useNavigate();

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      const session = await login(loginValue, password);
      onLogin(session);
      navigate(session.user.role === 'candidate' ? '/candidate' : session.user.role === 'department' ? '/department' : '/admin');
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="login-wrap">
      <div className="login-card">
        <div className="eyebrow">Take-home assessment</div>
        <h1>ParikshaHub</h1>
        <p className="muted">
          Application to selection: fees, allocation, admit cards, scanning, scoring, objections,
          publication and notifications.
        </p>
        <form onSubmit={submit}>
          <label>
            Login
            <input value={loginValue} onChange={(e) => setLoginValue(e.target.value)} autoFocus />
          </label>
          <label>
            Password
            <input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </label>
          {error && <div className="error">{error}</div>}
          <button className="primary" disabled={busy}>
            {busy ? 'Signing in…' : 'Sign in'}
          </button>
        </form>
        <div className="demo-grid">
          {DEMO.map((demo) => (
            <button
              key={demo.label}
              className="demo"
              type="button"
              onClick={() => {
                setLoginValue(demo.login);
                setPassword(demo.password);
              }}
            >
              <strong>{demo.label}</strong>
              <span>{demo.login}</span>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

function Badge({ value }: { value: string }) {
  return <span className={`badge badge-${value.replace(/[^a-z]/g, '')}`}>{value}</span>;
}

function CandidatePage() {
  const [application, setApplication] = useState<any>(null);
  const [card, setCard] = useState<any>(null);
  const [result, setResult] = useState<any>(null);
  const [notifications, setNotifications] = useState<any[]>([]);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState({
    examId: 'exam-demo',
    postId: 'post-0001',
    district1: 'district-01',
    district2: 'district-02',
    district3: 'district-03',
    dob: '1995-05-05',
    name: 'Demo Candidate',
    phone: '9999999999',
  });

  async function load() {
    try {
      const app = await api<{ application: any }>('/api/v1/applications/me');
      setApplication(app.application);
    } catch {
      setApplication(null);
    }
    try {
      setCard(await api('/api/v1/me/admit-card'));
    } catch {
      setCard(null);
    }
    try {
      setResult(await api('/api/v1/me/results'));
    } catch {
      setResult(null);
    }
    try {
      const data = await api<{ notifications: any[] }>('/api/v1/me/notifications');
      setNotifications(data.notifications);
    } catch {
      setNotifications([]);
    }
  }

  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), 5000);
    return () => clearInterval(timer);
  }, []);

  async function act(fn: () => Promise<unknown>) {
    setBusy(true);
    setMessage('');
    try {
      await fn();
      await load();
    } catch (error) {
      setMessage((error as Error).message);
    } finally {
      setBusy(false);
    }
  }

  async function createApplication() {
    await act(async () => {
      await api('/api/v1/applications', {
        method: 'POST',
        body: JSON.stringify({
          examId: form.examId,
          postId: form.postId,
          districtPreferences: [form.district1, form.district2, form.district3],
          dob: form.dob,
          name: form.name,
          phone: form.phone,
          accessibility: 'none',
          scribe: false,
        }),
      });
    });
  }

  async function downloadCard() {
    const session = getSession();
    const response = await fetch('/api/v1/me/admit-card/file', {
      headers: { authorization: `Bearer ${session?.token}` },
    });
    if (!response.ok) {
      setMessage('Card is not ready yet');
      return;
    }
    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    window.open(url, '_blank');
  }

  return (
    <Shell session={getSession()!}>
      <div className="page-head">
        <div>
          <div className="eyebrow">Candidate</div>
          <h1>My application</h1>
        </div>
        <button className="ghost" onClick={() => void load()}>
          Refresh
        </button>
      </div>
      {message && <div className="notice">{message}</div>}

      {!application ? (
        <section className="card">
          <h2>Start an application</h2>
          <div className="form-grid">
            <label>
              Exam
              <input value={form.examId} onChange={(e) => setForm({ ...form, examId: e.target.value })} />
            </label>
            <label>
              Post
              <input value={form.postId} onChange={(e) => setForm({ ...form, postId: e.target.value })} />
            </label>
            <label>
              District preference 1
              <input value={form.district1} onChange={(e) => setForm({ ...form, district1: e.target.value })} />
            </label>
            <label>
              District preference 2
              <input value={form.district2} onChange={(e) => setForm({ ...form, district2: e.target.value })} />
            </label>
            <label>
              District preference 3
              <input value={form.district3} onChange={(e) => setForm({ ...form, district3: e.target.value })} />
            </label>
            <label>
              Date of birth
              <input value={form.dob} onChange={(e) => setForm({ ...form, dob: e.target.value })} />
            </label>
          </div>
          <button className="primary" disabled={busy} onClick={() => void createApplication()}>
            Create application
          </button>
        </section>
      ) : (
        <>
          <section className="card">
            <div className="row">
              <div>
                <h2>{application.name}</h2>
                <p className="muted">
                  {application.application_no} · {application.post_id} · {application.exam_id}
                </p>
              </div>
              <div className="badges">
                <Badge value={application.status} />
                <Badge value={application.fee_status} />
              </div>
            </div>
            <div className="actions">
              {application.status === 'draft' && (
                <button
                  className="primary"
                  disabled={busy}
                  onClick={() =>
                    void act(() => api('/api/v1/applications/me/submit', { method: 'POST', body: '{}' }))
                  }
                >
                  Submit application
                </button>
              )}
              {application.status === 'fee_pending' && (
                <button
                  className="primary"
                  disabled={busy}
                  onClick={() =>
                    void act(() =>
                      api('/api/v1/payments/intents', {
                        method: 'POST',
                        body: JSON.stringify({ applicationId: application.id, purpose: 'exam_fee' }),
                      })
                    )
                  }
                >
                  Pay ₹500 exam fee
                </button>
              )}
              {application.status === 'submitted' && (
                <button
                  className="primary"
                  disabled={busy}
                  onClick={() =>
                    void act(() =>
                      api('/api/v1/payments/intents', {
                        method: 'POST',
                        body: JSON.stringify({ applicationId: application.id, purpose: 'exam_fee' }),
                      })
                    )
                  }
                >
                  Pay ₹500 exam fee
                </button>
              )}
            </div>
          </section>

          <section className="grid two">
            <div className="card">
              <h2>Admit card</h2>
              {card?.status === 'ready' ? (
                <>
                  <p>
                    Version {card.card?.version} · centre {card.card?.centreId} · shift{' '}
                    {card.card?.shiftId}
                  </p>
                  <button className="primary" onClick={() => void downloadCard()}>
                    Download PDF
                  </button>
                </>
              ) : (
                <>
                  <p className="muted">
                    Status: <Badge value={card?.status ?? 'not_requested'} />
                  </p>
                  {card?.progress && (
                    <p className="muted">
                      {card.progress.completed} / {card.progress.total} cards generated
                    </p>
                  )}
                </>
              )}
            </div>
            <div className="card">
              <h2>Result</h2>
              {result?.result ? (
                <>
                  <p>
                    Rank <strong>{result.result.rank}</strong> · normalised{' '}
                    <strong>{result.result.normalised}</strong>
                    {result.result.selected && <span className="pill">selected</span>}
                  </p>
                  <p className="muted">Revision {result.revision?.revisionNo} · {result.revision?.reason}</p>
                </>
              ) : (
                <p className="muted">Not published yet.</p>
              )}
            </div>
          </section>

          <section className="card">
            <h2>Notifications</h2>
            {notifications.length === 0 ? (
              <p className="muted">No notifications yet.</p>
            ) : (
              <table>
                <thead>
                  <tr>
                    <th>Kind</th>
                    <th>Channels</th>
                    <th>When</th>
                  </tr>
                </thead>
                <tbody>
                  {notifications.map((notification) => (
                    <tr key={notification.id}>
                      <td>{notification.kind}</td>
                      <td>
                        {notification.deliveries
                          ?.map((delivery: any) => `${delivery.channel}:${delivery.status}`)
                          .join(' · ')}
                      </td>
                      <td>{new Date(notification.created_at).toLocaleString()}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>
        </>
      )}
    </Shell>
  );
}

function AdminPage() {
  const [runs, setRuns] = useState<any[]>([]);
  const [cards, setCards] = useState<any[]>([]);
  const [releases, setReleases] = useState<any[]>([]);
  const [revisions, setRevisions] = useState<any[]>([]);
  const [invariants, setInvariants] = useState<any>(null);
  const [clock, setClock] = useState<any>(null);
  const [applications, setApplications] = useState<any[]>([]);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);

  async function load() {
    const safe = async (fn: () => Promise<any>, fallback: any) => {
      try {
        return await fn();
      } catch {
        return fallback;
      }
    };
    const [runData, cardData, releaseData, revisionData, invariantData, clockData, appData] =
      await Promise.all([
        safe(() => api('/api/v1/admin/allocation-runs'), { runs: [] }),
        safe(() => api('/api/v1/admin/card-runs'), { runs: [] }),
        safe(() => api('/api/v1/admin/key-releases?examId=exam-demo'), { releases: [] }),
        safe(() => api('/api/v1/admin/result-revisions?examId=exam-demo'), { revisions: [] }),
        safe(() => api('/api/v1/admin/invariants'), null),
        safe(() => api('/api/v1/admin/clock'), null),
        safe(() => api('/api/v1/admin/applications?examId=exam-demo'), { applications: [] }),
      ]);
    setRuns(runData.runs);
    setCards(cardData.runs);
    setReleases(releaseData.releases);
    setRevisions(revisionData.revisions);
    setInvariants(invariantData);
    setClock(clockData);
    setApplications(appData.applications);
  }

  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), 8000);
    return () => clearInterval(timer);
  }, []);

  async function act(label: string, fn: () => Promise<unknown>) {
    setBusy(true);
    setMessage(`${label}…`);
    try {
      await fn();
      setMessage(`${label} done`);
      await load();
    } catch (error) {
      setMessage(`${label}: ${(error as Error).message}`);
    } finally {
      setBusy(false);
    }
  }

  const latestRelease = releases.find((release) => release.status === 'draft');
  const preparedRevision = revisions.find((revision) => revision.status === 'prepared');

  return (
    <Shell session={getSession()!}>
      <div className="page-head">
        <div>
          <div className="eyebrow">Board operations</div>
          <h1>Exam pipeline</h1>
        </div>
        <button className="ghost" onClick={() => void load()}>
          Refresh
        </button>
      </div>
      {message && <div className="notice">{message}</div>}

      <section className="grid four">
        <div className="stat">
          <span>Applications</span>
          <strong>{applications.length}</strong>
        </div>
        <div className="stat">
          <span>Allocation runs</span>
          <strong>{runs.length}</strong>
        </div>
        <div className="stat">
          <span>Card runs</span>
          <strong>{cards.length}</strong>
        </div>
        <div className="stat">
          <span>Invariants</span>
          <strong className={invariants?.ok ? 'ok' : 'bad'}>
            {invariants?.ok ? 'passing' : 'check'}
          </strong>
        </div>
      </section>

      <section className="card">
        <h2>Pipeline</h2>
        <div className="actions wrap">
          <button
            className="primary"
            disabled={busy}
            onClick={() =>
              void act('Allocation', () =>
                api('/api/v1/admin/allocation-runs', {
                  method: 'POST',
                  body: JSON.stringify({ examId: 'exam-demo' }),
                })
              )
            }
          >
            1. Run allocation
          </button>
          <button
            className="primary"
            disabled={busy}
            onClick={() =>
              void act('Admit cards', () =>
                api('/api/v1/admin/card-runs', {
                  method: 'POST',
                  body: JSON.stringify({ examId: 'exam-demo' }),
                })
              )
            }
          >
            2. Generate admit cards
          </button>
          <button
            className="primary"
            disabled={busy || applications.length === 0}
            onClick={() =>
              void act('Demo scan upload', async () => {
                const candidates = applications.slice(0, 100).map((application) => ({
                  candidateId: application.candidate_id,
                }));
                return api('/api/v1/sim/hub/admin/upload-batch', {
                  method: 'POST',
                  body: JSON.stringify({
                    examId: 'exam-demo',
                    hubId: 'hub-01',
                    centreId: 'centre-0001',
                    shiftId: 1,
                    batchNo: `demo-${Date.now()}`,
                    candidates,
                  }),
                });
              })
            }
          >
            3. Upload demo scans
          </button>
          <button
            className="primary"
            disabled={busy || !latestRelease}
            onClick={() =>
              void act('Key activation', () =>
                api(`/api/v1/admin/key-releases/${latestRelease?.id}/activate`, {
                  method: 'POST',
                  body: '{}',
                })
              )
            }
          >
            4. Activate key release
          </button>
          <button
            className="primary"
            disabled={busy}
            onClick={() =>
              void act('Scoring', () =>
                api('/api/v1/admin/scoring-runs', {
                  method: 'POST',
                  body: JSON.stringify({ examId: 'exam-demo', reason: 'demo scoring' }),
                })
              )
            }
          >
            5. Score sheets
          </button>
          <button
            className="primary"
            disabled={busy}
            onClick={() =>
              void act('Normalisation', () =>
                api('/api/v1/admin/normalisations', {
                  method: 'POST',
                  body: JSON.stringify({ examId: 'exam-demo', reason: 'demo normalisation' }),
                })
              )
            }
          >
            6. Normalise
          </button>
          <button
            className="primary"
            disabled={busy}
            onClick={() =>
              void act('Result revision', () =>
                api('/api/v1/admin/result-revisions', {
                  method: 'POST',
                  body: JSON.stringify({ examId: 'exam-demo', reason: 'demo publication' }),
                })
              )
            }
          >
            7. Build result revision
          </button>
          <button
            className="primary"
            disabled={busy || !preparedRevision}
            onClick={() =>
              void act('Publish', () =>
                api(`/api/v1/admin/result-revisions/${preparedRevision?.id}/publish`, {
                  method: 'POST',
                  body: JSON.stringify({ announcedAt: new Date().toISOString() }),
                })
              )
            }
          >
            8. Publish result
          </button>
          <button
            className="ghost"
            disabled={busy}
            onClick={() =>
              void act('Clock +60s', () =>
                api('/api/v1/admin/clock', {
                  method: 'POST',
                  body: JSON.stringify({ advanceMs: 60_000 }),
                })
              )
            }
          >
            Advance clock 60s
          </button>
        </div>
      </section>

      <section className="grid two">
        <div className="card">
          <h2>Allocation runs</h2>
          <Table
            rows={runs}
            columns={['status', 'kind', 'allocated', 'unallocated', 'checksum']}
          />
        </div>
        <div className="card">
          <h2>Card runs</h2>
          <Table rows={cards} columns={['status', 'kind', 'total', 'completed', 'failed']} />
        </div>
      </section>

      <section className="grid two">
        <div className="card">
          <h2>Key releases</h2>
          <Table rows={releases} columns={['version_no', 'status', 'reason']} />
        </div>
        <div className="card">
          <h2>Result revisions</h2>
          <Table rows={revisions} columns={['revision_no', 'status', 'reason', 'visible_at']} />
        </div>
      </section>

      <section className="card">
        <h2>Invariants</h2>
        {invariants ? (
          <pre className="json">{JSON.stringify(invariants, null, 2)}</pre>
        ) : (
          <p className="muted">Unavailable.</p>
        )}
        {clock && <p className="muted">Clock offset: {clock.offsetMs} ms · now {clock.now}</p>}
      </section>
    </Shell>
  );
}

function Table({ rows, columns }: { rows: any[]; columns: string[] }) {
  if (!rows.length) return <p className="muted">Nothing yet.</p>;
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>
            {columns.map((column) => (
              <th key={column}>{column.replace(/_/g, ' ')}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, index) => (
            <tr key={row.id ?? index}>
              {columns.map((column) => (
                <td key={column}>
                  {typeof row[column] === 'string' && column === 'status' ? (
                    <Badge value={row[column]} />
                  ) : (
                    String(row[column] ?? '—')
                  )}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function DepartmentPage() {
  const [events, setEvents] = useState<any[]>([]);
  const [selected, setSelected] = useState<any>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    void (async () => {
      try {
        const data = await api<{ events: any[] }>('/api/v1/departments/me/events');
        setEvents(data.events);
        const latest = await api<{ latest: any }>('/api/v1/departments/me/selected');
        setSelected(latest.latest);
      } catch (err) {
        setError((err as Error).message);
      }
    })();
  }, []);
  return (
    <Shell session={getSession()!}>
      <div className="page-head">
        <div>
          <div className="eyebrow">Recruiting department</div>
          <h1>Signed notifications</h1>
        </div>
      </div>
      {error && <div className="error">{error}</div>}
      <section className="card">
        <h2>Latest selection</h2>
        {selected ? (
          <pre className="json">{JSON.stringify(selected.payload, null, 2)}</pre>
        ) : (
          <p className="muted">No selection notification yet.</p>
        )}
      </section>
      <section className="card">
        <h2>Notification feed</h2>
        {events.length === 0 ? (
          <p className="muted">No events.</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Kind</th>
                <th>Status</th>
                <th>Created</th>
                <th>Signature</th>
              </tr>
            </thead>
            <tbody>
              {events.map((event) => (
                <tr key={event.id}>
                  <td>{event.kind}</td>
                  <td>
                    <Badge value={event.status} />
                  </td>
                  <td>{new Date(event.created_at).toLocaleString()}</td>
                  <td className="mono">{String(event.signature).slice(0, 28)}…</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </Shell>
  );
}

function VerifyPage() {
  const [params] = useSearchParams();
  const [state, setState] = useState<any>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    const token = params.get('token');
    if (!token) {
      setError('No token in the link');
      return;
    }
    void (async () => {
      try {
        setState(await api(`/api/v1/public/verify?token=${encodeURIComponent(token)}`));
      } catch (err) {
        setError((err as Error).message);
      }
    })();
  }, [params]);
  return (
    <div className="verify-wrap">
      <div className={`verify-card ${state?.valid ? 'valid' : 'invalid'}`}>
        <div className="eyebrow">Admit card verification</div>
        <h1>{state ? (state.valid ? 'Valid card' : 'Not valid') : error ? 'Invalid link' : 'Checking…'}</h1>
        {state && (
          <>
            <p>Status: {state.status}</p>
            <p>Exam: {state.examId}</p>
            <p>Centre: {state.centreId} · Shift {state.shiftId}</p>
            <p className="muted">Card version {state.cardVersion}</p>
          </>
        )}
        {error && <p className="error">{error}</p>}
        <p className="muted">This page deliberately shows no personal details.</p>
      </div>
    </div>
  );
}

export default function App() {
  const [session, setSessionState] = useState<Session | null>(getSession());
  const roleHome = (session: Session | null) =>
    !session
      ? '/login'
      : session.user.role === 'candidate'
        ? '/candidate'
        : session.user.role === 'department'
          ? '/department'
          : '/admin';
  return (
    <Routes>
      <Route
        path="/login"
        element={<LoginPage onLogin={(value) => setSessionState(value)} />}
      />
      <Route
        path="/candidate"
        element={session?.user.role === 'candidate' ? <CandidatePage /> : <Navigate to={roleHome(session)} />}
      />
      <Route
        path="/admin"
        element={
          session && session.user.role !== 'candidate' && session.user.role !== 'department' ? (
            <AdminPage />
          ) : (
            <Navigate to={roleHome(session)} />
          )
        }
      />
      <Route
        path="/department"
        element={session?.user.role === 'department' ? <DepartmentPage /> : <Navigate to={roleHome(session)} />}
      />
      <Route path="/verify" element={<VerifyPage />} />
      <Route path="*" element={<Navigate to={roleHome(session)} />} />
    </Routes>
  );
}
