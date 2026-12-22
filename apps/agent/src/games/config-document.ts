import { parse as parseYaml } from 'yaml';

/**
 * A config file is edited as a document, not a dictionary: comments, blank
 * lines, key order and keys we do not know must survive a round trip, because
 * a game that reads its settings back would otherwise lose everything a human
 * put in the file.
 */
export type DocumentLine =
  | { kind: 'comment'; text: string }
  | { kind: 'blank' }
  | { kind: 'entry'; key: string; value: string; raw: string }
  | { kind: 'other'; text: string };

export type PropertiesDocument = { format: 'properties'; lines: DocumentLine[] };

const ENTRY = /^([^=:#!][^=:]*?)\s*[=:]\s*(.*)$/;

export function parseProperties(text: string): PropertiesDocument {
  const lines: DocumentLine[] = text.split(/\r?\n/).map((line) => {
    const trimmed = line.trim();
    if (trimmed === '') return { kind: 'blank' };
    if (trimmed.startsWith('#') || trimmed.startsWith('!')) return { kind: 'comment', text: line };
    const match = ENTRY.exec(line);
    if (!match) return { kind: 'other', text: line };
    return { kind: 'entry', key: match[1] ?? '', value: match[2] ?? '', raw: line };
  });
  return { format: 'properties', lines };
}

export function entriesOf(document: PropertiesDocument): { key: string; value: string }[] {
  return document.lines
    .filter((line): line is Extract<DocumentLine, { kind: 'entry' }> => line.kind === 'entry')
    .map((line) => ({ key: line.key, value: line.value }));
}

/**
 * Change only the entries named in `values`; every other line is written back
 * byte-for-byte. A key that is not in the file yet is appended at the end.
 */
export function updateProperties(
  document: PropertiesDocument,
  values: Record<string, string>,
): PropertiesDocument {
  // One entry per line is what keeps the file readable: a line break in a
  // value would slip extra settings in, and a key with "=" or ":" would not
  // read back as this key.
  for (const [key, value] of Object.entries(values)) {
    if (/[\r\n]/.test(key) || /[=:]/.test(key) || /^[#!]/.test(key) || /[\r\n]/.test(value)) {
      throw new Error(
        'A setting cannot contain a line break, and its name cannot contain "=" or ":".',
      );
    }
  }
  const wanted = new Map(Object.entries(values));
  const seen = new Set<string>();
  const lines = document.lines.map((line) => {
    if (line.kind !== 'entry' || !wanted.has(line.key)) return line;
    // Every occurrence is changed: a duplicated key otherwise keeps its old
    // value on the last line, and the game reads the last one.
    seen.add(line.key);
    const value = wanted.get(line.key) ?? '';
    return { ...line, value, raw: `${line.key}=${value}` };
  });
  // New entries go after the last setting, not after the blank lines that end
  // the file, so the file keeps its final line break.
  const added = [...wanted]
    .filter(([key]) => !seen.has(key))
    .map(([key, value]) => ({
      kind: 'entry' as const,
      key,
      value,
      raw: `${key}=${value}`,
    }));
  let insertAt = lines.length;
  while (insertAt > 0 && lines[insertAt - 1]?.kind === 'blank') insertAt -= 1;
  lines.splice(insertAt, 0, ...added);
  return { ...document, lines };
}

export function serializeProperties(document: PropertiesDocument): string {
  return document.lines
    .map((line) => {
      switch (line.kind) {
        case 'comment':
        case 'other':
          return line.text;
        case 'blank':
          return '';
        case 'entry':
          return line.raw;
      }
    })
    .join('\n');
}

/** Validate a document of a known format; returns a plain sentence or null. */
export function validateDocument(format: string, text: string): string | null {
  if (text.length > 2 * 1024 * 1024) return 'The file is too large to edit here.';
  if (format === 'json') {
    try {
      JSON.parse(text);
    } catch (error) {
      return error instanceof Error ? error.message : 'This is not valid JSON.';
    }
  }
  if (format === 'yaml') {
    try {
      parseYaml(text);
    } catch (error) {
      return error instanceof Error ? error.message : 'This is not valid YAML.';
    }
  }
  if (format === 'properties') {
    const keys = new Set<string>();
    for (const line of parseProperties(text).lines) {
      if (line.kind !== 'entry') continue;
      if (keys.has(line.key)) return `"${line.key}" appears more than once.`;
      keys.add(line.key);
    }
  }
  return null;
}
