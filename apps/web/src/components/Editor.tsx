import { yaml } from '@codemirror/lang-yaml';
import { lintGutter, linter, type Diagnostic } from '@codemirror/lint';
import { oneDark } from '@codemirror/theme-one-dark';
import { basicSetup, EditorView } from 'codemirror';
import { Badge, Box, Button, Group, Text, useComputedColorScheme } from '@mantine/core';
import { useEffect, useRef } from 'react';

import { yamlIssues } from '../editor-lint';

function yamlDiagnostics(view: EditorView): Diagnostic[] {
  return yamlIssues(view.state.doc.toString());
}

/**
 * CodeMirror 6 wrapper for the stack files. The gutter marks YAML syntax
 * errors while typing; the server still validates with Compose on save.
 */
export function Editor({
  value,
  onChange,
  language,
  readOnly = false,
  label,
  onSave,
  onSaveAndDeploy,
  onCancel,
  saving = false,
  dirty = false,
  height = 320,
}: {
  value: string;
  onChange: (value: string) => void;
  language: 'yaml' | 'env';
  readOnly?: boolean;
  label: string;
  onSave?: () => void;
  onSaveAndDeploy?: () => void;
  onCancel?: () => void;
  saving?: boolean;
  dirty?: boolean;
  /** The editor's own height in pixels; a wide page can afford more rows. */
  height?: number;
}) {
  const scheme = useComputedColorScheme('light');
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const valueRef = useRef(value);
  valueRef.current = value;

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const extensions = [
      basicSetup,
      // The default highlight colours are dark on purpose for a white page;
      // on a dark page they would be unreadable.
      ...(scheme === 'dark' ? [oneDark] : []),
      EditorView.editable.of(!readOnly),
      EditorView.contentAttributes.of({
        'aria-label': label,
        'aria-readonly': readOnly ? 'true' : 'false',
        spellcheck: 'false',
      }),
      EditorView.theme({
        '&': { height: `${height}px`, fontSize: '13px' },
        '.cm-scroller': { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace' },
      }),
      EditorView.updateListener.of((update) => {
        if (update.docChanged) onChangeRef.current(update.state.doc.toString());
      }),
    ];
    if (language === 'yaml') {
      extensions.push(yaml(), lintGutter(), linter(yamlDiagnostics, { delay: 350 }));
    }
    const view = new EditorView({
      doc: valueRef.current,
      parent: host,
      extensions,
    });
    viewRef.current = view;
    return () => {
      view.destroy();
      viewRef.current = null;
    };
  }, [language, readOnly, label, height, scheme]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const current = view.state.doc.toString();
    if (current === value) return;
    view.dispatch({
      changes: { from: 0, to: current.length, insert: value },
    });
  }, [value]);

  const canEdit = !readOnly && (onSave !== undefined || onSaveAndDeploy !== undefined);

  return (
    <Box>
      <Group justify="space-between" mb="xs" gap="sm">
        <Group gap="xs">
          <Text size="sm" fw={600}>
            {label}
          </Text>
          {readOnly ? (
            <Badge size="xs" variant="light" color="gray">
              Read only
            </Badge>
          ) : dirty ? (
            <Badge size="xs" variant="light" color="yellow">
              Unsaved changes
            </Badge>
          ) : null}
        </Group>
        {canEdit ? (
          <Group gap="xs">
            {onCancel ? (
              <Button size="xs" variant="default" onClick={onCancel} disabled={!dirty || saving}>
                Cancel
              </Button>
            ) : null}
            {onSave ? (
              <Button
                size="xs"
                variant="default"
                onClick={onSave}
                disabled={!dirty || saving}
                loading={saving}
              >
                Save changes
              </Button>
            ) : null}
            {onSaveAndDeploy ? (
              <Button
                size="xs"
                onClick={onSaveAndDeploy}
                disabled={!dirty || saving}
                loading={saving}
              >
                Save and deploy
              </Button>
            ) : null}
          </Group>
        ) : null}
      </Group>
      <Box
        ref={hostRef}
        style={{
          border: '1px solid var(--mantine-color-default-border)',
          borderRadius: 8,
          overflow: 'hidden',
        }}
      />
    </Box>
  );
}
