import { useId } from 'react';

/**
 * The Sett mark: one mound, three tunnel entrances of different sizes. A sett
 * is a badger's underground home with many ways in - the same picture as one
 * hub over many machines. No letters, and it still reads at 16px.
 */
export function Logo({ size = 30 }: { size?: number }) {
  const gradient = useId();
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 96 96"
      role="img"
      aria-label="Sett"
      focusable="false"
      style={{ flex: 'none', display: 'block' }}
    >
      <defs>
        <linearGradient
          id={gradient}
          x1="18"
          y1="10"
          x2="84"
          y2="88"
          gradientUnits="userSpaceOnUse"
        >
          <stop offset="0" stopColor="#ffa94d" />
          <stop offset="1" stopColor="#e8590c" />
        </linearGradient>
      </defs>
      <rect width="96" height="96" rx="22" fill="#211b15" />
      <path
        d="M12 80C12 45 28 17 50 17c20 0 34 23 37 41 2 10 0 22 0 22H12Z"
        fill={`url(#${gradient})`}
      />
      <path d="M26 80v-8a5.5 5.5 0 0 1 11 0v8Z" fill="#211b15" />
      <path d="M44 80V62a9.5 9.5 0 0 1 19 0v18Z" fill="#211b15" />
      <path d="M70 80v-5a4 4 0 0 1 8 0v5Z" fill="#211b15" />
    </svg>
  );
}
