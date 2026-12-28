import type { ReactNode } from 'react';
import type { PublicUser } from '../lib/api';
import { playClick } from '../lib/sound';
import { AuthBrand } from './AuthScreen';
import './connect.css';

export function ConnectionPage({ user, children }: { user: PublicUser; children: ReactNode }) {
  return (
    <main className="connect-page">
      <article className="connect-card">
        <header>
          <AuthBrand />
          <div className="connect-account">
            Signed in as <bdi>{user.displayName}</bdi>
          </div>
        </header>
        {children}
      </article>
    </main>
  );
}

export function ShowAll({
  controls,
  expanded,
  toggle,
  children,
}: {
  controls: string;
  expanded: boolean;
  toggle: (open: boolean) => void;
  children: ReactNode;
}) {
  return (
    <button
      className="connect-reveal"
      aria-expanded={expanded}
      aria-controls={controls}
      onClick={() => {
        playClick(320);
        toggle(!expanded);
      }}
    >
      {children}
      <svg
        aria-hidden="true"
        width="14"
        height="14"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="m6 9 6 6 6-6" />
      </svg>
    </button>
  );
}
