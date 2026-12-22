import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { gameTemplateSchema, type GameTemplate } from './schema.js';

/**
 * Templates ship beside the code as plain JSON. A bad template is a build
 * error, not a warning: a game that half-loads is worse than one that is
 * missing, because the create wizard would offer something that cannot run.
 */

export class TemplateInvalidError extends Error {
  readonly templateId: string;
  readonly detail: string;

  constructor(templateId: string, detail: string) {
    super(`The template "${templateId}" is not valid.`);
    this.name = 'TemplateInvalidError';
    this.templateId = templateId;
    this.detail = detail;
  }
}

/** A template id is also its file name, so it gets the same shape as a stack name. */
const TEMPLATE_ID = /^[a-z0-9][a-z0-9-]*$/;

/** Where the JSON files live next to the built or source package. */
export function templatesDir(): string {
  return join(dirname(fileURLToPath(import.meta.url)), '..', 'templates');
}

export function parseTemplate(raw: unknown, id: string): GameTemplate {
  const result = gameTemplateSchema.safeParse(raw);
  if (!result.success) {
    const issue = result.error.issues[0];
    throw new TemplateInvalidError(
      id,
      issue ? `${issue.path.join('.') || 'template'}: ${issue.message}` : 'unknown problem',
    );
  }
  return result.data;
}

export function loadTemplate(id: string, dir = templatesDir()): GameTemplate {
  // The id becomes a path, so its shape is checked before it is used as one.
  if (!TEMPLATE_ID.test(id)) throw new TemplateInvalidError(id, 'is not a valid template id');
  let text: string;
  try {
    text = readFileSync(join(dir, `${id}.json`), 'utf8');
  } catch {
    throw new TemplateInvalidError(id, 'the file was not found');
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new TemplateInvalidError(id, 'the file is not valid JSON');
  }
  return parseTemplate(raw, id);
}

/** Every template, sorted by id, so the catalogue is stable between calls. */
export function loadTemplates(dir = templatesDir()): GameTemplate[] {
  let names: string[];
  try {
    names = readdirSync(dir).filter(
      (name) => name.endsWith('.json') && name !== 'template.schema.json',
    );
  } catch {
    return [];
  }
  return names
    .map((name) => loadTemplate(name.replace(/\.json$/, ''), dir))
    .sort((a, b) => a.id.localeCompare(b.id));
}
