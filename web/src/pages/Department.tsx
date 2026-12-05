import { api, getSession } from '../api';
import { Loaded, Section, useLoad } from '../ui';

export function DepartmentPage() {
  const code = getSession()?.departmentCode;
  const list = useLoad(() => api('GET', `/lookup/departments/${code}/selections`), [code]);
  return (
    <Section title={`Selected candidates for ${code}`}>
      <Loaded state={list}>
        {(l) => (
          <>
            <p>Revision {l.revisionNo}: {l.reason}</p>
            <table>
              <thead><tr><th>Rank</th><th>Roll number</th><th>Normalised</th></tr></thead>
              <tbody>
                {l.selected.map((s: any) => (
                  <tr key={s.rollNo}><td>{s.rank}</td><td>{s.rollNo}</td><td>{s.entry?.normalised ?? s.normalised}</td></tr>
                ))}
              </tbody>
            </table>
          </>
        )}
      </Loaded>
    </Section>
  );
}
