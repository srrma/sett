import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  TemplateInvalidError,
  generateGame,
  heapMb,
  hostPorts,
  loadTemplate,
  loadTemplates,
  parseTemplate,
  validateLimits,
  type GameTemplate,
} from '../src/index.js';

const base = {
  id: 'test-game',
  name: 'Test game',
  blurb: 'A game for tests.',
  vendor: 'example/image',
  docsUrl: 'https://example.com/docs',
  icon: 'test',
  image: 'example/server:1.2',
  memory: { minMb: 1024, defaultMb: 2048, recommendedMb: 4096, heapOverheadMb: 0 },
  ports: [{ name: 'game', container: 27015, protocol: 'udp', label: 'Game port' }],
  dataTarget: '/data',
  stopGraceSeconds: 60,
  console: { mode: 'log' },
  compose: { services: { server: { image: '${IMAGE}' } } },
};

describe('the template format', () => {
  it('loads the shipped Minecraft template', () => {
    const template = loadTemplate('minecraft-paper');
    expect(template.id).toBe('minecraft-paper');
    expect(template.console.mode).toBe('rcon');
    expect(template.ports.some((port) => port.container === 25575)).toBe(true);
    expect(template.ports.find((port) => port.container === 25575)?.loopback).toBe(true);
  });

  it('lists every shipped template', () => {
    expect(loadTemplates().map((template) => template.id)).toEqual([
      'factorio',
      'minecraft-paper',
      'terraria-tshock',
      'valheim',
    ]);
  });

  it('refuses :latest and digest-pinned images', () => {
    expect(() => parseTemplate({ ...base, image: 'example/server:latest' }, 'x')).toThrow(
      TemplateInvalidError,
    );
    expect(() =>
      parseTemplate({ ...base, image: `example/server@sha256:${'a'.repeat(64)}` }, 'x'),
    ).toThrow(TemplateInvalidError);
  });

  it('refuses a console port that is reachable from the network', () => {
    const template = {
      ...base,
      ports: [{ name: 'rcon', container: 25575, protocol: 'tcp', label: 'RCON' }],
      console: { mode: 'rcon', transport: 'socket', port: 25575, passwordEnv: 'RCON_PASSWORD' },
    };
    expect(() => parseTemplate(template, 'x')).toThrow(/not valid/);
    try {
      parseTemplate(template, 'x');
    } catch (error) {
      expect((error as TemplateInvalidError).detail).toMatch(/console port/i);
    }
    expect(() =>
      parseTemplate(
        {
          ...template,
          ports: [
            { name: 'rcon', container: 25575, protocol: 'tcp', loopback: true, label: 'RCON' },
          ],
        },
        'x',
      ),
    ).not.toThrow();
  });

  it('refuses a memory floor below 1 GB', () => {
    expect(() => parseTemplate({ ...base, memory: { ...base.memory, minMb: 512 } }, 'x')).toThrow(
      TemplateInvalidError,
    );
  });

  it('refuses a floor that leaves under 1 GB for the game itself', () => {
    // At that floor the heap would equal the whole container and be killed.
    expect(() =>
      parseTemplate(
        { ...base, memory: { ...base.memory, minMb: 2048, heapOverheadMb: 1200 } },
        'x',
      ),
    ).toThrow(TemplateInvalidError);
  });

  it('refuses two ports with the same name or the same container port', () => {
    const port = { name: 'game', container: 27015, protocol: 'udp', label: 'Game port' };
    const detailOf = (ports: unknown[]): string => {
      try {
        parseTemplate({ ...base, ports }, 'x');
      } catch (error) {
        return (error as TemplateInvalidError).detail;
      }
      throw new Error('the template was accepted');
    };
    expect(detailOf([port, port])).toMatch(/same name/);
    expect(detailOf([port, { ...port, name: 'query' }])).toMatch(/same container port/);
    // The same number as tcp and udp is one port, not two.
    expect(() =>
      parseTemplate(
        { ...base, ports: [port, { ...port, name: 'game-tcp', protocol: 'tcp' }] },
        'x',
      ),
    ).not.toThrow();
  });

  it('refuses host access when the template loads, not when a server starts', () => {
    for (const services of [
      { server: { privileged: true } },
      { server: { network_mode: 'host' } },
      { server: { pid: 'host' } },
      { server: { volumes: ['/var/run/docker.sock:/var/run/docker.sock'] } },
      { sidecar: { volumes: ['/etc:/host-etc'] } },
    ]) {
      expect(() => parseTemplate({ ...base, compose: { services } }, 'x')).toThrow(
        TemplateInvalidError,
      );
    }
  });

  it('refuses env entries that point at an answer that does not exist', () => {
    expect(() =>
      parseTemplate({ ...base, env: [{ key: 'MOTD', from: 'answer:missing' }] }, 'x'),
    ).toThrow(TemplateInvalidError);
  });

  it('refuses capabilities outside the allowed three', () => {
    expect(() => parseTemplate({ ...base, capabilities: { capAdd: ['SYS_ADMIN'] } }, 'x')).toThrow(
      TemplateInvalidError,
    );
  });

  it('refuses config paths that leave the data folder', () => {
    expect(() =>
      parseTemplate({ ...base, configFiles: [{ path: '../etc/passwd', format: 'text' }] }, 'x'),
    ).toThrow(TemplateInvalidError);
  });

  it('reports a missing file in plain words', () => {
    try {
      loadTemplate('does-not-exist');
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(TemplateInvalidError);
      expect((error as TemplateInvalidError).detail).toMatch(/not found/);
    }
  });

  it('refuses an id that is not a template name before using it as a path', () => {
    expect(() => loadTemplate('../secret')).toThrow(TemplateInvalidError);
    try {
      loadTemplate('');
      expect.unreachable();
    } catch (error) {
      expect((error as TemplateInvalidError).detail).toMatch(/not a valid template id/);
    }
  });
});

describe('the generated compose file', () => {
  const template = loadTemplate('minecraft-paper');
  const limits = { cpus: 2, memoryMb: 4096 };

  it('mounts the data folder at the template path and binds the console to loopback only', () => {
    const generated = generateGame({ template, slug: 'family', limits, gamePort: 25565 });
    expect(generated.compose).toContain('- ./data:/data');
    expect(generated.compose).toContain('"25565:25565/tcp"');
    expect(generated.compose).toContain('"127.0.0.1:25566:25575/tcp"');
    expect(generated.compose).not.toContain('"25566:25575/tcp"');
  });

  it('sets the container limit and a smaller Java heap', () => {
    const generated = generateGame({ template, slug: 'family', limits, gamePort: 25565 });
    expect(generated.compose).toContain('memory: 4096M');
    expect(generated.compose).toContain('mem_limit: 4096M');
    expect(heapMb(template, 4096)).toBe(3072);
    // MEMORY is the heap, not the container limit: Aikar flags size the JVM
    // from it, and the JVM needs room outside the heap inside the limit.
    expect(generated.env.MEMORY).toBe('3072M');
  });

  it('never asks for privileged access', () => {
    const generated = generateGame({ template, slug: 'family', limits, gamePort: 25565 });
    expect(generated.compose).not.toMatch(/privileged:|network_mode|pid:|ipc:/);
  });

  it('carries the hardening every generated stack gets', () => {
    const generated = generateGame({ template, slug: 'family', limits, gamePort: 25565 });
    expect(generated.compose).toContain('security_opt: ["no-new-privileges:true"]');
    expect(generated.compose).toContain('pids_limit: 512');
    // Compose v5 rejects pids_limit unless deploy limits repeat it.
    expect(generated.compose).toMatch(/limits:\n(?:.*\n)*?\s+pids: 512/);
    expect(generated.compose).toContain('restart: unless-stopped');
  });

  it('keeps a supplied RCON secret instead of generating a new one', () => {
    const generated = generateGame({
      template,
      slug: 'family',
      limits,
      gamePort: 25565,
      secrets: { RCON_PASSWORD: 'kept-secret' },
    });
    expect(generated.secrets.RCON_PASSWORD).toBe('kept-secret');
  });

  it('keeps secrets out of the compose file and names them as variables', () => {
    const generated = generateGame({ template, slug: 'family', limits, gamePort: 25565 });
    const secret = generated.secrets.RCON_PASSWORD as string;
    expect(secret).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(generated.compose).toContain('RCON_PASSWORD: ${RCON_PASSWORD}');
    expect(generated.compose).not.toContain(secret);
    expect(generated.env.RCON_PASSWORD).toBeUndefined();
  });

  it('generates a different secret for each new game', () => {
    const first = generateGame({ template, slug: 'a', limits, gamePort: 25565 });
    const second = generateGame({ template, slug: 'b', limits, gamePort: 25566 });
    expect(first.secrets.RCON_PASSWORD).not.toBe(second.secrets.RCON_PASSWORD);
  });

  it('does not let an answer name a variable to Compose', () => {
    const generated = generateGame({
      template,
      slug: 'family',
      limits,
      gamePort: 25565,
      answers: { motd: 'Costs $5, not ${HOME}' },
    });
    expect(generated.compose).toContain('"Costs $$5, not $${HOME}"');
    expect(generated.env.MOTD).toBe('Costs $5, not ${HOME}');
  });

  it('gives a game with three ports three different host ports', () => {
    const three = parseTemplate(
      {
        ...base,
        ports: [
          { name: 'game', container: 27015, protocol: 'udp', label: 'Game' },
          { name: 'query', container: 27016, protocol: 'udp', label: 'Query' },
          { name: 'console', container: 27020, protocol: 'tcp', loopback: true, label: 'Console' },
        ],
      },
      'three',
    );
    expect(hostPorts(three, 27015)).toEqual({ game: 27015, query: 27016, console: 27017 });
    const generated = generateGame({ template: three, slug: 'x', limits, gamePort: 24565 });
    expect(generated.compose).toContain('"24565:27015/udp"');
    expect(generated.compose).toContain('"24566:27016/udp"');
    expect(generated.compose).toContain('"127.0.0.1:24567:27020/tcp"');
  });

  it('lets tcp and udp on one container port share a host port', () => {
    const paired = parseTemplate(
      {
        ...base,
        ports: [
          { name: 'game', container: 27015, protocol: 'udp', label: 'Game' },
          { name: 'game-tcp', container: 27015, protocol: 'tcp', label: 'Game (TCP)' },
        ],
      },
      'paired',
    );
    expect(hostPorts(paired, 27015)).toEqual({ game: 27015, 'game-tcp': 27015 });
  });

  it('refuses a game port that leaves no room for the other ports', () => {
    const two = parseTemplate(
      {
        ...base,
        ports: [
          { name: 'game', container: 27015, protocol: 'udp', label: 'Game' },
          { name: 'query', container: 27016, protocol: 'udp', label: 'Query' },
        ],
      },
      'two',
    );
    expect(() => hostPorts(two, 65535)).toThrow(/lower port/);
    expect(() => hostPorts(two, 0)).toThrow(/between 1 and 65535/);
    expect(hostPorts(two, 65534)).toEqual({ game: 65534, query: 65535 });
  });

  it('refuses memory below the template floor', () => {
    expect(() =>
      generateGame({
        template,
        slug: 'family',
        limits: { cpus: 1, memoryMb: 1024 },
        gamePort: 25565,
      }),
    ).toThrow(/at least 2 GB/);
  });

  it('rounds CPU to half cores', () => {
    expect(validateLimits(template, { cpus: 1.3, memoryMb: 2048 }).cpus).toBe(1.5);
    // Rounded down to nothing would write `cpus: "0"` into the compose file.
    expect(() => validateLimits(template, { cpus: 0.1, memoryMb: 2048 })).toThrow(
      /half a processor/,
    );
  });

  it('refuses a limit above what the machine has', () => {
    const host = { cores: 4, memTotal: 16 * 1024 * 1024 * 1024 };
    expect(() => validateLimits(template, { cpus: 8.5, memoryMb: 4096 }, host)).toThrow(
      /at most 8/,
    );
    expect(() => validateLimits(template, { cpus: 2, memoryMb: 15_000 }, host)).toThrow(
      /at most 14336 MB/,
    );
    expect(validateLimits(template, { cpus: 2, memoryMb: 4096.4 }, host)).toEqual({
      cpus: 2,
      memoryMb: 4096,
    });
    // Without a known machine only the template floor applies.
    expect(validateLimits(template, { cpus: 64, memoryMb: 4096 }).cpus).toBe(64);
  });
});

describe('template additions for the other games', () => {
  const limits = { cpus: 2, memoryMb: 2048 };

  it('mounts extra folders and resolves answers in the command', () => {
    const template = parseTemplate(
      {
        ...base,
        mounts: [{ name: 'server', target: '/opt/server' }],
        command: ['-world', '/data/{worldName}.wld', '-port', '7777'],
        answers: [{ key: 'worldName', type: 'text', label: 'World', default: 'Hearth' }],
        seedFiles: [{ path: 'config/settings.json', content: '{}\n' }],
      },
      'x',
    );
    const generated = generateGame({
      template,
      slug: 'x',
      limits,
      gamePort: 27015,
      answers: { worldName: 'Family world' },
    });
    expect(generated.compose).toContain('- ./data:/data');
    expect(generated.compose).toContain('- ./server:/opt/server');
    expect(generated.compose).toContain(
      '    command:\n      - "-world"\n      - "/data/Family world.wld"',
    );
    expect(generated.files).toEqual([{ path: 'config/settings.json', content: '{}\n' }]);
  });

  it('refuses a command that names an answer nobody declares', () => {
    expect(() => parseTemplate({ ...base, command: ['-name', '{missing}'] }, 'x')).toThrow(
      TemplateInvalidError,
    );
  });

  it('refuses a mount at the data path or with a path-like name', () => {
    expect(() =>
      parseTemplate({ ...base, mounts: [{ name: 'again', target: '/data' }] }, 'x'),
    ).toThrow(TemplateInvalidError);
    expect(() =>
      parseTemplate({ ...base, mounts: [{ name: '../etc', target: '/etc' }] }, 'x'),
    ).toThrow(TemplateInvalidError);
  });

  it('enforces a minimum length on a text answer', () => {
    const template = parseTemplate(
      {
        ...base,
        answers: [{ key: 'password', type: 'text', label: 'Password', default: '', minLength: 5 }],
      },
      'x',
    );
    expect(() =>
      generateGame({ template, slug: 'x', limits, gamePort: 27015, answers: { password: '123' } }),
    ).toThrow(/at least 5 characters/);
    expect(
      generateGame({ template, slug: 'x', limits, gamePort: 27015, answers: { password: '12345' } })
        .compose,
    ).toContain('hearth-x');
  });

  it('refuses log players with neither a count line nor join and leave', () => {
    expect(() => parseTemplate({ ...base, players: { method: 'log' } }, 'x')).toThrow(
      TemplateInvalidError,
    );
    expect(() =>
      parseTemplate(
        { ...base, players: { method: 'log', joinRegex: 'has joined', leaveRegex: 'has left' } },
        'x',
      ),
    ).not.toThrow();
    expect(() =>
      parseTemplate({ ...base, players: { method: 'log', countRegex: 'Connections (\\d+)' } }, 'x'),
    ).not.toThrow();
  });

  it('refuses an extra capability without a reason', () => {
    expect(() => parseTemplate({ ...base, capabilities: { capAdd: ['sys_nice'] } }, 'x')).toThrow(
      TemplateInvalidError,
    );
    expect(() =>
      parseTemplate(
        { ...base, capabilities: { capAdd: ['sys_nice'], reason: 'Thread priority.' } },
        'x',
      ),
    ).not.toThrow();
  });

  it('runs a deliberately awkward non-Minecraft game through the same pipeline', () => {
    // linuxserver/nginx: a web server with no console, no answers, a data
    // folder somewhere else entirely. If the pipeline were Minecraft-shaped
    // this template could not be expressed.
    const nginx = parseTemplate(
      {
        id: 'fake-nginx',
        name: 'Fake Nginx Game',
        blurb: 'A web page pretending to be a game.',
        vendor: 'linuxserver/nginx',
        docsUrl: 'https://docs.linuxserver.io/images/docker-nginx/',
        icon: 'globe',
        image: 'linuxserver/nginx:1.27.0',
        memory: { minMb: 1024, defaultMb: 1024, recommendedMb: 2048, heapOverheadMb: 0 },
        ports: [{ name: 'web', container: 80, protocol: 'tcp', label: 'Web port' }],
        dataTarget: '/config',
        tty: false,
        stopGraceSeconds: 30,
        console: { mode: 'log' },
        players: { method: 'none' },
        compose: { services: { server: { image: '${IMAGE}' } } },
      },
      'fake-nginx',
    );
    const generated = generateGame({
      template: nginx,
      slug: 'fake-nginx',
      limits: { cpus: 0.5, memoryMb: 1024 },
      gamePort: 18080,
    });
    expect(generated.compose).toContain('image: linuxserver/nginx:1.27.0');
    expect(generated.compose).toContain('- ./data:/config');
    expect(generated.compose).toContain('"18080:80/tcp"');
    expect(generated.compose).not.toContain('25575');
    expect(generated.compose).not.toContain('environment:');
    expect(nginx.answers).toEqual([]);
  });

  it('gives every shipped template a real console and no published console port', () => {
    for (const template of loadTemplates()) {
      const generated = generateGame({
        template,
        slug: template.id,
        limits: {
          cpus: 1,
          memoryMb: Math.max(template.memory.minMb, template.memory.defaultMb),
        },
        gamePort: template.ports[0]?.container ?? 25565,
        answers: Object.fromEntries(
          template.answers.map((answer) => [
            answer.key,
            answer.type === 'text' && answer.minLength
              ? 'x'.repeat(answer.minLength)
              : answer.default,
          ]),
        ),
      });
      expect(generated.compose).toContain('services:\n  server:');
      for (const port of template.ports) {
        if (port.loopback) continue;
        expect(generated.compose).toContain(`:${port.container}/${port.protocol}"`);
      }
      if (template.console.port !== undefined) {
        expect(generated.compose).toMatch(
          new RegExp(`127\\.0\\.0\\.1:\\d+:${template.console.port}/tcp`),
        );
      }
    }
  });

  it('keeps Factorio’s console on exec and Valheim’s world inside the data folder', () => {
    const factorio = loadTemplate('factorio');
    expect(factorio.console.transport).toBe('exec');
    expect(factorio.ports.some((port) => port.container === 27015)).toBe(false);
    const valheim = loadTemplate('valheim');
    expect(valheim.dataTarget).toBe('/config');
    expect(valheim.mounts.map((mount) => mount.name)).toEqual(['server']);
    expect(valheim.console.mode).toBe('log');
  });
});

describe('loading from a directory', () => {
  let dir: string | null = null;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = null;
  });

  it('skips the schema file and sorts by id', () => {
    dir = mkdtempSync(join(tmpdir(), 'hearth-templates-'));
    writeFileSync(join(dir, 'template.schema.json'), '{}');
    writeFileSync(join(dir, 'b.json'), JSON.stringify({ ...base, id: 'b' }));
    writeFileSync(join(dir, 'a.json'), JSON.stringify({ ...base, id: 'a' }));
    const templates: GameTemplate[] = loadTemplates(dir);
    expect(templates.map((template) => template.id)).toEqual(['a', 'b']);
  });

  it('fails loudly on malformed JSON', () => {
    dir = mkdtempSync(join(tmpdir(), 'hearth-templates-'));
    writeFileSync(join(dir, 'bad.json'), '{ not json');
    try {
      loadTemplate('bad', dir);
      expect.unreachable();
    } catch (error) {
      expect((error as TemplateInvalidError).detail).toMatch(/not valid JSON/);
    }
  });
});
