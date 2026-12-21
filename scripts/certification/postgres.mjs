// Run only against a fresh, private PostgreSQL cluster, never against a supplied URL.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { createServer } from 'node:net';
import { once } from 'node:events';
import assert from 'node:assert/strict';

const temp = realpathSync(tmpdir());
const dir = mkdtempSync(join(temp,'kajola-test-'));
const data = join(dir,'data');
const bin = process.env.PG_BIN || (existsSync('.turbo/kajola-checks/pg18/bin/postgres.exe')
  ? resolve('.turbo/kajola-checks/pg18/bin') : '');
const probe = createServer();
probe.listen(0,'127.0.0.1');
await once(probe,'listening');
const port = String(probe.address().port);
probe.close();
const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^PG/i.test(key))),
  PGHOST:'127.0.0.1', PGPORT:port, PGUSER:'postgres', PGDATABASE:'postgres',
  PGCONNECT_TIMEOUT:'4', PGPASSWORD:randomBytes(24).toString('hex'), PGOPTIONS:'-c client_min_messages=warning' };
const exe = name => join(bin,name);
function run(name,args,input) {
  return execFileSync(exe(name),args,{env,encoding:'utf8',windowsHide:true,input,
    stdio:name==='pg_ctl'?['ignore','ignore','ignore']:['pipe','pipe','inherit'],
    timeout:90000,maxBuffer:16*1024*1024})?.trim();
}
const sql = (db,statement) => run('psql',['-X','-v','ON_ERROR_STOP=1','-qAt','-d',db],statement);
const apply = (db,path) => run('psql',['-X','-v','ON_ERROR_STOP=1','-qAt','-d',db,'-1','-f',path]);
const fixtures = (db,path) => run('psql',['-X','-v','ON_ERROR_STOP=1','-qAt','-d',db,'-f',path]);
const files = dir => readdirSync(dir).filter(name=>name.endsWith('.sql')).sort().map(name=>join(dir,name));
const migrations = files('supabase/migrations');
const base = migrations.filter(path=>basename(path) < '20261221');
const forward = migrations.slice(base.length);
const requested = process.argv.slice(2);
const tests = files('tests/integration').filter(path => !requested.length || requested.includes(basename(path)));
assert.ok(tests.length && (!requested.length || tests.length === requested.length), 'Check SQL fixture filenames');
let running = false;
try {
  console.log(run('postgres',['--version']));
  const passfile = join(dir,'init.pw');
  writeFileSync(passfile,env.PGPASSWORD+'\n',{mode:0o600});
  run('initdb',['-D',data,'--encoding=UTF8','--locale=C','--no-sync','-U','postgres','-A','scram-sha-256','--pwfile='+passfile]);
  rmSync(passfile);
  const options = '-h 127.0.0.1 -p '+port+' -c max_connections=110 -c shared_buffers=32MB'+
    (process.platform === 'win32'?'':" -c unix_socket_directories='"+dir+"'");
  run('pg_ctl',['-D',data,'-l',join(dir,'server.log'),'-o',options,'-w','start']);
  running=true;
  assert.equal(realpathSync(sql('postgres','SHOW data_directory;')),realpathSync(data));
  sql('postgres', "CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS; CREATE DATABASE kajola;");
  // Stand-ins only for Supabase's claims helpers. No hosted auth or RLS certification implied.
  sql('kajola', "CREATE SCHEMA auth; CREATE FUNCTION auth.jwt() RETURNS jsonb STABLE LANGUAGE SQL AS $$ SELECT nullif(current_setting('request.jwt.claims',true),'')::jsonb $$; CREATE FUNCTION auth.uid() RETURNS uuid STABLE LANGUAGE SQL AS $$ SELECT (auth.jwt()->>'sub')::uuid $$; GRANT USAGE ON SCHEMA auth TO authenticated,anon,service_role;");
  for (const file of base) apply('kajola',file);
  console.log('Baseline migration replay:',base.length);
  if(!requested.length) {
    // Preserve a baseline record across the dump, restore and forward upgrade.
    const sentinel = sql('kajola', "INSERT INTO tenants(name,slug) VALUES('Restore fixture','restore-fixture') RETURNING id;");
    const backup = join(dir,'baseline.dump');
    run('pg_dump',['-Fc','-f',backup,'kajola']);
    sql('postgres','CREATE DATABASE upgraded;');
    run('pg_restore',['--exit-on-error','-d','upgraded',backup]);
    for(const file of forward) apply('upgraded',file);
    assert.equal(sql('upgraded', "SELECT id FROM tenants WHERE slug='restore-fixture' AND name='Restore fixture';"),sentinel);
    assert.match(sentinel,/^[0-9a-f-]{36}$/);
  }
  for(const file of forward) apply('kajola',file);
  if(!requested.length) {
    const schema = db => run('pg_dump',['--schema-only',db]).replace(/^\\(un)?restrict .*$/gm,'');
    assert.ok(schema('kajola') === schema('upgraded'),'Restored upgrade and fresh schema differ');
    console.log('Installed and restored upgrade:',migrations.length,'migrations, matching schemas');
  }
  if(!requested.length || requested.includes('rc1_slot_constraint.sql')) {
    apply('kajola','tests/integration/fixtures/slots.sql');
    for(const n of [2,20,50]) {
      run('pgbench',['-n','-c',String(n),'-j','2','-t','1','-D','cohort='+n,'-f','tests/integration/fixtures/claim.sql','kajola']);
      const rows = sql('kajola', 'SELECT count(*),count(*) FILTER (WHERE won),round(max(latency_ms),2) FROM qa.results WHERE cohort='+n);
      const [attempts,winners,ms] = rows.split('|').map(Number);
      assert.equal(attempts,n);
      assert.equal(winners,1);
      assert.equal(sql('kajola',"SELECT count(*) FROM qa.slots s JOIN bookings b USING(slot_id) WHERE b.status='held' AND cohort="+n),'1');
      console.log('PostgreSQL claims', {attempts,winners,expectedConflicts:n-1,maxClaimMs:ms});
    }
    fixtures('kajola','tests/integration/fixtures/tenant.sql');
  }
  for(const file of tests) {
    console.log('Testing',basename(file));
    const result = fixtures('kajola',file);
    if(result) console.log(result.slice(0,250));
  }
} catch(error) {
  if(!running && existsSync(join(dir,'server.log'))) console.error(readFileSync(join(dir,'server.log'),'utf8').slice(-650));
  console.error(error.message);
  process.exitCode=1;
} finally {
  if(running) run('pg_ctl',['-D',data,'-w','stop','-m','fast']);
  if(dirname(realpathSync(dir))===temp && /^kajola-test-[\w-]+$/.test(basename(dir))) rmSync(dir,{recursive:true,force:true,maxRetries:3});
}
