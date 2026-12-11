import {createRoot} from 'react-dom/client';
import App from './App.tsx';
import './index.css';

// Inject session token into every API call (auth middleware on the server requires it).
const _fetch = window.fetch.bind(window);
window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
  try {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.includes('/api/')) {
      const token = localStorage.getItem('zima_auth_token') || localStorage.getItem('zima_session_token') || localStorage.getItem('zima-session') || '';
      if (token) {
        const headers = new Headers(init?.headers || (input instanceof Request ? input.headers : undefined));
        if (!headers.has('x-zima-session')) headers.set('x-zima-session', token);
        return _fetch(input, { ...init, headers });
      }
    }
  } catch { /* fall through to plain fetch */ }
  return _fetch(input, init);
};

createRoot(document.getElementById('root')!).render(<App />);
