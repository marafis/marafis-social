#!/usr/bin/env node
/**
 * Pins the renderer image reference in marafis-infra to an immutable form.
 *
 *   node scripts/pin-renderer-image.mjs --sha <full-commit-sha>
 *   node scripts/pin-renderer-image.mjs --digest sha256:<manifest-digest>
 *   node scripts/pin-renderer-image.mjs --show
 *
 * Why this exists: a bare version tag such as 0.1.0 or latest can be re-pushed,
 * so what runs in the cluster could silently change. Pinning to a commit tag or a
 * digest makes the deployed artefact immutable and auditable.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MANIFEST = path.resolve(ROOT, '..', 'marafis-infra', 'infra', 'social', 'renderer-deployment.yaml');
const REPO_IMAGE = 'ghcr.io/marafis/marafis-social-renderer';

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i === -1 ? null : (args[i + 1] || null);
};

if (!fs.existsSync(MANIFEST)) {
  console.error('manifest not found: ' + MANIFEST);
  console.error('Expected marafis-social and marafis-infra to be sibling directories.');
  process.exit(1);
}

const current = fs.readFileSync(MANIFEST, 'utf8');
const match = current.match(/image:\s*(\S+)\n/);
if (!match) {
  console.error('could not find an image line in ' + MANIFEST);
  process.exit(1);
}

const sha = flag('--sha');
const digest = flag('--digest');

if (args.includes('--show') || (!sha && !digest)) {
  console.log('current reference : ' + match[1]);
  console.log('target            : ' + REPO_IMAGE);
  console.log('');
  console.log('usage:');
  console.log('  --sha <40-char commit sha>      -> ' + REPO_IMAGE + ':sha-<sha>');
  console.log('  --digest sha256:<64 hex chars>  -> ' + REPO_IMAGE + '@sha256:<digest>');
  process.exit(0);
}

let reference;
if (digest) {
  if (!/^sha256:[0-9a-f]{64}$/i.test(digest)) {
    console.error('invalid digest, expected sha256:<64 hex chars>');
    process.exit(1);
  }
  reference = REPO_IMAGE + '@' + digest.toLowerCase();
} else {
  if (!/^[0-9a-f]{40}$/i.test(sha)) {
    console.error('invalid --sha, expected a full 40-character commit SHA');
    process.exit(1);
  }
  reference = REPO_IMAGE + ':sha-' + sha.toLowerCase();
}

const updated = current.replace(/image:\s*\S+\n/, 'image: ' + reference + '\n');
if (updated === current) {
  console.error('manifest unchanged - the image line was not replaced');
  process.exit(1);
}
fs.writeFileSync(MANIFEST, updated);
console.log('pinned: ' + reference);
console.log('file  : ' + MANIFEST);
