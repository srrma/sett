import { wsEventSchema, type WsEvent } from '@hearth/shared';
import { useEffect, useRef, useState } from 'react';

export type EventBusState = 'connecting' | 'live' | 'disconnected';

/**
 * One socket to the browser event bus. The server sends every frame with a
 * monotonic `seq`; a gap on the unfiltered stream means this page missed
 * something and should refetch rather than trust what it has.
 */
export function useEventBus(
  options: {
    topics?: string[] | null;
    enabled?: boolean;
    onEvent?: (event: WsEvent) => void;
    onGap?: () => void;
  } = {},
): EventBusState {
  const { topics = null, enabled = true } = options;
  const onEventRef = useRef(options.onEvent);
  onEventRef.current = options.onEvent;
  const onGapRef = useRef(options.onGap);
  onGapRef.current = options.onGap;
  const topicKey = topics === null ? '' : JSON.stringify([...topics].sort());
  const [state, setState] = useState<EventBusState>('connecting');

  useEffect(() => {
    if (!enabled) return;
    let disposed = false;
    let socket: WebSocket | null = null;
    let timer: number | null = null;
    let lastSeq: number | null = null;

    const connect = () => {
      if (disposed) return;
      setState('connecting');
      const protocol = window.location.protocol === 'https:' ? 'wss' : 'ws';
      const ws = new WebSocket(`${protocol}://${window.location.host}/api/v1/ws/events`);
      socket = ws;

      ws.onopen = () => {
        if (disposed) return;
        setState('live');
        if (topics !== null) {
          ws.send(JSON.stringify({ type: 'subscribe', topics }));
        }
      };

      ws.onmessage = (event: MessageEvent<string>) => {
        if (disposed || typeof event.data !== 'string') return;
        let parsed: unknown;
        try {
          parsed = JSON.parse(event.data);
        } catch {
          return;
        }
        const result = wsEventSchema.safeParse(parsed);
        if (!result.success) return;
        const frame = result.data;
        if (frame.type === 'hello') {
          // The counter is one for the whole server, so a first frame that is
          // ahead of the last one seen means this page was deaf in between,
          // on a filtered stream as much as on the full one.
          if (lastSeq !== null && frame.seq > lastSeq) {
            onGapRef.current?.();
          }
          lastSeq = frame.seq;
          return;
        }
        if (lastSeq !== null && frame.seq > lastSeq + 1 && topics === null) {
          onGapRef.current?.();
        }
        lastSeq = Math.max(lastSeq ?? 0, frame.seq);
        onEventRef.current?.(frame);
      };

      ws.onclose = (event) => {
        if (disposed) return;
        setState('disconnected');
        // A refused sign-in or origin never becomes allowed by retrying.
        if (event.code === 4401 || event.code === 4403) return;
        timer = window.setTimeout(connect, 3000);
      };

      ws.onerror = () => {
        // `close` follows and carries the retry.
      };
    };

    connect();
    return () => {
      disposed = true;
      if (timer !== null) window.clearTimeout(timer);
      socket?.close();
    };
    // `topics` is represented by its stable sorted key.
  }, [enabled, topicKey]);

  return state;
}
