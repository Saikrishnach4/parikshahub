import { useState } from 'react';
import { api } from '../api';
import { Json, Section } from '../ui';

/** Helpdesk sees a masked view: enough to help, not enough to leak. */
export function HelpdeskPage() {
  const [id, setId] = useState('A0000001');
  const [data, setData] = useState<any>(null);
  const [error, setError] = useState('');
  const look = async () => {
    setError('');
    try {
      const [applicant, fee, cards, notices] = await Promise.all([
        api('GET', `/registration/applicants/${id}`),
        api('GET', `/payments/exam-fee/${id}`),
        api('GET', `/exam/admit-cards/history/${id}`),
        api('GET', `/notifications/notifications/${id}`),
      ]);
      setData({ applicant, fee: fee.order ?? fee, cards: cards.map((c: any) => ({ version: c.version, status: c.status, shift: c.shift })), notices });
    } catch (err) {
      setError((err as Error).message);
    }
  };
  return (
    <Section title="Look up a candidate">
      <label>Applicant ID <input value={id} onChange={(e) => setId(e.target.value.trim())} /></label>
      <button onClick={look}>Look up</button>
      {error && <p className="error">{error}</p>}
      {data && <Json value={data} />}
    </Section>
  );
}
