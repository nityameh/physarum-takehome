// Runs an npm script in every workspace that defines it, and exits non-zero
// if any run fails. Unlike `npm run <script> --workspaces`, it succeeds when
// there are no workspaces yet, so main stays green while answers arrive as PRs.
import { execSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const script = process.argv[2];
if (!script) {
  console.error('usage: node scripts/each-workspace.mjs <script>');
  process.exit(2);
}

const root = JSON.parse(readFileSync('package.json', 'utf8'));
const workspaces = root.workspaces ?? [];
let ran = 0;
for (const ws of workspaces) {
  const pkgPath = join(ws, 'package.json');
  if (!existsSync(pkgPath)) continue;
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  if (!pkg.scripts?.[script]) continue;
  console.log(`\n── ${ws}: npm run ${script} ──`);
  execSync(`npm run ${script} -w ${ws}`, { stdio: 'inherit' });
  ran += 1;
}
console.log(`\n${script}: ran in ${ran} workspace(s).`);
