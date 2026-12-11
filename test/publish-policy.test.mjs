/**
 * Policy tests for the LinkedIn decision:
 *   automated LinkedIn publishing is disabled by default and must be
 *   impossible to trigger accidentally.
 *
 * These tests execute the SHIPPED guard code from n8n/workflows/03-publish.json
 * (not a reimplementation of it) and inspect the shipped routing graph and SQL.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const WF03 = JSON.parse(read('n8n/workflows/03-publish.json'));
const MIG = read('db/migrations/004_manual_linkedin.sql');

const guardNode = WF03.nodes.find((n) => n.name === 'Autopublish Guard');

/** Runs the real guard Code-node body with stubbed n8n globals. */
function runGuard(env, claim) {
  const fn = new Function('$', '$json', '$env', '$input', guardNode.parameters.jsCode);
  const $ = () => ({ first: () => ({ json: claim }), all: () => [{ json: claim }] });
  return fn($, claim, env, { first: () => ({ json: claim }) })[0].json;
}

const LINKEDIN = { platform: 'linkedin', publication_id: 'a'.repeat(8) + '-0000-0000-0000-000000000000' };
const FACEBOOK = { platform: 'facebook', publication_id: 'b'.repeat(8) + '-0000-0000-0000-000000000000' };

const inbound = (wf, target) => {
  const hits = [];
  for (const [source, outputs] of Object.entries(wf.connections || {})) {
    (outputs.main || []).forEach((branch, index) => {
      for (const edge of branch || []) if (edge.node === target) hits.push({ source, index });
    });
  }
  return hits;
};

const reachable = (wf, start) => {
  const seen = new Set();
  const stack = [start];
  while (stack.length) {
    const cur = stack.pop();
    if (seen.has(cur)) continue;
    seen.add(cur);
    for (const [source, outputs] of Object.entries(wf.connections || {})) {
      if (source !== cur) continue;
      for (const branch of outputs.main || []) for (const edge of branch || []) stack.push(edge.node);
    }
  }
  return seen;
};

test('the guard exists in the publish workflow', () => {
  assert.ok(guardNode, 'Autopublish Guard node must exist');
  assert.equal(guardNode.type, 'n8n-nodes-base.code');
});

test('LinkedIn is blocked when LINKEDIN_AUTOPUBLISH_ENABLED is false', () => {
  const out = runGuard({ LINKEDIN_AUTOPUBLISH_ENABLED: 'false' }, LINKEDIN);
  assert.equal(out.allow, false);
  assert.equal(out.enabled, false);
});

test('LinkedIn is blocked when the flag is absent entirely (default off)', () => {
  assert.equal(runGuard({}, LINKEDIN).allow, false);
  assert.equal(runGuard({ LINKEDIN_AUTOPUBLISH_ENABLED: '' }, LINKEDIN).allow, false);
  assert.equal(runGuard({ LINKEDIN_AUTOPUBLISH_ENABLED: 'no' }, LINKEDIN).allow, false);
  assert.equal(runGuard({ LINKEDIN_AUTOPUBLISH_ENABLED: '0' }, LINKEDIN).allow, false);
});

test('LinkedIn is allowed only when the flag is explicitly true', () => {
  assert.equal(runGuard({ LINKEDIN_AUTOPUBLISH_ENABLED: 'true' }, LINKEDIN).allow, true);
  assert.equal(runGuard({ LINKEDIN_AUTOPUBLISH_ENABLED: ' TRUE ' }, LINKEDIN).allow, true);
});

test('the flag never blocks Facebook', () => {
  assert.equal(runGuard({}, FACEBOOK).allow, true);
  assert.equal(runGuard({ LINKEDIN_AUTOPUBLISH_ENABLED: 'false' }, FACEBOOK).allow, true);
});

test('the LinkedIn HTTP node has exactly one inbound edge, from the guard', () => {
  const edges = inbound(WF03, 'LinkedIn Publish');
  assert.equal(edges.length, 1, 'LinkedIn must have a single controlled entry point');
  assert.equal(edges[0].source, 'Autopublish Guard');
  assert.equal(edges[0].index, 0, 'only the allow branch may reach the publisher');
});

test('the guard sends everything else to the manual branch, which cannot publish', () => {
  const guardOut = WF03.connections['Autopublish Guard'].main;
  assert.deepEqual(guardOut[1].map((e) => e.node), ['Manual Publication Only']);
  const fromManual = reachable(WF03, 'Manual Publication Only');
  assert.equal(fromManual.has('LinkedIn Publish'), false, 'manual branch must not reach the publisher');
  assert.equal(fromManual.has('Facebook Publish'), false);
});

test('Facebook keeps its own path, unaffected by the LinkedIn guard', () => {
  const edges = inbound(WF03, 'Facebook Publish');
  assert.deepEqual(edges.map((e) => e.source), ['Platform LinkedIn']);
  assert.equal(edges[0].index, 1);
});

test('a blocked LinkedIn branch reaches no platform API at all', () => {
  // Simulate the disabled case: guard returns allow=false, so execution follows branch 1.
  const out = runGuard({ LINKEDIN_AUTOPUBLISH_ENABLED: 'false' }, LINKEDIN);
  assert.equal(out.allow, false);
  const branch = out.allow ? 0 : 1;
  const next = WF03.connections['Autopublish Guard'].main[branch].map((e) => e.node);
  assert.deepEqual(next, ['Manual Publication Only']);
  const downstream = reachable(WF03, next[0]);
  for (const forbidden of ['LinkedIn Publish', 'Facebook Publish']) {
    assert.equal(downstream.has(forbidden), false, 'must not reach ' + forbidden);
  }
});

test('the claim query passes the autopublish flag to SQL', () => {
  const claim = WF03.nodes.find((n) => n.name === 'Claim Due');
  assert.match(claim.parameters.query, /claim_due_drafts\(\s*1\s*,\s*24\s*,/);
  assert.match(claim.parameters.query, /LINKEDIN_AUTOPUBLISH_ENABLED/);
});

test('SQL is the first gate: claim_due_drafts excludes LinkedIn unless enabled', () => {
  assert.match(MIG, /AND \(d\.platform <> 'linkedin' OR coalesce\(p_linkedin_autopublish, false\)\)/);
  assert.match(MIG, /p_linkedin_autopublish boolean DEFAULT false/);
});

test('SQL stores approved LinkedIn drafts as READY_FOR_MANUAL_PUBLICATION', () => {
  assert.match(MIG, /READY_FOR_MANUAL_PUBLICATION/);
  assert.match(MIG, /'MANUAL', now\(\), p_actor/);
});

test('manual publication has a closure function and a queue view', () => {
  assert.match(MIG, /CREATE OR REPLACE FUNCTION social\.mark_manual_published/);
  assert.match(MIG, /CREATE OR REPLACE VIEW social\.v_manual_queue/);
  assert.match(MIG, /IF pub\.state <> 'MANUAL' THEN/);
});

test('the approval workflow passes the LinkedIn flag into record_approval', () => {
  const wf = JSON.parse(read('n8n/workflows/02-telegram-approval.json'));
  const rec = wf.nodes.find((n) => n.name === 'Record Approval');
  assert.match(rec.parameters.query, /record_approval\(/);
  assert.match(rec.parameters.query, /LINKEDIN_AUTOPUBLISH_ENABLED/);
  const manual = wf.nodes.find((n) => n.name === 'Mark Manual Published');
  assert.match(manual.parameters.query, /mark_manual_published/);
});

test('no browser automation, scraping or unofficial endpoints anywhere in code', () => {
  const banned = /puppeteer|playwright|selenium|webdriver|chromium|scrap(e|ing)\b/i;
  const exts = new Set(['.mjs', '.js', '.json', '.sh', '.yml', '.yaml', '.sql']);
  // The validator and the tests themselves declare these patterns; scanning them
  // would always self-match. Everything else must be clean.
  const SELF_EXEMPT = new Set(['scripts/validate.mjs']);
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.name === 'node_modules' || e.name === '.git' || e.name === 'test') return [];
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return walk(full);
    const rel = path.relative(ROOT, full).split(path.sep).join('/');
    return SELF_EXEMPT.has(rel) ? [] : [full];
  });
  for (const file of walk(ROOT)) {
    if (!exts.has(path.extname(file))) continue;
    const text = fs.readFileSync(file, 'utf8');
    assert.equal(banned.test(text), false, 'banned automation reference in ' + path.relative(ROOT, file));
  }
});

test('LinkedIn is called only through the official API host', () => {
  const node = WF03.nodes.find((n) => n.name === 'LinkedIn Publish');
  assert.equal(node.parameters.url, 'https://api.linkedin.com/rest/posts');
  assert.equal(node.onError, 'continueRegularOutput', 'a LinkedIn failure must not abort Facebook');
});

test('deployment manifest keeps LinkedIn disabled and its credentials optional', (t) => {
  const manifestPath = path.resolve(ROOT, '..', 'marafis-infra', 'infra', 'social', 'n8n-deployment.yaml');
  if (!fs.existsSync(manifestPath)) {
    t.skip('marafis-infra is not checked out next to this repository');
    return;
  }
  const text = fs.readFileSync(manifestPath, 'utf8');
  assert.match(text, /name: LINKEDIN_AUTOPUBLISH_ENABLED\s*\n\s*value: "false"/);
  for (const key of ['linkedin-access-token', 'linkedin-organization-urn']) {
    const at = text.indexOf('key: ' + key);
    assert.ok(at > 0, 'missing secret key ' + key);
    const window = text.slice(at, at + 200);
    assert.match(window, /optional: true/, key + ' must be optional so startup never requires LinkedIn');
  }
  // The client id/secret are not injected at all: no workflow reads them.
  assert.equal(text.includes('key: linkedin-client-secret'), false);
});
test('n8n runs a supported 2.x release, pinned by digest', (t) => {
  const p = path.resolve(ROOT, '..', 'marafis-infra', 'infra', 'social', 'n8n-deployment.yaml');
  if (!fs.existsSync(p)) {
    t.skip('marafis-infra is not checked out next to this repository');
    return;
  }
  const text = fs.readFileSync(p, 'utf8');
  const image = text.match(/image:\s*(n8nio\/n8n:\S+)/);
  assert.ok(image, 'n8n image line missing');
  assert.match(image[1], /^n8nio\/n8n:2\.\d+\.\d+@sha256:[0-9a-f]{64}$/,
    'n8n must be a 2.x release pinned by digest, got: ' + image[1]);
  assert.match(text, /name: N8N_BLOCK_ENV_ACCESS_IN_NODE\s*\n\s*value: "false"/,
    'n8n 2.x blocks env access by default; the flag must be set explicitly');
  assert.match(text, /name: N8N_DEFAULT_BINARY_DATA_MODE\s*\n\s*value: filesystem/,
    'n8n 2.x removed the in-memory binary mode');
});

test('renderer image reference is immutable', (t) => {
  const p = path.resolve(ROOT, '..', 'marafis-infra', 'infra', 'social', 'renderer-deployment.yaml');
  if (!fs.existsSync(p)) {
    t.skip('marafis-infra is not checked out next to this repository');
    return;
  }
  const text = fs.readFileSync(p, 'utf8');
  const image = text.match(/image:\s*(\S+)/);
  assert.ok(image, 'renderer image line missing');
  assert.match(image[1], /^ghcr\.io\/marafis\/marafis-social-renderer:(sha-[A-Za-z0-9._-]+|@sha256:[0-9a-f]{64})$/,
    'renderer must use a commit tag or a digest, got: ' + image[1]);
  assert.equal(/:latest$/.test(image[1]), false);
});

const WF02 = JSON.parse(read('n8n/workflows/02-telegram-approval.json'));
const classifyNode = WF02.nodes.find((n) => n.name === 'Classify Callback');
const DRAFT_ID = '11111111-2222-4333-8444-555555555555';
const CHAT = '-1001234567890';
const USER = '123456789';
const ENV = { TELEGRAM_CHAT_ID: CHAT, TELEGRAM_ALLOWED_USER_ID: USER };

/** Runs the shipped callback classifier with stubbed n8n globals. */
function runClassify(env, callbackQuery) {
  const update = { callback_query: callbackQuery };
  const fn = new Function('$', '$json', '$env', '$input', classifyNode.parameters.jsCode);
  const $input = { first: () => ({ json: update }) };
  const $ = () => ({ first: () => ({ json: update }) });
  return fn($, update, env, $input);
}

function approvalCallback(chatId, userId) {
  const cq = {
    id: 'cb-1',
    data: 'APPROVE:' + DRAFT_ID + ':1:abcdef12',
    message: { message_id: 10, chat: { id: chatId } },
    from: { username: 'operator' }
  };
  if (userId !== undefined) cq.from.id = userId;
  return cq;
}

function manualCallback(chatId, userId) {
  const cq = {
    id: 'cb-2',
    data: 'PUBLISHED:' + DRAFT_ID,
    message: { message_id: 11, chat: { id: chatId } },
    from: { username: 'operator' }
  };
  if (userId !== undefined) cq.from.id = userId;
  return cq;
}

test('authorised user in the configured chat is accepted', () => {
  const out = runClassify(ENV, approvalCallback(-1001234567890, 123456789)).at(0).json;
  assert.equal(out.kind, 'approval');
  assert.equal(out.decision, 'APPROVE');
  assert.equal(out.draftId, DRAFT_ID);
  assert.equal(out.chatId, CHAT);
  assert.equal(out.userId, USER);
});

test('unauthorised user in the correct group is rejected', () => {
  assert.throws(() => runClassify(ENV, approvalCallback(-1001234567890, 999999999)),
    /unauthorized_user/, 'a group member who is not the approver must not publish');
  assert.throws(() => runClassify(ENV, manualCallback(-1001234567890, 999999999)),
    /unauthorized_user/);
});

test('authorised user in the wrong chat is rejected', () => {
  assert.throws(() => runClassify(ENV, approvalCallback(-42, 123456789)), /unauthorized_chat/);
  assert.throws(() => runClassify(ENV, manualCallback(-42, 123456789)), /unauthorized_chat/);
});

test('missing or malformed sender id is rejected', () => {
  assert.throws(() => runClassify(ENV, approvalCallback(-1001234567890)), /unauthorized_user/);
  assert.throws(() => runClassify(ENV, approvalCallback(-1001234567890, '')), /unauthorized_user/);
  assert.throws(() => runClassify(ENV, approvalCallback(-1001234567890, 'not-a-number')), /unauthorized_user/);
  assert.throws(() => runClassify(ENV, approvalCallback(-1001234567890, null)), /unauthorized_user/);
  const noFrom = approvalCallback(-1001234567890, 123456789);
  delete noFrom.from;
  assert.throws(() => runClassify(ENV, noFrom), /unauthorized_user/);
});

test('the chat and sender checks are independent', () => {
  // wrong chat and wrong user
  assert.throws(() => runClassify(ENV, approvalCallback(-42, 999999999)), /unauthorized_chat/);
  // chat configured, approver not configured -> sender check rejects
  assert.throws(() => runClassify({ TELEGRAM_CHAT_ID: CHAT }, approvalCallback(-1001234567890, 123456789)), /unauthorized_user/);
  // approver configured, chat not configured -> chat check rejects
  assert.throws(() => runClassify({ TELEGRAM_ALLOWED_USER_ID: USER }, approvalCallback(-1001234567890, 123456789)), /unauthorized_chat/);
  // nothing configured -> rejects
  assert.throws(() => runClassify({}, approvalCallback(-1001234567890, 123456789)), /unauthorized_chat/);
});

test('manual publication confirmation is authorised the same way', () => {
  assert.equal(runClassify(ENV, manualCallback(-1001234567890, 123456789)).at(0).json.kind, 'manual');
  assert.throws(() => runClassify(ENV, manualCallback(-1001234567890)), /unauthorized_user/);
});

test('no unused Node builtins are allowed in Code nodes', () => {
  const p = path.resolve(ROOT, '..', 'marafis-infra', 'infra', 'social', 'n8n-deployment.yaml');
  if (!fs.existsSync(p)) return;
  assert.equal(fs.readFileSync(p, 'utf8').includes('NODE_FUNCTION_ALLOW_BUILTIN'), false);
});

test('deployment injects the approver user id from the secret', (t) => {
  const p = path.resolve(ROOT, '..', 'marafis-infra', 'infra', 'social', 'n8n-deployment.yaml');
  if (!fs.existsSync(p)) { t.skip('marafis-infra is not checked out next to this repository'); return; }
  const text = fs.readFileSync(p, 'utf8');
  assert.match(text, /name: TELEGRAM_ALLOWED_USER_ID\s*\n\s*valueFrom:\s*\n\s*secretKeyRef:\s*\n\s*name: social-secrets\s*\n\s*key: telegram-allowed-user-id/);
});
