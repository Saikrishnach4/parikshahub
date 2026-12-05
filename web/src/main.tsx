import { createRoot } from 'react-dom/client';
import { BrowserRouter, Link, Navigate, Route, Routes, useNavigate } from 'react-router-dom';
import { getSession, saveSession } from './api';
import { LoginPage } from './pages/Login';
import { CandidatePage } from './pages/Candidate';
import { ControllerPage } from './pages/Controller';
import { ExpertPage } from './pages/Expert';
import { ReviewerPage } from './pages/Reviewer';
import { HelpdeskPage } from './pages/Helpdesk';
import { DepartmentPage } from './pages/Department';
import { HubPage } from './pages/Hub';
import { VerifyPage } from './pages/Verify';
import { ResultPage } from './pages/Result';
import './style.css';

const home: Record<string, string> = {
  candidate: '/candidate',
  controller: '/controller',
  expert: '/expert',
  reviewer: '/reviewer',
  helpdesk: '/helpdesk',
  department: '/department',
  hub: '/hub',
};

function Header() {
  const session = getSession();
  const navigate = useNavigate();
  return (
    <header>
      <Link to="/">ParikshaHub</Link>
      <nav>
        <Link to="/result">Result lookup</Link>
        {session ? (
          <>
            <span>
              {session.role}: {session.rollNo ?? session.userId}
            </span>
            <button
              onClick={() => {
                saveSession(null);
                navigate('/');
              }}
            >
              Log out
            </button>
          </>
        ) : (
          <Link to="/login">Log in</Link>
        )}
      </nav>
    </header>
  );
}

function Home() {
  const session = getSession();
  return <Navigate to={session ? home[session.role] ?? '/login' : '/login'} replace />;
}

function App() {
  return (
    <BrowserRouter>
      <Header />
      <main>
        <Routes>
          <Route path="/" element={<Home />} />
          <Route path="/login" element={<LoginPage />} />
          <Route path="/candidate" element={<CandidatePage />} />
          <Route path="/controller" element={<ControllerPage />} />
          <Route path="/expert" element={<ExpertPage />} />
          <Route path="/reviewer" element={<ReviewerPage />} />
          <Route path="/helpdesk" element={<HelpdeskPage />} />
          <Route path="/department" element={<DepartmentPage />} />
          <Route path="/hub" element={<HubPage />} />
          <Route path="/verify/:cardId" element={<VerifyPage />} />
          <Route path="/result" element={<ResultPage />} />
        </Routes>
      </main>
    </BrowserRouter>
  );
}

createRoot(document.getElementById('root')!).render(<App />);
