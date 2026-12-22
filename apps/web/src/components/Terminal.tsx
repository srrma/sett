import '@xterm/xterm/css/xterm.css';

import {
  Box,
  Button,
  Group,
  Loader,
  Modal,
  Stack,
  Text,
  TextInput,
  useComputedColorScheme,
} from '@mantine/core';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { Terminal as XTerm } from '@xterm/xterm';
import { decodeStreamFrame, streamServerFrameSchema } from '@hearth/shared';
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';

import { terminalSurface, xtermTheme } from '../terminal-theme';

type TerminalState =
  | { kind: 'connecting' }
  | { kind: 'live' }
  | { kind: 'stopped' }
  | { kind: 'ended' }
  | { kind: 'error'; message: string }
  | { kind: 'disconnected'; message: string };

/**
 * Owns the xterm instance and one stream socket. Reconnection is explicit:
 * the overlay explains what happened and offers a button, rather than looping
 * forever behind the user's back.
 */
export function Terminal({
  hostId,
  appId,
  mode = 'exec',
  running = true,
  label = 'App shell',
}: {
  hostId: string;
  appId: string;
  mode?: 'exec' | 'attach';
  running?: boolean;
  label?: string;
}) {
  const scheme = useComputedColorScheme('light');
  const containerRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<XTerm | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const socketRef = useRef<WebSocket | null>(null);
  const readyRef = useRef(false);
  const [state, setState] = useState<TerminalState>({ kind: 'connecting' });
  const [attempt, setAttempt] = useState(0);
  const [pendingCtrl, setPendingCtrl] = useState<string | null>(null);
  const [input, setInput] = useState('');
  const [history, setHistory] = useState<string[]>([]);
  const [historyIndex, setHistoryIndex] = useState<number | null>(null);

  function sendJson(frame: Record<string, unknown>): void {
    const socket = socketRef.current;
    if (socket && socket.readyState === 1) socket.send(JSON.stringify(frame));
  }

  function sendResize(): void {
    const term = termRef.current;
    if (!term || !readyRef.current) return;
    sendJson({ t: 'resize', cols: term.cols, rows: term.rows });
  }

  function sendInput(data: string, confirmed = false): void {
    if (!data) return;
    if (mode === 'attach' && !confirmed && data.includes('\u0003')) {
      setPendingCtrl(data);
      return;
    }
    sendJson({ t: 'in', d: data, ...(confirmed ? { confirm: true } : {}) });
  }

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const term = new XTerm({
      fontSize: 14,
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
      cursorBlink: true,
      scrollback: 2000,
      theme: xtermTheme(scheme),
      convertEol: true,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.loadAddon(new WebLinksAddon());
    term.open(container);
    term.element?.setAttribute('role', 'application');
    term.element?.setAttribute('aria-label', label);
    termRef.current = term;
    fitRef.current = fit;
    const fitNow = () => {
      try {
        fit.fit();
      } catch {
        // Hidden tabs have no size to fit.
      }
    };
    fitNow();

    const dataDisposable = term.onData((data) => {
      if (mode === 'attach' && data.includes('\u0003')) {
        setPendingCtrl(data);
        return;
      }
      const socket = socketRef.current;
      if (socket && socket.readyState === 1) socket.send(JSON.stringify({ t: 'in', d: data }));
    });

    const observer = new ResizeObserver(() => {
      fitNow();
      sendResize();
    });
    observer.observe(container);
    const onWindowResize = () => {
      fitNow();
      sendResize();
    };
    window.addEventListener('resize', onWindowResize);

    return () => {
      window.removeEventListener('resize', onWindowResize);
      observer.disconnect();
      dataDisposable.dispose();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
    // The terminal instance is rebuilt only if the pane is reused for another app.
  }, [hostId, appId, label, mode]);

  useEffect(() => {
    if (termRef.current) termRef.current.options.theme = xtermTheme(scheme);
  }, [scheme]);

  useEffect(() => {
    if (!running) {
      readyRef.current = false;
      setState({ kind: 'stopped' });
      return;
    }
    let disposed = false;
    let sawCloseFrame = false;
    setState({ kind: 'connecting' });
    readyRef.current = false;

    const protocol = window.location.protocol === 'https:' ? 'wss' : 'ws';
    const params = new URLSearchParams({
      kind: 'terminal',
      hostId,
      appId,
      mode,
    });
    const ws = new WebSocket(`${protocol}://${window.location.host}/api/v1/ws/stream?${params}`);
    ws.binaryType = 'arraybuffer';
    socketRef.current = ws;

    ws.onopen = () => {
      if (disposed) return;
      // Wait for `ready`; the shell is still opening on the machine until then.
    };

    ws.onmessage = (event: MessageEvent<ArrayBuffer | string>) => {
      if (disposed) return;
      if (typeof event.data === 'string') {
        let parsed: unknown;
        try {
          parsed = JSON.parse(event.data);
        } catch {
          return;
        }
        const result = streamServerFrameSchema.safeParse(parsed);
        if (!result.success) return;
        const frame = result.data;
        const term = termRef.current;
        if (frame.t === 'ready') {
          readyRef.current = true;
          setState({ kind: 'live' });
          try {
            fitRef.current?.fit();
          } catch {
            // no size yet
          }
          sendResize();
          term?.focus();
        } else if (frame.t === 'info') {
          term?.writeln(`\r\n\x1b[2m${frame.d}\x1b[0m`);
        } else if (frame.t === 'out') {
          term?.write(frame.d);
        } else if (frame.t === 'error') {
          sawCloseFrame = true;
          setState({ kind: 'error', message: frame.message });
        } else if (frame.t === 'exit') {
          sawCloseFrame = true;
          setState({ kind: 'ended' });
        }
        return;
      }
      if (event.data instanceof ArrayBuffer) {
        if (event.data.byteLength < 4) return;
        try {
          const frame = decodeStreamFrame(new Uint8Array(event.data));
          if (frame.channelId === 1 || frame.channelId === 2) {
            termRef.current?.write(frame.data);
          }
        } catch {
          // ignore a malformed binary frame
        }
      }
    };

    ws.onerror = () => {
      // The close handler reports the state.
    };

    ws.onclose = (event) => {
      if (disposed) return;
      readyRef.current = false;
      if (!sawCloseFrame) {
        if (event.code === 4401) {
          setState({ kind: 'error', message: 'Sign in again to open a shell.' });
        } else if (event.code === 4403) {
          setState({ kind: 'error', message: 'Your account cannot open a shell on this app.' });
        } else if (event.code === 4404) {
          setState({ kind: 'error', message: 'That app is no longer here.' });
        } else {
          setState({
            kind: 'disconnected',
            message: 'The connection dropped. The shell may still be running.',
          });
        }
      }
    };

    return () => {
      disposed = true;
      readyRef.current = false;
      if (socketRef.current === ws) socketRef.current = null;
      ws.close();
    };
    // sendResize reads refs, so it does not belong in the dependency list.
  }, [hostId, appId, mode, running, attempt]);

  function submitInput(event: FormEvent): void {
    event.preventDefault();
    const command = input;
    if (!command.trim()) return;
    if (command.includes('\u0003')) {
      setPendingCtrl(`${command}\n`);
    } else {
      sendJson({ t: 'command', d: command });
    }
    setHistory((entries) => [...entries.slice(-49), command]);
    setHistoryIndex(null);
    setInput('');
  }

  function recallHistory(event: KeyboardEvent<HTMLInputElement>): void {
    if (event.key !== 'ArrowUp' || history.length === 0) return;
    event.preventDefault();
    const next = historyIndex === null ? history.length - 1 : Math.max(0, historyIndex - 1);
    setHistoryIndex(next);
    setInput(history[next] ?? '');
  }

  function confirmCtrl(): void {
    if (pendingCtrl !== null) sendInput(pendingCtrl, true);
    setPendingCtrl(null);
  }

  function cancelCtrl(): void {
    if (pendingCtrl !== null) {
      const cleaned = pendingCtrl.split('\u0003').join('');
      if (cleaned) sendJson({ t: 'in', d: cleaned });
    }
    setPendingCtrl(null);
  }

  const overlay =
    state.kind === 'live' ? null : (
      <Box
        style={{
          position: 'absolute',
          inset: 0,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          background: 'rgba(17, 20, 24, 0.72)',
          color: '#e6e9ee',
          padding: 16,
          textAlign: 'center',
        }}
      >
        <Stack gap="xs" align="center" maw={360}>
          {state.kind === 'connecting' ? (
            <>
              <Loader role="status" size="sm" color="gray" aria-label="Connecting" />
              <Text size="sm">Connecting…</Text>
            </>
          ) : null}
          {state.kind === 'stopped' ? (
            <Text size="sm">Not connected: the app is stopped.</Text>
          ) : null}
          {state.kind === 'ended' ? <Text size="sm">The shell ended.</Text> : null}
          {state.kind === 'error' ? <Text size="sm">{state.message}</Text> : null}
          {state.kind === 'disconnected' ? <Text size="sm">{state.message}</Text> : null}
          {state.kind !== 'connecting' && state.kind !== 'stopped' ? (
            <Button size="xs" variant="light" onClick={() => setAttempt((value) => value + 1)}>
              Reconnect
            </Button>
          ) : null}
        </Stack>
      </Box>
    );

  return (
    <Stack gap="xs">
      <Box
        style={{
          position: 'relative',
          height: 'clamp(280px, 60vh, 640px)',
          background: terminalSurface(scheme),
          borderRadius: 8,
          padding: 8,
          overflow: 'hidden',
        }}
      >
        <Box ref={containerRef} style={{ width: '100%', height: '100%' }} />
        {overlay}
      </Box>
      <Text size="xs" c="dimmed">
        Type in the terminal, or use the command row below.
      </Text>
      <Group gap="xs" wrap="nowrap" component="form" onSubmit={submitInput}>
        <TextInput
          style={{ flex: 1 }}
          value={input}
          onChange={(event) => setInput(event.currentTarget.value)}
          onKeyDown={recallHistory}
          placeholder="Type a command and press Enter"
          aria-label={`${label} command input`}
          disabled={state.kind !== 'live'}
        />
        <Button type="submit" disabled={state.kind !== 'live' || !input.trim()}>
          Send
        </Button>
      </Group>
      <span
        style={{
          position: 'absolute',
          width: 1,
          height: 1,
          overflow: 'hidden',
          clip: 'rect(0 0 0 0)',
          whiteSpace: 'nowrap',
        }}
      >
        Interactive terminal for the app. Output is shown above; the command row below can be used
        without the keyboard.
      </span>

      <Modal
        closeButtonProps={{ 'aria-label': 'Close' }}
        opened={pendingCtrl !== null}
        onClose={cancelCtrl}
        title="Send Ctrl-C?"
      >
        <Text size="sm">
          Ctrl-C can stop the program running inside this container. Send it only if you mean to
          interrupt it now.
        </Text>
        <Group justify="flex-end" mt="lg">
          <Button variant="default" onClick={cancelCtrl}>
            Do not send
          </Button>
          <Button color="red" onClick={confirmCtrl}>
            Send Ctrl-C
          </Button>
        </Group>
      </Modal>
    </Stack>
  );
}
