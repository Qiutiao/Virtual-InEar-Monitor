#!/usr/bin/env node
/**
 * 实时耳返 · 本地版 — 零依赖静态文件服务器
 *
 * 仅监听本机回环地址，不向局域网或互联网开放任何端口。
 * 用法：
 *   node server.mjs            启动服务（默认 http://127.0.0.1:4173）
 *   node server.mjs --open     启动后用默认浏览器打开
 *   node server.mjs --port=4180 指定起始端口（占用时自动顺延）
 */

import http from 'node:http';
import path from 'node:path';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_ROOT = path.join(HERE, 'public');
const HOST = '127.0.0.1';
const DEFAULT_PORT = 4173;
const PORT_ATTEMPTS = 20;

const MIME_TYPES = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.map', 'application/json; charset=utf-8'],
  ['.svg', 'image/svg+xml; charset=utf-8'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.ico', 'image/x-icon'],
  ['.txt', 'text/plain; charset=utf-8'],
  ['.md', 'text/markdown; charset=utf-8'],
  ['.wasm', 'application/wasm'],
  ['.woff2', 'font/woff2'],
  ['.woff', 'font/woff'],
]);

const SECURITY_HEADERS = Object.freeze({
  'Content-Security-Policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; media-src 'self' blob:; worker-src 'self' blob:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Permissions-Policy': 'microphone=(self), camera=(), geolocation=()',
});

function sendText(res, status, text, extraHeaders = {}) {
  const body = Buffer.from(`${text}\n`, 'utf8');
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    ...extraHeaders,
  });
  res.end(res.req && res.req.method === 'HEAD' ? undefined : body);
}

/**
 * 把请求路径安全地映射到 public 目录内的文件；越界、隐藏文件或目录均返回 null。
 */
function resolvePublicFile(pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return { error: 400 };
  }

  if (!decoded.startsWith('/') || decoded.includes('\0')) return { error: 400 };

  // 目录式路径映射到 index.html；普通文件路径直接使用。
  let relative = decoded.replace(/^\/+/, '');
  if (relative === '' || relative.endsWith('/')) relative += 'index.html';

  const segments = relative.split(/[\\/]+/).filter(Boolean);
  if (segments.some((segment) => segment.startsWith('.'))) return { error: 403 };

  const target = path.resolve(PUBLIC_ROOT, relative);
  const fromRoot = path.relative(PUBLIC_ROOT, target);
  if (fromRoot === '' || fromRoot.startsWith('..') || path.isAbsolute(fromRoot)) return { error: 403 };

  return { file: target };
}

async function handleRequest(req, res) {
  try {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      sendText(res, 405, '只支持 GET 和 HEAD 请求。', { Allow: 'GET, HEAD' });
      return;
    }

    const hostHeader = String(req.headers.host || '').toLowerCase();
    if (!/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(hostHeader)) {
      sendText(res, 403, '仅允许通过 127.0.0.1 或 localhost 访问本地服务。');
      return;
    }

    let pathname;
    try {
      pathname = new URL(req.url, `http://${HOST}`).pathname;
    } catch {
      sendText(res, 400, '请求地址无效。');
      return;
    }

    const resolved = resolvePublicFile(pathname);
    if (resolved.error === 400) {
      sendText(res, 400, '请求地址无效。');
      return;
    }
    if (resolved.error === 403 || !resolved.file) {
      sendText(res, 403, '禁止访问该路径。');
      return;
    }

    let fileStat;
    try {
      fileStat = await stat(resolved.file);
    } catch (error) {
      if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) {
        sendText(res, 404, '没有找到这个页面或文件。');
        return;
      }
      throw error;
    }

    if (!fileStat.isFile()) {
      sendText(res, 404, '没有找到这个页面或文件。');
      return;
    }

    const extension = path.extname(resolved.file).toLowerCase();
    const contentType = MIME_TYPES.get(extension) || 'application/octet-stream';
    const headers = {
      ...SECURITY_HEADERS,
      'Content-Type': contentType,
      'Content-Length': fileStat.size,
      // 本地工具不做长时间缓存，更新文件后刷新页面即可生效。
      'Cache-Control': 'no-cache',
      'Last-Modified': fileStat.mtime.toUTCString(),
    };

    if (req.method === 'HEAD') {
      res.writeHead(200, headers);
      res.end();
      return;
    }

    res.writeHead(200, headers);
    const stream = createReadStream(resolved.file);
    stream.on('error', (error) => {
      console.error('[静态文件读取失败]', error);
      res.destroy();
    });
    res.on('close', () => stream.destroy());
    stream.pipe(res);
  } catch (error) {
    console.error('[请求处理失败]', error);
    if (!res.headersSent) {
      sendText(res, 500, '本地服务遇到意外错误，请查看启动窗口的日志。');
    } else {
      res.destroy();
    }
  }
}

function readOption(name) {
  const args = process.argv.slice(2);
  const prefix = `${name}=`;
  for (let index = 0; index < args.length; index += 1) {
    if (args[index].startsWith(prefix)) return args[index].slice(prefix.length);
    if (args[index] === name) return args[index + 1];
  }
  return undefined;
}

function parseStartPort() {
  const raw = readOption('--port') ?? process.env.PORT ?? String(DEFAULT_PORT);
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`端口必须是 1–65535 之间的整数，当前值为：${raw}`);
  }
  return port;
}

function listenOn(server, port) {
  return new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, HOST);
  });
}

async function listenWithFallback(startPort) {
  const lastPort = Math.min(65535, startPort + PORT_ATTEMPTS - 1);
  for (let port = startPort; port <= lastPort; port += 1) {
    const server = http.createServer(handleRequest);
    try {
      await listenOn(server, port);
      server.on('error', (error) => console.error('[服务器错误]', error));
      return { server, port };
    } catch (error) {
      server.close();
      if (error && error.code === 'EADDRINUSE') {
        if (port < lastPort) console.warn(`端口 ${port} 已被占用，尝试使用 ${port + 1}…`);
        continue;
      }
      throw error;
    }
  }
  throw new Error(`端口 ${startPort}–${lastPort} 均被占用，请关闭占用程序，或用 --port=4180 指定其他端口。`);
}

function openBrowser(url) {
  let command;
  let args;

  if (process.platform === 'win32') {
    command = 'cmd.exe';
    args = ['/d', '/c', 'start', '', url];
  } else if (process.platform === 'darwin') {
    command = 'open';
    args = [url];
  } else {
    command = 'xdg-open';
    args = [url];
  }

  try {
    const child = spawn(command, args, {
      stdio: 'ignore',
      detached: process.platform !== 'win32',
      windowsHide: true,
    });
    child.on('error', (error) => {
      console.warn(`无法自动打开浏览器（${error.message}），请手动访问：${url}`);
    });
    child.unref();
  } catch (error) {
    console.warn(`无法自动打开浏览器（${error.message}），请手动访问：${url}`);
  }
}

async function main() {
  const startPort = parseStartPort();
  const shouldOpen = process.argv.slice(2).includes('--open');
  let result;

  try {
    result = await listenWithFallback(startPort);
  } catch (error) {
    console.error(`\n启动失败：${error.message}`);
    if (error && error.code === 'EACCES') {
      console.error('该端口需要更高权限，请使用 --port=4180 换一个端口。');
    }
    process.exitCode = 1;
    return;
  }

  const { server, port } = result;
  const url = `http://${HOST}:${port}/`;

  console.log('');
  console.log('  实时耳返 · 本地监听台');
  console.log(`  本地地址：${url}`);
  console.log('  声音只在本机处理；关闭此窗口或按 Ctrl+C 即可停止服务。');
  console.log('');

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log('\n正在停止本地服务…');
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.on('SIGHUP', shutdown);

  if (shouldOpen) openBrowser(url);
}

main().catch((error) => {
  console.error('本地服务异常退出：', error);
  process.exitCode = 1;
});
