'use strict';

const net = require('node:net');
const { Server: HttpServer } = require('node:http');
const { Server: HttpsServer } = require('node:https');
const { types: { isPromise } } = require('node:util');
const attached = new WeakSet();
const challenges = new WeakMap();

// RFC 9110 section 11.2. Accept one ASCII challenge per decision.
const token = "[!#$%&'*+\\-.^_\x60|~0-9A-Za-z]+";
const scheme = new RegExp('^' + token + '(?: +(.+))?$');
const quoted = '"(?:[\\t !#-\\[\\]-~]|\\\\[\\t -~])*"';
const parameter = new RegExp('(' + token + ')[ \\t]*=[ \\t]*(?:' +
  token + '|' + quoted + ')[ \\t]*(,|$)', 'y');

function authenticationRequired(challenge) {
  if (typeof challenge !== 'string' || /[^\t\x20-\x7e]/.test(challenge)) {
    throw new TypeError('Expected one valid proxy authentication challenge');
  }
  const match = scheme.exec(challenge);
  if (!match) throw new TypeError('Expected one valid proxy authentication challenge');

  const value = match[1];
  if (value && !/^[A-Za-z0-9._~+/-]+=*$/.test(value)) {
    const names = new Set();
    parameter.lastIndex = 0;
    for (;;) {
      const field = parameter.exec(value);
      if (!field || names.has(field[1].toLowerCase())) {
        throw new TypeError('Expected one valid proxy authentication challenge');
      }
      names.add(field[1].toLowerCase());
      if (!field[2]) break;
      while (value[parameter.lastIndex] === ' ' || value[parameter.lastIndex] === '\t') {
        parameter.lastIndex++;
      }
    }
  }

  const decision = Object.freeze({});
  challenges.set(decision, challenge);
  return decision;
}

function target(authority) {
  if (typeof authority !== 'string') return null;
  const match = /^(?:\[([^\]]+)\]|([^:\[\]]+)):([0-9]+)$/.exec(authority);
  if (!match) return null;
  const host = match[1] || match[2];
  const port = Number(match[3]);
  if (port < 1 || port > 65535) return null;
  if (match[1]) {
    if (net.isIP(host) !== 6) return null;
  } else if (!net.isIP(host)) {
    // DNS names only: no URL syntax, whitespace, credentials or escapes.
    const name = host.endsWith('.') ? host.slice(0, -1) : host;
    if (name.length > 253 || !name.split('.').every(label =>
      /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))) return null;
  }
  return { host, port };
}

function validHost(value) {
  const match = /^(?:\[([^\]]+)\]|((?:[a-z0-9._~!$&'()*+,;=-]|%[a-f0-9]{2})+))(?::[0-9]*)?$/i.exec(value);
  if (!match) return false;
  if (!match[1]) return true;
  return (net.isIP(match[1]) === 6 && !match[1].includes('%')) ||
    /^v[0-9a-f]+\.[a-z0-9._~!$&'()*+,;=:-]+$/i.test(match[1]);
}

function validConnectHeaders(request) {
  const { host = [], 'transfer-encoding': encoding, 'content-length': length } = request.headersDistinct;
  if (host.length > 1 || (request.httpVersion !== '1.0' && host.length !== 1)) return false;
  if (host.length === 1 && !validHost(host[0])) return false;
  // CONNECT has no request content. Never relay HTTP framing bytes as tunnel data.
  return encoding === undefined && (length === undefined ||
    (length.length === 1 && /^0+$/.test(length[0])));
}

function attach(server, authorize) {
  if (!(server instanceof HttpServer) && !(server instanceof HttpsServer)) {
    throw new TypeError('attach() requires a Node HTTP or HTTPS server');
  }
  if (typeof authorize !== 'function') {
    throw new TypeError('attach() requires an authorize function');
  }
  if (attached.has(server) || server.listenerCount('connect')) {
    throw new Error('The server already has a CONNECT handler');
  }

  function connect(request, client, head) {
    // CONNECT owns this socket now. A readable EOF can still leave a reply path.
    client.allowHalfOpen = true;
    client.pause();
    let upstream;
    let state = 'authorizing';

    function finish(closed, peer) {
      if (state === 'closed') return;
      const tunneled = state === 'tunnel';
      state = 'closed';
      if (tunneled && peer.writable) {
        closed.unpipe(peer);
        peer.unpipe(closed);
        // Flush bytes already queued or readable from the closed side before teardown.
        for (let chunk; (chunk = closed.read()) !== null;) peer.write(chunk);
        peer.end();
        peer.destroySoon();
      } else {
        peer.destroy();
      }
      closed.destroy();
    }

    function reject(code, reason, challenge) {
      if (state === 'closed' || client.destroyed) return;
      state = 'closed';
      if (upstream) upstream.destroy();
      if (!client.writable) return client.destroy();
      const authenticate = challenge === undefined ? '' : `Proxy-Authenticate: ${challenge}\r\n`;
      client.end(`HTTP/1.1 ${code} ${reason}\r\n${authenticate}Connection: close\r\nContent-Length: 0\r\n\r\n`);
      client.destroySoon();
    }

    function clientClosed() {
      if (upstream) finish(client, upstream);
      else {
        state = 'closed';
        client.destroy();
      }
    }

    client.on('error', clientClosed);
    client.once('close', clientClosed);

    const destination = target(request.url);
    if (!destination || !validConnectHeaders(request)) return reject(400, 'Bad Request');

    function decide(allowed) {
      if (state !== 'authorizing' || client.destroyed || !client.writable) return;
      if (allowed !== true) {
        const challenge = challenges.get(allowed);
        if (challenge !== undefined) return reject(407, 'Proxy Authentication Required', challenge);
        return reject(403, 'Forbidden');
      }

      state = 'connecting';
      try {
        // Allow TCP half-closes so a destination can finish replying after EOF.
        upstream = net.connect({ ...destination, allowHalfOpen: true });
        function upstreamClosed() {
          if (state === 'connecting') reject(502, 'Bad Gateway');
          else finish(upstream, client);
        }
        upstream.on('error', upstreamClosed);
        upstream.once('close', upstreamClosed);
        upstream.once('connect', () => {
          if (state !== 'connecting' || client.destroyed) return upstream.destroy();
          state = 'tunnel';
          client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          upstream.pipe(client);
          function relay() {
            if (state === 'tunnel' && !client.destroyed && !upstream.destroyed) client.pipe(upstream);
          }
          if (head.length && !upstream.write(head)) upstream.once('drain', relay);
          else relay();
        });
      } catch {
        reject(502, 'Bad Gateway');
      }
    }

    function authorizationFailed() {
      reject(500, 'Internal Server Error');
    }

    try {
      const decision = authorize(request, { ...destination });
      if (isPromise(decision)) {
        // Keep the readable stream paused. Begin reading without consuming any buffered data.
        client.read(0);
        Promise.resolve(decision).then(decide, authorizationFailed).catch(authorizationFailed);
      } else {
        decide(decision);
      }
    } catch {
      authorizationFailed();
    }
  }

  server.on('connect', connect);
  attached.add(server);
  let detached = false;
  return function detach() {
    if (detached) return;
    detached = true;
    server.off('connect', connect);
    attached.delete(server);
  };
}

module.exports = { attach, authenticationRequired };

