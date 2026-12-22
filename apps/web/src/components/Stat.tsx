import type { ReactNode } from 'react';

/**
 * One number in the overview strip: a label, the figure, and a quiet note that
 * says what it is counting or why it is grey.
 */
export function Stat({
  label,
  value,
  note,
  icon,
  tone,
  onClick,
}: {
  label: string;
  value: ReactNode;
  note?: ReactNode;
  icon?: ReactNode;
  tone?: 'ok' | 'warn' | 'bad' | 'idle';
  onClick?: () => void;
}) {
  const color =
    tone === 'ok'
      ? 'var(--hearth-ok)'
      : tone === 'warn'
        ? 'var(--hearth-warn)'
        : tone === 'bad'
          ? 'var(--hearth-bad)'
          : tone === 'idle'
            ? 'var(--hearth-idle)'
            : undefined;
  return (
    <div
      className="hearth-card"
      style={{ padding: 14, cursor: onClick ? 'pointer' : undefined }}
      onClick={onClick}
      role={onClick ? 'button' : undefined}
      tabIndex={onClick ? 0 : undefined}
      onKeyDown={
        onClick
          ? (event) => {
              if (event.key === 'Enter' || event.key === ' ') onClick();
            }
          : undefined
      }
    >
      <div className="hearth-kpi-label">
        {icon}
        {label}
      </div>
      <div className="hearth-kpi-value" style={{ marginTop: 6, color }}>
        {value}
      </div>
      {note ? <div className="hearth-kpi-note" style={{ marginTop: 2 }}>{note}</div> : null}
    </div>
  );
}
