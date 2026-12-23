import '@mantine/core/styles.css';
import '@mantine/notifications/styles.css';

import './theme.css';

import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';

import { App } from './App';

// A new build replaces the hashed chunks; an old tab that asks for one gets a
// single reload instead of a failed import.
window.addEventListener('vite:preloadError', () => {
  if (window.sessionStorage.getItem('sett.chunk-reload')) return;
  window.sessionStorage.setItem('sett.chunk-reload', '1');
  window.location.reload();
});

const container = document.querySelector('#app');
if (container) {
  createRoot(container).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}
