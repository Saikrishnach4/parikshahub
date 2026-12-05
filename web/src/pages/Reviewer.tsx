import { useState } from 'react';
import { api } from '../api';
import { ActionButton, Loaded, Section, useLoad } from '../ui';

/** People read the sheets the machine could not: enter answers as "A,B,,C" (one per question, blank = empty). */
export function ReviewerPage() {
  const queue = useLoad(() => api<any[]>('GET', '/scanning/review?limit=20'));
  return (
    <Section title="Sheets waiting for a person">
      <button onClick={queue.reload}>Refresh</button>
      <Loaded state={queue}>{(list) => (list.length === 0 ? <p>Nothing waiting.</p> : <>{list.map((s) => <ReviewItem key={s.id} sheet={s} onDone={queue.reload} />)}</>)}</Loaded>
    </Section>
  );
}

function ReviewItem({ sheet, onDone }: { sheet: any; onDone: () => void }) {
  const [answers, setAnswers] = useState((sheet.answers ?? []).map((a: any) => a.marked.join('')).join(','));
  return (
    <div>
      <h3>
        {sheet.serial} ({sheet.readState}) roll {sheet.rollNo ?? '?'} shift {sheet.shift ?? '?'}
      </h3>
      <p>{sheet.detail} <a href={sheet.imageUrl}>Image</a></p>
      <textarea rows={2} value={answers} onChange={(e) => setAnswers(e.target.value)} />
      <ActionButton
        label="Save reading"
        action={async () => {
          const list = answers.split(',').map((m: string, i: number) => ({ q: i + 1, marked: m.trim() ? m.trim().split('') : [] }));
          await api('POST', `/scanning/review/${sheet.id}`, { answers: list });
          onDone();
        }}
      />
      <ActionButton label="Void sheet" action={async () => { await api('POST', `/scanning/review/${sheet.id}/void`, { reason: 'Voided by reviewer' }); onDone(); }} />
    </div>
  );
}
