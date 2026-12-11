import http from 'node:http';
import { renderAsset, rasterizerAvailable, templateList } from './render.mjs';

const PORT = Number(process.env.PORT || 8080);
const LOG_LEVEL = (process.env.LOG_LEVEL || 'info').toLowerCase();
const MAX_BODY = 64 * 1024;

function log(level, msg, fields = {}) {
  const order = { debug: 10, info: 20, warn: 30, error: 40 };
  if ((order[level] || 20) < (order[LOG_LEVEL] || 20)) return;
  // Deliberately narrow: never log request bodies or headers (they can carry tokens).
  process.stdout.write(JSON.stringify({ ts: new Date().toISOString(), level, msg, ...fields }) + '\n');
}

function send(res, status, body, contentType = 'application/json') {
  const payload = contentType === 'application/json' ? JSON.stringify(body) : body;
  res.writeHead(status, {
    'content-type': contentType,
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store'
  });
  res.end(payload);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('payload_too_large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(Object.assign(new Error('invalid_json'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function parseInput(body) {
  const template = body.template || 'linkedin-square';
  const vars = body.vars || body;
  const format = String(body.format || 'png').toLowerCase();
  if (!['png', 'svg'].includes(format)) {
    throw Object.assign(new Error('bad_format'), { status: 400 });
  }
  return { template, vars, format };
}

const server = http.createServer(async (req, res) => {
  const started = Date.now();
  const url = new URL(req.url, 'http://localhost');
  try {
    if (req.method === 'GET' && url.pathname === '/healthz') {
      const rasterizer = (await rasterizerAvailable()) ? 'sharp' : 'unavailable';
      return send(res, 200, { status: 'ok', rasterizer, templates: templateList().length });
    }

    if (req.method === 'GET' && url.pathname === '/templates') {
      return send(res, 200, { templates: templateList() });
    }

    if (req.method === 'POST' && ['/render', '/render.png', '/render.svg'].includes(url.pathname)) {
      const body = await readJson(req);
      const input = parseInput(body);
      const format = url.pathname === '/render.svg' ? 'svg'
        : url.pathname === '/render.png' ? 'png'
        : input.format;

      const asset = await renderAsset(input.template, input.vars, format);

      // Raw image response (consumed by n8n Telegram/HTTP nodes as binary)
      if (url.pathname !== '/render') {
        if (!asset.png) {
          return send(res, 503, {
            error: 'rasterizer_unavailable',
            detail: 'PNG output requires the optional sharp dependency; SVG is available at /render.svg',
            sha256: asset.sha256
          });
        }
        const wantsSvg = format === 'svg';
        res.writeHead(200, {
          'content-type': wantsSvg ? 'image/svg+xml' : 'image/png',
          'x-content-sha256': asset.sha256,
          'cache-control': 'no-store'
        });
        return res.end(wantsSvg ? asset.svg : asset.png);
      }

      return send(res, 200, {
        template: asset.template,
        sha256: asset.sha256,
        mime: asset.mime,
        rasterizer: asset.rasterizer || 'sharp',
        png_base64: asset.png ? asset.png.toString('base64') : null,
        svg: input.format === 'svg' ? asset.svg : undefined
      });
    }

    return send(res, 404, { error: 'not_found' });
  } catch (err) {
    const status = err.status || 500;
    if (status >= 500) log('error', 'request_failed', { path: url.pathname, error: err.message });
    return send(res, status, { error: err.message || 'internal_error' });
  } finally {
    if (url.pathname !== '/healthz') {
      log('debug', 'request', { method: req.method, path: url.pathname, ms: Date.now() - started, status: res.statusCode });
    }
  }
});

server.listen(PORT, '0.0.0.0', async () => {
  const rasterizer = (await rasterizerAvailable()) ? 'sharp' : 'unavailable';
  log('info', 'renderer_started', { port: PORT, rasterizer });
});

for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    log('info', 'shutdown', { signal });
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  });
}