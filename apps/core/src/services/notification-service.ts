import { eq } from 'drizzle-orm';
import nodemailer from 'nodemailer';

import type {
  CreateNotificationRequest,
  Notification,
  NotificationDelivery,
  NotificationMessage,
  UpdateNotificationRequest,
} from '@hearth/shared';

import type { AppDatabase } from '../db/index.js';
import { notifications } from '../db/schema.js';
import { newId } from '../ids.js';
import { decryptSecret, encryptSecret } from '../security/secrets.js';
import { writeAudit } from './audit-service.js';

export type NotificationKind = Notification['kind'];

export type NotificationMeta = { userId?: string; ip?: string };

export type NotificationService = {
  list(): Notification[];
  create(input: CreateNotificationRequest, meta?: NotificationMeta): Notification;
  update(id: string, input: UpdateNotificationRequest, meta?: NotificationMeta): Notification;
  remove(id: string, meta?: NotificationMeta): void;
  /** Send one message through every channel and report each result. */
  send(message: NotificationMessage): Promise<NotificationDelivery[]>;
  /** Send through one channel, for the page's Test button. */
  test(id: string, meta?: NotificationMeta): Promise<NotificationDelivery>;
};

export class NotificationNotFound extends Error {
  constructor() {
    super('That notification channel is not here. It may have been removed.');
    this.name = 'NotificationNotFound';
  }
}

export class NotificationInvalid extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NotificationInvalid';
  }
}

/** Fields each kind needs, and which of them are secrets (never sent back). */
export const NOTIFICATION_FIELDS: Record<
  NotificationKind,
  { key: string; label: string; secret?: boolean; required?: boolean; placeholder?: string }[]
> = {
  ntfy: [
    {
      key: 'url',
      label: 'Topic URL',
      secret: true,
      required: true,
      placeholder: 'https://ntfy.sh/my-hearth-topic',
    },
  ],
  discord: [
    {
      key: 'url',
      label: 'Webhook URL',
      secret: true,
      required: true,
      placeholder: 'https://discord.com/api/webhooks/…',
    },
  ],
  slack: [
    {
      key: 'url',
      label: 'Webhook URL',
      secret: true,
      required: true,
      placeholder: 'https://hooks.slack.com/services/…',
    },
  ],
  webhook: [
    {
      key: 'url',
      label: 'URL',
      secret: true,
      required: true,
      placeholder: 'https://example.lan/hooks/hearth',
    },
  ],
  smtp: [
    { key: 'host', label: 'Mail server', required: true, placeholder: 'smtp.example.lan' },
    { key: 'port', label: 'Port', placeholder: '587' },
    { key: 'from', label: 'From address', required: true, placeholder: 'hearth@example.lan' },
    { key: 'to', label: 'To address', required: true, placeholder: 'you@example.lan' },
    { key: 'user', label: 'User name' },
    { key: 'pass', label: 'Password', secret: true },
  ],
  apprise: [
    {
      key: 'url',
      label: 'Apprise URL',
      secret: true,
      required: true,
      placeholder: 'http://apprise:8000/notify/hearth',
    },
  ],
  telegram: [
    {
      key: 'botToken',
      label: 'Bot token',
      secret: true,
      required: true,
      placeholder: '123456:ABC…',
    },
    { key: 'chatId', label: 'Chat id', required: true, placeholder: '-1001234567890' },
  ],
};

const MASK = '••••';
const DELIVERY_TIMEOUT_MS = 10_000;

function isMask(value: string): boolean {
  return /^•+$/.test(value.trim());
}

/** Only http(s) endpoints are dialled: a channel cannot point anywhere else. */
function httpUrl(value: string, label: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new NotificationInvalid(
      `"${label}" must be a full address starting with http:// or https://.`,
    );
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new NotificationInvalid(`"${label}" must start with http:// or https://.`);
  }
  return url.toString();
}

function levelWord(level: NotificationMessage['level']): string {
  return level === 'critical' ? 'Critical' : level === 'warning' ? 'Warning' : 'Notice';
}

async function postJson(url: string, body: unknown): Promise<void> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`The service answered ${response.status}.`);
  }
}

/** One adapter per kind, all taking the same message. */
async function deliverOne(
  kind: NotificationKind,
  config: Record<string, string>,
  message: NotificationMessage,
): Promise<void> {
  switch (kind) {
    case 'ntfy': {
      const url = httpUrl(config.url ?? '', 'Topic URL');
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          Title: message.title,
          Priority: message.level === 'critical' ? '5' : message.level === 'warning' ? '3' : '2',
          ...(message.link ? { Click: message.link } : {}),
        },
        body: `${message.body}${message.link ? `\n${message.link}` : ''}`,
        signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
      });
      if (!response.ok) throw new Error(`The service answered ${response.status}.`);
      return;
    }
    case 'discord':
      await postJson(httpUrl(config.url ?? '', 'Webhook URL'), {
        content: `**${message.title}**\n${message.body}${message.link ? `\n${message.link}` : ''}`,
      });
      return;
    case 'slack':
      await postJson(httpUrl(config.url ?? '', 'Webhook URL'), {
        text: `*${message.title}*\n${message.body}${message.link ? `\n${message.link}` : ''}`,
      });
      return;
    case 'webhook':
      await postJson(httpUrl(config.url ?? '', 'URL'), message);
      return;
    case 'smtp': {
      const port = Number(config.port ?? 587);
      const transport = nodemailer.createTransport({
        host: config.host,
        port: Number.isInteger(port) ? port : 587,
        secure: port === 465,
        ...(config.user ? { auth: { user: config.user, pass: config.pass ?? '' } } : {}),
        connectionTimeout: DELIVERY_TIMEOUT_MS,
      });
      try {
        await transport.sendMail({
          from: config.from,
          to: config.to,
          subject: `[Hearth] ${message.title}`,
          text: `${levelWord(message.level)}: ${message.body}${message.link ? `\n\n${message.link}` : ''}`,
        });
      } finally {
        transport.close();
      }
      return;
    }
    case 'apprise': {
      await postJson(httpUrl(config.url ?? '', 'Apprise URL'), {
        title: message.title,
        body: message.body,
        type: message.level === 'info' ? 'info' : message.level,
      });
      return;
    }
    case 'telegram': {
      const token = (config.botToken ?? '').trim();
      if (!/^[A-Za-z0-9:_-]+$/.test(token)) {
        throw new NotificationInvalid('"Bot token" does not look like a bot token.');
      }
      await postJson(`https://api.telegram.org/bot${token}/sendMessage`, {
        chat_id: config.chatId,
        text: `${message.title}\n\n${message.body}${message.link ? `\n${message.link}` : ''}`,
        disable_web_page_preview: true,
      });
      return;
    }
  }
}

export function createNotificationService(options: {
  db: AppDatabase;
  secretKey: Buffer;
  now?: () => number;
  retryDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}): NotificationService {
  const { db } = options;
  const now = options.now ?? Date.now;
  const retryDelayMs = options.retryDelayMs ?? 500;
  const sleep =
    options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  function rowOf(id: string) {
    const row = db.select().from(notifications).where(eq(notifications.id, id)).get();
    if (!row) throw new NotificationNotFound();
    return row;
  }

  /** Stored config, with each secret field decrypted for use. */
  function rawConfig(row: typeof notifications.$inferSelect): Record<string, string> {
    let stored: Record<string, string>;
    try {
      stored = JSON.parse(row.config) as Record<string, string>;
    } catch {
      return {};
    }
    const fields = NOTIFICATION_FIELDS[row.kind as NotificationKind] ?? [];
    const secretKeys = new Set(fields.filter((field) => field.secret).map((field) => field.key));
    const config: Record<string, string> = {};
    for (const [key, value] of Object.entries(stored)) {
      if (!secretKeys.has(key)) {
        config[key] = value;
        continue;
      }
      try {
        config[key] = decryptSecret(options.secretKey, value);
      } catch {
        config[key] = '';
      }
    }
    return config;
  }

  function toWire(row: typeof notifications.$inferSelect): Notification {
    const config = rawConfig(row);
    const fields = NOTIFICATION_FIELDS[row.kind as NotificationKind] ?? [];
    for (const field of fields) {
      if (field.secret && config[field.key]) config[field.key] = MASK;
    }
    return {
      id: row.id,
      name: row.name,
      kind: row.kind as NotificationKind,
      enabled: row.enabled === 1,
      config,
      createdAt: row.createdAt,
    };
  }

  function checkConfig(kind: NotificationKind, config: Record<string, string>): void {
    for (const field of NOTIFICATION_FIELDS[kind] ?? []) {
      if (field.required && !(config[field.key] ?? '').trim()) {
        throw new NotificationInvalid(`"${field.label}" is needed for this kind of channel.`);
      }
    }
  }

  function storeConfig(
    kind: NotificationKind,
    incoming: Record<string, string>,
    previous: Record<string, string> | null,
  ): string {
    const fields = NOTIFICATION_FIELDS[kind] ?? [];
    const secretKeys = new Set(fields.filter((field) => field.secret).map((field) => field.key));
    const stored: Record<string, string> = {};
    for (const field of fields) {
      const value = incoming[field.key] ?? previous?.[field.key] ?? '';
      if (value === '') continue;
      // A masked value sent back unchanged keeps the stored secret.
      const plain = isMask(value) ? (previous?.[field.key] ?? '') : value;
      if (plain === '') continue;
      stored[field.key] = secretKeys.has(field.key)
        ? encryptSecret(options.secretKey, plain)
        : plain;
    }
    checkConfig(kind, rawOfStored(kind, stored));
    return JSON.stringify(stored);
  }

  function rawOfStored(
    kind: NotificationKind,
    stored: Record<string, string>,
  ): Record<string, string> {
    const fields = NOTIFICATION_FIELDS[kind] ?? [];
    const secretKeys = new Set(fields.filter((field) => field.secret).map((field) => field.key));
    const config: Record<string, string> = {};
    for (const [key, value] of Object.entries(stored)) {
      if (!secretKeys.has(key)) {
        config[key] = value;
        continue;
      }
      try {
        config[key] = decryptSecret(options.secretKey, value);
      } catch {
        config[key] = '';
      }
    }
    return config;
  }

  async function deliver(
    row: typeof notifications.$inferSelect,
    message: NotificationMessage,
  ): Promise<NotificationDelivery> {
    const config = rawConfig(row);
    let attempts = 0;
    let error: string | null = null;
    while (attempts < 3) {
      attempts += 1;
      try {
        await deliverOne(row.kind as NotificationKind, config, message);
        writeAudit(db, {
          action: 'notification.sent',
          target: row.name,
          detail: { providerId: row.id, kind: row.kind, attempts },
        });
        return { providerId: row.id, providerName: row.name, ok: true, attempts, error: null };
      } catch (failure) {
        error = failure instanceof Error ? failure.message : String(failure);
        if (attempts < 3) await sleep(retryDelayMs * attempts);
      }
    }
    writeAudit(db, {
      action: 'notification.failed',
      target: row.name,
      detail: { providerId: row.id, kind: row.kind, attempts, error },
    });
    return {
      providerId: row.id,
      providerName: row.name,
      ok: false,
      attempts,
      error: error ?? 'The service did not answer.',
    };
  }

  return {
    list() {
      return db.select().from(notifications).all().map(toWire);
    },

    create(input, meta = {}) {
      const id = newId();
      const createdAt = now();
      const config = storeConfig(input.kind, input.config, null);
      db.insert(notifications)
        .values({
          id,
          name: input.name,
          kind: input.kind,
          config,
          enabled: input.enabled === false ? 0 : 1,
          createdAt,
        })
        .run();
      writeAudit(db, {
        userId: meta.userId,
        action: 'notification.create',
        target: input.name,
        detail: { providerId: id, kind: input.kind },
        ip: meta.ip,
      });
      return toWire(rowOf(id));
    },

    update(id, input, meta = {}) {
      const row = rowOf(id);
      const kind = row.kind as NotificationKind;
      const previous = rawConfig(row);
      const config =
        input.config === undefined ? row.config : storeConfig(kind, input.config, previous);
      db.update(notifications)
        .set({
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.enabled !== undefined ? { enabled: input.enabled ? 1 : 0 } : {}),
          config,
        })
        .where(eq(notifications.id, id))
        .run();
      writeAudit(db, {
        userId: meta.userId,
        action: 'notification.update',
        target: input.name ?? row.name,
        detail: { providerId: id, kind },
        ip: meta.ip,
      });
      return toWire(rowOf(id));
    },

    remove(id, meta = {}) {
      const row = rowOf(id);
      db.delete(notifications).where(eq(notifications.id, id)).run();
      writeAudit(db, {
        userId: meta.userId,
        action: 'notification.remove',
        target: row.name,
        detail: { providerId: id, kind: row.kind },
        ip: meta.ip,
      });
    },

    async send(message) {
      const rows = db.select().from(notifications).where(eq(notifications.enabled, 1)).all();
      const results: NotificationDelivery[] = [];
      for (const row of rows) results.push(await deliver(row, message));
      return results;
    },

    async test(id, meta = {}) {
      const row = rowOf(id);
      const result = await deliver(row, {
        level: 'info',
        title: 'Hearth test message',
        body: `This is a test from Hearth. If you can read it, "${row.name}" works.`,
      });
      writeAudit(db, {
        userId: meta.userId,
        action: 'notification.test',
        target: row.name,
        detail: { providerId: id, ok: result.ok },
        ip: meta.ip,
      });
      return result;
    },
  };
}
