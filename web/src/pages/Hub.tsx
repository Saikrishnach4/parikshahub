import { useState } from 'react';
import { api } from '../api';
import { Json, Section } from '../ui';

/** Hubs upload with the resumable API (see docs/openapi.yaml); this page shows a batch's progress. */
export function HubPage() {
  const [batchId, setBatchId] = useState('');
  const [status, setStatus] = useState<any>(null);
  const [error, setError] = useState('');
  return (
    <Section title="Batch upload status">
      <label>Batch ID <input value={batchId} onChange={(e) => setBatchId(e.target.value.trim())} /></label>
      <button
        onClick={async () => {
          setError('');
          try {
            setStatus(await api('GET', `/scanning/batches/${encodeURIComponent(batchId)}`));
          } catch (err) {
            setError((err as Error).message);
          }
        }}
      >
        Check
      </button>
      {error && <p className="error">{error}</p>}
      {status && <Json value={status} />}
    </Section>
  );
}
