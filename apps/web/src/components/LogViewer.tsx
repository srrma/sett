import { Badge, Box, Group, Text } from '@mantine/core';
import { useEffect, useRef, useState } from 'react';

import { stripAnsi } from '../format';

type Line = { stream: 'stdout' | 'stderr'; text: string };

/**
 * Live output over the stream socket. The first four bytes of a binary frame
 * are the channel id: 1 is normal output, 2 is the error stream. A text frame
 * is a control message (ready, exit, error).
 */
export function LogViewer({
  hostId,
  appId,
  running,
}: {
  hostId: string;
  appId: string;
  running: boolean;
}) {
  const [lines, setLines] = useState<Line[]>([]);
  const [state, setState] = useState('Connecting…');
  const endRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setLines([]);
    if (!running) {
      setState('Not connected: the app is stopped');
      return;
    }

    const protocol = window.location.protocol === 'https:' ? 'wss' : 'ws';
    const url = `${protocol}://${window.location.host}/api/v1/ws/stream?kind=logs&hostId=${encodeURIComponent(hostId)}&appId=${encodeURIComponent(appId)}&tail=200`;
    const socket = new WebSocket(url);
    socket.binaryType = 'arraybuffer';
    setState('Connecting…');

    socket.onmessage = (event: MessageEvent<ArrayBuffer | string>) => {
      if (typeof event.data === 'string') {
        let frame: { t?: string; message?: string; d?: string };
        try {
          frame = JSON.parse(event.data) as typeof frame;
        } catch {
          return;
        }
        if (frame.t === 'ready') setState('Live');
        if (frame.t === 'error') setState(frame.message ?? 'That app stopped answering');
        if (frame.t === 'info' && frame.d)
          setLines((before) => [...before, { stream: 'stdout', text: frame.d as string }]);
        if (frame.t === 'exit') setState('Output ended');
        return;
      }
      const bytes = new Uint8Array(event.data);
      // The channel header is four bytes; an empty line is a valid frame.
      if (bytes.length < 4) return;
      const channel = new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, true);
      const text = stripAnsi(new TextDecoder().decode(bytes.subarray(4)));
      setLines((before) =>
        [
          ...before,
          { stream: channel === 2 ? ('stderr' as const) : ('stdout' as const), text },
        ].slice(-5000),
      );
    };
    socket.onerror = () => setState('The connection dropped');
    socket.onclose = (event) => {
      if (event.code === 4401) setState('Sign in again to see live output');
      else if (event.code === 4404) setState('That app is gone');
      else setState((current) => (current === 'Live' ? 'Output ended' : current));
    };

    return () => socket.close();
  }, [hostId, appId, running]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ block: 'end' });
  }, [lines]);

  return (
    <Box>
      <Group justify="space-between" mb="xs">
        <Badge variant="light" color={state === 'Live' ? 'green' : 'gray'}>
          {state}
        </Badge>
        <Text size="xs" c="dimmed">
          Showing recent output only
        </Text>
      </Group>
      <Box
        style={{
          background: '#111418',
          borderRadius: 8,
          height: 420,
          overflowY: 'auto',
          padding: 12,
        }}
        aria-label="Live app output"
      >
        {lines.length === 0 ? (
          <Text size="sm" style={{ color: '#aab2bd', fontFamily: 'monospace' }}>
            {running ? 'Waiting for output…' : 'Start the app to see its output.'}
          </Text>
        ) : (
          <pre style={{ margin: 0, fontFamily: 'ui-monospace, monospace', fontSize: 13 }}>
            {lines.map((line, index) => (
              <div
                key={index}
                style={{
                  color: line.stream === 'stderr' ? '#ffb4b4' : '#e6e9ee',
                  whiteSpace: 'pre-wrap',
                }}
              >
                {line.text}
              </div>
            ))}
          </pre>
        )}
        <div ref={endRef} />
      </Box>
    </Box>
  );
}
