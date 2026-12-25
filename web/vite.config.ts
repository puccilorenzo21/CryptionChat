import path from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { loadEnv, type Connect, type Plugin, type ProxyOptions } from 'vite';
import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

const DEFAULT_BACKEND_URL = 'https://your-server.example.com/CryptionChat';

const PROXY_ALLOWED_HOSTS = [
  'your-server.example.com',
  'image.pollinations.ai',
  'gen.pollinations.ai',
  'api.mymemory.translated.net',
  'www.emoji.family',
];

const MAX_PROXY_BODY_BYTES = 50 * 1024 * 1024; // 50 MiB cap
const MAX_PROXY_REDIRECTS = 3;

function isAllowedProxyTarget(targetUrl: URL): boolean {
  if (targetUrl.protocol !== 'https:') return false;
  if (targetUrl.username || targetUrl.password) return false;
  const host = targetUrl.hostname.toLowerCase();
  return PROXY_ALLOWED_HOSTS.includes(host);
}

function getLocalCorsOrigin(originHeader: string | string[] | undefined): string | null {
  const origin = Array.isArray(originHeader) ? originHeader[0] : originHeader;
  if (!origin) return null;
  try {
    const parsed = new URL(origin);
    if (
      parsed.hostname === 'localhost' ||
      parsed.hostname === '127.0.0.1' ||
      parsed.hostname === '[::1]'
    ) {
      return parsed.origin;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Dev/preview middleware for `/cc-proxy?target=<encodedHttpsUrl>`.
 * Restricts targets to an explicit allowlist of CryptionChat external hosts,
 * never sends `Access-Control-Allow-Origin: *`, forwards Authorization only to the
 * primary backend host, caps request body size, validates redirect hops, and streams responses.
 */
function createGenericProxyMiddleware(): Connect.NextHandleFunction {
  return async (req: IncomingMessage, res: ServerResponse, next: Connect.NextFunction) => {
    const reqUrl = req.url ?? '';
    if (!reqUrl.startsWith('/cc-proxy')) {
      next();
      return;
    }

    const allowedCorsOrigin = getLocalCorsOrigin(req.headers.origin);
    if (req.method === 'OPTIONS') {
      res.statusCode = 204;
      if (allowedCorsOrigin) {
        res.setHeader('Access-Control-Allow-Origin', allowedCorsOrigin);
        res.setHeader('Vary', 'Origin');
      }
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Range');
      res.end();
      return;
    }

    let target: URL;
    try {
      const parsed = new URL(reqUrl, 'http://localhost');
      const rawTarget = parsed.searchParams.get('target');
      if (!rawTarget) {
        res.statusCode = 400;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ status: 'error', message: 'Missing target parameter' }));
        return;
      }
      target = new URL(rawTarget);
    } catch {
      res.statusCode = 400;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ status: 'error', message: 'Invalid target URL' }));
      return;
    }

    if (!isAllowedProxyTarget(target)) {
      res.statusCode = 403;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ status: 'error', message: 'Target host not allowed' }));
      return;
    }

    try {
      const method = req.method ?? 'GET';
      let body: Buffer | undefined;
      if (method !== 'GET' && method !== 'HEAD') {
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        for await (const chunk of req) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          totalBytes += buf.byteLength;
          if (totalBytes > MAX_PROXY_BODY_BYTES) {
            res.statusCode = 413;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ status: 'error', message: 'Request body exceeds 50 MiB limit' }));
            return;
          }
          chunks.push(buf);
        }
        body = Buffer.concat(chunks);
      }

      let currentTarget = target;
      let upstream: Response | null = null;
      for (let hop = 0; hop <= MAX_PROXY_REDIRECTS; hop++) {
        const forwardHeaders = new Headers();
        const isPrimaryBackend = currentTarget.hostname.toLowerCase() === 'your-server.example.com';
        const allowedForward = isPrimaryBackend
          ? ['authorization', 'content-type', 'range', 'accept', 'cache-control']
          : ['content-type', 'range', 'accept', 'cache-control'];
        for (const name of allowedForward) {
          const value = req.headers[name];
          if (typeof value === 'string') {
            forwardHeaders.set(name, value);
          } else if (Array.isArray(value) && value.length > 0) {
            forwardHeaders.set(name, value.join(', '));
          }
        }
        if (isPrimaryBackend) {
          forwardHeaders.set('User-Agent', 'okhttp/4.12.0');
          forwardHeaders.set('Accept-Encoding', 'identity');
        }

        upstream = await fetch(currentTarget.toString(), {
          method,
          headers: forwardHeaders,
          body: body ? new Uint8Array(body) : undefined,
          redirect: 'manual',
        });

        const status = upstream.status;
        if (status >= 300 && status < 400) {
          const location = upstream.headers.get('location');
          if (!location || hop === MAX_PROXY_REDIRECTS) {
            res.statusCode = 502;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ status: 'error', message: 'Upstream redirect rejected' }));
            return;
          }
          const nextUrl = new URL(location, currentTarget);
          if (!isAllowedProxyTarget(nextUrl)) {
            res.statusCode = 403;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ status: 'error', message: 'Redirect target not allowed' }));
            return;
          }
          currentTarget = nextUrl;
          continue;
        }
        break;
      }

      if (!upstream) {
        res.statusCode = 502;
        res.end();
        return;
      }

      res.statusCode = upstream.status;
      const copyHeaders = [
        'content-type',
        'content-length',
        'content-range',
        'accept-ranges',
        'cache-control',
        'date',
      ];
      for (const name of copyHeaders) {
        const val = upstream.headers.get(name);
        if (val) res.setHeader(name, val);
      }
      if (allowedCorsOrigin) {
        res.setHeader('Access-Control-Allow-Origin', allowedCorsOrigin);
        res.setHeader('Vary', 'Origin');
      }

      if (!upstream.body) {
        res.end();
        return;
      }

      const reader = upstream.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) res.write(Buffer.from(value));
      }
      res.end();
    } catch (err) {
      res.statusCode = 502;
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          status: 'error',
          message: err instanceof Error ? err.message : 'Proxy request failed',
        }),
      );
    }
  };
}

function ccProxyPlugin(): Plugin {
  const middleware = createGenericProxyMiddleware();
  return {
    name: 'cryptionchat-proxy-middleware',
    configureServer(server) {
      server.middlewares.use(middleware);
    },
    configurePreviewServer(server) {
      server.middlewares.use(middleware);
    },
  };
}

function createProxyTable(backendUrl: string): Record<string, ProxyOptions> {
  const normalizedBackend = backendUrl.replace(/\/+$/, '');
  return {
    // Primary backend proxy: bypasses missing CORS headers on api.php / download.php / *.json
    '/cc-backend': {
      target: normalizedBackend,
      changeOrigin: true,
      secure: true,
      rewrite: (reqPath) => reqPath.replace(/^\/cc-backend/, ''),
      headers: {
        // Matches ApiClient.kt compatibility header for Altervista .htaccess
        'User-Agent': 'okhttp/4.12.0',
      },
      configure: (proxy) => {
        proxy.on('proxyReq', (proxyReq, req) => {
          if (req.url && req.url.includes('download.php')) {
            proxyReq.setHeader('Accept-Encoding', 'identity');
          }
        });
      },
    },
    // Pollinations free image generation
    '/pollinations-proxy': {
      target: 'https://image.pollinations.ai',
      changeOrigin: true,
      secure: true,
      rewrite: (reqPath) => reqPath.replace(/^\/pollinations-proxy/, ''),
    },
    // Pollinations pro API (generation + account balance/usage)
    '/pollinations-gen-proxy': {
      target: 'https://gen.pollinations.ai',
      changeOrigin: true,
      secure: true,
      rewrite: (reqPath) => reqPath.replace(/^\/pollinations-gen-proxy/, ''),
    },
    // MyMemory IT -> EN prompt auto-translation
    '/mymemory-proxy': {
      target: 'https://api.mymemory.translated.net',
      changeOrigin: true,
      secure: true,
      rewrite: (reqPath) => reqPath.replace(/^\/mymemory-proxy/, ''),
    },
    // Emoji family picker API
    '/emoji-proxy': {
      target: 'https://www.emoji.family',
      changeOrigin: true,
      secure: true,
      rewrite: (reqPath) => reqPath.replace(/^\/emoji-proxy/, ''),
    },
  };
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  const backendUrl = env.VITE_BACKEND_URL || DEFAULT_BACKEND_URL;
  const proxy = createProxyTable(backendUrl);

  return {
    base: './',
    plugins: [react(), ccProxyPlugin()],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, 'src'),
      },
    },
    server: {
      port: 5173,
      strictPort: false,
      proxy,
    },
    preview: {
      port: 4173,
      proxy,
    },
    build: {
      outDir: 'dist',
      target: 'es2022',
      sourcemap: false,
    },
    test: {
      environment: 'jsdom',
      globals: true,
      setupFiles: ['./src/test/setup.ts'],
      include: ['src/**/*.{test,spec}.{ts,tsx}'],
      css: true,
      testTimeout: 45_000,
    },
  };
});
