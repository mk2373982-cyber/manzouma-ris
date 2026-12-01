// Rebuild to a temporary file: never change the developer's working tree.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ris-css-check-'));
try {
  const output = path.join(dir, 'tailwind.css');
  const cli = require.resolve('tailwindcss/lib/cli.js');
  const result = spawnSync(process.execPath, [cli, '--minify', '-o', output], { cwd: root, encoding: 'utf8' });
  if (result.error || result.status !== 0) {
    console.error(result.error || result.stderr || result.stdout || 'Tailwind build failed');
    process.exitCode = 1;
  } else if (!fs.readFileSync(output).equals(fs.readFileSync(path.join(root, 'public/tailwind.css')))) {
    console.error('Generated public/tailwind.css is out of date. Run npm run build:css and commit the result.');
    process.exitCode = 1;
  } else console.log('Generated Tailwind CSS matches the committed stylesheet.');
} catch (err) {
  console.error(err.message);
  process.exitCode = 1;
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
