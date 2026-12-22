// Pterodactyl egg → Hearth template, metadata only.
//
//   node scripts/import-egg.ts <egg.json> --out <template.json> [options]
//
//   --image <label|ref>   which docker image to use when the egg offers several
//   --port <number>      the game's container port, when the egg does not name one
//   --protocol tcp|udp   defaults to tcp
//   --id <template-id>   defaults to a slug of the egg name
//   --data-target <path> the container's data folder, defaults to /data
//   --curate             write the template even if the egg has an install script
//
// Exit codes: 0 wrote a template, 1 refused, 2 refused because of an install
// script (the script is printed, never run).
import { readFileSync, writeFileSync } from 'node:fs';

import { convertEgg, EggImportRefused, type EggImportOptions } from '@hearth/game-templates';

const USAGE = `Usage: node scripts/import-egg.ts <egg.json> --out <template.json> [options]

Options:
  --image <label|ref>   which docker image to use when the egg offers several
  --port <number>      the game's container port, when the egg does not name one
  --protocol tcp|udp   defaults to tcp
  --id <template-id>   defaults to a slug of the egg name
  --data-target <path> the container's data folder, defaults to /data
  --curate             write the template even if the egg has an install script
`;

function fail(message: string, code = 1): never {
  console.error(message);
  process.exit(code);
}

const argv = process.argv.slice(2);
let file: string | null = null;
let out: string | null = null;
const options: EggImportOptions = {};

for (let index = 0; index < argv.length; index += 1) {
  const arg = argv[index] as string;
  const next = (): string => {
    index += 1;
    const value = argv[index];
    if (value === undefined) fail(`${arg} needs a value.`);
    return value;
  };
  if (arg === '--help' || arg === '-h') {
    console.log(USAGE);
    process.exit(0);
  } else if (arg === '--out') out = next();
  else if (arg === '--image') options.image = next();
  else if (arg === '--port') options.port = Number(next());
  else if (arg === '--protocol') {
    const protocol = next();
    if (protocol !== 'tcp' && protocol !== 'udp') fail('--protocol is tcp or udp.');
    options.protocol = protocol;
  } else if (arg === '--id') options.id = next();
  else if (arg === '--data-target') options.dataTarget = next();
  else if (arg === '--curate') options.curate = true;
  else if (arg.startsWith('-')) fail(`Unknown option ${arg}.\n\n${USAGE}`);
  else if (file) fail('One egg at a time.');
  else file = arg;
}

if (!file) fail(USAGE);
if (!out) fail('Say where to write the template with --out.');

let egg: unknown;
try {
  egg = JSON.parse(readFileSync(file, 'utf8'));
} catch (error) {
  fail(`Could not read ${file}: ${error instanceof Error ? error.message : String(error)}`);
}

try {
  const template = convertEgg(egg, options);
  writeFileSync(out, `${JSON.stringify(template, null, 2)}\n`);
  console.error(`Wrote ${template.id} to ${out}.`);
} catch (error) {
  if (error instanceof EggImportRefused) {
    console.error(`Refused: ${error.message}`);
    if (error.script) {
      console.error(`\nThe install script it would have run:\n\n${error.script}`);
    }
    process.exit(error.script ? 2 : 1);
  }
  throw error;
}
