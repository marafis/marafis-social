#!/usr/bin/env node
/**
 * Generates marafis-infra/infra/social/workflows-configmap.yaml from n8n/workflows/*.json.
 * The generated file is committed so that marafis-infra stays self-contained for Argo CD,
 * but it is never hand-edited: it is a build artefact of this repository.
 *
 *   node scripts/render-workflows-configmap.mjs [--out <path>]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const wfDir = path.join(ROOT, 'n8n', 'workflows');
const outArgIdx = process.argv.indexOf('--out');
const defaultOut = path.resolve(ROOT, '..', 'marafis-infra', 'infra', 'social', 'workflows-configmap.yaml');
const outFile = outArgIdx > -1 ? path.resolve(process.argv[outArgIdx + 1]) : defaultOut;

const files = fs.readdirSync(wfDir).filter((f) => f.endsWith('.json')).sort();
if (!files.length) {
  console.error('no workflows found in ' + wfDir);
  process.exit(1);
}

const lines = [];
lines.push('# GENERATED FILE - DO NOT EDIT BY HAND.');
lines.push('# Source: marafis-social/n8n/workflows/*.json');
lines.push('# Regenerate: node scripts/render-workflows-configmap.mjs');
lines.push('#');
lines.push('# Import once n8n is running:');
lines.push('#   kubectl -n social exec deploy/social-n8n -- n8n import:workflow --separate --input=/workflows');
lines.push('apiVersion: v1');
lines.push('kind: ConfigMap');
lines.push('metadata:');
lines.push('  name: social-workflows');
lines.push('  namespace: social');
lines.push('  annotations:');
lines.push('    argocd.argoproj.io/sync-wave: "-3"');
lines.push('  labels:');
lines.push('    app.kubernetes.io/name: marafis-social');
lines.push('    app.kubernetes.io/component: workflows');
lines.push('data:');
for (const file of files) {
  const body = fs.readFileSync(path.join(wfDir, file), 'utf8').replace(/\r\n/g, '\n');
  // Every line must be indented under the YAML block scalar.
  const indented = body.replace(/\n$/, '').split('\n').map((l) => (l.length ? '    ' + l : '')).join('\n');
  lines.push('  ' + file + ': |');
  lines.push(indented);
}

fs.mkdirSync(path.dirname(outFile), { recursive: true });
fs.writeFileSync(outFile, lines.join('\n') + '\n');
console.log('wrote ' + outFile + ' (' + files.length + ' workflows)');