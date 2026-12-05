import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { login } from '../api';

export function LoginPage() {
  const navigate = useNavigate();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const s = await login(username.trim(), password.trim());
      navigate(`/${s.role}`);
    } catch (err) {
      setError((err as Error).message);
    }
  };
  return (
    <section>
      <h2>Log in</h2>
      <p>Candidates: roll number and date of birth (YYYY-MM-DD). Staff: username and password.</p>
      <form onSubmit={submit}>
        <label>
          Roll number or username <input value={username} onChange={(e) => setUsername(e.target.value)} />
        </label>
        <label>
          Date of birth or password <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} />
        </label>
        <button type="submit">Log in</button>
        {error && <p className="error">{error}</p>}
      </form>
      <p>
        <small>Demo staff: controller, expert, reviewer, helpdesk, dept-DEPT01, hub-H01 (password demo1234).</small>
      </p>
    </section>
  );
}
