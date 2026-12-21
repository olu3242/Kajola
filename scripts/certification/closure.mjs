// A documentation integrity check is distinct from the executable local gates.
// Neither mode confers approval to move money, deploy, or invite pilot users.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, resolve, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';

const root = fileURLToPath(new URL('../../', import.meta.url));
const report = resolve(root, 'docs/certification/b01-b30/report.md');
const source = readFileSync(report,'utf8');
for (const [,target] of source.matchAll(/\]\(([^)]+)\)/g)) {
  if (target.startsWith('https://') || target.startsWith('#')) continue;
  const file = resolve(dirname(report),target.split('#')[0]);
  const path = relative(root,file);
  assert.ok(!isAbsolute(path) && !path.startsWith('..') && existsSync(file) && statSync(file).isFile(), 'Missing local evidence '+target);
}
const modes = new Set(process.argv.slice(2));
for (const flag of modes) assert.ok(['--pilot','--run','--json'].includes(flag), 'Unknown option '+flag);
const allowed = ['PASS','PARTIAL','FAIL','BLOCKED','DEFERRED'];
const rows = source.split(/\r?\n/).filter(line => /^\| B\d/.test(line)).map((line,i) => {
  const fields = line.slice(1,-1).split('|').map(field => field.trim());
  const [batch,scope,status,evidence,remaining] = fields;
  assert.equal(fields.length,5,line);
  assert.equal(batch,'B'+String(i+1).padStart(2,'0'),line);
  assert.ok(allowed.includes(status) && scope && evidence && remaining,line);
  assert.ok(/\]\((?!https:|#)[^)]+\)/.test(evidence), batch+' needs a local evidence link');
  return {batch,scope,status,evidence,remaining};
});
assert.equal(rows.length,30,'Report must cover B01 through B30 in order');
const counts = Object.fromEntries(allowed.map(s=>[s,rows.filter(r=>r.status===s).length]));
const decisions = ['Continued engineering','Build and CI','Protected staging','Supervised demonstrations',
  'Unpaid transactional UAT','Paid Lagos pilot','Production'];
const verdicts = Object.fromEntries(decisions.map(name=>{
  const matches = source.split(/\r?\n/).filter(line=>line.startsWith('| '+name+' |'));
  assert.equal(matches.length,1,'Missing or duplicated decision for '+name);
  const verdict = matches[0].split('|')[2].trim();
  assert.ok(['GO','GO WITH CONDITIONS','BLOCKED','NO-GO'].includes(verdict),name);
  return [name,verdict];
}));
const closed = counts.PASS===30 && ['Protected staging','Build and CI','Unpaid transactional UAT','Paid Lagos pilot'].every(k=>verdicts[k]==='GO');
if (modes.has('--json')) console.log(JSON.stringify({counts,rows,verdicts,closed},null,2));
else {
  console.table(rows.map(({batch,scope,status})=>({batch,scope,status})));
  console.log('Register verified. Documentary status only.', counts);
  console.log('Paid Lagos pilot:',verdicts['Paid Lagos pilot']);
}
if (modes.has('--run')) {
  assert.ok(process.env.npm_execpath,'Use npm run certify -- --run');
  for(const script of ['security:web','migrations:validate','typecheck','lint','test','test:postgres','build','test:e2e']) {
    const result = spawnSync(process.execPath,[process.env.npm_execpath,'run',script],{cwd:root,stdio:'inherit'});
    if (result.error) throw result.error;
    if (result.status!==0) process.exit(result.status ?? 1);
  }
}
if (modes.has('--pilot') && !closed) {
  console.error('Pilot gate closed. See the evidence register for unmet criteria.');
  process.exitCode=1;
}
