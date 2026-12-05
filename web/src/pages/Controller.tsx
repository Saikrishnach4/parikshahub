import { useState } from 'react';
import { api } from '../api';
import { ActionButton, Json, Loaded, Section, useLoad } from '../ui';

export function ControllerPage() {
  const candidates = useLoad(() => api('GET', '/exam/candidates/summary'));
  const allocation = useLoad(() => api('GET', '/exam/allocation/check'));
  const cards = useLoad(() => api('GET', '/exam/admit-cards/progress'));
  const scanning = useLoad(() => api('GET', '/scanning/admin/check'));
  const readiness = useLoad(() => api('GET', '/scoring/readiness'));
  const revisions = useLoad(() => api<any[]>('GET', '/scoring/revisions'));
  const clock = useLoad(() => api('GET', '/admin/clock'));
  const alerts = useLoad(() => api<any[]>('GET', '/notifications/alerts?limit=20'));
  const [publishAt, setPublishAt] = useState('');
  const [reason, setReason] = useState('First publication');
  const reloadAll = () => [candidates, allocation, cards, scanning, readiness, revisions, clock, alerts].forEach((x) => x.reload());

  return (
    <>
      <Section title="Shared clock">
        <Loaded state={clock}>{(c) => <p>Now: {new Date(c.now).toLocaleString()} (offset {Math.round(c.offsetMs / 60000)} min)</p>}</Loaded>
        <ActionButton label="+1 hour" action={async () => { await api('POST', '/admin/clock', { advanceMs: 3600_000 }); reloadAll(); }} />
        <ActionButton label="Reset to real time" action={async () => { await api('POST', '/admin/clock', { reset: true }); reloadAll(); }} />
        <button onClick={reloadAll}>Refresh everything</button>
      </Section>
      <Section title="Candidates and seats">
        <Loaded state={candidates}>{(c) => <p>{c.known} known, {c.fee_settled} with fee settled</p>}</Loaded>
        <Loaded state={allocation}>{(a) => <p>{a.seated} seated, {a.unseated} unseated, {a.overfilled.length} overfilled slots, {a.accessibilityMisses} accessibility misses</p>}</Loaded>
        <ActionButton label="Run allocation" action={async () => (await api('POST', '/exam/allocation/runs', {})).status} />
        <ActionButton label="Generate admit cards" action={async () => `${(await api('POST', '/exam/admit-cards/generate', {})).queued} queued`} />
        <Loaded state={cards}>{(c) => <Json value={c} />}</Loaded>
      </Section>
      <Section title="Scanning">
        <Loaded state={scanning}>{(s) => <Json value={{ sheets: s.sheets, states: s.states, lost: s.lostSerials.length }} />}</Loaded>
        {[1, 2, 3].map((shift) => (
          <ActionButton key={shift} label={`Close shift ${shift}`} action={async () => JSON.stringify(await api('POST', `/scanning/shifts/${shift}/close`, {})).slice(0, 80)} />
        ))}
      </Section>
      <Section title="Publication">
        <Loaded state={readiness}>{(r) => (r.ready ? <p className="ok">Ready to publish</p> : <ul>{r.blockers.map((b: string) => <li key={b}>{b}</li>)}</ul>)}</Loaded>
        <label>
          Publish at (ISO time) <input value={publishAt} placeholder="2026-12-20T10:00:00+05:30" onChange={(e) => setPublishAt(e.target.value)} />
        </label>
        <label>
          Reason <input value={reason} onChange={(e) => setReason(e.target.value)} />
        </label>
        <ActionButton label="Stage revision" action={async () => `revision ${(await api('POST', '/scoring/revisions', { publishAt: new Date(publishAt).toISOString(), reason })).revisionNo} building`} />
        <Loaded state={revisions}>
          {(list) => (
            <table>
              <thead><tr><th>No.</th><th>Reason</th><th>Status</th><th>Publish at</th></tr></thead>
              <tbody>
                {list.map((r) => (
                  <tr key={r.revisionNo}><td>{r.revisionNo}</td><td>{r.reason}</td><td>{r.status}</td><td>{new Date(r.publishAt).toLocaleString()}</td></tr>
                ))}
              </tbody>
            </table>
          )}
        </Loaded>
      </Section>
      <Section title="Alerts">
        <Loaded state={alerts}>{(a) => <ul>{a.map((x) => <li key={x.id}>[{x.severity}] {x.source}: {x.message}</li>)}</ul>}</Loaded>
      </Section>
    </>
  );
}
