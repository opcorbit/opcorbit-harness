import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@opcorbit/plane1-cockpit-ui/styles.css';
import './styles/tokens.css';
import './styles/globals.css';
import { App } from './App';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
