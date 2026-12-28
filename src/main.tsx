import {createRoot} from 'react-dom/client';
import App from './App.tsx';
import './index.css';

// Session auth is an HttpOnly cookie set by /api/auth/login; nothing is stored in localStorage anymore.
// Remove tokens left behind by older builds.
try {
  localStorage.removeItem('zima_auth_token');
  localStorage.removeItem('zima_session_token');
  localStorage.removeItem('zima-session');
} catch { /* storage unavailable */ }

createRoot(document.getElementById('root')!).render(<App />);
