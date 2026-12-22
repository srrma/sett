import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';

import { groupedTemplates, ICON_NAMES, specsOf, STACK_TEMPLATES } from '../src/stack-catalogue.js';

type Service = {
  image?: string;
  ports?: (string | number)[];
};

function servicesOf(templateId: string): Record<string, Service> {
  const template = STACK_TEMPLATES.find((entry) => entry.id === templateId);
  expect(template, templateId).toBeTruthy();
  const doc = parse(template!.compose) as { services?: Record<string, Service> };
  expect(doc.services, templateId).toBeTruthy();
  return doc.services ?? {};
}

describe('the stack catalogue', () => {
  it('has one entry per id and per stack name', () => {
    expect(new Set(STACK_TEMPLATES.map((entry) => entry.id)).size).toBe(STACK_TEMPLATES.length);
    expect(new Set(STACK_TEMPLATES.map((entry) => entry.name)).size).toBe(STACK_TEMPLATES.length);
  });

  it('is valid Compose with a pinned image for every service', () => {
    for (const template of STACK_TEMPLATES) {
      for (const [service, entry] of Object.entries(servicesOf(template.id))) {
        expect(entry.image, `${template.id}/${service}`).toMatch(/:/);
        expect(entry.image, `${template.id}/${service}`).not.toMatch(/:latest$/);
      }
    }
  });

  it('never publishes the port Hearth itself listens on', () => {
    for (const template of STACK_TEMPLATES) {
      for (const [service, entry] of Object.entries(servicesOf(template.id))) {
        for (const port of entry.ports ?? []) {
          expect(String(port).split(':')[0], `${template.id}/${service}`).not.toBe('8080');
        }
      }
    }
  });

  it('knows each app: an icon, a page, a paragraph and tags', () => {
    for (const template of STACK_TEMPLATES) {
      expect(ICON_NAMES, template.id).toContain(template.icon);
      expect(template.homepage, template.id).toMatch(/^https:\/\//);
      expect(template.about.length, template.id).toBeGreaterThan(40);
      expect(template.description.length, template.id).toBeGreaterThan(10);
      expect(template.tags.length, template.id).toBeGreaterThan(0);
    }
  });

  it('reads the services, ports and folders out of the Compose file', () => {
    const jellyfin = STACK_TEMPLATES.find((entry) => entry.id === 'jellyfin')!;
    expect(specsOf(jellyfin)).toEqual({
      services: ['jellyfin'],
      ports: ['8096:8096'],
      folders: ['./config', './cache', './media'],
    });
    const ai = STACK_TEMPLATES.find((entry) => entry.id === 'ollama-webui')!;
    expect(specsOf(ai).services).toEqual(['ollama', 'webui']);
    expect(specsOf(ai).ports).toEqual(['3002:8080']);
  });

  it('groups every entry exactly once in the picker', () => {
    const grouped = groupedTemplates();
    expect(grouped.flatMap((group) => group.items)).toHaveLength(STACK_TEMPLATES.length);
    expect(new Set(grouped.map((group) => group.group)).size).toBe(grouped.length);
  });
});
