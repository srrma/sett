import type { WsEvent } from '@hearth/shared';

export type EventPayload = WsEvent extends infer T
  ? T extends WsEvent
    ? Omit<T, 'seq'>
    : never
  : never;

export type EventSubscription = { topics: string[] | null };

export type EventBus = {
  /** Add a monotonic sequence number and deliver to matching subscribers. */
  publish(event: EventPayload): WsEvent;
  hello(): WsEvent;
  subscribe(topics: string[] | null, send: (event: WsEvent) => void): () => void;
  subscriberCount(): number;
};

function topicOf(event: EventPayload): string {
  return event.type === 'host.metrics' ? 'hostmetrics' : event.type;
}

function wants(topics: string[] | null, event: EventPayload): boolean {
  if (topics === null) return event.type !== 'host.metrics';
  const topic = topicOf(event);
  return topics.includes(topic) || topics.includes(event.type);
}

/**
 * The browser event bus keeps one sequence counter for every socket, so a gap
 * on one page is a reliable sign to refetch. Subscribers are plain callbacks:
 * a closed socket unsubscribes itself.
 */
export function createEventBus(now: () => number = Date.now): EventBus {
  // One global counter; `hello` reports the current value without consuming a
  // number so another page connecting does not look like a missed event.
  let seq = 1;
  const subscribers = new Set<{ topics: string[] | null; send: (event: WsEvent) => void }>();

  return {
    publish(payload) {
      seq += 1;
      const event = { ...payload, seq } as WsEvent;
      for (const subscriber of subscribers) {
        if (wants(subscriber.topics, payload)) {
          try {
            subscriber.send(event);
          } catch {
            // A dead socket is removed by its close handler; one failure must
            // not stop the rest from hearing the event.
          }
        }
      }
      return event;
    },

    hello() {
      return { type: 'hello', seq, serverTime: now() };
    },

    subscribe(topics, send) {
      const subscriber = { topics, send };
      subscribers.add(subscriber);
      return () => subscribers.delete(subscriber);
    },

    subscriberCount() {
      return subscribers.size;
    },
  };
}
