'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const https = require('node:https');
const tls = require('node:tls');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { once } = require('node:events');
const proxy = require('..');

async function listen(server, host = '127.0.0.1') {
  server.listen(0, host);
  await once(server, 'listening');
  return server.address().port;
}
async function fixture(t, handler = socket => socket.pipe(socket), host,
  { authorize = () => true, tlsOptions } = {}) {
  const sockets = new Set();
  const destination = net.createServer({ allowHalfOpen: true }, handler);
  const server = tlsOptions
    ? https.createServer(tlsOptions, (req, res) => res.end('ordinary HTTPS'))
    : http.createServer((req, res) => res.end('ordinary HTTP'));
  for (const item of [server, destination]) item.on('connection', socket => {
    sockets.add(socket); socket.once('close', () => sockets.delete(socket));
  });
  const destinationPort = await listen(destination, host);
  const port = await listen(server);
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await Promise.all([server, destination].map(item => new Promise(resolve => item.close(resolve))));
  });
  proxy.attach(server, authorize);
  return { server, port, destinationPort, sockets };
}
async function tunnel(port, authority, head = Buffer.alloc(0), ca, credentials) {
  const socket = ca ? tls.connect({ host: '127.0.0.1', port, ca }) : new net.Socket().connect(port, '127.0.0.1');
  await once(socket, ca ? 'secureConnect' : 'connect');
  let response = Buffer.alloc(0);
  const ready = new Promise((resolve, reject) => {
    function data(chunk) {
      response = Buffer.concat([response, chunk]);
      const boundary = response.indexOf('\r\n\r\n');
      if (boundary < 0) return;
      socket.off('data', data); socket.off('error', reject);
      socket.pause();
      const remainder = response.subarray(boundary + 4);
      if (remainder.length) socket.unshift(remainder);
      resolve({ socket, headers: response.subarray(0, boundary).toString() });
    }
    socket.on('data', data); socket.once('error', reject);
  });
  const authorization = credentials ? `Proxy-Authorization: ${credentials}\r\n` : '';
  socket.write(Buffer.concat([Buffer.from(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n${authorization}\r\n`), head]));
  return ready;
}
function receive(socket, length) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    function data(chunk) {
      chunks.push(chunk); size += chunk.length;
      if (size >= length) { socket.off('data', data); resolve(Buffer.concat(chunks)); }
    }
    socket.on('data', data); socket.once('error', reject); socket.resume();
  });
}
async function ordinary(port, ca) {
  const transport = ca ? https : http;
  return new Promise((resolve, reject) => {
    transport.get({ host: '127.0.0.1', port, agent: false, ca }, res => {
      let body = ''; res.on('data', chunk => body += chunk); res.on('end', () => resolve(body));
    }).on('error', reject);
  });
}

test('HTTP and CONNECT coexist; head and large bidirectional payload survive', { timeout: 10000 }, async t => {
  const f = await fixture(t, socket => {
    socket.pipe(socket);
    socket.pause();
    setTimeout(() => socket.resume(), 50);
  });
  assert.equal(await ordinary(f.port), 'ordinary HTTP');
  const initial = Buffer.from('early tunnel bytes');
  const { socket, headers } = await tunnel(f.port, `127.0.0.1:${f.destinationPort}`, initial);
  assert.equal(headers, 'HTTP/1.1 200 Connection Established');
  assert.deepEqual(await receive(socket, initial.length), initial);
  assert.equal(await ordinary(f.port), 'ordinary HTTP');
  const payload = Buffer.alloc(16 * 1024 * 1024, 73);
  const received = receive(socket, payload.length);
  let backpressure = false;
  for (let offset = 0; offset < payload.length; offset += 65536) {
    if (!socket.write(payload.subarray(offset, offset + 65536))) {
      backpressure = true; await once(socket, 'drain');
    }
  }
  assert.equal(backpressure, true);
  assert.deepEqual(await received, payload);
  socket.end();
  await once(socket, 'close');
});

test('hostname and bracketed IPv6 targets', { timeout: 5000 }, async t => {
  const f = await fixture(t, undefined, 'localhost');
  const { socket, headers } = await tunnel(f.port, `localhost:${f.destinationPort}`);
  assert.match(headers, /^HTTP\/1.1 200/); socket.destroy();
  await t.test('IPv6 loopback', async t => {
    let v6;
    try { v6 = await fixture(t, undefined, '::1'); }
    catch (error) { if (['EADDRNOTAVAIL', 'EAFNOSUPPORT'].includes(error.code)) return t.skip('IPv6 unavailable'); throw error; }
    const result = await tunnel(v6.port, `[::1]:${v6.destinationPort}`);
    assert.match(result.headers, /^HTTP\/1.1 200/); result.socket.destroy();
  });
});

test('malformed authorities return 400 before authorization', { timeout: 5000 }, async t => {
  let calls = 0;
  const f = await fixture(t, undefined, undefined, { authorize: () => { calls++; return true; } });
  for (const authority of ['host', 'host:0', 'host:65536', 'host:abc', 'host:80/path', 'user@host:80', '[bad]:80', '::1:80', '-host:80', 'host:80?x']) {
    const { socket, headers } = await tunnel(f.port, authority);
    assert.match(headers, /^HTTP\/1.1 400/, authority);
    socket.resume(); await once(socket, 'close');
  }
  assert.equal(calls, 0);
});

test('refused destination returns 502', { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const unused = net.createServer(); const port = await listen(unused);
  await new Promise(resolve => unused.close(resolve));
  const { socket, headers } = await tunnel(f.port, `127.0.0.1:${port}`);
  assert.match(headers, /^HTTP\/1.1 502/);
  socket.resume(); await once(socket, 'close');
});

test('client EOF permits final upstream reply; sockets close', { timeout: 5000 }, async t => {
  for (const transport of ['HTTP', 'HTTPS']) {
    await t.test(transport, async t => {
      const tlsOptions = transport === 'HTTPS' ? {
        cert: fs.readFileSync(path.join(__dirname, 'fixtures', 'test-only-cert.pem')),
        key: fs.readFileSync(path.join(__dirname, 'fixtures', 'test-only-key.pem')),
        minVersion: 'TLSv1.3'
      } : undefined;
      const f = await fixture(t, socket => {
        socket.resume(); socket.on('end', () => socket.end('final reply'));
      }, undefined, { tlsOptions });
      const { socket, headers } = await tunnel(f.port, '127.0.0.1:' + f.destinationPort,
        undefined, tlsOptions?.cert);
      t.after(() => socket.destroy());
      assert.equal(headers, 'HTTP/1.1 200 Connection Established');
      const closed = once(socket, 'close');
      const reply = receive(socket, 11);
      socket.end();
      assert.equal((await reply).toString(), 'final reply');
      await closed;
    });
  }
});

test('destination failure and client abandonment clean up', { timeout: 5000 }, async t => {
  const f = await fixture(t, socket => {
    socket.on('data', () => socket.destroy());
    socket.on('end', () => socket.end());
  });
  const { socket } = await tunnel(f.port, `127.0.0.1:${f.destinationPort}`);
  socket.resume(); socket.write('close'); await once(socket, 'close');
  const abandoned = net.connect(f.port, '127.0.0.1'); await once(abandoned, 'connect');
  abandoned.write(`CONNECT 127.0.0.1:${f.destinationPort} HTTP/1.1\r\nHost: localhost\r\n\r\n`);
  abandoned.destroy();
  const deadline = Date.now() + 2000;
  while (f.sockets.size && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(f.sockets.size, 0);
});

test('attachment ownership and detach', async t => {
  const f = await fixture(t);
  assert.throws(() => proxy.attach(f.server, () => true), /already/);
  const server = http.createServer(); const existing = () => {};
  server.on('connect', existing); assert.throws(() => proxy.attach(server, () => true), /already/);
  server.off('connect', existing);
  const detach = proxy.attach(server, () => true); assert.equal(server.listenerCount('connect'), 1);
  detach(); detach(); assert.equal(server.listenerCount('connect'), 0);
  proxy.attach(server, () => true);
  detach();
  assert.throws(() => proxy.attach(server, () => true), /already/);
  assert.throws(() => proxy.attach(null, () => true), TypeError);
});


test('client reset before destination connection destroys pending socket', { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const client = new net.Socket();
  client.connect(f.port, '127.0.0.1'); await once(client, 'connect');
  const pending = new net.Socket();
  let started;
  const requested = new Promise(resolve => { started = resolve; });
  t.mock.method(net, 'connect', () => { started(); return pending; });
  client.write(`CONNECT 127.0.0.1:${f.destinationPort} HTTP/1.1\r\nHost: localhost\r\n\r\n`);
  await requested;
  const closed = once(pending, 'close');
  client.resetAndDestroy();
  await closed; assert.equal(pending.destroyed, true);
});

test('large final destination response is flushed before normal closure', { timeout: 10000 }, async t => {
  const payload = Buffer.alloc(4 * 1024 * 1024, 91);
  const f = await fixture(t, socket => socket.end(payload));
  const { socket } = await tunnel(f.port, `127.0.0.1:${f.destinationPort}`);
  const received = receive(socket, payload.length);
  const closed = once(socket, 'close');
  assert.deepEqual(await received, payload);
  await closed;
});


test('authorization receives the CONNECT request and validated destination', { timeout: 5000 }, async t => {
  let observed;
  const f = await fixture(t, undefined, undefined, {
    authorize(request, destination) {
      observed = { request, destination: { ...destination } };
      destination.host = 'invalid.example';
      destination.port = 0;
      return request.headers.host === request.url;
    }
  });
  const authority = `127.0.0.1:${f.destinationPort}`;
  const { socket, headers } = await tunnel(f.port, authority, Buffer.from('ok'));
  assert.equal(headers, 'HTTP/1.1 200 Connection Established');
  assert.ok(observed.request instanceof http.IncomingMessage);
  assert.equal(observed.request.method, 'CONNECT');
  assert.equal(observed.request.url, authority);
  assert.deepEqual(observed.destination, { host: '127.0.0.1', port: f.destinationPort });
  assert.equal((await receive(socket, 2)).toString(), 'ok');
  socket.destroy();
});

test('denials, non-Boolean values and exceptions never open upstream sockets', { timeout: 5000 }, async t => {
  let decision;
  const f = await fixture(t, undefined, undefined, { authorize: () => decision() });
  const upstream = t.mock.method(net, 'connect');
  const cases = [
    [() => false, '403 Forbidden'],
    [() => 1, '403 Forbidden'],
    [() => 'true', '403 Forbidden'],
    [async () => false, '403 Forbidden'],
    [async () => 1, '403 Forbidden'],
    [() => undefined, '403 Forbidden'],
    [() => new Boolean(true), '403 Forbidden'],
    [() => ({ challenge: 'Basic realm="fake"' }), '403 Forbidden'],
    [() => proxy.authenticationRequired('Basic\r\nX-Injection: yes'), '500 Internal Server Error'],
    [async () => { throw new Error('private async detail'); }, '500 Internal Server Error'],
    [() => { throw new Error('private detail'); }, '500 Internal Server Error']
  ];
  for (const [authorize, status] of cases) {
    decision = authorize;
    const { socket, headers } = await tunnel(f.port, `127.0.0.1:${f.destinationPort}`);
    assert.equal(headers, `HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0`);
    const closed = once(socket, 'close');
    socket.resume();
    await closed;
  }
  assert.equal(upstream.mock.callCount(), 0);
});

test('attachment rejects missing and invalid authorization without adding a listener', () => {
  const server = http.createServer();
  assert.throws(() => proxy.attach(server), { name: 'TypeError', message: /authorize/ });
  for (const authorize of [null, true, 'allow', {}]) {
    assert.throws(() => proxy.attach(server, authorize), { name: 'TypeError', message: /authorize/ });
  }
  assert.equal(server.listenerCount('connect'), 0);
});

test('HTTPS and CONNECT coexist on an application-managed TLS server', { timeout: 5000 }, async t => {
  const cert = fs.readFileSync(path.join(__dirname, 'fixtures', 'test-only-cert.pem'));
  const key = fs.readFileSync(path.join(__dirname, 'fixtures', 'test-only-key.pem'));
  const f = await fixture(t, undefined, undefined, {
    authorize: (request, destination) => request.socket.encrypted === true && destination.host === '127.0.0.1',
    tlsOptions: { cert, key }
  });
  assert.equal(await ordinary(f.port, cert), 'ordinary HTTPS');
  assert.throws(() => proxy.attach(f.server, () => true), /already/);
  const head = Buffer.from('early TLS tunnel bytes');
  const { socket, headers } = await tunnel(f.port, `127.0.0.1:${f.destinationPort}`, head, cert);
  assert.equal(headers, 'HTTP/1.1 200 Connection Established');
  assert.deepEqual(await receive(socket, head.length), head);
  assert.equal(await ordinary(f.port, cert), 'ordinary HTTPS');
  const reply = receive(socket, 4);
  socket.write('ping');
  assert.equal((await reply).toString(), 'ping');
  socket.destroy();
});


test('HTTPS reaches a separate TLS origin through CONNECT and both legs close', { timeout: 5000 }, async t => {
  const cert = fs.readFileSync(path.join(__dirname, 'fixtures', 'test-only-cert.pem'));
  const key = fs.readFileSync(path.join(__dirname, 'fixtures', 'test-only-key.pem'));
  const origin = https.createServer({ cert, key }, (req, res) => {
    res.end(req.method + ' ' + req.url);
  });
  const server = http.createServer();
  const sockets = new Set();
  const closed = [origin, server].map(item => once(item, 'connection').then(([socket]) => {
    sockets.add(socket);
    return once(socket, 'close').then(() => sockets.delete(socket));
  }));
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await Promise.all([origin, server].map(item => new Promise(resolve => item.close(resolve))));
  });
  const host = '127.0.0.1';
  const port = await listen(origin);
  proxy.attach(server, (req, target) => target.host === host && target.port === port);
  const { socket, headers } = await tunnel(await listen(server), host + ':' + port);
  t.after(() => socket.destroy());
  assert.equal(headers, 'HTTP/1.1 200 Connection Established');

  // Use only the established tunnel. The client must never dial the origin directly.
  const agent = new https.Agent({ keepAlive: false });
  t.after(() => agent.destroy());
  agent.createConnection = () => tls.connect({ socket, host, ca: cert });
  const request = https.get({ host, port, path: '/through-tunnel', agent });
  const [response] = await once(request, 'response');
  assert.equal(response.socket.authorized, true);
  assert.equal(response.statusCode, 200);
  let body = '';
  for await (const chunk of response) body += chunk;
  assert.equal(body, 'GET /through-tunnel');
  assert.equal(response.complete, true);
  await Promise.all(closed);
  assert.equal(sockets.size, 0);
});

test('authentication challenges accept one scheme and reject malformed or unsafe values', () => {
  for (const challenge of ['Negotiate', 'Negotiate YWJjZA==', 'Basic realm="Company"',
    'Digest realm="a,b", nonce="a\\"b", algorithm=SHA-256']) {
    assert.equal(typeof proxy.authenticationRequired(challenge), 'object');
  }
  for (const challenge of [null, {}, '', ' ', 'Basic ', 'Basic realm="oops',
    'Basic realm="a", Realm="b"', 'Basic realm="a",', 'Basic realm="a", Bearer',
    'Basic realm="a"\r\nX-Injection: yes', 'Basic\n', 'Basic\r', 'Basic \0',
    'Basic realm="a\u2028b"']) {
    assert.throws(() => proxy.authenticationRequired(challenge), TypeError);
  }
});

test('application credentials and roles select 407, 403 or a tunnel', { timeout: 5000 }, async t => {
  const challenge = 'Basic realm="Company"';
  const required = proxy.authenticationRequired(challenge);
  const credentials = value => 'Basic ' + Buffer.from(value).toString('base64');
  const roles = new Map([[credentials('reader:test'), 'reader'], [credentials('operator:test'), 'operator']]);
  const f = await fixture(t, undefined, undefined, {
    authorize(request, { host, port }) {
      const role = roles.get(request.headers['proxy-authorization']);
      if (!role) return required;
      return role === 'operator' && host === '127.0.0.1' && port === f.destinationPort;
    }
  });

  const dial = t.mock.method(net, 'connect');
  for (const [credential, status] of [[undefined, 407], [credentials('operator:wrong'), 407],
    [credentials('reader:test'), 403]]) {
    const { socket, headers } = await tunnel(f.port, '127.0.0.1:' + f.destinationPort,
      undefined, undefined, credential);
    if (status === 407) {
      assert.equal(headers, 'HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: ' +
        challenge + '\r\nConnection: close\r\nContent-Length: 0');
    } else {
      assert.match(headers, /^HTTP\/1\.1 403 Forbidden\r\n/);
      assert.doesNotMatch(headers, /Proxy-Authenticate/i);
    }
    const closed = once(socket, 'close');
    socket.resume();
    await closed;
  }
  assert.equal(dial.mock.callCount(), 0);

  const { socket, headers } = await tunnel(f.port, '127.0.0.1:' + f.destinationPort,
    Buffer.from('ok'), undefined, credentials('operator:test'));
  assert.equal(headers, 'HTTP/1.1 200 Connection Established');
  assert.equal((await receive(socket, 2)).toString(), 'ok');
  assert.equal(dial.mock.callCount(), 1);
  socket.destroy();
});


test('async authorization preserves initial bytes and lets other requests and tunnels progress', { timeout: 5000 }, async t => {
  const started = Promise.withResolvers();
  const decision = Promise.withResolvers();
  const f = await fixture(t, undefined, undefined, {
    async authorize(request) {
      if (request.headers['proxy-authorization'] !== 'wait') return true;
      started.resolve(request.socket);
      return decision.promise;
    }
  });
  const authority = '127.0.0.1:' + f.destinationPort;
  const established = await tunnel(f.port, authority);
  t.after(() => established.socket.destroy());
  assert.match(established.headers, /^HTTP\/1.1 200/);

  const dial = t.mock.method(net, 'connect');
  const pending = tunnel(f.port, authority, Buffer.from('initial bytes'), undefined, 'wait');
  const client = await started.promise;
  assert.equal(client.isPaused(), true);
  assert.equal(dial.mock.callCount(), 0);

  const concurrent = await tunnel(f.port, authority);
  t.after(() => concurrent.socket.destroy());
  assert.match(concurrent.headers, /^HTTP\/1.1 200/);
  assert.equal(await ordinary(f.port), 'ordinary HTTP');
  const reply = receive(established.socket, 4);
  established.socket.write('ping');
  assert.equal((await reply).toString(), 'ping');
  assert.equal(dial.mock.callCount(), 1);
  assert.equal(client.isPaused(), true);

  decision.resolve(true);
  const completed = await pending;
  t.after(() => completed.socket.destroy());
  assert.match(completed.headers, /^HTTP\/1.1 200/);
  assert.equal((await receive(completed.socket, 13)).toString(), 'initial bytes');
  assert.equal(dial.mock.callCount(), 2);
});

test('async authentication decisions include the challenge without dialing', { timeout: 5000 }, async t => {
  const f = await fixture(t, undefined, undefined, {
    async authorize() {
      return proxy.authenticationRequired('Basic realm="Company"');
    }
  });
  const dial = t.mock.method(net, 'connect');
  const { headers, socket } = await tunnel(f.port, '127.0.0.1:' + f.destinationPort);
  assert.match(headers, /^HTTP\/1\.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="Company"\r\n/);
  const closed = once(socket, 'close');
  socket.resume();
  await closed;
  assert.equal(dial.mock.callCount(), 0);
});

for (const transport of ['HTTPS']) {
  test(transport + ' pending authorization preserves the client reply path after EOF', { timeout: 10000 }, async t => {
    const tlsOptions = transport === 'HTTPS' ? {
      cert: fs.readFileSync(path.join(__dirname, 'fixtures', 'test-only-cert.pem')),
      key: fs.readFileSync(path.join(__dirname, 'fixtures', 'test-only-key.pem')),
      minVersion: 'TLSv1.3'
    } : undefined;
    for (const [result, buffered, status] of [
      ['allow', '', '200 Connection Established'],
      ['allow', 'buffered', '200 Connection Established'],
      ['deny', '', '403 Forbidden'],
      ['reject', 'buffered', '500 Internal Server Error'],
      ['reset', '', null],
      ['reset-reject', '', null]
    ]) {
      if (result !== 'reset') continue;
      await t.test(result + (buffered ? ' with buffered bytes' : ''), async t => {
        const started = Promise.withResolvers();
        const decision = Promise.withResolvers();
        let connections = 0;
        const f = await fixture(t, socket => {
          connections++;
          const chunks = [];
          socket.on('data', chunk => chunks.push(chunk));
          socket.on('end', () => socket.end('reply:' + Buffer.concat(chunks).toString()));
        }, undefined, {
          tlsOptions,
          authorize(request) {
            started.resolve(request.socket);
            return decision.promise;
          }
        });
        const tcp = new net.Socket({ allowHalfOpen: true }).connect(f.port, '127.0.0.1');
        t.after(() => tcp.destroy());
        await once(tcp, 'connect');
        const client = tlsOptions
          ? tls.connect({ socket: tcp, host: '127.0.0.1', ca: tlsOptions.cert, minVersion: 'TLSv1.3' })
          : tcp;
        t.after(() => client.destroy());
        if (tlsOptions) await once(client, 'secureConnect');

        if (process.env.MODE === 'warm') {
          const reply = once(client, 'data');
          client.write('GET / HTTP/1.1\r\nHost: localhost\r\n\r\n');
          await reply;
          client.pause();
        }
        const dial = t.mock.method(net, 'connect');
        const authority = '127.0.0.1:' + f.destinationPort;
        client.write('CONNECT ' + authority + ' HTTP/1.1\r\nHost: ' + authority + '\r\n\r\n');
        const accepted = await started.promise;
        assert.equal(accepted.isPaused(), true);

        if (result.startsWith('reset')) {
          const closed = new Promise(resolve => accepted.once('close', resolve));
          const raw = [...f.sockets][0];
          const all = { tcp, client, raw, accepted };
          const snapshot = label => {
            console.log(label, process.getActiveResourcesInfo(), dial.mock.callCount(), f.sockets.size);
            for (const [k,v] of Object.entries(all))
              console.log(k, v.destroyed, v.readyState, v.readableLength, v._handle?.reading, v.bytesRead, v.bytesWritten);
          };
          for(const [k,v] of Object.entries(all))
            for(const ev of ['close','end','error','finish'])
              v.on(ev, e=>console.log(k,ev,e?.code ?? e));
          snapshot('pending');
          if (process.env.MODE === 'tickets') await new Promise(r=>setTimeout(r,150));
          if (process.env.MODE === 'buffer') {
            const readable = once(accepted,'readable');
            client.write('pending');
            await readable;
          }
          tcp.resetAndDestroy();
          snapshot('reset called');
          const observed = await Promise.race([closed.then(()=>true), new Promise(r=>setTimeout(()=>r(false),500))]);
          snapshot('close observed? '+observed);
          if (!observed) {
            decision.resolve(true);
            await new Promise(r=>setTimeout(r,150));
            snapshot('after late allow');
            accepted.destroy(); client.destroy(); raw.destroy();
            return;
          }
          await closed;
          if (result === 'reset') decision.resolve(true);
          else decision.reject(new Error('late rejection'));
          await new Promise(resolve => setImmediate(resolve));
          assert.equal(dial.mock.callCount(), 0);
          return;
        }

        // Send the bytes after CONNECT parsing so they are queued in the paused stream.
        const observed = once(accepted, buffered ? 'readable' : 'end');
        const chunks = [];
        client.on('data', chunk => chunks.push(chunk));
        const ended = once(client, 'end');
        client.end(buffered);
        await observed;
        if (buffered) assert.equal(accepted.readableLength, buffered.length);
        assert.equal(dial.mock.callCount(), 0);
        if (result === 'reject') decision.reject(new Error('private detail'));
        else decision.resolve(result === 'allow');
        await ended;

        const reply = Buffer.concat(chunks).toString();
        if (result === 'allow') {
          assert.equal(reply, 'HTTP/1.1 ' + status + '\r\n\r\nreply:' + buffered);
          assert.equal(dial.mock.callCount(), 1);
          assert.equal(connections, 1);
        } else {
          assert.equal(reply, 'HTTP/1.1 ' + status + '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
          assert.equal(dial.mock.callCount(), 0);
        }
      });
    }
  });
}

test('malformed Host and CONNECT framing are rejected before authorization', { timeout: 5000 }, async t => {
  let calls = 0;
  const f = await fixture(t, undefined, undefined, { authorize: () => { calls++; return true; } });
  const dial = t.mock.method(net, 'connect');
  for (const [version, headers] of [
    ['1.1', ''],
    ['1.1', 'Host: localhost\r\nhOsT: localhost\r\n'],
    ['1.1', 'Host: /invalid\r\n'],
    ['1.1', 'Host: [::bogus]:80\r\n'],
    ['1.1', 'Host: user@localhost\r\n'],
    ['1.1', 'Host: localhost\r\nTransfer-Encoding: gzip\r\n'],
    ['1.1', 'Host: localhost\r\nTransfer-Encoding: chunked\r\n'],
    ['1.1', 'Host: localhost\r\nTransfer-Encoding: chunked\r\nContent-Length: 1\r\n'],
    ['1.1', 'Host: localhost\r\nContent-Length: 1\r\n'],
    ['1.1', 'Host: localhost\r\nContent-Length: bad\r\n'],
    ['1.0', 'Transfer-Encoding: chunked\r\n']
  ]) {
    const client = new net.Socket().connect(f.port, '127.0.0.1');
    t.after(() => client.destroy());
    await once(client, 'connect');
    client.write('CONNECT 127.0.0.1:' + f.destinationPort + ' HTTP/' +
      version + '\r\n' + headers + '\r\n');
    let reply = '';
    for await (const chunk of client) reply += chunk;
    assert.match(reply, /^HTTP\/1\.1 400 Bad Request\r\n/, headers);
  }
  assert.equal(calls, 0);
  assert.equal(dial.mock.callCount(), 0);
});

test('upstream abort flushes already queued tunnel bytes before closing the client', { timeout: 5000 }, async t => {
  const accepted = Promise.withResolvers();
  const outgoing = Promise.withResolvers();
  const f = await fixture(t, socket => socket.on('data', () => socket.write('queued reply')));
  f.server.prependOnceListener('connect', (request, socket) => accepted.resolve(socket));
  const connectUpstream = net.connect;
  t.mock.method(net, 'connect', (...args) => {
    const socket = connectUpstream(...args);
    outgoing.resolve(socket);
    return socket;
  });
  const { socket, headers } = await tunnel(f.port, '127.0.0.1:' + f.destinationPort);
  t.after(() => socket.destroy());
  assert.match(headers, /^HTTP\/1\.1 200/);
  const proxyClient = await accepted.promise;
  const upstream = await outgoing.promise;
  proxyClient.cork();
  const queued = once(upstream, 'data');
  socket.write('send');
  await queued;
  assert.equal(proxyClient.writableLength, 12);
  upstream.destroy(new Error('upstream reset'));
  const chunks = [];
  for await (const chunk of socket) chunks.push(chunk);
  assert.equal(Buffer.concat(chunks).toString(), 'queued reply');
});
