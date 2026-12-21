// Historical command, now backed by the same isolated PostgreSQL race as CI.
// Each cohort receives its own slot. No remote connection or credential is used.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const check = spawnSync(process.execPath, ['scripts/certification/postgres.mjs', 'rc1_slot_constraint.sql'],
  { cwd: root, stdio: 'inherit' });
if (check.error) throw check.error;
process.exitCode = check.status ?? 1;
