import { useParams } from 'react-router-dom';
import { api } from '../api';
import { Loaded, Section, useLoad } from '../ui';

/** What an invigilator sees after scanning the QR code on an admit card. */
export function VerifyPage() {
  const { cardId } = useParams();
  const check = useLoad(() => api('GET', `/lookup/verify/${cardId}`).catch((err) => ({ valid: false, message: err.message })), [cardId]);
  return (
    <Section title="Admit card check">
      <Loaded state={check}>
        {(c) => (
          <>
            <p className={c.valid ? 'ok' : 'bad'}>{c.valid ? 'VALID' : 'NOT VALID'}</p>
            <p>{c.message}</p>
            {c.valid && (
              <p>
                Roll {c.rollNo}, centre {c.centreCode}, shift {c.shift}, seat {c.seatNo}, version {c.version}
              </p>
            )}
          </>
        )}
      </Loaded>
    </Section>
  );
}
