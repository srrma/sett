import { describe, expect, it } from 'vitest';

import { yamlIssues } from '../src/editor-lint.js';

describe('YAML gutter diagnostics', () => {
  it('stays quiet on a valid compose file', () => {
    expect(
      yamlIssues(
        'services:\n  web:\n    image: nginx:1.27-alpine\n    ports:\n      - "8080:80"\n',
      ),
    ).toEqual([]);
  });

  it('reports a syntax error inside the document', () => {
    const text = 'services:\n  web:\n    image: [\n';
    const issues = yamlIssues(text);
    expect(issues.length).toBeGreaterThan(0);
    expect(issues[0]?.severity).toBe('error');
    expect(issues[0]?.message.length).toBeGreaterThan(0);
    expect(issues[0]?.from).toBeGreaterThanOrEqual(0);
    expect(issues[0]?.to).toBeLessThanOrEqual(text.length);
  });

  it('clamps an end of file error to a usable range', () => {
    const issues = yamlIssues('services:\n  web: [\n');
    expect(issues.length).toBeGreaterThan(0);
    for (const issue of issues) {
      expect(issue.from).toBeGreaterThanOrEqual(0);
      expect(issue.to).toBeGreaterThan(issue.from);
    }
  });
});
