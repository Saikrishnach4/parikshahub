// Small shared pieces: a JSON viewer, a button that shows errors, and a loader hook.
import { useCallback, useEffect, useState, type ReactNode } from 'react';

export function Json({ value }: { value: unknown }) {
  return <pre className="json">{JSON.stringify(value, null, 2)}</pre>;
}

export function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <h2>{title}</h2>
      {children}
    </section>
  );
}

export function ActionButton({ label, action }: { label: string; action: () => Promise<unknown> }) {
  const [state, setState] = useState<string>('');
  return (
    <span className="action">
      <button
        onClick={async () => {
          setState('working…');
          try {
            const result = await action();
            setState(typeof result === 'string' ? result : 'done');
          } catch (err) {
            setState(`error: ${(err as Error).message}`);
          }
        }}
      >
        {label}
      </button>
      {state && <small> {state}</small>}
    </span>
  );
}

/** Loads data once (and again on reload()); shows errors instead of crashing. */
export function useLoad<T>(load: () => Promise<T>, deps: unknown[] = []) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState('');
  const reload = useCallback(() => {
    load().then(setData, (err: Error) => setError(err.message));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  useEffect(reload, [reload]);
  return { data, error, reload };
}

export function Loaded<T>({ state, children }: { state: { data: T | null; error: string }; children: (data: T) => ReactNode }) {
  if (state.error) return <p className="error">{state.error}</p>;
  if (state.data === null) return <p>Loading…</p>;
  return <>{children(state.data)}</>;
}
