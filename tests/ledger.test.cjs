'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawn, spawnSync} = require('node:child_process');
const {record} = require('../hooks/ledger.cjs');
const script = path.resolve(__dirname, '../hooks/ledger.cjs');
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'autoledger-test-'));
  t.after(() => fs.rmSync(root, {recursive:true, force:true}));
  fs.mkdirSync(path.join(root, 'demo'));
  fs.writeFileSync(path.join(root, 'demo/sample.cpp'), 'int value = 0;\n');
  return root;
}
function event(root, id='tool-1', file='demo/sample.cpp') {
  return {hook_event_name:'PostToolUse', session_id:'test-session', tool_use_id:id, tool_name:'Edit', cwd:root, tool_input:{file_path:path.join(root,file)}};
}
const ledger = root => fs.readFileSync(path.join(root,'docs/decisions.md'),'utf8');
const count = root => (ledger(root).match(/^<!-- autoledger:/gm)||[]).length;
test('M1/M2: ten synthetic success events create ten complete records', async t => {
  const root=fixture(t);
  for(let i=1;i<=10;i++) {
    fs.writeFileSync(path.join(root,'demo/sample.cpp'), `int value = ${i};\n`);
    assert.equal(await record(event(root,`tool-${i}`),root),'recorded');
  }
  assert.equal(count(root),10);
  const content=ledger(root);
  for(let i=1;i<=10;i++) assert.ok(content.includes(`## tool-${i}\n`));
  assert.equal((content.match(/- 파일: demo\/sample.cpp/g)||[]).length,10);
  assert.equal((content.match(/- 시각: \d{4}-\d{2}-\d{2}T/g)||[]).length,10);
});
test('M3: replay is idempotent and preserves original bytes',async t=>{
  const root=fixture(t);await record(event(root),root);const before=ledger(root);
  assert.equal(await record(event(root),root),'duplicate');assert.equal(ledger(root),before);
});
test('M4: ledger edits are ignored without generating output',async t=>{
  const root=fixture(t);await record(event(root),root);const before=ledger(root);
  assert.equal(await record(event(root,'ledger-edit','docs/decisions.md'),root),'ignored-ledger');
  assert.equal(ledger(root),before);
});
test('M5: actual filesystem obstruction returns nonzero and visible stderr',t=>{
  const root=fixture(t);fs.writeFileSync(path.join(root,'docs'),'not a directory');
  const run=spawnSync(process.execPath,[script],{input:JSON.stringify(event(root)),encoding:'utf8',env:{...process.env,CLAUDE_PROJECT_DIR:root}});
  assert.equal(run.status,1);assert.match(run.stderr,/\[AutoLedger ERROR\]/);assert.equal(run.stdout,'');
});
test('stdin CLI records a valid event',t=>{
  const root=fixture(t);
  const run=spawnSync(process.execPath,[script],{input:JSON.stringify(event(root)),encoding:'utf8',env:{...process.env,CLAUDE_PROJECT_DIR:root}});
  assert.equal(run.status,0);assert.equal(count(root),1);
});
test('malformed JSON reports an error',t=>{
  const root=fixture(t);
  const run=spawnSync(process.execPath,[script],{input:'{bad',encoding:'utf8',env:{...process.env,CLAUDE_PROJECT_DIR:root}});
  assert.equal(run.status,1);assert.match(run.stderr,/AutoLedger ERROR/);
});
test('failed and unrelated tool events are ignored',async t=>{
  const root=fixture(t);
  assert.equal(await record({...event(root),hook_event_name:'PostToolUseFailure'},root),'ignored');
  assert.equal(await record({...event(root),tool_name:'Read'},root),'ignored');
  assert.equal(fs.existsSync(path.join(root,'docs')),false);
});
test('missing event ID is rejected',async t=>{
  const root=fixture(t);await assert.rejects(record({...event(root),tool_use_id:''},root),/Missing tool_use_id/);
});
test('same tool ID in different sessions remains distinct',async t=>{
  const root=fixture(t);await record(event(root),root);await record({...event(root),session_id:'another'},root);assert.equal(count(root),2);
});
test('outside-project files are ignored',async t=>{
  const root=fixture(t);assert.equal(await record(event(root,'external','../external.cpp'),root),'ignored-outside');
});
test('parallel CLI writers preserve ten distinct events and deduplicate replays',async t=>{
  const root=fixture(t);
  const run=id=>new Promise((resolve,reject)=>{
    const child=spawn(process.execPath,[script],{env:{...process.env,CLAUDE_PROJECT_DIR:root}});let errors='';
    child.stderr.on('data',d=>errors+=d);child.on('error',reject);
    child.on('close',code=>code===0?resolve():reject(new Error(errors)));child.stdin.end(JSON.stringify(event(root,`parallel-${id}`)));
  });
  await Promise.all(Array.from({length:20},(_,i)=>run(i%10)));assert.equal(count(root),10);
});
test('F1: a junction project root records in the canonical project',async t=>{
  const base=fixture(t);const alias=path.join(base,'alias');
  const real=path.join(base,'real');fs.mkdirSync(real);fs.mkdirSync(path.join(real,'demo'));
  fs.writeFileSync(path.join(real,'demo/sample.cpp'),'int value = 1;');
  try { fs.symlinkSync(real,alias,process.platform==='win32'?'junction':'dir'); }
  catch(err) {
    if(['EPERM','EACCES'].includes(err.code)) { t.skip('Environment disallows junction/symlink creation'); return; }
    throw err;
  }
  t.after(()=>{if(fs.existsSync(alias))fs.unlinkSync(alias);});
  assert.equal(await record(event(alias),alias),'recorded');
  assert.equal(count(real),1);assert.match(ledger(real),/demo\/sample.cpp/);
});
test('F4: CRLF ledger replay preserves bytes without duplicates',async t=>{
  const root=fixture(t);await record(event(root),root);
  const crlf=ledger(root).replace(/\r?\n/g,'\r\n');fs.writeFileSync(path.join(root,'docs/decisions.md'),crlf);
  assert.equal(await record(event(root),root),'duplicate');assert.equal(ledger(root),crlf);assert.equal(count(root),1);
});
test('F10: Write event records through stdin CLI',t=>{
  const root=fixture(t);
  const run=spawnSync(process.execPath,[script],{input:JSON.stringify({...event(root),tool_name:'Write'}),encoding:'utf8',env:{...process.env,CLAUDE_PROJECT_DIR:root}});
  assert.equal(run.status,0);assert.match(ledger(root),/- 도구: Write/);
});
test('F9: literal HTML entities in paths retain their meaning',async t=>{
  const root=fixture(t);fs.writeFileSync(path.join(root,'demo/a&#60;.cpp'),'int value=0;');
  await record(event(root,'entity','demo/a&#60;.cpp'),root);
  assert.match(ledger(root),/a&#38;#60;\.cpp/);
});
test('F1 unit: canonical root and target are compared after resolving an alias',async t=>{
  const root=fixture(t), alias=root+'-alias';const realpath=fs.realpathSync;
  t.mock.method(fs,'realpathSync',value=>{
    const v=String(value);
    return realpath(v===alias || v.startsWith(alias+path.sep) ? root+v.slice(alias.length) : v);
  });
  assert.equal(await record(event(alias),alias),'recorded');
  assert.equal(count(root),1);assert.match(ledger(root),/demo\/sample.cpp/);
});
