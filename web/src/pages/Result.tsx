import { useState } from 'react';
import { api } from '../api';
import { Section } from '../ui';
import { ResultView } from './Candidate';

export function ResultPage() {
  const [rollNo, setRollNo] = useState('');
  const [dob, setDob] = useState('');
  const [result, setResult] = useState<any>(null);
  const [error, setError] = useState('');
  return (
    <Section title="Check your result">
      <label>
        Roll number <input value={rollNo} onChange={(e) => setRollNo(e.target.value.trim())} />
      </label>
      <label>
        Date of birth <input value={dob} placeholder="YYYY-MM-DD" onChange={(e) => setDob(e.target.value.trim())} />
      </label>
      <button
        onClick={async () => {
          setError('');
          setResult(null);
          try {
            setResult(await api('GET', `/lookup/results/${rollNo}?dob=${dob}`));
          } catch (err) {
            setError((err as Error).message);
          }
        }}
      >
        Show result
      </button>
      {error && <p className="error">{error}</p>}
      {result && <ResultView result={result} />}
    </Section>
  );
}
