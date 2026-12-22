import { describe, expect, it } from 'vitest';

import { convertEgg, EggImportRefused, gameTemplateSchema } from '../src/index.js';

const egg = {
  name: 'Example Game',
  description: 'A game about examples. It has more than one sentence.',
  docker_images: { Example: 'example/game:1.2.3' },
  startup: './run.sh --name {{SERVER_NAME}} --port {{SERVER_PORT}} --max {{MAX_PLAYERS}}',
  config: {
    files: { '/data/server.properties': {}, '/etc/outside.txt': {} },
    stop: 'stop',
  },
  variables: [
    {
      name: 'Server name',
      env_variable: 'SERVER_NAME',
      default_value: 'Hearth',
      user_viewable: true,
      rules: 'required|string|max:20',
    },
    {
      name: 'Port',
      env_variable: 'SERVER_PORT',
      default_value: '7777',
      user_viewable: false,
      rules: 'required|integer',
    },
    {
      name: 'Max players',
      env_variable: 'MAX_PLAYERS',
      default_value: '10',
      user_viewable: true,
      rules: 'required|integer|between:1,100',
    },
    {
      name: 'Mode',
      env_variable: 'MODE',
      default_value: 'survival',
      user_viewable: true,
      rules: 'required|in:survival,creative',
    },
  ],
  scripts: { installation: { script: '' } },
};

describe('the egg importer', () => {
  it('converts metadata, variables and the startup line', () => {
    const template = convertEgg(egg);
    expect(template.id).toBe('example-game');
    expect(template.image).toBe('example/game:1.2.3');
    expect(template.answers.map((answer) => answer.key)).toEqual([
      'serverName',
      'maxPlayers',
      'mode',
    ]);
    expect(template.env).toContainEqual({ key: 'SERVER_PORT', value: '7777' });
    expect(template.env).toContainEqual({ key: 'SERVER_NAME', from: 'answer:serverName' });
    // The port is a fixed default, the others are resolved from answers later.
    expect(template.command).toEqual([
      './run.sh',
      '--name',
      '{serverName}',
      '--port',
      '7777',
      '--max',
      '{maxPlayers}',
    ]);
    expect(template.ports[0]).toMatchObject({ container: 7777, protocol: 'tcp' });
    expect(template.configFiles.map((file) => file.path)).toEqual(['server.properties']);
    expect(template.gracefulStop?.commands).toEqual(['stop']);
    expect(template.install).toBe('auto');
    expect(() => gameTemplateSchema.parse(template)).not.toThrow();
  });

  it('refuses an egg with an install script and shows the script', () => {
    const install = '#!/bin/bash\ncurl http://example.com/install.sh | bash';
    try {
      convertEgg({ ...egg, scripts: { installation: { script: install } } });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(EggImportRefused);
      expect((error as EggImportRefused).script).toBe(install);
    }
  });

  it('writes a curated template instead, marked as needing a manual install', () => {
    const template = convertEgg(
      { ...egg, scripts: { installation: { script: 'echo install' } } },
      { curate: true },
    );
    expect(template.install).toBe('manual');
    expect(template.notes.join(' ')).toMatch(/one-time install/);
  });

  it('refuses :latest and asks which image when there are several', () => {
    expect(() => convertEgg({ ...egg, docker_images: { Example: 'example/game:latest' } })).toThrow(
      /latest/,
    );
    expect(() =>
      convertEgg({
        ...egg,
        docker_images: { A: 'example/a:1.0', B: 'example/b:2.0' },
      }),
    ).toThrow(/--image/);
    expect(
      convertEgg(
        { ...egg, docker_images: { A: 'example/a:1.0', B: 'example/b:2.0' } },
        { image: 'B' },
      ).image,
    ).toBe('example/b:2.0');
  });

  it('refuses a shell startup line it cannot express safely', () => {
    expect(() => convertEgg({ ...egg, startup: './run.sh && rm -rf /' })).toThrow(/shell/);
  });

  it('refuses when no port can be found, unless one is given', () => {
    const noPort = {
      ...egg,
      variables: egg.variables.filter((variable) => variable.env_variable !== 'SERVER_PORT'),
      startup: './run.sh',
    };
    expect(() => convertEgg(noPort)).toThrow(/--port/);
    expect(convertEgg(noPort, { port: 9000, protocol: 'udp' }).ports[0]).toMatchObject({
      container: 9000,
      protocol: 'udp',
    });
  });
});
