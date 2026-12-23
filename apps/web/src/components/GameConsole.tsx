import '@xterm/xterm/css/xterm.css';

import {
  ActionIcon,
  Alert,
  Badge,
  Box,
  Button,
  Group,
  Stack,
  Text,
  Tooltip,
  useComputedColorScheme,
} from '@mantine/core';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal as XTerm } from '@xterm/xterm';
import { IconEraser } from '@tabler/icons-react';
import { useEffect, useRef, useState } from 'react';

import { decodeStreamFrame } from '@sett/shared';

import { terminalSurface, xtermTheme } from '../terminal-theme';

type StreamFrame =
  | { t: 'ready'; channel: number; mode: string; echo: boolean }
  | { t: 'out'; d: string }
  | { t: 'info'; d: string }
  | { t: 'error'; code: string; message: string }
  | { t: 'exit'; code: number; reason: string };

/** Why a console socket closed, in words. The codes are the server's own. */
const CONSOLE_CLOSE_REASONS: Record<number, string> = {
  4401: 'Your session ended. Sign in again to see the console.',
  4403: 'Your account cannot open this console.',
  4404: 'This server is gone.',
};

/**
 * A real terminal, not a text box beside one: output goes through xterm (so
 * the game's colour and cursor codes render), and typing goes straight into
 * the same pane. Enter sends the line over the console socket.
 */
export function GameConsole({
  gameId,
  running,
  readOnly,
  mode,
}: {
  gameId: string;
  running: boolean;
  readOnly: boolean;
  mode: string;
}) {
  const scheme = useComputedColorScheme('light');
  const containerRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<XTerm | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const socketRef = useRef<WebSocket | null>(null);
  const stateRef = useRef<'connecting' | 'live' | 'ended' | 'error'>('connecting');
  const lineRef = useRef('');
  const historyRef = useRef<string[]>([]);
  const historyAtRef = useRef<number | null>(null);
  const [state, setState] = useState<'connecting' | 'live' | 'ended' | 'error'>('connecting');
  const [notice, setNotice] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  // Only a console that takes input can be typed into; every other mode is a log.
  const canType = !readOnly && (mode === 'rcon' || mode === 'stdin');
  const canTypeRef = useRef(canType);
  canTypeRef.current = canType;

  const setConsoleState = (next: 'connecting' | 'live' | 'ended' | 'error'): void => {
    stateRef.current = next;
    setState(next);
  };

  function writeLine(text: string, kind: 'log' | 'reply' | 'info' | 'error' = 'log'): void {
    const term = termRef.current;
    if (!term) return;
    // Keep the line the person is typing at the bottom: erase it, print the
    // incoming line, then put the prompt and the typed text back.
    const editing = canTypeRef.current && stateRef.current === 'live';
    if (editing) term.write('\r\x1b[2K');
    const color =
      kind === 'reply'
        ? '\x1b[36m'
        : kind === 'error'
          ? '\x1b[31m'
          : kind === 'info'
            ? '\x1b[90m'
            : '';
    const reset = color ? '\x1b[0m' : '';
    for (const line of text.split('\n')) term.writeln(`${color}${line}${reset}`);
    if (editing) term.write(`\x1b[36m›\x1b[0m ${lineRef.current}`);
  }

  function writePrompt(): void {
    termRef.current?.write('\r\n\x1b[36m›\x1b[0m ');
  }

  function replaceLine(text: string): void {
    const term = termRef.current;
    if (!term) return;
    term.write('\r\x1b[2K\x1b[36m›\x1b[0m ');
    term.write(text);
    lineRef.current = text;
  }

  /** Keystrokes from the terminal: line editing, history, and Enter to send. */
  function handleInput(chunk: string): void {
    const term = termRef.current;
    if (!term || !canTypeRef.current || stateRef.current !== 'live') return;
    // Anything else starting with ESC is a terminal reply or an unsupported
    // key; it must never become part of a command.
    if (chunk.startsWith('\u001b')) {
      if (chunk === '\u001b[A' || chunk === '\u001b[B') {
        const history = historyRef.current;
        if (history.length === 0) return;
        const current =
          historyAtRef.current === null ? null : (history[historyAtRef.current] ?? '');
        const next =
          chunk === '\u001b[A'
            ? current === null
              ? history.length - 1
              : Math.max(0, historyAtRef.current! - 1)
            : current === null
              ? null
              : historyAtRef.current! + 1 >= history.length
                ? null
                : historyAtRef.current! + 1;
        historyAtRef.current = next;
        replaceLine(next === null ? '' : (history[next] ?? ''));
      }
      return;
    }
    for (const char of chunk) {
      if (char === '\r' || char === '\n') {
        const command = lineRef.current.trim();
        lineRef.current = '';
        historyAtRef.current = null;
        term.write('\r\n');
        if (command) {
          if (historyRef.current.at(-1) !== command) historyRef.current.push(command);
          const socket = socketRef.current;
          if (socket && socket.readyState === 1) {
            socket.send(JSON.stringify({ t: 'command', d: command }));
          } else {
            writeLine('The console is not connected.', 'error');
          }
        }
        writePrompt();
        continue;
      }
      if (char === '\u007f') {
        if (lineRef.current.length > 0) {
          lineRef.current = lineRef.current.slice(0, -1);
          term.write('\b \b');
        }
        continue;
      }
      if (char === '\u0003') {
        // Ctrl-C clears the line here; it never reaches the server process.
        lineRef.current = '';
        term.write('^C');
        writePrompt();
        continue;
      }
      if (char < ' ') continue;
      lineRef.current += char;
      term.write(char);
    }
  }

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const term = new XTerm({
      convertEol: true,
      cursorBlink: true,
      fontSize: 13,
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
      scrollback: 5000,
      theme: xtermTheme(scheme),
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(container);
    term.element?.setAttribute('aria-label', 'Game console');
    try {
      fit.fit();
    } catch {
      // A hidden tab has no size to fit.
    }
    termRef.current = term;
    fitRef.current = fit;
    const observer = new ResizeObserver(() => {
      try {
        fit.fit();
      } catch {
        // Hidden or size zero.
      }
    });
    observer.observe(container);
    const data = term.onData((chunk) => handleInput(chunk));
    term.focus();
    return () => {
      observer.disconnect();
      data.dispose();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
    // The terminal lives for the life of this pane; its handlers read refs.
  }, []);

  // The palette follows the page's colour scheme while the terminal stays open.
  useEffect(() => {
    if (termRef.current) termRef.current.options.theme = xtermTheme(scheme);
  }, [scheme]);

  useEffect(() => {
    if (!running) {
      setConsoleState('ended');
      setNotice(null);
      return;
    }
    let disposed = false;
    let retryTimer: number | undefined;
    let delay = 1000;
    let connectedBefore = false;
    setConsoleState('connecting');

    function connect(): void {
      if (disposed) return;
      const protocol = window.location.protocol === 'https:' ? 'wss' : 'ws';
      const params = new URLSearchParams({ kind: 'gamelog', gameId });
      // A reconnect shows what happens next, not the same 200 lines again.
      if (connectedBefore) params.set('tail', '0');
      const socket = new WebSocket(
        `${protocol}://${window.location.host}/api/v1/ws/stream?${params}`,
      );
      // Without this a binary frame arrives as a Blob, not an ArrayBuffer.
      socket.binaryType = 'arraybuffer';
      socketRef.current = socket;
      socket.onopen = () => {
        if (disposed) return;
        connectedBefore = true;
        writeLine('Connected. The server’s own log follows.', 'info');
      };
      socket.onmessage = (event: MessageEvent<string | ArrayBuffer>) => {
        if (disposed) return;
        if (typeof event.data === 'string') {
          let frame: StreamFrame;
          try {
            frame = JSON.parse(event.data) as StreamFrame;
          } catch {
            return;
          }
          if (frame.t === 'ready') {
            setConsoleState('live');
            setNotice(null);
            if (canTypeRef.current) writePrompt();
          } else if (frame.t === 'out') writeLine(frame.d, 'reply');
          else if (frame.t === 'info') writeLine(frame.d, 'info');
          else if (frame.t === 'error') writeLine(frame.message, 'error');
          else if (frame.t === 'exit') {
            setConsoleState('ended');
            writeLine('The console closed.', 'info');
          }
          return;
        }
        if (event.data instanceof ArrayBuffer) {
          try {
            const { data } = decodeStreamFrame(new Uint8Array(event.data));
            const text = new TextDecoder().decode(data).replace(/\r?\n$/, '');
            if (text) writeLine(text);
          } catch {
            // A frame that is not a stream frame is ignored.
          }
        }
      };
      socket.onclose = (event: CloseEvent) => {
        if (disposed) return;
        if (socketRef.current === socket) socketRef.current = null;
        if (event.code === 1000) {
          setConsoleState('ended');
          return;
        }
        const reason = CONSOLE_CLOSE_REASONS[event.code];
        if (reason) {
          setConsoleState('error');
          setNotice(reason);
          writeLine(reason, 'error');
          return;
        }
        setNotice('The console connection dropped. Reconnecting…');
        setConsoleState('connecting');
        writeLine('The console connection dropped. Reconnecting…', 'info');
        retryTimer = window.setTimeout(connect, delay);
        delay = Math.min(delay * 2, 15_000);
      };
    }

    connect();
    return () => {
      disposed = true;
      window.clearTimeout(retryTimer);
      socketRef.current?.close();
      socketRef.current = null;
    };
    // `attempt` is only here so "Try again" can start the effect over.
  }, [gameId, running, attempt]);

  return (
    <Stack gap="xs">
      <Group justify="space-between">
        <Text size="sm" fw={600}>
          Console
        </Text>
        <Group gap="xs">
          <Badge variant="light" color={state === 'live' ? 'green' : 'gray'}>
            {state === 'live'
              ? canType
                ? 'Live console'
                : 'Read-only log'
              : state === 'connecting'
                ? 'Connecting…'
                : 'Offline'}
          </Badge>
          <Tooltip label="Clear this pane (the server keeps its own log)">
            <ActionIcon
              variant="subtle"
              size="sm"
              aria-label="Clear the console"
              onClick={() => {
                lineRef.current = '';
                termRef.current?.clear();
                if (canType && stateRef.current === 'live') writePrompt();
              }}
            >
              <IconEraser size={16} />
            </ActionIcon>
          </Tooltip>
        </Group>
      </Group>
      {notice && state !== 'live' ? (
        <Alert
          color={state === 'error' ? 'yellow' : 'blue'}
          title={state === 'error' ? 'Console unavailable' : undefined}
        >
          {notice}
          {state === 'error' && running ? (
            <Button
              size="compact-xs"
              variant="default"
              ml="xs"
              onClick={() => setAttempt((n) => n + 1)}
            >
              Try again
            </Button>
          ) : null}
        </Alert>
      ) : null}
      <Box
        ref={containerRef}
        onClick={() => termRef.current?.focus()}
        style={{
          background: terminalSurface(scheme),
          borderRadius: 8,
          padding: 8,
          height: 'clamp(300px, 55vh, 560px)',
          overflow: 'hidden',
        }}
      />
      <Text size="xs" c="dimmed">
        {canType
          ? 'Type in the console and press Enter. The up and down arrows repeat an earlier command.'
          : 'This game has no interactive console here; its output follows live.'}
      </Text>
    </Stack>
  );
}
