// Licence gate and notice generator.
//
//   pnpm licenses:check   fail if any package uses a licence we do not allow,
//                         unless it is in the allowlist with a reason
//   pnpm licenses:write   regenerate THIRD_PARTY_LICENSES.md
//
// The dependency tree is read from `pnpm licenses list --json`; this script
// never links or evaluates a dependency.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

type PackageEntry = {
  name: string;
  version: string;
  license: string;
  path: string;
  homepage?: string;
};

type Allowlist = {
  allowed: string[];
  exceptions: { package: string; reason: string; reviewedBy?: string; date?: string }[];
};

const root = fileURLToPath(new URL('..', import.meta.url));
const allowlistPath = join(root, 'licence-allowlist.json');
const outputPath = join(root, 'THIRD_PARTY_LICENSES.md');

function readAllowlist(): Allowlist {
  return JSON.parse(readFileSync(allowlistPath, 'utf8')) as Allowlist;
}

function runLicenceList(): string {
  // `-r` matters: without it pnpm reports only the root's own dependencies,
  // which is a fraction of what ships (the apps' runtime deps live in the
  // workspace packages).
  const args = ['-r', 'licenses', 'list', '--json'];
  // When pnpm runs this script it exposes its own entry point. Prefer it so the
  // command works even where `pnpm` is not on PATH; fall back to `pnpm` itself.
  const execPath = process.env.npm_execpath;
  const isJs = execPath !== undefined && /\.(c|m)?js$/i.test(execPath);
  const command = execPath === undefined ? 'pnpm' : isJs ? process.execPath : execPath;
  const argv = isJs && execPath !== undefined ? [execPath, ...args] : args;

  const result = spawnSync(command, argv, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    cwd: root,
  });
  if (result.error) {
    fail(`Could not run "pnpm licenses list --json": ${result.error.message}`);
  }
  if (result.status !== 0) {
    fail(
      `"pnpm licenses list --json" exited ${result.status ?? 'without a status'}\n${result.stderr}`,
    );
  }
  return result.stdout;
}

/**
 * Optional binaries for one platform (lightningcss-darwin-x64 vs
 * lightningcss-linux-x64-gnu) differ between the machine that writes the
 * notice and the CI runner that checks it. They are the same source package
 * under the same licence, so neither platform's copy is listed.
 */
const PLATFORM_PACKAGE =
  /-(?:darwin|linux|win32|freebsd|openbsd|android)-(?:x64|arm64|arm|ia32|ppc64|ppc64le|s390x)(?:-(?:gnu|musl|msvc))?$/;
const PLATFORM_ONLY = new Set(['fsevents']);

function isPlatformOnly(entry: PackageEntry): boolean {
  return PLATFORM_PACKAGE.test(entry.name) || PLATFORM_ONLY.has(entry.name);
}

function readLicences(): PackageEntry[] {
  const parsed = JSON.parse(runLicenceList()) as Record<
    string,
    { name: string; versions?: string[]; license?: string; paths?: string[]; homepage?: string }[]
  >;

  const entries: PackageEntry[] = [];
  for (const [license, packages] of Object.entries(parsed)) {
    for (const pkg of packages) {
      entries.push({
        name: pkg.name,
        version: pkg.versions?.[0] ?? 'unknown',
        license: pkg.license ?? license,
        path: pkg.paths?.[0] ?? '',
        homepage: pkg.homepage,
      });
    }
  }
  return entries
    .filter((entry) => !isPlatformOnly(entry))
    .sort((a, b) => a.name.localeCompare(b.name));
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

function isAllowed(entry: PackageEntry, allowlist: Allowlist): boolean {
  if (allowlist.exceptions.some((exception) => exception.package === entry.name)) return true;
  // A dual licence such as "(MIT OR CC0-1.0)" is satisfied by either half.
  const choices = entry.license
    .replace(/[()]/g, '')
    .split(/\s+OR\s+/i)
    .map((choice) => choice.trim());
  if (choices.some((choice) => allowlist.allowed.includes(choice))) return true;
  // For "A AND B" every part must be allowed.
  return entry.license
    .replace(/[()]/g, '')
    .split(/\s+AND\s+/i)
    .map((part) => part.trim())
    .every((part) => allowlist.allowed.includes(part));
}

function groupByLicense(entries: PackageEntry[]): Map<string, PackageEntry[]> {
  const groups = new Map<string, PackageEntry[]>();
  for (const entry of entries) {
    const group = groups.get(entry.license) ?? [];
    group.push(entry);
    groups.set(entry.license, group);
  }
  return groups;
}

function check(entries: PackageEntry[], allowlist: Allowlist): void {
  const denied = entries.filter((entry) => !isAllowed(entry, allowlist));

  console.log('Licence gate');
  const groups = [...groupByLicense(entries).entries()].sort((a, b) => b[1].length - a[1].length);
  for (const [license, packages] of groups) {
    const mark = packages.every((pkg) => isAllowed(pkg, allowlist)) ? ' ' : '!';
    console.log(`  ${mark} ${license.padEnd(16)} ${String(packages.length).padStart(4)} packages`);
  }

  if (denied.length === 0) {
    console.log(`\nOK: all ${entries.length} packages use an allowed licence.`);
    return;
  }

  console.error(`\n${denied.length} package(s) use a licence that is not allowed:`);
  for (const entry of denied) {
    console.error(`  ${entry.name}@${entry.version} — ${entry.license}`);
  }
  console.error(
    '\nIf the package is a separate program we never link, add it to licence-allowlist.json with a reason.',
  );
  process.exit(1);
}

const LICENCE_FILE_NAMES = [
  'LICENSE',
  'LICENSE.md',
  'LICENSE.txt',
  'LICENCE',
  'COPYING',
  'LICENSE-MIT',
];

function findLicenceText(entry: PackageEntry): string | undefined {
  if (!entry.path || !existsSync(entry.path)) return undefined;
  let names: string[];
  try {
    names = readdirSync(entry.path);
  } catch {
    return undefined;
  }
  const match = names.find((name) => LICENCE_FILE_NAMES.includes(name.toUpperCase()));
  if (!match) return undefined;
  try {
    return readFileSync(join(entry.path, match), 'utf8').trim();
  } catch {
    return undefined;
  }
}

type GoModule = { module: string; licence: string; text: string };

/**
 * The Go half of the notice: every module linked into the server or the agent
 * (test-only and toolchain modules are not in the binaries), read from the
 * module cache. No network, no build.
 */
function goModules(): GoModule[] {
  const go = spawnSync('go', ['version'], { encoding: 'utf8' });
  if (go.status !== 0) return [];
  // A fixed platform: the module graph differs on macOS and Linux (platform
  // files), and the notice must be the same wherever it is generated. The
  // shipped binaries are Linux.
  const listed = spawnSync(
    'go',
    ['list', '-deps', '-f', '{{with .Module}}{{.Path}}@{{.Version}}{{end}}', './cmd/sett', './cmd/sett-agent'],
    { cwd: root, encoding: 'utf8', env: { ...process.env, GOOS: 'linux', GOARCH: 'amd64', CGO_ENABLED: '0' } },
  );
  if (listed.status !== 0) return [];
  const cache = spawnSync('go', ['env', 'GOMODCACHE'], { cwd: root, encoding: 'utf8' }).stdout.trim();
  const seen = new Set<string>();
  const modules: GoModule[] = [];
  for (const line of listed.stdout.split('\n')) {
    const entry = line.trim();
    if (!entry || entry.startsWith('github.com/srrma/sett')) continue;
    if (seen.has(entry)) continue;
    seen.add(entry);
    const [path, version] = entry.split('@');
    if (!path || !version) continue;
    const dir = join(cache, `${path}@${version}`);
    let text = '';
    for (const name of LICENCE_FILE_NAMES) {
      if (existsSync(join(dir, name))) {
        text = readFileSync(join(dir, name), 'utf8').trim();
        break;
      }
    }
    if (!text) continue;
    modules.push({ module: entry, licence: detectLicence(text), text });
  }
  return modules.sort((a, b) => a.module.localeCompare(b.module));
}

function detectLicence(text: string): string {
  const apache = /Apache License/i.test(text);
  const mit = /Permission is hereby granted, free of charge/i.test(text);
  if (apache && mit) return 'Apache-2.0 OR MIT';
  if (apache) return 'Apache-2.0';
  if (/Mozilla Public License/i.test(text)) return 'MPL-2.0';
  if (/Permission to use, copy, modify, and distribute/i.test(text)) return 'ISC';
  if (/Redistribution and use in source and binary forms/i.test(text)) {
    return /Neither the name/i.test(text) ? 'BSD-3-Clause' : 'BSD-2-Clause';
  }
  if (mit) return 'MIT';
  return 'unknown';
}

function appendGoModules(lines: string[]): void {
  const modules = goModules();
  if (modules.length === 0) return;
  const counts = new Map<string, number>();
  for (const entry of modules) counts.set(entry.licence, (counts.get(entry.licence) ?? 0) + 1);
  lines.push(
    '## Go modules',
    '',
    'The server and the agent are Go programs. These modules are linked into them;',
    'test-only and toolchain modules are not in the shipped binaries. The same',
    'command regenerates this section.',
    '',
    '| Licence | Modules |',
    '| --- | --- |',
  );
  for (const [licence, count] of [...counts.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    lines.push(`| ${licence} | ${count} |`);
  }
  lines.push('');
  const groups = new Map<string, { licence: string; text: string; modules: string[] }>();
  for (const entry of modules) {
    const key = entry.licence + '\n' + entry.text;
    const group = groups.get(key) ?? { licence: entry.licence, text: entry.text, modules: [] };
    group.modules.push(entry.module);
    groups.set(key, group);
  }
  for (const group of groups.values()) {
    lines.push(`### ${group.licence}`, '', '```text', group.text, '```', '');
    lines.push(
      `Used by: ${group.modules.map((module) => `\`${module.replace(/@[^@]*$/, '')}\``).join(', ')}`,
      '',
    );
  }
}

function write(entries: PackageEntry[], allowlist: Allowlist): void {
  const groups = [...groupByLicense(entries).entries()].sort((a, b) => a[0].localeCompare(b[0]));

  const lines: string[] = [
    '# Third-party licences',
    '',
    'Sett is released under the Apache License 2.0 (see LICENSE and NOTICE). The packages below are',
    'included in this build. Each one is used under the licence shown, and the full',
    'text of that licence is reproduced once per licence.',
    '',
    'Generated from the dependency tree. Regenerate with `pnpm licenses:write`; do not',
    'edit this file by hand.',
    '',
    '## Summary',
    '',
    '| Licence | Packages |',
    '| --- | --- |',
  ];

  for (const [license, packages] of groups) {
    lines.push(`| ${license} | ${packages.length} |`);
  }
  lines.push('');

  for (const [license, packages] of groups) {
    lines.push(`## ${license}`, '');
    const text = packages.map(findLicenceText).find((value) => value !== undefined);
    if (text) {
      lines.push('```text', text, '```', '');
    } else {
      lines.push('_The licence text was not found in the installed package._', '');
    }
    lines.push('Used by:', '');
    for (const entry of packages) {
      const homepage = entry.homepage ? ` — ${entry.homepage}` : '';
      // No version: a patch bump must not invalidate the notice (the lockfile
      // records versions); the notice is about attribution.
      lines.push(`- ${entry.name}${homepage}`);
    }
    lines.push('');
  }

  appendGoModules(lines);
  const denied = entries.filter((entry) => !isAllowed(entry, allowlist));
  writeFileSync(outputPath, `${lines.join('\n')}`, 'utf8');
  console.log(`Wrote ${outputPath} (${groups.length} licences, ${entries.length} packages).`);
  if (denied.length > 0) {
    console.error(`${denied.length} package(s) are outside the allowlist; the gate will fail.`);
    process.exit(1);
  }
}

const mode = process.argv[2] ?? 'check';
const allowlist = readAllowlist();
const entries = readLicences();

if (mode === 'check') {
  check(entries, allowlist);
} else if (mode === 'write') {
  write(entries, allowlist);
} else {
  fail(`Unknown mode "${mode}". Use "check" or "write".`);
}
