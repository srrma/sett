import {
  Alert,
  Badge,
  Box,
  Button,
  Card,
  Group,
  Modal,
  ScrollArea,
  SimpleGrid,
  Stack,
  Table,
  Text,
  TextInput,
  UnstyledButton,
} from '@mantine/core';
import { IconArrowLeft, IconSearch } from '@tabler/icons-react';
import { useMemo, useState } from 'react';

import { STACK_TEMPLATES, specsOf, type StackTemplate } from '../stack-catalogue';
import { AppIcon } from './AppIcon';

/**
 * The catalogue as a browsable shelf, not a dropdown: one card per app, a
 * search, category filters, and a detail view that explains the app before
 * anything is installed. The detail is the same modal (a drill-down), so two
 * dialogs never stack on each other.
 */
export function AppCatalogue({
  opened,
  onClose,
  onPick,
}: {
  opened: boolean;
  onClose: () => void;
  onPick: (template: StackTemplate) => void;
}) {
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState<string | null>(null);
  const [detail, setDetail] = useState<StackTemplate | null>(null);

  const categories = useMemo(
    () => [...new Set(STACK_TEMPLATES.map((template) => template.category))],
    [],
  );
  const shown = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return STACK_TEMPLATES.filter((template) => {
      if (category !== null && template.category !== category) return false;
      if (needle === '') return true;
      return `${template.label} ${template.description} ${template.tags.join(' ')}`
        .toLowerCase()
        .includes(needle);
    });
  }, [query, category]);

  const close = (): void => {
    setDetail(null);
    setQuery('');
    setCategory(null);
    onClose();
  };

  const specs = detail ? specsOf(detail) : null;

  return (
    <Modal
      opened={opened}
      onClose={close}
      title={detail ? detail.label : 'App catalogue'}
      size="xl"
      closeButtonProps={{ 'aria-label': 'Close the app catalogue' }}
    >
      {detail && specs ? (
        <Stack gap="md">
          <Button
            variant="subtle"
            size="compact-sm"
            w="fit-content"
            leftSection={<IconArrowLeft size={16} />}
            onClick={() => setDetail(null)}
          >
            All apps
          </Button>
          <Group gap={4}>
            <Badge size="xs" variant="light" color="gray">
              {detail.category}
            </Badge>
            {detail.tags.map((tag) => (
              <Badge key={tag} size="xs" variant="light">
                {tag}
              </Badge>
            ))}
          </Group>
          <Text size="sm">{detail.about}</Text>
          {detail.requires ? (
            <Alert color="blue" title="Before you install">
              {detail.requires}
            </Alert>
          ) : null}
          {detail.overlap ? (
            <Alert color="yellow" title="Hearth already does this">
              {detail.overlap}
            </Alert>
          ) : null}
          <Table verticalSpacing={4}>
            <Table.Tbody>
              <Table.Tr>
                <Table.Td c="dimmed">Services</Table.Td>
                <Table.Td>{specs.services.join(', ') || 'one'}</Table.Td>
              </Table.Tr>
              <Table.Tr>
                <Table.Td c="dimmed">Ports</Table.Td>
                <Table.Td>{specs.ports.join(', ') || 'none published'}</Table.Td>
              </Table.Tr>
              <Table.Tr>
                <Table.Td c="dimmed">Folders</Table.Td>
                <Table.Td>
                  {specs.folders.length === 0 ? 'none' : specs.folders.join(', ')}
                </Table.Td>
              </Table.Tr>
            </Table.Tbody>
          </Table>
          <Group justify="space-between">
            <Button
              component="a"
              href={detail.homepage}
              target="_blank"
              rel="noreferrer"
              variant="default"
            >
              The app’s own page
            </Button>
            <Button
              onClick={() => {
                onPick(detail);
                close();
              }}
            >
              Use this template
            </Button>
          </Group>
          <Text size="xs" c="dimmed">
            Screenshots live on the app’s own page, so they are always the current ones.
          </Text>
        </Stack>
      ) : (
        <Stack gap="sm">
          <TextInput
            placeholder="Search apps, for example “photos” or “dns”"
            aria-label="Search the app catalogue"
            leftSection={<IconSearch size={16} />}
            value={query}
            onChange={(event) => setQuery(event.currentTarget.value)}
          />
          <ScrollArea type="never">
            <Group gap="xs" wrap="nowrap">
              <Button
                size="compact-xs"
                variant={category === null ? 'light' : 'subtle'}
                style={{ flexShrink: 0 }}
                onClick={() => setCategory(null)}
              >
                All
              </Button>
              {categories.map((entry) => (
                <Button
                  key={entry}
                  size="compact-xs"
                  variant={category === entry ? 'light' : 'subtle'}
                  style={{ flexShrink: 0 }}
                  onClick={() => setCategory(category === entry ? null : entry)}
                >
                  {entry}
                </Button>
              ))}
            </Group>
          </ScrollArea>
          {shown.length === 0 ? (
            <Text size="sm" c="dimmed" py="xl" ta="center">
              Nothing matches “{query}”.
            </Text>
          ) : (
            <ScrollArea.Autosize mah="60vh" type="auto">
              <SimpleGrid cols={{ base: 1, sm: 2, md: 3 }} spacing="sm">
                {shown.map((template) => (
                  <UnstyledButton key={template.id} onClick={() => setDetail(template)}>
                    <Card withBorder radius="md" padding="sm" h="100%">
                      <Group gap="sm" wrap="nowrap" align="flex-start">
                        <Box style={{ color: 'var(--mantine-primary-color-light-color)' }}>
                          <AppIcon id={template.id} fallback={template.icon} />
                        </Box>
                        <div>
                          <Text size="sm" fw={600}>
                            {template.label}
                          </Text>
                          <Text size="xs" c="dimmed" lineClamp={2}>
                            {template.description}
                          </Text>
                          <Group gap={4} mt={6}>
                            <Badge size="xs" variant="light" color="gray">
                              {template.category}
                            </Badge>
                            {template.overlap ? (
                              <Badge size="xs" variant="light" color="yellow">
                                Hearth does this
                              </Badge>
                            ) : null}
                          </Group>
                        </div>
                      </Group>
                    </Card>
                  </UnstyledButton>
                ))}
              </SimpleGrid>
            </ScrollArea.Autosize>
          )}
        </Stack>
      )}
    </Modal>
  );
}
