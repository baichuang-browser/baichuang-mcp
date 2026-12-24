#!/usr/bin/env node
/**
 * Baichuang (百窗) Official MCP Server (stdio JSON-RPC 2.0)
 * Zero external dependencies — requires Node.js 18+.
 *
 * Environment variables:
 *   BAICHUANG_API_BASE  Local executor URL (default: http://127.0.0.1:18080)
 *   BAICHUANG_API_KEY   Team API Key created in Baichuang -> API 接口
 */

'use strict';

function validateApiBase(raw) {
  const base = String(raw || 'http://127.0.0.1:18080').trim().replace(/\/+$/, '');
  let u;
  try {
    u = new URL(base);
  } catch (_) {
    throw new Error('Invalid BAICHUANG_API_BASE URL');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error('BAICHUANG_API_BASE must use http:// or https://');
  }
  if (u.username || u.password) {
    throw new Error('BAICHUANG_API_BASE must not contain embedded credentials');
  }
  if (u.search || u.hash || /[?#]/.test(base)) {
    throw new Error('BAICHUANG_API_BASE must not contain query string or fragment');
  }
  const h = (u.hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  const isLoopback = h === '127.0.0.1' || h === 'localhost' || h === '::1';
  if (!isLoopback && u.protocol !== 'https:') {
    throw new Error('Non-loopback BAICHUANG_API_BASE must use https://');
  }
  return base;
}

const API_BASE = validateApiBase(process.env.BAICHUANG_API_BASE);
const API_KEY = (process.env.BAICHUANG_API_KEY || '').trim();
const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_LINE_BYTES = 2 * 1024 * 1024;
const MAX_PENDING_LINES = 256;
const MAX_PENDING_BYTES = 16 * 1024 * 1024;
const MAX_CONCURRENCY = 16;
const MAX_STARTUP_URLS = 50;
const ALLOWED_PROXY_KEYS = ['type', 'host', 'port', 'username', 'password', 'refreshUrl'];
const ALLOWED_PROXY_TYPES = new Set(['', 'none', 'noproxy', 'http', 'https', 'socks5']);
const ALLOWED_OS_TYPES = new Set(['windows', 'macos', 'linux', 'android', 'ios']);
const ALLOWED_TYPE_SPEEDS = new Set(['', 'fast', 'normal', 'slow']);
const ALLOWED_AUTOFILL_MODES = new Set(['credentials', 'username', 'password', 'totp', 'all']);
const SERVER_INFO = { name: 'baichuang-mcp', version: '1.0.0' };
const PROTOCOL_VERSION = '2024-11-05';

async function readResponseTextLimited(resp, maxBytes) {
  const clHeader = resp.headers && typeof resp.headers.get === 'function' ? resp.headers.get('content-length') : null;
  if (clHeader) {
    const cl = Number(clHeader);
    if (Number.isFinite(cl) && cl > maxBytes) {
      if (resp.body && typeof resp.body.cancel === 'function') {
        try { await resp.body.cancel(); } catch (_) {}
      }
      throw new Error('Response exceeds size limit (' + Math.round(maxBytes / (1024 * 1024)) + ' MB)');
    }
  }
  if (resp.body && typeof resp.body.getReader === 'function') {
    const reader = resp.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          total += value.byteLength;
          if (total > maxBytes) {
            try { await reader.cancel(); } catch (_) {}
            throw new Error('Response exceeds size limit (' + Math.round(maxBytes / (1024 * 1024)) + ' MB)');
          }
          chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
        }
      }
    } finally {
      try { reader.releaseLock(); } catch (_) {}
    }
    return Buffer.concat(chunks, total).toString('utf8');
  }
  const text = await resp.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw new Error('Response exceeds size limit (' + Math.round(maxBytes / (1024 * 1024)) + ' MB)');
  }
  return text;
}

const activeControllers = new Set();

function abortAllActiveRequests() {
  for (const ac of activeControllers) {
    try { ac.abort(); } catch (_) {}
  }
  activeControllers.clear();
}

async function bcRequest(method, path, body, timeoutMs = 30000) {
  if (!API_KEY) {
    throw new Error('BAICHUANG_API_KEY environment variable is required. Create a Team API Key in Baichuang -> API 接口 and set BAICHUANG_API_KEY.');
  }
  const headers = { 'Accept': 'application/json', 'Authorization': 'Bearer ' + API_KEY };
  const ac = new AbortController();
  activeControllers.add(ac);
  const ms = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 30000;
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ac.abort();
  }, ms);
  const opts = { method, headers, signal: ac.signal, redirect: 'manual' };
  if (body !== undefined && method !== 'GET' && method !== 'HEAD') {
    headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  let resp, text;
  try {
    resp = await fetch(API_BASE + path, opts);
    if (resp.status >= 300 && resp.status < 400) {
      if (resp.body && typeof resp.body.cancel === 'function') {
        try { await resp.body.cancel(); } catch (_) {}
      }
      throw new Error('Unexpected redirect (HTTP ' + resp.status + '): ' + method + ' ' + path);
    }
    text = await readResponseTextLimited(resp, MAX_RESPONSE_BYTES);
  } catch (err) {
    if (err && err.name === 'AbortError') {
      if (timedOut) {
        throw new Error('Request timeout (' + Math.round(ms / 1000) + 's): ' + method + ' ' + path);
      }
      throw new Error('Request aborted: ' + method + ' ' + path);
    }
    const causeCode = err && err.cause && err.cause.code ? String(err.cause.code) : '';
    if (causeCode === 'ECONNREFUSED' || causeCode === 'ECONNRESET' || causeCode === 'ETIMEDOUT' || causeCode === 'EHOSTUNREACH') {
      throw new Error('Cannot connect to Baichuang local API (' + API_BASE + '): ' + causeCode + '. Make sure Baichuang client is running.');
    }
    throw err;
  } finally {
    clearTimeout(timer);
    activeControllers.delete(ac);
  }
  let data;
  try {
    data = text ? JSON.parse(text) : {};
  } catch (_) {
    data = { raw: text };
  }
  if (!resp.ok) {
    const msg = (data && (data.msg || data.error || data.message)) || ('HTTP ' + resp.status);
    throw new Error(msg);
  }
  if (data && typeof data.code === 'number' && data.code !== 0) {
    throw new Error(data.msg || data.error || data.message || ('API error ' + data.code));
  }
  return data;
}

function safeProfileID(raw) {
  let s;
  if (typeof raw === 'string') {
    s = raw.trim();
  } else if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0) {
    s = String(raw);
  } else {
    throw new Error('Invalid profile id');
  }
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(s)) {
    throw new Error('Invalid profile id');
  }
  return encodeURIComponent(s);
}

function safeBool(raw, field, defaultVal) {
  if (raw === undefined || raw === null) return defaultVal;
  if (typeof raw !== 'boolean') {
    throw new Error('Invalid ' + field + ': must be a boolean');
  }
  return raw;
}

function normalizeKernelID(raw) {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === 'number') {
    if (!Number.isSafeInteger(raw) || raw < 1 || raw > 9999) {
      throw new Error('Invalid kernel: expected muse<version> or version number (e.g. muse155, muse158, 155)');
    }
    return 'muse' + raw;
  }
  if (typeof raw !== 'string') {
    throw new Error('Invalid kernel: expected muse<version> or version number (e.g. muse155, muse158, 155)');
  }
  const s = raw.trim().toLowerCase();
  if (!s) return undefined;
  if (/^[1-9]\d{0,3}$/.test(s)) {
    return 'muse' + s;
  }
  if (/^muse[1-9]\d{0,3}$/.test(s)) {
    return s;
  }
  throw new Error('Invalid kernel: expected muse<version> or version number (e.g. muse155, muse158, 155)');
}

function normalizeOS(raw) {
  if (raw === undefined || raw === null) return 'windows';
  if (typeof raw !== 'string') {
    throw new Error('Invalid os: must be one of windows, macos, linux, android, ios');
  }
  const s = raw.trim().toLowerCase();
  if (!s) return 'windows';
  if (!ALLOWED_OS_TYPES.has(s)) {
    throw new Error('Invalid os: must be one of windows, macos, linux, android, ios');
  }
  return s;
}

function safeInt(raw, field, min) {
  let n;
  if (typeof raw === 'number' && Number.isInteger(raw)) {
    n = raw;
  } else if (typeof raw === 'string' && /^-?\d+$/.test(raw.trim())) {
    n = Number(raw.trim());
  } else {
    throw new Error('Invalid ' + field + ': must be an integer');
  }
  if (!Number.isSafeInteger(n) || (min !== undefined && n < min)) {
    throw new Error('Invalid ' + field + ': must be an integer');
  }
  return n;
}

function isNonStandardNumericIPv4(rawHost) {
  const host = String(rawHost || '').toLowerCase().replace(/\.+$/, '');
  if (!host || host.startsWith('[')) return false;
  if (/^\d+$/.test(host) || /^0x[0-9a-f]+$/i.test(host)) return true;
  const parts = host.split('.');
  if (parts.length > 0 && parts.every((p) => /^(0x[0-9a-f]+|\d+)$/i.test(p))) {
    if (parts.length !== 4) return true;
    if (parts.some((p) => /^0x/i.test(p) || /^0\d+$/.test(p))) return true;
  }
  return false;
}

function parseIPv4(str) {
  const parts = String(str || '').split('.');
  if (parts.length !== 4) return null;
  const out = [];
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p) || (p.length > 1 && p.startsWith('0'))) return null;
    const n = Number(p);
    if (n < 0 || n > 255) return null;
    out.push(n);
  }
  return out;
}

function isBlockedIPv4Bytes(b0, b1, b2) {
  // 0.0.0.0/8, 10.0.0.0/8 (RFC 1918), 100.64.0.0/10 (CGNAT), 127.0.0.0/8 (loopback),
  // 169.254.0.0/16 (link-local), 172.16.0.0/12 (RFC 1918), 192.0.0.0/24 (IETF protocol),
  // 192.168.0.0/16 (RFC 1918), 198.18.0.0/15 (benchmarking),
  // 224.0.0.0/4 (multicast) and 240.0.0.0/4 (reserved/broadcast)
  if (b0 === 0 || b0 === 10 || b0 === 127 || b0 >= 224) return true;
  if (b0 === 100 && (b1 & 0xc0) === 64) return true;
  if (b0 === 169 && b1 === 254) return true;
  if (b0 === 172 && b1 >= 16 && b1 <= 31) return true;
  if (b0 === 192 && b1 === 0 && b2 === 0) return true;
  if (b0 === 192 && b1 === 168) return true;
  if (b0 === 198 && (b1 === 18 || b1 === 19)) return true;
  return false;
}

function isBlockedEmbeddedIPv4(hi16, lo16) {
  return isBlockedIPv4Bytes((hi16 >> 8) & 0xff, hi16 & 0xff, (lo16 >> 8) & 0xff);
}

function parseIPv6(raw) {
  let s = String(raw || '').toLowerCase();
  if (!s || !s.includes(':') || s.includes('%')) return null;
  const lastColon = s.lastIndexOf(':');
  const tail = s.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = parseIPv4(tail);
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    s = s.slice(0, lastColon + 1) + hi + ':' + lo;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const parseSide = (side) => {
    if (!side) return [];
    const parts = side.split(':');
    const res = [];
    for (const p of parts) {
      if (!/^[0-9a-f]{1,4}$/.test(p)) return null;
      res.push(parseInt(p, 16));
    }
    return res;
  };
  const left = parseSide(halves[0]);
  if (!left) return null;
  const right = halves.length === 2 ? parseSide(halves[1]) : [];
  if (!right) return null;
  if (halves.length === 2) {
    const missing = 8 - (left.length + right.length);
    if (missing < 1) return null;
    return left.concat(new Array(missing).fill(0), right);
  }
  return left.length === 8 ? left : null;
}

function isBlockedIPv6(g) {
  if (!g || g.length !== 8) return true;
  const zero04 = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0;
  const zero05 = zero04 && g[4] === 0 && g[5] === 0;
  // :: and ::1
  if (zero05 && g[6] === 0 && (g[7] === 0 || g[7] === 1)) return true;
  // fe80::/10 (link-local), fec0::/10 (deprecated site-local), fc00::/7 (ULA), ff00::/8 (multicast)
  if ((g[0] & 0xffc0) === 0xfe80) return true;
  if ((g[0] & 0xffc0) === 0xfec0) return true;
  if ((g[0] & 0xfe00) === 0xfc00) return true;
  if ((g[0] & 0xff00) === 0xff00) return true;
  // ::ffff:0:0/96 (IPv4-mapped)
  if (zero04 && g[4] === 0 && g[5] === 0xffff) return isBlockedEmbeddedIPv4(g[6], g[7]);
  // ::/96 (IPv4-compatible)
  if (zero05) return isBlockedEmbeddedIPv4(g[6], g[7]);
  // ::ffff:0:0:0/96 (IPv4-translated)
  if (zero04 && g[4] === 0xffff && g[5] === 0) return isBlockedEmbeddedIPv4(g[6], g[7]);
  // 2001::/32 (Teredo)
  if (g[0] === 0x2001 && g[1] === 0x0000) return true;
  // 2002::/16 (6to4)
  if (g[0] === 0x2002) return true;
  // 64:ff9b::/96 (NAT64)
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
    return isBlockedEmbeddedIPv4(g[6], g[7]);
  }
  // 64:ff9b:1::/48 (RFC 8215 local-use NAT64)
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0x0001) return true;
  return false;
}

function safeHttpUrl(raw, opts) {
  const s = String(raw == null ? '' : raw).trim();
  if (opts && opts.allowAboutBlank && s.toLowerCase() === 'about:blank') {
    return 'about:blank';
  }
  if (!/^https?:\/\//i.test(s) || s.length > 4096) {
    throw new Error('URL must start with http:// or https://');
  }
  const afterScheme = s.replace(/^https?:\/\//i, '');
  const authority = afterScheme.split(/[/?#\\]/, 1)[0];
  const hostPort = authority.includes('@') ? authority.slice(authority.lastIndexOf('@') + 1) : authority;
  const rawHost = hostPort.startsWith('[') ? hostPort : hostPort.replace(/:\d*$/, '');
  if (/[\u3002\uff0e\uff61]/.test(rawHost)) {
    throw new Error('IDNA dot characters in hostname are not allowed');
  }
  if (isNonStandardNumericIPv4(rawHost)) {
    throw new Error('Numeric, octal, hex, or shorthand IPv4 URLs are not allowed');
  }
  let u;
  try {
    u = new URL(s);
  } catch (_) {
    throw new Error('Invalid URL');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error('URL must start with http:// or https://');
  }
  const h = (u.hostname || '').toLowerCase().replace(/\.+$/, '');
  if (!h || /[^\x21-\x7e]/.test(h) || /[\u3002\uff0e\uff61]/.test(h)) {
    throw new Error('Invalid or non-ASCII hostname');
  }
  const bare = h.replace(/^\[|\]$/g, '');
  if (h.startsWith('[') || bare.includes(':')) {
    const v6 = parseIPv6(bare);
    if (!v6 || isBlockedIPv6(v6)) {
      throw new Error('Loopback, link-local, or blocked IPv6 URLs are not allowed');
    }
    return u.toString();
  }
  const v4 = parseIPv4(bare);
  if (v4 && isBlockedIPv4Bytes(v4[0], v4[1], v4[2])) {
    throw new Error('Loopback, private, link-local, or blocked URLs are not allowed');
  }
  if (!bare || bare === 'localhost' || bare.endsWith('.localhost') ||
      bare === 'metadata.google.internal' || bare.endsWith('.metadata.google.internal') ||
      bare === 'metadata.goog' || bare.endsWith('.metadata.goog') ||
      bare === 'instance-data' || bare.endsWith('.instance-data') ||
      bare === 'instance-data.ec2.internal') {
    throw new Error('Loopback or link-local URLs are not allowed');
  }
  return u.toString();
}

function isValidProxyHost(raw) {
  if (typeof raw !== 'string') return false;
  if (raw.length === 0 || raw.length > 255) return false;
  if (/[\x00-\x20\x7f-\uffff;,/\\?#@%]/.test(raw)) return false;
  if (raw.startsWith('[') || raw.endsWith(']')) {
    if (!raw.startsWith('[') || !raw.endsWith(']')) return false;
    const v6 = parseIPv6(raw.slice(1, -1));
    return v6 !== null && !isBlockedIPv6(v6);
  }
  if (raw.includes(':')) {
    const v6 = parseIPv6(raw);
    return v6 !== null && !isBlockedIPv6(v6);
  }
  if (isNonStandardNumericIPv4(raw)) return false;
  const v4 = parseIPv4(raw);
  if (v4 !== null) {
    return !isBlockedIPv4Bytes(v4[0], v4[1], v4[2]);
  }
  const h = raw.replace(/\.+$/, '').toLowerCase();
  if (!h || h.length > 253) return false;
  if (h === 'localhost' || h.endsWith('.localhost') ||
      h === 'metadata.google.internal' || h.endsWith('.metadata.google.internal') ||
      h === 'metadata.goog' || h.endsWith('.metadata.goog') ||
      h === 'instance-data' || h.endsWith('.instance-data') ||
      h === 'instance-data.ec2.internal') {
    return false;
  }
  for (const lab of h.split('.')) {
    if (!lab || lab.length > 63 || lab.startsWith('-') || lab.endsWith('-')) return false;
    if (!/^[a-z0-9-]+$/.test(lab)) return false;
  }
  return true;
}

function safeBatchID(raw) {
  if (typeof raw !== 'string') {
    throw new Error('Invalid batch_id: must be a string');
  }
  const s = raw.trim();
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(s)) {
    throw new Error('Invalid batch_id');
  }
  return encodeURIComponent(s);
}

function safeVarOverrides(raw) {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid var_overrides: must be a JSON object');
  }
  const keys = Object.keys(raw);
  if (keys.length > 100) {
    throw new Error('Invalid var_overrides: too many keys (max 100)');
  }
  return raw;
}

const ALLOWED_BATCH_ORDERS = new Set(['', 'sequential', 'random']);

const TOOLS = [
  {
    name: 'list_profiles',
    description: '列出百窗指纹浏览器环境（支持搜索关键词、分组筛选和分页）。',
    inputSchema: {
      type: 'object',
      properties: {
        keyword: { type: 'string', description: '按名称/编号/备注搜索' },
        group_id: { type: 'integer', description: '分组 ID' },
        page: { type: 'integer', description: '页码（默认 1）' },
        size: { type: 'integer', description: '每页条数（默认 20，最大 100）' }
      }
    }
  },
  {
    name: 'create_profile',
    description: '创建一个新的百窗指纹浏览器环境。',
    inputSchema: {
      type: 'object',
      required: ['name'],
      properties: {
        name: { type: 'string', description: '环境名称' },
        group_id: { type: 'integer', description: '分组 ID（可选）' },
        kernel: { type: 'string', description: '浏览器内核版本（可选，如 muse155、muse158、muse156、muse154、muse153，也支持简写 155/158；省略时使用服务端默认内核 muse155）' },
        os: { type: 'string', enum: ['windows', 'macos', 'linux', 'android', 'ios'], description: '模拟操作系统（默认 windows）' },
        remark: { type: 'string', description: '备注' },
        tags: { type: 'array', items: { type: 'string' }, description: '标签列表' },
        startup_urls: { type: 'array', items: { type: 'string' }, description: '启动时自动打开的网址列表' },
        proxy: {
          type: 'object',
          description: '代理配置（可选）',
          properties: {
            type: { type: 'string', enum: ['none', 'http', 'https', 'socks5'] },
            host: { type: 'string' },
            port: { type: 'integer' },
            username: { type: 'string' },
            password: { type: 'string' },
            refreshUrl: { type: 'string', description: '一键换 IP 刷新链接' }
          }
        }
      }
    }
  },
  {
    name: 'start_profile',
    description: '启动指定的百窗环境，返回调试端口（debug_port）与 CDP 连接信息，便于 Playwright/Puppeteer/CDP 接管。',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string', description: '环境 ID 或环境编号（serial）' }
      }
    }
  },
  {
    name: 'stop_profile',
    description: '关闭正在运行的百窗环境。',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string', description: '环境 ID 或环境编号（serial）' }
      }
    }
  },
  {
    name: 'batch_start_profiles',
    description: '批量启动多个百窗环境。',
    inputSchema: {
      type: 'object',
      required: ['ids'],
      properties: {
        ids: { type: 'array', items: { type: 'string' }, description: '环境 ID 或编号数组' }
      }
    }
  },
  {
    name: 'batch_stop_profiles',
    description: '批量关闭多个百窗环境，或设置 all=true 关闭全部运行中环境。',
    inputSchema: {
      type: 'object',
      properties: {
        ids: { type: 'array', items: { type: 'string' }, description: '要关闭的环境 ID 或编号数组' },
        all: { type: 'boolean', description: '设为 true 时关闭当前所有运行中的环境' }
      }
    }
  },
  {
    name: 'get_profile_status',
    description: '查询单个环境的运行状态、PID、调试端口与 CDP 地址。',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string', description: '环境 ID 或环境编号（serial）' }
      }
    }
  },
  {
    name: 'list_running_profiles',
    description: '列出当前所有正在运行的百窗环境及其调试端口。',
    inputSchema: {
      type: 'object',
      properties: {}
    }
  },
  {
    name: 'navigate_profile',
    description: '让正在运行的百窗环境导航到指定网址。',
    inputSchema: {
      type: 'object',
      required: ['id', 'url'],
      properties: {
        id: { type: 'string', description: '环境 ID 或环境编号（serial）' },
        url: { type: 'string', description: '目标网址（如 https://example.com）' }
      }
    }
  },
  {
    name: 'refresh_profile_ip',
    description: '调用环境配置的代理刷新链接（refreshUrl）一键更换出口 IP，并自动检测新出口 IP 与地区。',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string', description: '环境 ID 或环境编号（serial）' },
        check_geo: { type: 'boolean', description: '刷新后是否重新探测出口 IP 与归属地（默认 true）' }
      }
    }
  },
  {
    name: 'clear_profile_cache',
    description: '清理已关闭环境的浏览器缓存目录并释放磁盘空间。',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string', description: '环境 ID 或环境编号（serial）' }
      }
    }
  },
  {
    name: 'human_type_profile',
    description: '向运行中环境的当前焦点输入框按人类打字节奏逐字敲入文本（isTrusted=true，防粘贴风控）。',
    inputSchema: {
      type: 'object',
      required: ['id', 'text'],
      properties: {
        id: { type: 'string', description: '环境 ID 或环境编号（serial）' },
        text: { type: 'string', description: '要拟人化键入的文本' },
        speed: { type: 'string', enum: ['fast', 'normal', 'slow'], description: '打字速度档位（默认使用全局设置）' }
      }
    }
  },
  {
    name: 'autofill_profile',
    description: '免密自动填充：在不暴露明文密码的前提下，将环境托管的账号/密码/实时 6 位 2FA 验证码按人类打字节奏填入运行中浏览器的登录表单。',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string', description: '环境 ID 或环境编号（serial）' },
        mode: { type: 'string', enum: ['credentials', 'username', 'password', 'totp', 'all'], description: '填充模式：credentials(账密，默认) / username / password / totp(实时6位2FA) / all(账密+2FA)' },
        account_index: { type: 'integer', description: '账号索引（省略时自动按当前页面域名匹配）' }
      }
    }
  },
  {
    name: 'list_rpa_flows',
    description: '列出当前团队已创建的 RPA 自动化流程（包含流程 ID、名称、分组、变量及最后运行状态）。',
    inputSchema: {
      type: 'object',
      properties: {
        keyword: { type: 'string', description: '按流程名称或描述筛选（可选）' },
        flow_group_id: { type: 'string', description: '按流程分组 ID 筛选（可选）' }
      }
    }
  },
  {
    name: 'run_rpa_flow',
    description: '在指定百窗环境上立即执行一条 RPA 自动化流程，支持覆盖流程变量与跑完自动关闭浏览器。',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'integer', description: 'RPA 流程 ID' },
        profile_id: { type: 'string', description: '目标环境 ID（省略时使用流程默认绑定环境）' },
        var_overrides: { type: 'object', description: '运行时覆盖的流程变量键值对（可选）' },
        close_after_run: { type: 'boolean', description: '执行完成后是否自动关闭浏览器（默认 false）' }
      }
    }
  },
  {
    name: 'run_rpa_batch',
    description: '在多个百窗环境或指定分组上并发批量执行一条 RPA 自动化流程，返回批量任务 ID（batch_id）与初始队列状态。',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'integer', description: 'RPA 流程 ID' },
        profile_ids: { type: 'array', items: { type: 'string' }, description: '目标环境 ID 列表（最多 500 个）' },
        group_id: { type: 'integer', description: '目标环境分组 ID（未传 profile_ids 时按分组展开）' },
        concurrency: { type: 'integer', description: '并发窗口数（1-20，默认 2）' },
        order: { type: 'string', enum: ['sequential', 'random'], description: '执行顺序：sequential(顺序) 或 random(随机)' },
        var_overrides: { type: 'object', description: '运行时覆盖的流程变量键值对（可选）' },
        close_after_run: { type: 'boolean', description: '每个环境执行完成后是否自动关闭浏览器（默认 false）' }
      }
    }
  },
  {
    name: 'get_rpa_batch_status',
    description: '查询 RPA 批量任务的实时执行进度、每个环境的成功/失败状态、耗时与报错信息。',
    inputSchema: {
      type: 'object',
      required: ['batch_id'],
      properties: {
        batch_id: { type: 'string', description: '由 run_rpa_batch 返回的批量任务 ID' }
      }
    }
  },
  {
    name: 'list_rpa_tasks',
    description: '列出当前团队已配置的 RPA 任务计划与定时调度规则（包含目标环境、执行周期、下次运行时间及最近摘要）。',
    inputSchema: {
      type: 'object',
      properties: {}
    }
  },
  {
    name: 'list_rpa_runs',
    description: '查询 RPA 流程的历史运行日志记录（支持按流程 ID 筛选和限制条数）。',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'integer', description: '按 RPA 流程 ID 筛选（可选）' },
        limit: { type: 'integer', description: '返回最大条数（1-200，默认 50）' }
      }
    }
  }
];

async function executeTool(name, args) {
  const a = args || {};
  switch (name) {
    case 'list_profiles': {
      const qs = new URLSearchParams();
      if (a.keyword !== undefined && a.keyword !== null) {
        if (typeof a.keyword !== 'string' && typeof a.keyword !== 'number') {
          throw new Error('Invalid keyword: must be a string');
        }
        const kw = String(a.keyword).trim();
        if (kw) qs.set('keyword', kw);
      }
      if (a.group_id !== undefined && a.group_id !== null && a.group_id !== '') {
        qs.set('group_id', String(safeInt(a.group_id, 'group_id', 0)));
      }
      qs.set('page', String(a.page !== undefined && a.page !== null ? safeInt(a.page, 'page', 1) : 1));
      const sz = a.size !== undefined && a.size !== null ? safeInt(a.size, 'size', 1) : 20;
      qs.set('size', String(Math.min(100, sz)));
      return await bcRequest('GET', '/api/profiles?' + qs.toString());
    }
    case 'create_profile': {
      if (a.name !== undefined && a.name !== null && typeof a.name !== 'string') {
        throw new Error('Invalid name: must be a string');
      }
      if (a.remark !== undefined && a.remark !== null && typeof a.remark !== 'string') {
        throw new Error('Invalid remark: must be a string');
      }
      if (a.tags !== undefined && a.tags !== null) {
        if (!Array.isArray(a.tags) || !a.tags.every((t) => typeof t === 'string')) {
          throw new Error('tags must be an array of strings');
        }
      }
      if (a.startup_urls !== undefined && a.startup_urls !== null && !Array.isArray(a.startup_urls)) {
        throw new Error('startup_urls must be an array');
      }
      if (Array.isArray(a.startup_urls) && a.startup_urls.length > MAX_STARTUP_URLS) {
        throw new Error('startup_urls exceeds maximum length (' + MAX_STARTUP_URLS + ')');
      }
      const startupUrls = Array.isArray(a.startup_urls)
        ? a.startup_urls.map((u) => safeHttpUrl(u, { allowAboutBlank: true }))
        : [];
      const kernel = normalizeKernelID(a.kernel);
      const os = normalizeOS(a.os);
      const body = {
        name: String(a.name || '').trim(),
        remark: a.remark || '',
        tags: Array.isArray(a.tags) ? a.tags : [],
        startup_urls: startupUrls,
        fingerprint: { os }
      };
      if (kernel !== undefined) body.kernel = kernel;
      if (a.group_id != null) body.group_id = safeInt(a.group_id, 'group_id', 0);
      if (a.proxy !== undefined && a.proxy !== null) {
        if (typeof a.proxy !== 'object' || Array.isArray(a.proxy)) {
          throw new Error('proxy must be an object');
        }
        if (Object.prototype.hasOwnProperty.call(a.proxy, 'refresh_url')) {
          throw new Error('proxy.refresh_url is not supported; use proxy.refreshUrl');
        }
        const proxy = {};
        for (const key of ALLOWED_PROXY_KEYS) {
          if (Object.prototype.hasOwnProperty.call(a.proxy, key) && a.proxy[key] !== undefined) {
            proxy[key] = a.proxy[key];
          }
        }
        let proxyType = '';
        if (proxy.type !== undefined && proxy.type !== null) {
          if (typeof proxy.type !== 'string') {
            throw new Error('Invalid proxy.type: must be a string');
          }
          proxyType = proxy.type.trim().toLowerCase();
          if (!ALLOWED_PROXY_TYPES.has(proxyType)) {
            throw new Error('Invalid proxy.type: must be http, https, socks5, none, or noproxy');
          }
          proxy.type = proxyType === 'noproxy' ? 'none' : proxyType;
        }
        if (proxy.username !== undefined && proxy.username !== null && typeof proxy.username !== 'string') {
          throw new Error('Invalid proxy.username: must be a string');
        }
        if (proxy.password !== undefined && proxy.password !== null && typeof proxy.password !== 'string') {
          throw new Error('Invalid proxy.password: must be a string');
        }
        const isNoProxy = proxyType === 'none' || proxyType === 'noproxy';
        const hasHost = proxy.host !== undefined && proxy.host !== null && String(proxy.host).trim() !== '';
        const hasPort = proxy.port !== undefined && proxy.port !== null && String(proxy.port).trim() !== '';
        if (isNoProxy) {
          proxy.type = 'none';
          proxy.host = '';
          proxy.port = 0;
          proxy.username = '';
          proxy.password = '';
          if (proxy.refreshUrl !== undefined) {
            proxy.refreshUrl = '';
          }
        } else {
          if (!proxyType && (hasHost || hasPort)) {
            throw new Error('Invalid proxy.type: required when host or port is specified (http, https, or socks5)');
          }
          if (proxyType === 'http' || proxyType === 'https' || proxyType === 'socks5' || hasHost || hasPort) {
            if (typeof proxy.host !== 'string') {
              throw new Error('Invalid proxy.host: must be a non-empty string');
            }
            const host = proxy.host.trim();
            if (!isValidProxyHost(host)) {
              throw new Error('Invalid proxy.host: must be a valid hostname or IP without whitespace');
            }
            proxy.host = host;
            const port = safeInt(proxy.port, 'proxy.port', 1);
            if (port > 65535) {
              throw new Error('Invalid proxy.port: must be between 1 and 65535');
            }
            proxy.port = port;
          }
          if (proxy.refreshUrl !== undefined && proxy.refreshUrl !== null && String(proxy.refreshUrl).trim() !== '') {
            proxy.refreshUrl = safeHttpUrl(proxy.refreshUrl);
          } else if (proxy.refreshUrl !== undefined) {
            proxy.refreshUrl = '';
          }
        }
        body.proxy = proxy;
      }
      return await bcRequest('POST', '/api/profiles', body);
    }
    case 'start_profile':
      return await bcRequest('POST', '/api/profiles/' + safeProfileID(a.id) + '/start', {}, 90000);
    case 'stop_profile':
      return await bcRequest('POST', '/api/profiles/' + safeProfileID(a.id) + '/stop', {});
    case 'batch_start_profiles': {
      if (!Array.isArray(a.ids)) throw new Error('ids must be an array');
      if (a.ids.length === 0) throw new Error('ids must not be empty');
      if (a.ids.length > 200) throw new Error('ids exceeds maximum batch size (200)');
      const ids = a.ids.map((id) => safeProfileID(id));
      return await bcRequest('POST', '/api/profiles/batch-start', { ids }, 180000);
    }
    case 'batch_stop_profiles': {
      const stopAll = safeBool(a.all, 'all', false);
      if (a.ids !== undefined && a.ids !== null && !Array.isArray(a.ids)) throw new Error('ids must be an array');
      if (Array.isArray(a.ids) && a.ids.length > 200) throw new Error('ids exceeds maximum batch size (200)');
      const ids = Array.isArray(a.ids) ? a.ids.map((id) => safeProfileID(id)) : [];
      if (!stopAll && ids.length === 0) throw new Error('ids must not be empty when all is not true');
      return await bcRequest('POST', '/api/profiles/batch-stop', { ids, all: stopAll }, 180000);
    }
    case 'get_profile_status':
      return await bcRequest('GET', '/api/profiles/' + safeProfileID(a.id) + '/status');
    case 'list_running_profiles':
      return await bcRequest('GET', '/api/profiles/running');
    case 'navigate_profile':
      return await bcRequest('POST', '/api/profiles/' + safeProfileID(a.id) + '/navigate', { url: safeHttpUrl(a.url, { allowAboutBlank: true }) });
    case 'refresh_profile_ip': {
      const checkGeo = safeBool(a.check_geo, 'check_geo', true);
      return await bcRequest('POST', '/api/profiles/' + safeProfileID(a.id) + '/refresh-ip', { check_geo: checkGeo });
    }
    case 'clear_profile_cache':
      return await bcRequest('POST', '/api/profiles/' + safeProfileID(a.id) + '/clear-cache', {});
    case 'human_type_profile': {
      if (typeof a.text !== 'string') {
        throw new Error('Invalid text: must be a string');
      }
      let speed = '';
      if (a.speed !== undefined && a.speed !== null) {
        if (typeof a.speed !== 'string') {
          throw new Error('Invalid speed: must be fast, normal, or slow');
        }
        speed = a.speed.trim().toLowerCase();
        if (!ALLOWED_TYPE_SPEEDS.has(speed)) {
          throw new Error('Invalid speed: must be fast, normal, or slow');
        }
      }
      return await bcRequest('POST', '/api/profiles/' + safeProfileID(a.id) + '/type', { text: a.text, speed }, 120000);
    }
    case 'autofill_profile': {
      let mode = 'credentials';
      if (a.mode !== undefined && a.mode !== null) {
        if (typeof a.mode !== 'string') {
          throw new Error('Invalid mode: must be credentials, username, password, totp, or all');
        }
        const m = a.mode.trim().toLowerCase();
        if (m) {
          if (!ALLOWED_AUTOFILL_MODES.has(m)) {
            throw new Error('Invalid mode: must be credentials, username, password, totp, or all');
          }
          mode = m;
        }
      }
      const body = { mode, human: true };
      if (a.account_index != null) body.account_index = safeInt(a.account_index, 'account_index', 0);
      return await bcRequest('POST', '/api/profiles/' + safeProfileID(a.id) + '/autofill', body);
    }
    case 'list_rpa_flows': {
      const qs = new URLSearchParams();
      if (a.keyword !== undefined && a.keyword !== null) {
        if (typeof a.keyword !== 'string' && typeof a.keyword !== 'number') {
          throw new Error('Invalid keyword: must be a string');
        }
        const kw = String(a.keyword).trim();
        if (kw) qs.set('keyword', kw);
      }
      if (a.flow_group_id !== undefined && a.flow_group_id !== null) {
        if (typeof a.flow_group_id !== 'string' && typeof a.flow_group_id !== 'number') {
          throw new Error('Invalid flow_group_id: must be a string');
        }
        const fg = String(a.flow_group_id).trim();
        if (fg) qs.set('flow_group_id', fg);
      }
      const q = qs.toString();
      return await bcRequest('GET', '/api/rpa' + (q ? '?' + q : ''));
    }
    case 'run_rpa_flow': {
      const flowId = safeInt(a.id, 'id', 1);
      const body = {
        close_after_run: safeBool(a.close_after_run, 'close_after_run', false)
      };
      if (a.profile_id !== undefined && a.profile_id !== null && String(a.profile_id).trim() !== '') {
        body.profile_id = decodeURIComponent(safeProfileID(a.profile_id));
      }
      const vo = safeVarOverrides(a.var_overrides);
      if (vo !== undefined) body.var_overrides = vo;
      return await bcRequest('POST', '/api/rpa/' + flowId + '/run', body, 300000);
    }
    case 'run_rpa_batch': {
      const flowId = safeInt(a.id, 'id', 1);
      const body = {
        close_after_run: safeBool(a.close_after_run, 'close_after_run', false)
      };
      if (a.profile_ids !== undefined && a.profile_ids !== null) {
        if (!Array.isArray(a.profile_ids)) throw new Error('profile_ids must be an array');
        if (a.profile_ids.length > 500) throw new Error('profile_ids exceeds maximum batch size (500)');
        body.profile_ids = a.profile_ids.map((id) => decodeURIComponent(safeProfileID(id)));
      }
      if (a.group_id !== undefined && a.group_id !== null && a.group_id !== '') {
        body.group_id = safeInt(a.group_id, 'group_id', 0);
      }
      if ((!body.profile_ids || body.profile_ids.length === 0) && body.group_id === undefined) {
        throw new Error('Either profile_ids or group_id is required');
      }
      if (a.concurrency !== undefined && a.concurrency !== null) {
        const cc = safeInt(a.concurrency, 'concurrency', 1);
        if (cc > 20) throw new Error('Invalid concurrency: must be between 1 and 20');
        body.concurrency = cc;
      }
      if (a.order !== undefined && a.order !== null) {
        if (typeof a.order !== 'string') throw new Error('Invalid order: must be sequential or random');
        const ord = a.order.trim().toLowerCase();
        if (!ALLOWED_BATCH_ORDERS.has(ord)) throw new Error('Invalid order: must be sequential or random');
        if (ord) body.order = ord;
      }
      const vo = safeVarOverrides(a.var_overrides);
      if (vo !== undefined) body.var_overrides = vo;
      return await bcRequest('POST', '/api/rpa/' + flowId + '/run-batch', body, 60000);
    }
    case 'get_rpa_batch_status':
      return await bcRequest('GET', '/api/rpa/batches/' + safeBatchID(a.batch_id));
    case 'list_rpa_tasks':
      return await bcRequest('GET', '/api/schedules');
    case 'list_rpa_runs': {
      const qs = new URLSearchParams();
      if (a.task_id !== undefined && a.task_id !== null && a.task_id !== '') {
        qs.set('task_id', String(safeInt(a.task_id, 'task_id', 1)));
      }
      if (a.limit !== undefined && a.limit !== null && a.limit !== '') {
        const lim = safeInt(a.limit, 'limit', 1);
        qs.set('limit', String(Math.min(200, lim)));
      }
      const q = qs.toString();
      return await bcRequest('GET', '/api/rpa/runs' + (q ? '?' + q : ''));
    }
    default:
      throw new Error('Unknown tool: ' + name);
  }
}

function writeMsg(obj) {
  if (process.stdout.destroyed || process.stdout.writableEnded) return;
  process.stdout.write(JSON.stringify(obj) + '\n');
}

async function handleRequest(msg) {
  if (!msg || typeof msg !== 'object') return;
  const { id, method, params } = msg;
  // Notifications have no id and expect no reply
  if (id === undefined || id === null) return;

  try {
    if (method === 'initialize') {
      writeMsg({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO
        }
      });
      return;
    }
    if (method === 'ping') {
      writeMsg({ jsonrpc: '2.0', id, result: {} });
      return;
    }
    if (method === 'tools/list') {
      writeMsg({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
      return;
    }
    if (method === 'tools/call') {
      const toolName = params && params.name;
      const rawArgs = params && params.arguments;
      if (rawArgs !== undefined && rawArgs !== null && (typeof rawArgs !== 'object' || Array.isArray(rawArgs))) {
        writeMsg({
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: 'Invalid params: arguments must be an object' }
        });
        return;
      }
      const toolArgs = rawArgs || {};
      try {
        const res = await executeTool(toolName, toolArgs);
        writeMsg({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(res, null, 2) }]
          }
        });
      } catch (err) {
        writeMsg({
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text: 'Error: ' + (err && err.message ? err.message : String(err)) }]
          }
        });
      }
      return;
    }
    writeMsg({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: 'Method not found: ' + method }
    });
  } catch (err) {
    writeMsg({
      jsonrpc: '2.0',
      id,
      error: { code: -32603, message: err && err.message ? err.message : String(err) }
    });
  }
}

process.stdout.on('error', (err) => {
  abortAllActiveRequests();
  if (err && err.code === 'EPIPE') {
    process.exit(0);
  }
  process.exit(1);
});

process.stdout.on('close', () => {
  abortAllActiveRequests();
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    abortAllActiveRequests();
    process.exit(0);
  });
}

let activeRequests = 0;
const pendingLines = [];
let pendingBytes = 0;

function processLine(s) {
  let msg;
  try {
    msg = JSON.parse(s);
  } catch (_) {
    writeMsg({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    return;
  }
  return handleRequest(msg);
}

function dispatchNext() {
  while (activeRequests < MAX_CONCURRENCY && pendingLines.length > 0) {
    const line = pendingLines.shift();
    pendingBytes = Math.max(0, pendingBytes - Buffer.byteLength(line, 'utf8'));
    activeRequests++;
    Promise.resolve()
      .then(() => processLine(line))
      .catch(() => {})
      .finally(() => {
        activeRequests--;
        dispatchNext();
        if (activeRequests < MAX_CONCURRENCY && pendingLines.length === 0 && !process.stdin.readableEnded && process.stdin.isPaused()) {
          process.stdin.resume();
        }
      });
  }
  if ((activeRequests >= MAX_CONCURRENCY || pendingLines.length >= MAX_PENDING_LINES || pendingBytes >= MAX_PENDING_BYTES) && !process.stdin.isPaused()) {
    process.stdin.pause();
  }
}

let lineChunks = [];
let lineBytes = 0;
let droppingOversized = false;

function flushLine() {
  if (droppingOversized) {
    droppingOversized = false;
    lineChunks = [];
    lineBytes = 0;
    writeMsg({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Request line exceeds maximum length (2 MiB)' } });
    return;
  }
  if (lineBytes === 0) return;
  const line = Buffer.concat(lineChunks, lineBytes).toString('utf8');
  lineChunks = [];
  lineBytes = 0;
  const s = line.trim();
  if (!s) return;
  const sBytes = Buffer.byteLength(s, 'utf8');
  if (pendingLines.length >= MAX_PENDING_LINES || pendingBytes + sBytes > MAX_PENDING_BYTES) {
    if (!process.stdin.isPaused()) {
      process.stdin.pause();
    }
    let reqId = null;
    try {
      const parsed = JSON.parse(s);
      if (parsed && typeof parsed === 'object' && parsed.id !== undefined) {
        reqId = parsed.id;
      }
    } catch (_) {}
    writeMsg({ jsonrpc: '2.0', id: reqId, error: { code: -32000, message: 'Server busy: pending request queue limit exceeded' } });
    return;
  }
  pendingLines.push(s);
  pendingBytes += sBytes;
  dispatchNext();
}

process.stdin.on('data', (chunk) => {
  const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
  let start = 0;
  while (start < buf.length) {
    const nl = buf.indexOf(0x0a, start);
    let end = nl === -1 ? buf.length : nl;
    if (nl !== -1 && end > start && buf[end - 1] === 0x0d) {
      end--;
    }
    const sliceLen = end - start;
    if (!droppingOversized && sliceLen > 0) {
      if (lineBytes + sliceLen > MAX_LINE_BYTES) {
        droppingOversized = true;
        lineChunks = [];
        lineBytes = 0;
      } else {
        lineChunks.push(buf.subarray(start, end));
        lineBytes += sliceLen;
      }
    }
    if (nl !== -1) {
      flushLine();
      start = nl + 1;
    } else {
      break;
    }
  }
});

process.stdin.on('end', () => {
  flushLine();
});
