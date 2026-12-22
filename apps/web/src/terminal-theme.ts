import type { ITheme } from '@xterm/xterm';

/**
 * xterm's built-in 16-colour palette is tuned for a light background: its
 * "black" and dark blue disappear on a dark terminal, which is why game output
 * looked unreadable. Each scheme gets a palette that reads on its own surface.
 */
export function xtermTheme(scheme: 'light' | 'dark'): ITheme {
  if (scheme === 'dark') {
    return {
      background: '#111418',
      foreground: '#e6e9ee',
      cursor: '#e6e9ee',
      cursorAccent: '#111418',
      selectionBackground: '#2c3e50',
      black: '#3b4048',
      red: '#e06c75',
      green: '#98c379',
      yellow: '#e5c07b',
      blue: '#61afef',
      magenta: '#c678dd',
      cyan: '#56b6c2',
      white: '#d7dae0',
      brightBlack: '#5c6370',
      brightRed: '#e06c75',
      brightGreen: '#98c379',
      brightYellow: '#e5c07b',
      brightBlue: '#61afef',
      brightMagenta: '#c678dd',
      brightCyan: '#56b6c2',
      brightWhite: '#ffffff',
    };
  }
  return {
    background: '#ffffff',
    foreground: '#24292f',
    cursor: '#24292f',
    cursorAccent: '#ffffff',
    selectionBackground: '#b6d7ff',
    black: '#24292f',
    red: '#cf222e',
    green: '#116329',
    yellow: '#633c01',
    blue: '#0969da',
    magenta: '#8250df',
    cyan: '#1b7c83',
    white: '#6e7781',
    brightBlack: '#57606a',
    brightRed: '#a40e26',
    brightGreen: '#1a7f37',
    brightYellow: '#7a4c00',
    brightBlue: '#218bff',
    brightMagenta: '#a475f9',
    brightCyan: '#3192aa',
    brightWhite: '#8c959f',
  };
}

/** The pane behind the terminal, so its padding matches the terminal. */
export function terminalSurface(scheme: 'light' | 'dark'): string {
  return scheme === 'dark' ? '#111418' : '#ffffff';
}
