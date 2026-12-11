import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSvg, escapeXml, wrapText, TEMPLATES } from '../src/templates.mjs';
import { renderAsset, sha256Hex, rasterizerAvailable } from '../src/render.mjs';

test('every template renders with the expected dimensions', () => {
  for (const [id, t] of Object.entries(TEMPLATES)) {
    const svg = buildSvg(id, { title: 'Cost of integration sprawl' });
    assert.match(svg, new RegExp('width="' + t.width + '"'), id + ' width');
    assert.match(svg, new RegExp('height="' + t.height + '"'), id + ' height');
    assert.ok(svg.startsWith('<?xml'), id + ' xml declaration');
    assert.ok(svg.includes('</svg>'), id + ' closed');
  }
});

test('unknown template is rejected', () => {
  assert.throws(() => buildSvg('does-not-exist', {}), /unknown_template/);
});

test('interpolated text is escaped (no markup injection)', () => {
  const svg = buildSvg('linkedin-square', {
    title: '<script>alert(1)</script>',
    subtitle: 'a & b',
    kicker: '"quoted"'
  });
  assert.ok(!svg.includes('<script>'), 'raw script tag must not appear');
  assert.ok(svg.includes('&lt;script&gt;'), 'script tag must be escaped');
  assert.ok(svg.includes('a &amp; b'), 'ampersand must be escaped');
  assert.equal(escapeXml("O'Reilly & <b>"), 'O&apos;Reilly &amp; &lt;b&gt;');
});

test('long titles wrap into multiple tspans', () => {
  const svg = buildSvg('linkedin-landscape', {
    title: 'A deliberately long headline that must wrap across several lines to remain readable on a landscape card'
  });
  const tspans = svg.match(/<tspan /g) || [];
  assert.ok(tspans.length >= 3, 'expected at least 3 wrapped lines, got ' + tspans.length);
});

test('titles are clipped and marked with an ellipsis', () => {
  const svg = buildSvg('facebook-landscape', { title: 'x'.repeat(400) });
  assert.ok(svg.includes('\u2026'), 'expected ellipsis for clipped title');
});

test('wrapText respects the character budget', () => {
  const lines = wrapText('one two three four five six', 9);
  for (const line of lines) assert.ok(line.length <= 9 || !line.includes(' '), 'line too long: ' + line);
});

test('svg output is deterministic and hash is stable', async () => {
  const vars = { title: 'Deterministic', subtitle: 'same input, same bytes' };
  const a = buildSvg('linkedin-square', vars);
  const b = buildSvg('linkedin-square', vars);
  assert.equal(a, b);
  assert.equal(sha256Hex(a), sha256Hex(b));
  assert.match(sha256Hex(a), /^[0-9a-f]{64}$/);
});

test('renderAsset returns the sha256 of the exact svg payload', async () => {
  const asset = await renderAsset('linkedin-square', { title: 'Hash binding' }, 'svg');
  assert.equal(asset.sha256, sha256Hex(asset.svg));
  assert.equal(asset.mime, 'image/svg+xml');
  assert.equal(asset.png, null);
});

test('png rendering degrades to null when sharp is absent', async () => {
  const available = await rasterizerAvailable();
  const asset = await renderAsset('linkedin-square', { title: 'Raster' }, 'png');
  if (available) {
    assert.ok(Buffer.isBuffer(asset.png), 'sharp present: expected PNG buffer');
    assert.equal(asset.png.subarray(1, 4).toString(), 'PNG');
  } else {
    assert.equal(asset.png, null, 'sharp absent: expected graceful degradation');
    assert.equal(asset.rasterizer, 'unavailable');
  }
});