// Collect available license and notice files from the sources resolved by the locked build.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import process from 'node:process';

const metadata = JSON.parse(readFileSync(process.argv[2], 'utf8'));
for (const pkg of metadata.packages.filter((p) => p.source)) {
  const dir = dirname(pkg.manifest_path);
  const files = readdirSync(dir).filter((name) => /^(?:licen[cs]e|copying|notice)(?:[._-]|$)/i.test(name));
  if (pkg.name === 'openh264-sys2') files.push('upstream/LICENSE');
  if (pkg.license_file && !files.includes(pkg.license_file)) files.push(pkg.license_file);
  process.stdout.write(`\n${pkg.name} ${pkg.version}\n${pkg.license ?? 'See license file'}\n`);
  process.stdout.write(`https://crates.io/crates/${pkg.name}/${pkg.version}\n`);
  for (const file of files) {
    const path = join(dir, file);
    if (statSync(path).isFile()) process.stdout.write(`\n${readFileSync(path, 'utf8')}\n`);
  }
}
