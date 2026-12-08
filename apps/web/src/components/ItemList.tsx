import type { ReactNode } from 'react';

/**
 * A list that belongs to the Settings row above it (Backups, Passkeys). Each
 * item has a small icon tile, a first line that says what it is, a second
 * line with its details, and its own keys at the right.
 */
export function ItemList({ children, label }: { children: ReactNode; label: string }) {
  return (
    <ul className="item-list" aria-label={label}>
      {children}
    </ul>
  );
}

export function ItemLines({ title, detail }: { title: ReactNode; detail?: ReactNode }) {
  return (
    <div className="min-w-0 flex-1 flex flex-col gap-0.5">
      <div className="item-title">{title}</div>
      {detail && <div className="item-detail">{detail}</div>}
    </div>
  );
}

export function ListItem({
  icon,
  title,
  detail,
  actions,
  accent = false,
  titleAttr,
  main,
}: {
  icon: ReactNode;
  title?: ReactNode;
  /** Replaces the two lines, for example with a field to rename the item. */
  main?: ReactNode;
  detail?: ReactNode;
  actions?: ReactNode;
  accent?: boolean;
  titleAttr?: string;
}) {
  return (
    <li className="item-row">
      <span className={`item-tile ${accent ? 'accent' : ''}`} aria-hidden="true">
        {icon}
      </span>
      <div className="item-body">
        <div className="item-main min-w-0 flex-1" title={titleAttr}>
          {main ?? <ItemLines title={title} detail={detail} />}
        </div>
        {actions && <div className="item-keys flex items-center gap-1.5 shrink-0">{actions}</div>}
      </div>
    </li>
  );
}

const stroke = {
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 2,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
  className: 'w-4 h-4',
};

export const ListIcons = {
  box: (
    <svg {...stroke}>
      <path d="M21 8v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V8" />
      <path d="M1 3h22v5H1z" />
      <path d="M10 12h4" />
    </svg>
  ),
  clock: (
    <svg {...stroke}>
      <circle cx="12" cy="12" r="9" />
      <path d="M12 7v5l3 2" />
    </svg>
  ),
  undo: (
    <svg {...stroke}>
      <path d="M3 7v6h6" />
      <path d="M21 17a9 9 0 0 0-15-6.7L3 13" />
    </svg>
  ),
  download: (
    <svg {...stroke}>
      <path d="M12 4v12" />
      <path d="m6 11 6 6 6-6" />
      <path d="M5 20h14" />
    </svg>
  ),
  key: (
    <svg {...stroke}>
      <circle cx="7.5" cy="15.5" r="4.5" />
      <path d="m21 2-9.6 9.6" />
      <path d="m15.5 7.5 3 3L22 7l-3-3" />
    </svg>
  ),
  pencil: (
    <svg {...stroke}>
      <path d="M17 3a2.8 2.8 0 0 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />
    </svg>
  ),
};
