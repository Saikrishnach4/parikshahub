import { useState } from 'react';
import { api } from '../api';
import { ActionButton, Json, Loaded, Section, useLoad } from '../ui';

export function ExpertPage() {
  const keys = useLoad(() => api<any[]>('GET', '/scoring/keys'));
  const summary = useLoad(() => api<any[]>('GET', '/scoring/objections/summary'));
  const [shift, setShift] = useState('1');
  const [stage, setStage] = useState('PROVISIONAL');
  const [items, setItems] = useState('[{"q":1,"correct":["A"],"dropped":false}]');
  const [question, setQuestion] = useState('1');
  return (
    <>
      <Section title="Publish an answer key version">
        <label>Shift <input value={shift} onChange={(e) => setShift(e.target.value)} size={2} /></label>
        <label>
          Stage{' '}
          <select value={stage} onChange={(e) => setStage(e.target.value)}>
            <option>PROVISIONAL</option>
            <option>FINAL</option>
          </select>
        </label>
        <p>Items (JSON: one entry per question)</p>
        <textarea rows={6} value={items} onChange={(e) => setItems(e.target.value)} />
        <ActionButton
          label="Publish key"
          action={async () => {
            const r = await api('POST', '/scoring/keys', { shift: Number(shift), stage, items: JSON.parse(items), note: `${stage.toLowerCase()} key from the expert page` });
            keys.reload();
            return `version ${r.version}, re-scoring ${r.sheetsToScore} sheets`;
          }}
        />
        <Loaded state={keys}>{(k) => <Json value={k.map((x) => ({ shift: x.shift, version: x.version, stage: x.stage, note: x.note }))} />}</Loaded>
      </Section>
      <Section title="Objections by question">
        <Loaded state={summary}>{(s) => <Json value={s} />}</Loaded>
        <label>Question <input value={question} onChange={(e) => setQuestion(e.target.value)} size={4} /></label>
        <ActionButton label="Uphold all" action={async () => `${(await api('POST', '/scoring/objections/decide', { shift: Number(shift), question: Number(question), upheld: true })).decided} decided`} />
        <ActionButton label="Reject all" action={async () => `${(await api('POST', '/scoring/objections/decide', { shift: Number(shift), question: Number(question), upheld: false })).decided} decided`} />
      </Section>
    </>
  );
}
