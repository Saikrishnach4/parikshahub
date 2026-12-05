import { useState } from 'react';
import { api, getSession } from '../api';
import { ActionButton, Json, Loaded, Section, useLoad } from '../ui';

export function CandidatePage() {
  const s = getSession();
  if (!s?.applicantId) return <p>Please log in as a candidate.</p>;
  return (
    <>
      <Fee applicantId={s.applicantId} />
      <AdmitCard rollNo={s.rollNo!} />
      <ResponseSheet applicantId={s.applicantId} />
      <Objections />
      <MyResult rollNo={s.rollNo!} />
    </>
  );
}

function Fee({ applicantId }: { applicantId: string }) {
  const fee = useLoad(() => api('GET', `/payments/exam-fee/${applicantId}`));
  return (
    <Section title="Exam fee">
      <Loaded state={fee}>{(f) => <p>Status: <b>{f.order?.status ?? f.status}</b></p>}</Loaded>
      <ActionButton
        label="Pay exam fee"
        action={async () => {
          const r = await api('POST', `/payments/exam-fee/${applicantId}/pay`, {});
          if (r.checkoutUrl) window.open(r.checkoutUrl, '_blank');
          fee.reload();
          return r.message;
        }}
      />
    </Section>
  );
}

function AdmitCard({ rollNo }: { rollNo: string }) {
  const card = useLoad(() => api('GET', `/lookup/admit-cards/${rollNo}`));
  return (
    <Section title="Admit card">
      <Loaded state={card}>
        {(c) =>
          c.status === 'READY' ? (
            <p>
              Centre {c.centre}, shift {c.shift}, seat {c.seatNo} (version {c.version}). <a href={c.downloadUrl}>Download PDF</a>
            </p>
          ) : (
            <p>{c.message}</p>
          )
        }
      </Loaded>
      <button onClick={card.reload}>Refresh</button>
    </Section>
  );
}

function ResponseSheet({ applicantId }: { applicantId: string }) {
  const sheet = useLoad(() => api('GET', `/scoring/candidates/${applicantId}/response-sheet`));
  return (
    <Section title="Your response sheet and the answer key">
      <Loaded state={sheet}>
        {(r) => (
          <>
            <p>
              Shift {r.shift}, key version {r.keyVersion} ({r.keyStage}): raw marks {r.raw}
            </p>
            <table>
              <thead>
                <tr><th>Q</th><th>Your answer</th><th>Key</th><th>Outcome</th></tr>
              </thead>
              <tbody>
                {r.questions.slice(0, 150).map((q: any) => (
                  <tr key={q.q}>
                    <td>{q.q}</td>
                    <td>{q.yourAnswer.join(',') || '–'}</td>
                    <td>{q.key?.dropped ? 'dropped' : q.key?.correct.join(',')}</td>
                    <td>{q.outcome}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )}
      </Loaded>
    </Section>
  );
}

function Objections() {
  const list = useLoad(() => api<any[]>('GET', '/scoring/objections'));
  const [question, setQuestion] = useState('1');
  const [proposed, setProposed] = useState('A');
  return (
    <Section title="Objections (₹100 each, refunded if upheld)">
      <label>
        Question <input value={question} onChange={(e) => setQuestion(e.target.value)} size={4} />
      </label>
      <label>
        Correct option should be <input value={proposed} onChange={(e) => setProposed(e.target.value.toUpperCase())} size={4} />
      </label>
      <ActionButton
        label="File and pay"
        action={async () => {
          const o = await api('POST', '/scoring/objections', { question: Number(question), claim: 'The key is wrong for this question', proposed: proposed.split(',') });
          await new Promise((r) => setTimeout(r, 1000));
          const pay = await api('POST', `/payments/objections/${o.id}/pay`, {});
          if (pay.checkoutUrl) window.open(pay.checkoutUrl, '_blank');
          list.reload();
          return pay.message;
        }}
      />
      <Loaded state={list}>{(l) => <Json value={l.map((o) => ({ question: o.question, status: o.status, refunded: o.refunded }))} />}</Loaded>
    </Section>
  );
}

function MyResult({ rollNo }: { rollNo: string }) {
  const result = useLoad(() => api('GET', `/lookup/results/${rollNo}`));
  return (
    <Section title="Result">
      <Loaded state={result}>{(r) => <ResultView result={r} />}</Loaded>
    </Section>
  );
}

export function ResultView({ result }: { result: any }) {
  return (
    <>
      {result.revisions.map((r: any) => (
        <div key={r.revisionNo}>
          <h3>
            Revision {r.revisionNo}: {r.reason} ({new Date(r.publishedAt).toLocaleString()})
          </h3>
          {r.entry ? (
            <p>
              Rank {r.entry.rank}, normalised {r.entry.normalised}, raw {r.entry.raw} (correct {r.entry.correct}, wrong {r.entry.wrong}, blank {r.entry.blank}).
              {r.entry.selectedFor ? ` Selected for ${r.entry.selectedFor}.` : ''}
            </p>
          ) : (
            <p>No scored sheet in this revision.</p>
          )}
          {r.entry?.changesFromProvisionalKey?.length > 0 && (
            <>
              <p>Why your marks changed from the provisional key:</p>
              <ul>
                {r.entry.changesFromProvisionalKey.map((c: any) => (
                  <li key={c.q}>
                    Q{c.q}: key {c.before.dropped ? 'dropped' : c.before.correct.join(',')} → {c.after.dropped ? 'dropped' : c.after.correct.join(',')}; you marked {c.yourAnswer.join(',') || 'nothing'}; {c.deltaMarks > 0 ? '+' : ''}
                    {c.deltaMarks} marks
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      ))}
    </>
  );
}
