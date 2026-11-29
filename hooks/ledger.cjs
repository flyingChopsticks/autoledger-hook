'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

function required(value, name) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`Missing ${name}`);
  return value;
}
function within(root, file) {
  const relative = path.relative(root, file);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}
function text(value) { return String(value).replace(/[\r\n]/g, ' ').replace(/[&<>`|]/g, c => `&#${c.charCodeAt(0)};`); }
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

async function record(event, projectRoot) {
  if (!event || typeof event !== 'object') throw new Error('Expected JSON object');
  if (event.hook_event_name !== 'PostToolUse' || !['Write', 'Edit'].includes(event.tool_name)) return 'ignored';
  const root = fs.realpathSync(projectRoot);
  const session = required(event.session_id, 'session_id');
  const id = required(event.tool_use_id, 'tool_use_id');
  const target = path.resolve(event.cwd || root, required(event.tool_input?.file_path, 'tool_input.file_path'));
  const lexicalRoot = path.resolve(projectRoot);
  if (!within(lexicalRoot, target) && !within(root, target)) return 'ignored-outside';
  let relative = path.relative(within(lexicalRoot, target) ? lexicalRoot : root, target).replaceAll(path.sep, '/');
  // Generated output must never create new ledger records.
  if (relative.toLowerCase() === 'docs/decisions.md' || relative.toLowerCase().startsWith('.autoledger/')) return 'ignored-ledger';
  // Check physical path too, so an in-project link cannot disguise an external file.
  const physicalTarget = fs.realpathSync(target);
  if (!within(root, physicalTarget)) return 'ignored-outside';
  relative = path.relative(root, physicalTarget).replaceAll(path.sep, '/');
  if (relative.toLowerCase() === 'docs/decisions.md' || relative.toLowerCase().startsWith('.autoledger/')) return 'ignored-ledger';
  const docs = path.join(root, 'docs');
  fs.mkdirSync(docs, {recursive: true});
  if (fs.lstatSync(docs).isSymbolicLink() || !within(root, fs.realpathSync(docs))) throw new Error('Unsafe docs directory');
  const ledger = path.join(docs, 'decisions.md');
  if (fs.existsSync(ledger) && fs.lstatSync(ledger).isSymbolicLink()) throw new Error('Ledger must not be a symlink');
  const state = path.join(root, '.autoledger');
  fs.mkdirSync(state, {recursive: true});
  if (fs.lstatSync(state).isSymbolicLink()) throw new Error('State directory must not be a symlink');
  const lock = path.join(state, 'ledger.lock');
  const deadline = Date.now() + 5000;
  while (true) {
    try { fs.mkdirSync(lock); break; }
    catch (err) {
      if (err.code !== 'EEXIST') throw err;
      if (Date.now() >= deadline) throw new Error('Ledger lock timeout; inspect abandoned lock before retry');
      await pause(25);
    }
  }
  const temp = path.join(docs, `.decisions-${crypto.randomUUID()}.tmp`);
  try {
    const key = crypto.createHash('sha256').update(JSON.stringify([session, id])).digest('hex');
    const marker = `<!-- autoledger:${key} -->`;
    const previous = fs.existsSync(ledger) ? fs.readFileSync(ledger, 'utf8') : '# AutoLedger decisions\n\n';
    if (previous.split(/\r?\n/).includes(marker)) return 'duplicate';
    const entry = `${marker}\n## ${text(id)}\n\n- 시각: ${new Date().toISOString()}\n- 세션: ${text(session)}\n- 도구: ${text(event.tool_name)}\n- 파일: ${text(relative)}\n- 내용: [System] 파일이 수정되었습니다\n- Why: 첫 마일스톤에서는 생성하지 않음\n\n`;
    // One atomic replacement stores both the record and its deduplication marker.
    // Existing content is preserved; a separate index cannot drift from the ledger.
    fs.writeFileSync(temp, previous + entry, {encoding: 'utf8', flag: 'wx'});
    fs.renameSync(temp, ledger);
    return 'recorded';
  } finally {
    if (fs.existsSync(temp)) fs.unlinkSync(temp);
    fs.rmdirSync(lock);
  }
}

async function main() {
  try {
    const input = JSON.parse(fs.readFileSync(0, 'utf8'));
    const root = process.env.CLAUDE_PROJECT_DIR || path.resolve(__dirname, '..');
    await record(input, root);
  } catch (err) {
    process.stderr.write(`[AutoLedger ERROR] ${err.message}\n`);
    process.exitCode = 1;
  }
}
if (require.main === module) main();
module.exports = {record};
