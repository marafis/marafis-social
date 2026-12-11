#!/usr/bin/env node
/**
 * Generates marafis-infra/infra/social/migrations-configmap.yaml from db/migrations/*.sql.
 * Consumed by the migrate init-container of the n8n deployment.
 *
 *   node scripts/render-migrations-configmap.mjs [--out <path>]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const migDir = path.join(ROOT, 'db', 'migrations');
const outArgIdx = process.argv.indexOf('--out');
const defaultOut = path.resolve(ROOT, '..', 'marafis-infra', 'infra', 'social', 'migrations-configmap.yaml');
const outFile = outArgIdx > -1 ? path.resolve(process.argv[outArgIdx + 1]) : defaultOut;

const files = fs.readdirSync(migDir).filter((f) => f.endsWith('.sql')).sort();
if (!files.length) {
  console.error('no migrations found in ' + migDir);
  process.exit(1);
}

const lines = [
  '# GENERATED FILE - DO NOT EDIT BY HAND.',
  '# Source: marafis-social/db/migrations/*.sql',
  '# Regenerate: node scripts/render-migrations-configmap.mjs',
  'apiVersion: v1',
  'kind: ConfigMap',
  'metadata:',
  '  name: social-migrations',
  '  namespace: social',
  '  annotations:',
  '    argocd.argoproj.io/sync-wave: "-3"',
  '  labels:',
  '    app.kubernetes.io/name: marafis-social',
  '    app.kubernetes.io/component: migrations',
  'data:'
];

for (const file of files) {
  const body = fs.readFileSync(path.join(migDir, file), 'utf8').replace(/\r\n/g, '\n');
  const indented = body.replace(/\n$/, '').split('\n').map((l) => (l.length ? '    ' + l : '')).join('\n');
  lines.push('  ' + file + ': |');
  lines.push(indented);
}

fs.mkdirSync(path.dirname(outFile), { recursive: true });
fs.writeFileSync(outFile, lines.join('\n') + '\n');
console.log('wrote ' + outFile + ' (' + files.length + ' migrations)');