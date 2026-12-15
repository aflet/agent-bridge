import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const args = process.argv.slice(2);
if (args.length === 1 && args[0] === '--version') {
  console.log('dsh v1.2.3-rc.2');
  process.exit(0);
}
if (process.env.DSH_FIXTURE_COUNT) {
  fs.appendFileSync(process.env.DSH_FIXTURE_COUNT, args.includes('--dump-config') ? 'inspect\n' : 'run\n');
}
if (args.includes('--dump-config')) {
  if (args.join(' ') !== '--profile headless --dump-config') process.exit(10);
  if (process.env.DSH_FIXTURE_WAIT) {
    // Simulate a dump still in progress. Terminate when the parent closes
    // its pipe, including on Windows hosts where taskkill is restricted.
    process.stdout.on('error', () => process.exit(12));
    setInterval(() => process.stdout.write('# loading\n'), 100);
    setTimeout(() => process.exit(11), 15_000);
  } else {
    console.error('PRIVATE diagnostic');
    console.log(process.env.DSH_FIXTURE_PROFILE ?? '[]');
    process.exitCode = Number(process.env.DSH_FIXTURE_DUMP_CODE ?? 0);
  }
} else if (process.env.DSH_FIXTURE_SKIP_GUARD) {
  process.stdin.on('data', () => process.exit(7));
  setTimeout(() => process.exit(0), 250);
} else {
  if (args.includes('--patch')) {
    const patch = args[args.indexOf('--patch') + 1];
    const name = fs.readFileSync(patch, 'utf8').match(/name: (.+)/)?.[1];
    if (name) {
      const guard = await import(pathToFileURL(path.resolve(path.dirname(patch), name)));
      guard.apply({ tools: { guard() {} } });
    }
  }
  const prompt = fs.readFileSync(0, 'utf8');
  console.log(JSON.stringify({ cwd: process.cwd(), mode: process.env.DSH_PERMISSION_MODE, args, prompt }));
}
