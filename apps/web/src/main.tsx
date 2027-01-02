import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource-variable/dm-sans/opsz.css';
import './styles/theme.css';
import './styles/glow.css';
import { App } from './App';

// Block pinch-to-zoom on iOS Safari / PWA (which ignores viewport user-scalable=no).
const stopPinch = (e: Event) => e.preventDefault();
document.addEventListener('gesturestart', stopPinch, { passive: false });
document.addEventListener('gesturechange', stopPinch, { passive: false });
document.addEventListener('gestureend', stopPinch, { passive: false });
document.addEventListener(
  'touchmove',
  (e) => {
    if (e.touches.length > 1) e.preventDefault();
  },
  { passive: false },
);

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  });
}
