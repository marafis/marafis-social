/**
 * Branded social templates rendered as deterministic SVG.
 *
 * No image-generation model is used: templates are pure functions of
 * (template, variables), so the same input always yields byte-identical SVG
 * and therefore the same sha256. That is what makes approval binding possible.
 */

export const TEMPLATES = {
  'linkedin-square':    { width: 1200, height: 1200, kind: 'square'    },
  'linkedin-landscape': { width: 1200, height: 627,  kind: 'landscape' },
  'facebook-square':    { width: 1200, height: 1200, kind: 'square'    },
  'facebook-landscape': { width: 1200, height: 630,  kind: 'landscape' }
};

/** Colour tokens kept in one place so templates cannot drift from the brand. */
export const THEME = {
  dark:  { bg: '#0E1726', bg2: '#152238', fg: '#F5F7FA', muted: '#9AA7BD', accent: '#3FA9F5', bar: '#3FA9F5' },
  light: { bg: '#F5F7FA', bg2: '#E6ECF5', fg: '#0E1726', muted: '#4A5A72', accent: '#1B6FB8', bar: '#1B6FB8' }
};

const MAX_TITLE = 160;
const MAX_SUBTITLE = 240;
const MAX_KICKER = 48;
const MAX_FOOTER = 64;

const XML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' };

/** Escape every string interpolated into SVG. Prevents markup injection. */
export function escapeXml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => XML_ESCAPES[ch]);
}

function clip(value, max) {
  const s = String(value ?? '').replace(/\s+/g, ' ').trim();
  return s.length <= max ? s : s.slice(0, max - 1).trimEnd() + '\u2026';
}

/** Greedy word wrap. Character width is approximated; exact metrics are not needed for layout. */
export function wrapText(text, maxChars) {
  const words = String(text ?? '').split(/\s+/).filter(Boolean);
  const lines = [];
  let line = '';
  for (const word of words) {
    const candidate = line ? line + ' ' + word : word;
    if (candidate.length > maxChars && line) {
      lines.push(line);
      line = word;
    } else {
      line = candidate;
    }
  }
  if (line) lines.push(line);
  return lines.length ? lines : [''];
}

function normalize(vars) {
  const theme = THEME[vars.theme] ? vars.theme : 'dark';
  return {
    theme,
    palette: THEME[theme],
    kicker: clip(vars.kicker, MAX_KICKER),
    title: clip(vars.title, MAX_TITLE),
    subtitle: clip(vars.subtitle, MAX_SUBTITLE),
    footer: clip(vars.footer, MAX_FOOTER),
    brand: clip(vars.brand || 'Marafis', 32),
    siteUrl: clip(vars.siteUrl, 64)
  };
}

/**
 * @param {keyof TEMPLATES} templateId
 * @param {{title?:string, subtitle?:string, kicker?:string, footer?:string, brand?:string, siteUrl?:string, theme?:'dark'|'light'}} vars
 * @returns {string} SVG document
 */
export function buildSvg(templateId, vars = {}) {
  const template = TEMPLATES[templateId];
  if (!template) throw new Error('unknown_template:' + templateId);

  const v = normalize(vars);
  const p = v.palette;
  const { width, height, kind } = template;
  const isSquare = kind === 'square';

  const pad = Math.round(width * 0.075);
  const titleSize = Math.round(width * (isSquare ? 0.070 : 0.082));
  const lineHeight = Math.round(titleSize * 1.2);
  const maxChars = Math.max(10, Math.floor((width - pad * 2) / (titleSize * 0.55)));
  const titleLines = wrapText(v.title, maxChars).slice(0, 5);
  const subtitleSize = Math.round(titleSize * 0.42);
  const titleTop = Math.round(height * (isSquare ? 0.38 : 0.33));
  const barWidth = Math.round(width * 0.055);
  const barHeight = 6;

  const titleTspans = titleLines
    .map((line, i) => '<tspan x="' + pad + '" dy="' + (i === 0 ? 0 : lineHeight) + '">' + escapeXml(line) + '</tspan>')
    .join('');

  const subtitleY = titleTop + Math.max(1, titleLines.length) * lineHeight + Math.round(subtitleSize * 1.4);
  const footerY = height - pad;

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<svg xmlns="http://www.w3.org/2000/svg" width="' + width + '" height="' + height + '" viewBox="0 0 ' + width + ' ' + height + '" role="img" aria-label="' + escapeXml(v.title) + '">',
    '  <defs>',
    '    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">',
    '      <stop offset="0%" stop-color="' + p.bg + '"/>',
    '      <stop offset="100%" stop-color="' + p.bg2 + '"/>',
    '    </linearGradient>',
    '  </defs>',
    '  <rect width="' + width + '" height="' + height + '" fill="url(#bg)"/>',
    '  <rect x="0" y="0" width="' + barWidth + '" height="' + height + '" fill="' + p.bar + '" opacity="0.10"/>',
    '  <rect x="' + pad + '" y="' + Math.round(height * 0.16) + '" width="' + Math.round(width * 0.09) + '" height="' + barHeight + '" fill="' + p.accent + '"/>',
    v.kicker ? '  <text x="' + pad + '" y="' + Math.round(height * 0.16) + '" font-family="Helvetica, Arial, sans-serif" font-size="' + Math.round(titleSize * 0.34) + '" font-weight="600" letter-spacing="3" fill="' + p.muted + '" dominant-baseline="text-after-edge">' + escapeXml(v.kicker.toUpperCase()) + '</text>' : '',
    '  <text x="' + pad + '" y="' + titleTop + '" font-family="Helvetica, Arial, sans-serif" font-size="' + titleSize + '" font-weight="700" fill="' + p.fg + '">' + titleTspans + '</text>',
    v.subtitle ? '  <text x="' + pad + '" y="' + subtitleY + '" font-family="Helvetica, Arial, sans-serif" font-size="' + subtitleSize + '" fill="' + p.muted + '">' + escapeXml(v.subtitle) + '</text>' : '',
    '  <rect x="' + pad + '" y="' + (footerY - Math.round(pad * 0.55)) + '" width="' + (width - pad * 2) + '" height="1" fill="' + p.muted + '" opacity="0.35"/>',
    '  <text x="' + pad + '" y="' + footerY + '" font-family="Helvetica, Arial, sans-serif" font-size="' + Math.round(titleSize * 0.32) + '" font-weight="600" fill="' + p.accent + '">' + escapeXml(v.brand) + '</text>',
    v.siteUrl ? '  <text x="' + (width - pad) + '" y="' + footerY + '" text-anchor="end" font-family="Helvetica, Arial, sans-serif" font-size="' + Math.round(titleSize * 0.32) + '" fill="' + p.muted + '">' + escapeXml(v.siteUrl) + '</text>' : '',
    v.footer ? '  <text x="' + pad + '" y="' + (footerY - Math.round(titleSize * 0.75)) + '" font-family="Helvetica, Arial, sans-serif" font-size="' + Math.round(titleSize * 0.30) + '" fill="' + p.muted + '">' + escapeXml(v.footer) + '</text>' : '',
    '</svg>'
  ].filter(Boolean).join('\n');
}

export function templateList() {
  return Object.entries(TEMPLATES).map(([id, t]) => ({ id, width: t.width, height: t.height }));
}