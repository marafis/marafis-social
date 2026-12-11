import { createHash } from 'node:crypto';
import { buildSvg, templateList } from './templates.mjs';

export { buildSvg, templateList };

export function sha256Hex(input) {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

let rasterizerPromise;

/** sharp is optional. Its absence is a supported state, not an error. */
export function rasterizerAvailable() {
  if (!rasterizerPromise) {
    rasterizerPromise = import('sharp')
      .then(() => true)
      .catch(() => false);
  }
  return rasterizerPromise;
}

/** @returns {Promise<Buffer|null>} PNG bytes, or null when no rasterizer is installed. */
export async function rasterize(svg) {
  if (!(await rasterizerAvailable())) return null;
  const { default: sharp } = await import('sharp');
  return sharp(Buffer.from(svg, 'utf8'), { density: 144 }).png({ compressionLevel: 9 }).toBuffer();
}

export async function renderAsset(templateId, vars, format = 'png') {
  const svg = buildSvg(templateId, vars);
  const sha256 = sha256Hex(svg);
  const base = { template: templateId, sha256, svgLength: svg.length };
  if (format === 'svg') return { ...base, mime: 'image/svg+xml', svg, png: null };
  const png = await rasterize(svg);
  if (!png) return { ...base, mime: 'image/svg+xml', svg, png: null, rasterizer: 'unavailable' };
  return { ...base, mime: 'image/png', svg, png, rasterizer: 'sharp' };
}