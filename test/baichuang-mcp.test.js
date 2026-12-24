'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');

const MCP_SCRIPT = path.join(__dirname, '..', 'bin', 'baichuang-mcp.js');

function startMockApi(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const rawBody = Buffer.concat(chunks).toString('utf8');
        let jsonBody = null;
        if (rawBody) {
          try { jsonBody = JSON.parse(rawBody); } catch (_) {}
        }
        handler(req, res, jsonBody, rawBody);
      });
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((r) => server.close(r))
      });
    });
  });
}

function createMcpClient(envOverrides = {}) {
  const child = spawn(process.execPath, [MCP_SCRIPT], {
    env: {
      ...process.env,
      BAICHUANG_API_BASE: 'http://127.0.0.1:1',
      BAICHUANG_API_KEY: 'ca_test_key_123',
      ...envOverrides
    },
    stdio: ['pipe', 'pipe', 'pipe']
  });

  let nextId = 1;
  let buf = '';
  let stderr = '';
  const pending = new Map();
  const notifications = [];

  child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
  child.stdout.on('data', (d) => {
    buf += d.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && msg.id !== null && pending.has(msg.id)) {
        const { resolve, timer } = pending.get(msg.id);
        clearTimeout(timer);
        pending.delete(msg.id);
        resolve(msg);
      } else {
        notifications.push(msg);
      }
    }
  });

  function sendRaw(line) {
    child.stdin.write(line + '\n');
  }

  function request(method, params, timeoutMs = 5000) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timeout waiting for ${method} (id=${id}). stderr=${stderr}`));
      }, timeoutMs);
      pending.set(id, { resolve, timer });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  function callTool(name, args) {
    return request('tools/call', { name, arguments: args });
  }

  async function close() {
    if (!child.killed && child.exitCode === null) {
      child.stdin.end();
      await new Promise((resolve) => {
        const t = setTimeout(() => { child.kill(); resolve(); }, 3000);
        child.once('close', () => { clearTimeout(t); resolve(); });
      });
    }
  }

  return { child, request, callTool, sendRaw, close, notifications, getStderr: () => stderr };
}

test('MCP protocol handshake, 19-tool discovery, and JSON-RPC error codes', async () => {
  const client = createMcpClient();
  try {
    const init = await client.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'unit-test', version: '1.0.0' }
    });
    assert.equal(init.result.protocolVersion, '2024-11-05');
    assert.equal(init.result.serverInfo.name, 'baichuang-mcp');

    const ping = await client.request('ping');
    assert.deepEqual(ping.result, {});

    const list = await client.request('tools/list');
    assert.equal(list.result.tools.length, 19);
    assert.deepEqual(
      list.result.tools.map((t) => t.name),
      [
        'list_profiles',
        'create_profile',
        'start_profile',
        'stop_profile',
        'batch_start_profiles',
        'batch_stop_profiles',
        'get_profile_status',
        'list_running_profiles',
        'navigate_profile',
        'refresh_profile_ip',
        'clear_profile_cache',
        'human_type_profile',
        'autofill_profile',
        'list_rpa_flows',
        'run_rpa_flow',
        'run_rpa_batch',
        'get_rpa_batch_status',
        'list_rpa_tasks',
        'list_rpa_runs'
      ]
    );
    const createTool = list.result.tools.find((t) => t.name === 'create_profile');
    assert.ok(createTool, 'create_profile tool must exist');
    assert.ok(createTool.inputSchema.properties.kernel, 'create_profile must expose kernel property');
    assert.equal(createTool.inputSchema.properties.kernel.type, 'string');

    const unknownMethod = await client.request('unknown/method');
    assert.equal(unknownMethod.error.code, -32601);

    const badArgs = await client.request('tools/call', { name: 'list_profiles', arguments: ['not', 'an', 'object'] });
    assert.equal(badArgs.error.code, -32602);
  } finally {
    await client.close();
  }
});

test('create_profile kernel normalization, os validation, and proxy contract', async () => {
  const captured = [];
  const api = await startMockApi((req, res, body) => {
    captured.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ code: 0, data: { id: 'p_mock', kernel: (body && body.kernel) || 'muse155', echo: body } }));
  });
  const client = createMcpClient({ BAICHUANG_API_BASE: api.baseUrl });
  try {
    let r = await client.callTool('create_profile', { name: 'default-k' });
    assert.equal(Boolean(r.result.isError), false);
    assert.equal(captured.at(-1).auth, 'Bearer ca_test_key_123');
    assert.equal(Object.prototype.hasOwnProperty.call(captured.at(-1).body, 'kernel'), false);
    assert.equal(captured.at(-1).body.fingerprint.os, 'windows');

    const kernelCases = [
      ['muse155', 'muse155'],
      ['MUSE158', 'muse158'],
      [' 156 ', 'muse156'],
      [154, 'muse154'],
      ['muse153', 'muse153']
    ];
    for (const [input, want] of kernelCases) {
      r = await client.callTool('create_profile', { name: 'k-' + input, kernel: input, os: 'Windows' });
      assert.equal(Boolean(r.result.isError), false, `kernel=${JSON.stringify(input)} failed: ${r.result.content[0].text}`);
      assert.equal(captured.at(-1).body.kernel, want);
      assert.equal(captured.at(-1).body.fingerprint.os, 'windows');
    }

    for (const emptyK of ['', '   ', null]) {
      r = await client.callTool('create_profile', { name: 'k-empty', kernel: emptyK });
      assert.equal(Boolean(r.result.isError), false);
      assert.equal(Object.prototype.hasOwnProperty.call(captured.at(-1).body, 'kernel'), false);
    }

    const countBeforeInvalid = captured.length;
    for (const badK of ['chrome155', 'muse', 'muse0', '0', '0155', -155, 155.5, 'muse155/../x', true, [], {}]) {
      r = await client.callTool('create_profile', { name: 'bad-k', kernel: badK });
      assert.equal(r.result.isError, true, `expected invalid kernel ${JSON.stringify(badK)} to fail`);
      assert.match(r.result.content[0].text, /Invalid kernel/);
    }
    assert.equal(captured.length, countBeforeInvalid, 'invalid kernel must not call backend');

    for (const [osIn, osWant] of [['macOS', 'macos'], ['LINUX', 'linux'], ['Android', 'android'], ['iOS', 'ios']]) {
      r = await client.callTool('create_profile', { name: 'os-' + osIn, os: osIn });
      assert.equal(Boolean(r.result.isError), false);
      assert.equal(captured.at(-1).body.fingerprint.os, osWant);
    }
    for (const badOS of ['ubuntu', 'win11', 123, true]) {
      r = await client.callTool('create_profile', { name: 'bad-os', os: badOS });
      assert.equal(r.result.isError, true);
      assert.match(r.result.content[0].text, /Invalid os/);
    }

    r = await client.callTool('create_profile', { name: 'px-no', proxy: { type: 'noproxy' } });
    assert.equal(Boolean(r.result.isError), false);
    assert.deepEqual(captured.at(-1).body.proxy, {
      type: 'none',
      host: '',
      port: 0,
      username: '',
      password: ''
    });

    r = await client.callTool('create_profile', {
      name: 'px-none-stale',
      proxy: {
        type: 'none',
        host: '1.2.3.4',
        port: 1080,
        username: 'u',
        password: 'p',
        refreshUrl: 'https://proxy.example.com/rotate'
      }
    });
    assert.equal(Boolean(r.result.isError), false);
    assert.deepEqual(captured.at(-1).body.proxy, {
      type: 'none',
      host: '',
      port: 0,
      username: '',
      password: '',
      refreshUrl: ''
    });

    r = await client.callTool('create_profile', { name: 'px-missing-type', proxy: { host: '1.2.3.4', port: 8080 } });
    assert.equal(r.result.isError, true);
    assert.match(r.result.content[0].text, /Invalid proxy\.type/);

    r = await client.callTool('create_profile', {
      name: 'px-ok',
      proxy: {
        type: 'SOCKS5',
        host: '1.2.3.4',
        port: 1080,
        username: 'u',
        password: 'p',
        refreshUrl: 'https://proxy.example.com/rotate',
        extraBadKey: 'ignored'
      }
    });
    assert.equal(Boolean(r.result.isError), false);
    assert.deepEqual(captured.at(-1).body.proxy, {
      type: 'socks5',
      host: '1.2.3.4',
      port: 1080,
      username: 'u',
      password: 'p',
      refreshUrl: 'https://proxy.example.com/rotate'
    });

    r = await client.callTool('create_profile', { name: 'px-bad1', proxy: { type: 'http', host: '1.2.3.4', port: 8080, refresh_url: 'https://example.com' } });
    assert.equal(r.result.isError, true);
    r = await client.callTool('create_profile', { name: 'px-bad2', proxy: { type: 'http', host: '1.2.3.4', port: 8080, refreshUrl: 'http://127.0.0.1/ssrf' } });
    assert.equal(r.result.isError, true);
    r = await client.callTool('create_profile', { name: 'px-bad3', proxy: { type: 'http', host: '1.2.3.4', port: 8080, username: 123 } });
    assert.equal(r.result.isError, true);

    r = await client.callTool('create_profile', { name: 'bad-tags', tags: 'tag1' });
    assert.equal(r.result.isError, true);
    r = await client.callTool('create_profile', { name: 'bad-tags2', tags: [123] });
    assert.equal(r.result.isError, true);
    r = await client.callTool('create_profile', { name: { obj: 1 } });
    assert.equal(r.result.isError, true);
    r = await client.callTool('create_profile', { name: 'ok', remark: 42 });
    assert.equal(r.result.isError, true);
  } finally {
    await client.close();
    await api.close();
  }
});

test('Profile control & RPA MCP tools: contracts, boolean safety, ID validation, and SSRF guards', async () => {
  const captured = [];
  const api = await startMockApi((req, res, body) => {
    captured.push({ method: req.method, url: req.url, body });
    if (req.url === '/api/profiles/redirect/status') {
      res.writeHead(302, { Location: 'http://127.0.0.1:9999/evil' });
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ code: 0, data: { ok: true, path: req.url, body } }));
  });
  const client = createMcpClient({ BAICHUANG_API_BASE: api.baseUrl });
  try {
    let r = await client.callTool('list_profiles', { keyword: ' test ', group_id: 0, page: 2, size: 999 });
    assert.equal(Boolean(r.result.isError), false);
    assert.equal(captured.at(-1).url, '/api/profiles?keyword=test&group_id=0&page=2&size=100');

    r = await client.callTool('start_profile', { id: 2 });
    assert.equal(Boolean(r.result.isError), false);
    assert.equal(captured.at(-1).url, '/api/profiles/2/start');

    for (const badId of [true, ['abc'], { id: 'a' }, '../etc', 0, -1, 1.5]) {
      r = await client.callTool('start_profile', { id: badId });
      assert.equal(r.result.isError, true, `expected bad id ${JSON.stringify(badId)} to fail`);
    }

    const beforeBatch = captured.length;
    r = await client.callTool('batch_stop_profiles', { all: 'false', ids: [] });
    assert.equal(r.result.isError, true);
    assert.match(r.result.content[0].text, /Invalid all: must be a boolean/);
    assert.equal(captured.length, beforeBatch, 'all="false" must never send batch-stop');

    r = await client.callTool('batch_stop_profiles', { all: true, ids: null });
    assert.equal(Boolean(r.result.isError), false);
    assert.deepEqual(captured.at(-1).body, { ids: [], all: true });

    r = await client.callTool('refresh_profile_ip', { id: 'p1', check_geo: 'false' });
    assert.equal(r.result.isError, true);
    r = await client.callTool('refresh_profile_ip', { id: 'p1', check_geo: false });
    assert.equal(Boolean(r.result.isError), false);
    assert.deepEqual(captured.at(-1).body, { check_geo: false });

    r = await client.callTool('navigate_profile', { id: 'p1', url: 'https://example.com/a?b=1' });
    assert.equal(Boolean(r.result.isError), false);
    for (const badUrl of [
      'http://127.0.0.1:18080/api/system',
      'http://localhost:18080/',
      'http://169.254.169.254/latest/meta-data/',
      'http://[::1]/',
      'http://0x7f000001/',
      'http://127.1/',
      'http://10.0.0.1/',
      'file:///C:/Windows/win.ini',
      'javascript:alert(1)'
    ]) {
      r = await client.callTool('navigate_profile', { id: 'p1', url: badUrl });
      assert.equal(r.result.isError, true, `expected SSRF URL ${badUrl} to be blocked`);
    }

    r = await client.callTool('human_type_profile', { id: 'p1', text: 'abc', speed: 'FAST' });
    assert.equal(Boolean(r.result.isError), false);
    assert.deepEqual(captured.at(-1).body, { text: 'abc', speed: 'fast' });

    r = await client.callTool('human_type_profile', { id: 'p1', text: 'abc', speed: 'turbo' });
    assert.equal(r.result.isError, true);
    r = await client.callTool('human_type_profile', { id: 'p1', text: 123 });
    assert.equal(r.result.isError, true);

    r = await client.callTool('autofill_profile', { id: 'p1', mode: 'totp', account_index: 0 });
    assert.equal(Boolean(r.result.isError), false);
    assert.deepEqual(captured.at(-1).body, { mode: 'totp', human: true, account_index: 0 });

    r = await client.callTool('autofill_profile', { id: 'p1', mode: 'invalid_mode' });
    assert.equal(r.result.isError, true);

    r = await client.callTool('get_profile_status', { id: 'redirect' });
    assert.equal(r.result.isError, true);
    assert.match(r.result.content[0].text, /Unexpected redirect/);

    // RPA tools coverage
    r = await client.callTool('list_rpa_flows', { keyword: 'sync', flow_group_id: 'fg1' });
    assert.equal(Boolean(r.result.isError), false);
    assert.equal(captured.at(-1).url, '/api/rpa?keyword=sync&flow_group_id=fg1');

    r = await client.callTool('run_rpa_flow', { id: 7, profile_id: 'p1', var_overrides: { q: 'hi' }, close_after_run: true });
    assert.equal(Boolean(r.result.isError), false);
    assert.equal(captured.at(-1).url, '/api/rpa/7/run');
    assert.deepEqual(captured.at(-1).body, { close_after_run: true, profile_id: 'p1', var_overrides: { q: 'hi' } });

    r = await client.callTool('run_rpa_batch', { id: 7, profile_ids: ['p1', 'p2'], concurrency: 3, order: 'random', close_after_run: false });
    assert.equal(Boolean(r.result.isError), false);
    assert.equal(captured.at(-1).url, '/api/rpa/7/run-batch');
    assert.deepEqual(captured.at(-1).body, { close_after_run: false, profile_ids: ['p1', 'p2'], concurrency: 3, order: 'random' });

    r = await client.callTool('run_rpa_batch', { id: 7, concurrency: 99, profile_ids: ['p1'] });
    assert.equal(r.result.isError, true);

    r = await client.callTool('get_rpa_batch_status', { batch_id: 'batch_01' });
    assert.equal(Boolean(r.result.isError), false);
    assert.equal(captured.at(-1).url, '/api/rpa/batches/batch_01');

    r = await client.callTool('get_rpa_batch_status', { batch_id: '../evil' });
    assert.equal(r.result.isError, true);

    r = await client.callTool('list_rpa_tasks', {});
    assert.equal(Boolean(r.result.isError), false);
    assert.equal(captured.at(-1).url, '/api/schedules');

    r = await client.callTool('list_rpa_runs', { task_id: 7, limit: 500 });
    assert.equal(Boolean(r.result.isError), false);
    assert.equal(captured.at(-1).url, '/api/rpa/runs?task_id=7&limit=200');
  } finally {
    await client.close();
    await api.close();
  }
});

test('Actionable error when Baichuang local API is unreachable', async () => {
  const api = await startMockApi(() => {});
  const closedUrl = api.baseUrl;
  await api.close();

  const client = createMcpClient({ BAICHUANG_API_BASE: closedUrl });
  try {
    const r = await client.callTool('list_running_profiles', {});
    assert.equal(r.result.isError, true);
    assert.match(r.result.content[0].text, /Cannot connect to Baichuang local API/);
  } finally {
    await client.close();
  }
});

test('One-shot piped stdin drains in-flight requests cleanly without aborting', async () => {
  const api = await startMockApi((req, res) => {
    setTimeout(() => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 0, data: { profiles: [{ id: 'p_oneshot' }] } }));
    }, 80);
  });
  try {
    for (const withTrailingNewline of [true, false]) {
      const child = spawn(process.execPath, [MCP_SCRIPT], {
        env: {
          ...process.env,
          BAICHUANG_API_BASE: api.baseUrl,
          BAICHUANG_API_KEY: 'ca_test_key_123'
        },
        stdio: ['pipe', 'pipe', 'pipe']
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
      child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });

      const payload = JSON.stringify({
        jsonrpc: '2.0',
        id: 42,
        method: 'tools/call',
        params: { name: 'list_profiles', arguments: { page: 1, size: 10 } }
      }) + (withTrailingNewline ? '\n' : '');

      child.stdin.end(payload);

      const exitCode = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          child.kill();
          reject(new Error(`One-shot MCP process timed out. stdout=${stdout} stderr=${stderr}`));
        }, 5000);
        child.once('close', (code) => {
          clearTimeout(timer);
          resolve(code);
        });
      });

      assert.equal(exitCode, 0, `expected exit 0, got ${exitCode}. stderr=${stderr}`);
      const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
      assert.equal(lines.length, 1, `expected 1 JSON-RPC response line, got: ${stdout}`);
      const msg = JSON.parse(lines[0]);
      assert.equal(msg.id, 42);
      assert.equal(Boolean(msg.result && msg.result.isError), false, `unexpected error response: ${lines[0]}`);
      assert.match(msg.result.content[0].text, /p_oneshot/);
    }
  } finally {
    await api.close();
  }
});
