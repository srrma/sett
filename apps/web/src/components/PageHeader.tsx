import { Group } from '@mantine/core';
import type { ReactNode } from 'react';

/** The one heading block every page starts with. */
export function PageHeader({
  eyebrow,
  title,
  lede,
  actions,
}: {
  eyebrow?: string;
  title: string;
  lede?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div className="sett-page-head">
      <div>
        {eyebrow ? (
          <div
            style={{
              fontSize: 11,
              fontWeight: 650,
              letterSpacing: '0.09em',
              textTransform: 'uppercase',
              color: 'var(--sett-accent)',
              marginBottom: 4,
            }}
          >
            {eyebrow}
          </div>
        ) : null}
        <h1 className="sett-page-title">{title}</h1>
        {lede ? <div className="sett-page-lede">{lede}</div> : null}
      </div>
      {actions ? (
        <Group gap="xs" wrap="wrap">
          {actions}
        </Group>
      ) : null}
    </div>
  );
}
