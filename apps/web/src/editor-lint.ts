import { parseDocument } from 'yaml';

export type YamlIssue = {
  from: number;
  to: number;
  severity: 'error';
  message: string;
};

/** Syntax problems for the editor gutter; Compose itself is checked on save. */
export function yamlIssues(text: string): YamlIssue[] {
  let doc: ReturnType<typeof parseDocument>;
  try {
    doc = parseDocument(text, { prettyErrors: false });
  } catch (error) {
    return [
      {
        from: 0,
        to: Math.max(1, Math.min(1, text.length)),
        severity: 'error',
        message: error instanceof Error ? error.message : 'The file could not be read.',
      },
    ];
  }
  const length = text.length;
  return doc.errors.map((error) => {
    const range = (error as { pos?: [number, number] | null }).pos;
    let from = Math.max(0, Math.min(length, range?.[0] ?? 0));
    let to = Math.max(from, Math.min(length, range?.[1] ?? from));
    if (to <= from && length > 0) {
      if (from >= length) from = length - 1;
      to = Math.min(length, from + 1);
    }
    return {
      from,
      to,
      severity: 'error',
      message: error.message.split('\n')[0] ?? 'This YAML is not valid.',
    };
  });
}
