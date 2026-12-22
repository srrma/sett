import { describe, expect, it } from 'vitest';

import {
  entriesOf,
  parseProperties,
  serializeProperties,
  updateProperties,
  validateDocument,
} from '../src/games/config-document.js';

const ORIGINAL = `#Minecraft server properties
#Thu Dec 18 12:00:00 UTC 2026
motd=A Hearth server
max-players=20

# keep this comment
difficulty=normal
custom-key=kept
`;

describe('properties documents', () => {
  it('reads entries and ignores comments', () => {
    const entries = entriesOf(parseProperties(ORIGINAL));
    expect(entries).toEqual([
      { key: 'motd', value: 'A Hearth server' },
      { key: 'max-players', value: '20' },
      { key: 'difficulty', value: 'normal' },
      { key: 'custom-key', value: 'kept' },
    ]);
  });

  it('changes only the named keys and keeps comments and unknown keys', () => {
    const updated = serializeProperties(
      updateProperties(parseProperties(ORIGINAL), { motd: 'Family server', difficulty: 'hard' }),
    );
    expect(updated).toContain('#Minecraft server properties');
    expect(updated).toContain('# keep this comment');
    expect(updated).toContain('custom-key=kept');
    expect(updated).toContain('motd=Family server');
    expect(updated).toContain('difficulty=hard');
    expect(updated).not.toContain('motd=A Hearth server');
  });

  it('appends a key that is not in the file yet', () => {
    const updated = serializeProperties(
      updateProperties(parseProperties(ORIGINAL), { 'new-key': 'new' }),
    );
    expect(updated.trimEnd().endsWith('new-key=new')).toBe(true);
  });

  it('round-trips an untouched document byte for byte', () => {
    expect(serializeProperties(parseProperties(ORIGINAL))).toBe(ORIGINAL);
  });

  it('reports a duplicate key and broken JSON', () => {
    expect(validateDocument('properties', 'a=1\na=2\n')).toMatch(/more than once/);
    expect(validateDocument('json', '{"a":')).not.toBeNull();
    expect(validateDocument('json', '{"a":1}')).toBeNull();
    expect(validateDocument('yaml', 'a: [1,')).not.toBeNull();
    expect(validateDocument('yaml', 'a: 1')).toBeNull();
  });

  it('changes every copy of a duplicated key, so the last line is not stale', () => {
    const updated = serializeProperties(
      updateProperties(parseProperties('a=1\nb=2\na=3\n'), { a: '9' }),
    );
    expect(updated).toBe('a=9\nb=2\na=9\n');
  });
});
