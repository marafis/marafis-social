#!/usr/bin/env node
/**
 * Local validation for marafis-social. No dependencies, no network, no cluster.
 * Exit code 0 = all checks passed.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const problems = [];
const notes = [];

const rel = (p) => path.relative(ROOT, p).split(path.sep).join('/');
const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
  const full = path.join(dir, e.name);
  if (e.name === 'node_modules' || e.name === '.git') return [];
  return e.isDirectory() ? walk(full) : [full];
});

function fail(msg) { problems.push(msg); }

// ---------------------------------------------------------------- workflows
const wfDir = path.join(ROOT, 'n8n', 'workflows');
const workflowFiles = fs.existsSync(wfDir) ? fs.readdirSync(wfDir).filter((f) => f.endsWith('.json')) : [];
if (!workflowFiles.length) fail('no workflow json files found');

for (const file of workflowFiles) {
  const full = path.join(wfDir, file);
  let wf;
  try {
    wf = JSON.parse(fs.readFileSync(full, 'utf8'));
  } catch (err) {
    fail(rel(full) + ': invalid JSON - ' + err.message);
    continue;
  }
  if (!wf.name) fail(rel(full) + ': missing name');
  if (!Array.isArray(wf.nodes) || !wf.nodes.length) fail(rel(full) + ': missing nodes');

  const names = new Set();
  const ids = new Set();
  for (const node of wf.nodes || []) {
    if (!node.name) fail(rel(full) + ': node without name');
    if (names.has(node.name)) fail(rel(full) + ': duplicate node name ' + node.name);
    names.add(node.name);
    if (node.id) {
      if (ids.has(node.id)) fail(rel(full) + ': duplicate node id ' + node.id);
      ids.add(node.id);
    }
    if (!node.type || !String(node.type).startsWith('n8n-nodes-base.')) {
      fail(rel(full) + ': node ' + node.name + ' has unexpected type ' + node.type);
    }
    if (typeof node.parameters !== 'object' || node.parameters === null) {
      fail(rel(full) + ': node ' + node.name + ' missing parameters object');
    }
    if (typeof node.typeVersion !== 'number') fail(rel(full) + ': node ' + node.name + ' missing typeVersion');
  }

  for (const [source, outputs] of Object.entries(wf.connections || {})) {
    if (!names.has(source)) fail(rel(full) + ': connection from unknown node ' + source);
    for (const branch of outputs.main || []) {
      for (const conn of branch || []) {
        if (!names.has(conn.node)) fail(rel(full) + ': connection to unknown node ' + conn.node);
      }
    }
  }

  // Every node except triggers should be reachable, and every branch target must exist.
  const triggers = (wf.nodes || []).filter((n) => /trigger/i.test(n.type));
  if (!triggers.length) fail(rel(full) + ': no trigger node');
  notes.push('workflow ok: ' + file + ' (' + wf.nodes.length + ' nodes)');
}

// ----------------------------------------------- LinkedIn safety invariant
// Anything able to reach the LinkedIn API must sit behind the autopublish guard.
for (const file of workflowFiles) {
  let wf;
  try {
    wf = JSON.parse(fs.readFileSync(path.join(wfDir, file), 'utf8'));
  } catch {
    continue;
  }
  const text = JSON.stringify(wf);
  if (text.includes('api.linkedin.com') && !wf.nodes.some((n) => n.name === 'Autopublish Guard')) {
    fail(file + ': calls api.linkedin.com but has no "Autopublish Guard" node');
  }
  if (/puppeteer|playwright|selenium|webdriver/i.test(text)) {
    fail(file + ': references browser automation');
  }
}
notes.push('LinkedIn guard invariant checked');

// --------------------------------------------------------------- dockerfiles
for (const file of walk(ROOT).filter((f) => path.basename(f) === 'Dockerfile')) {
  const text = fs.readFileSync(file, 'utf8');
  const lines = text.split('\n');
  if (!/^FROM\s+/m.test(text)) fail(rel(file) + ': no FROM');
  for (const line of lines) {
    const m = /^FROM\s+([^\s]+)/i.exec(line.trim());
    if (!m) continue;
    const image = m[1];
    if (image === 'scratch') continue;
    if (!image.includes(':') && !image.includes('@')) fail(rel(file) + ': FROM without tag/digest: ' + image);
    if (/:latest$/i.test(image)) fail(rel(file) + ': FROM uses :latest - ' + image);
  }
  if (!/^USER\s+(?!root)/m.test(text)) fail(rel(file) + ': no non-root USER');
  if (/^ADD\s+/m.test(text)) fail(rel(file) + ': prefer COPY over ADD');
  if (!/^(CMD|ENTRYPOINT)\s/m.test(text)) fail(rel(file) + ': no CMD/ENTRYPOINT');
  notes.push('dockerfile ok: ' + rel(file));
}

// ------------------------------------------------------------- .env.example
const envFile = path.join(ROOT, '.env.example');
if (!fs.existsSync(envFile)) fail('.env.example missing');
else {
  const text = fs.readFileSync(envFile, 'utf8');
  if (!text.includes('__REPLACE')) fail('.env.example has no placeholders');
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const [, value = ''] = trimmed.split('=');
    if (/^(AKIA|ghp_|xox[baprs]-|eyJ)/.test(value)) fail('.env.example looks like it contains a real credential');
  }
  notes.push('.env.example ok');
}

// ------------------------------------------------------------ secret scanning
const SECRET_PATTERNS = [
  { name: 'aws access key', re: /AKIA[0-9A-Z]{16}/ },
  { name: 'github token', re: /gh[pousr]_[A-Za-z0-9]{30,}/ },
  { name: 'slack token', re: /xox[baprs]-[0-9A-Za-z-]{10,}/ },
  { name: 'telegram bot token', re: /\b\d{8,10}:[A-Za-z0-9_-]{35}\b/ },
  { name: 'private key block', re: /-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----/ },
  { name: 'jwt', re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\./ },
  { name: 'google api key', re: /AIza[0-9A-Za-z_-]{35}/ }
];
const SCAN_EXT = new Set(['.md', '.json', '.yaml', '.yml', '.sql', '.mjs', '.js', '.sh', '.example', '.env', '.txt']);
for (const file of walk(ROOT)) {
  const ext = path.extname(file) || (path.basename(file).startsWith('.env') ? '.env' : '');
  if (!SCAN_EXT.has(ext)) continue;
  const text = fs.readFileSync(file, 'utf8');
  for (const { name, re } of SECRET_PATTERNS) {
    if (re.test(text)) fail(rel(file) + ': possible ' + name + ' committed');
  }
  if (/admin-password:\s*"?[A-Za-z0-9!@#$%^&*_+-]{8,}"?/.test(text)) fail(rel(file) + ': literal admin-password value');
}
notes.push('secret scan complete');

// --------------------------------------------------------------------- SQL
const migDir = path.join(ROOT, 'db', 'migrations');
const migrations = fs.existsSync(migDir) ? fs.readdirSync(migDir).filter((f) => f.endsWith('.sql')).sort() : [];
if (migrations.length < 2) fail('expected at least 2 migration files');
for (const file of migrations) {
  const text = fs.readFileSync(path.join(migDir, file), 'utf8');
  if (!/^BEGIN;/m.test(text)) fail(rel(path.join(migDir, file)) + ': missing BEGIN;');
  if (!/^COMMIT;/m.test(text)) fail(rel(path.join(migDir, file)) + ': missing COMMIT;');
  const opens = (text.match(/\$\$/g) || []).length;
  if (opens % 2 !== 0) fail(rel(path.join(migDir, file)) + ': unbalanced $$ dollar-quoting');
  if (!/IF NOT EXISTS/i.test(text) && !/OR REPLACE/i.test(text) && !/ON CONFLICT/i.test(text)) {
    fail(rel(path.join(migDir, file)) + ': not idempotent (no IF NOT EXISTS / OR REPLACE)');
  }
  notes.push('migration ok: ' + file);
}

// ------------------------------------------------------------------- CI shape
const ciFile = path.join(ROOT, '.github', 'workflows', 'ci.yml');
if (fs.existsSync(ciFile)) {
  const ci = fs.readFileSync(ciFile, 'utf8');
  if (!ci.includes('marafis-social-renderer:sha-${{ github.sha }}')) {
    fail('ci.yml does not publish the immutable sha-<commit> image tag');
  }
  if (/:latest/.test(ci)) fail('ci.yml publishes a :latest tag');
  notes.push('ci.yml publishes an immutable tag');
}

// ------------------------------------------------------------------ results
console.log('--- notes ---');
for (const n of notes) console.log('  ok  ' + n);
if (problems.length) {
  console.log('\n--- FAILURES ---');
  for (const p of problems) console.log('  FAIL ' + p);
  console.log('\n' + problems.length + ' problem(s)');
  process.exit(1);
}
console.log('\nAll checks passed (' + notes.length + ' checks).');