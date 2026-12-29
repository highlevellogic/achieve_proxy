![Achieve — High Level Logic Project](https://highlevellogic.github.io/achieve/images/skyhigh1.jpg)

# achieve-proxy

**An HTTP CONNECT proxy server module for Node.js.**

Add HTTP CONNECT tunneling to a Node.js HTTP or HTTPS server with a single function call. Supports programmable authentication and authorization, with both synchronous and asynchronous callbacks.

Lightweight and dependency-free. Requires Node.js 22 or later.

## Installation

```sh
npm install achieve-proxy
```

## Quick start

Create a proxy server that permits connections to example.com on port 443:

```js
const http = require('node:http');
const proxy = require('achieve-proxy');

const server = http.createServer((req, res) => {
    res.writeHead(405, { Allow: 'CONNECT' });
    res.end();
});

proxy.attach(server, (request, { host, port }) =>
    host === 'example.com' && port === 443
);

server.listen(8080);
```

Save as `proxy.cjs` and run `node proxy.cjs`. Try it with curl:

```sh
curl --noproxy "" --proxy http://localhost:8080 https://example.com
```

The proxy establishes a TCP tunnel to the authorized destination. Your server can be dedicated to CONNECT or serve ordinary HTTP requests alongside tunnels.

### Using achieve-proxy with Achieve

[Achieve](https://www.npmjs.com/package/achieve-http-server) is a ready-to-use Node.js HTTP server for static resources, routing, and JavaScript Servlets. With Achieve 3.1.5 or later, pass its native server to achieve-proxy to handle CONNECT authorization and tunneling independently. The same Achieve server is also available on npm as [achieve-http-server](https://www.npmjs.com/package/achieve-http-server).

```javascript
const achieve = require('achieve');
const proxy = require('achieve-proxy');

achieve.setAppPath('./public');

const server = achieve.listen(8080);

proxy.attach(server, (request, { host, port }) =>
    host === 'example.com' && port === 443
);
```

Create `public` in the directory where you run the example and put your ordinary web application there. The proxy permits CONNECT only to `example.com` on port 443.

## Authentication and authorization

Achieve-proxy gives your application control over authentication and authorization. A single callback can implement anything from a simple destination allowlist to asynchronous, role-based access control integrated with existing security services.

```js
proxy.attach(server, async (request, destination) => {
    const user = await authenticate(request);

    if (!user)
        return proxy.authenticationRequired('Basic realm="Proxy"');

    return isAuthorized(user.role, destination);
});
```

This is an illustrative callback. Supply your own `authenticate()` and `isAuthorized()` functions. Achieve-proxy handles the CONNECT handshake, authentication challenge and tunnel. The callback can return a decision directly or through a Promise.

## API

```js
const detach = proxy.attach(server, authorize);
```

The application creates the server, configures TLS where applicable, and calls `listen()`. Attach before accepting traffic. A missing or invalid authorization function, unsupported server type, or existing CONNECT listener causes attachment to throw. Ordinary HTTP or HTTPS request handlers continue to work. The module handles HTTP/1.x CONNECT; HTTP/2 CONNECT is outside its scope.

The proxy validates the CONNECT destination and relevant request headers before calling `authorize(request, destination)`. The first argument is the Node.js CONNECT request. The second is a copy of the validated destination, with a string `host` and numeric `port`. Editing the copy does not change the destination the proxy dials.

Accepted authorities are `hostname:port`, `IPv4:port`, and `[IPv6]:port`. Hostnames use ASCII DNS labels, ports range from 1 to 65535, and IPv6 hosts are passed to the callback without brackets.

Return a decision directly or resolve a Promise with the decision:

- Literal `true` permits an upstream connection. Pass `() => true` only when unrestricted access to every valid destination is intentional.
- `false` and other unrecognized values deny access with 403.
- A decision from `proxy.authenticationRequired(challenge)` sends 407 with a `Proxy-Authenticate` header.
- A thrown exception or rejected Promise produces a generic 500 response.

`proxy.authenticationRequired(challenge)` accepts one valid ASCII HTTP authentication challenge, such as `Basic realm="Local proxy demo"`, and returns an opaque decision. It does not send a response itself. Invalid challenges, including strings with header-injection characters, throw `TypeError`. The application chooses the scheme and implements credential validation and access policy.

Call `detach()` to remove the proxy's CONNECT listener. Repeated calls are safe. Detachment leaves pending CONNECT requests, established tunnels, and the caller's ordinary request handlers in place.

Use CommonJS (`require('achieve-proxy')`) or ES modules (`import proxy from 'achieve-proxy'`). Both use the same API.

## HTTPS proxy example

For local testing, generate a certificate and key with OpenSSL. Use the certificate as a trust anchor in your test client and connect to `localhost`, the name in the certificate. For deployment, use TLS credentials appropriate for your server.

```sh
openssl req -x509 -newkey rsa:2048 -nodes -days 7 -keyout key.pem -out cert.pem -subj "/CN=localhost" -addext "subjectAltName=DNS:localhost"
```

Save as `https-proxy.mjs` next to the certificate and key, then run `node https-proxy.mjs`. Connect to the proxy over TLS at `localhost:9443` and send a CONNECT request for `localhost:9000`. Ordinary HTTPS requests return 404, leaving this server dedicated to tunneling.

```js
import { readFileSync } from 'node:fs';
import https from 'node:https';
import net from 'node:net';
import proxy from 'achieve-proxy';

net.createServer(socket => socket.pipe(socket)).listen(9000, 'localhost');

const server = https.createServer({
  key: readFileSync(new URL('./key.pem', import.meta.url)),
  cert: readFileSync(new URL('./cert.pem', import.meta.url))
}, (request, response) => {
  response.writeHead(404);
  response.end();
});

proxy.attach(server, (request, { host, port }) =>
  host === 'localhost' && port === 9000
);
server.listen(9443);
```

HTTPS protects the client-to-proxy connection. The proxy opens a TCP connection to the destination and relays bytes. If the destination protocol requires TLS, the client negotiates it through the tunnel.

### HTTPS with proxy authentication

To try Promise-based authorization, replace the `proxy.attach(...)` call in the HTTPS example with the code below. Set the `DEMO_PROXY_PASSWORD` environment variable before starting the server. Configure the client to use HTTP Basic proxy authentication with username `demo` and that password. Use these demo credentials only in an isolated test environment. The `async` callback returns a Promise, and an application can also await its own credential service inside the callback.

```js
const password = process.env.DEMO_PROXY_PASSWORD;
if (!password) throw new Error('Set DEMO_PROXY_PASSWORD before starting the proxy');

const credentials = 'Basic ' + Buffer.from('demo:' + password).toString('base64');
const challenge = proxy.authenticationRequired('Basic realm="Local proxy demo"');

proxy.attach(server, async (request, { host, port }) => {
  if (request.headers['proxy-authorization'] !== credentials) return challenge;
  return host === 'localhost' && port === 9000;
});
```

Missing or invalid credentials produce a 407 challenge. Valid credentials permit only the echo destination. In an application, the callback can look up the caller's roles and apply destination permissions after authenticating the caller.

## Local TCP echo example

Stop the HTTPS example first if it is running. Stop this example before starting the HTTPS example, since both use port 9000. Save as `http-proxy.cjs` and run `node http-proxy.cjs`. The proxy permits only the local TCP echo server started by this example. Ordinary HTTP requests on port 8989 still use the request handler.

```js
const http = require('node:http');
const net = require('node:net');
const proxy = require('achieve-proxy');

net.createServer(socket => socket.pipe(socket)).listen(9000, 'localhost');

const server = http.createServer((request, response) => {
  response.end('Ordinary HTTP request\n');
});

proxy.attach(server, (request, { host, port }) =>
  host === 'localhost' && port === 9000
);
server.listen(8989);
```

A CONNECT request with authority `localhost:9000` opens the tunnel. After receiving `200 Connection Established`, send bytes over the same connection to receive them back.

## CONNECT responses

| Status | Meaning |
| --- | --- |
| `200 Connection Established` | The upstream TCP connection opened. Tunnel bytes follow the response headers. |
| `400 Bad Request` | The CONNECT destination, Host field, or request framing is invalid. The authorization callback is skipped. |
| `403 Forbidden` | The callback denied access or supplied an unrecognized decision. |
| `407 Proxy Authentication Required` | The callback supplied a challenge decision. The response includes `Proxy-Authenticate`. |
| `500 Internal Server Error` | Authorization threw or its Promise rejected. The response omits internal details. |
| `502 Bad Gateway` | The upstream connection failed before tunnel establishment. |

The proxy’s error responses have empty bodies and close the connection. Node.js may reject invalid HTTP before the CONNECT handler runs. After a successful handshake, socket failures close the tunnel rather than generating another HTTP response.

## Tunnel lifecycle

During pending authorization the client stream stays paused and no upstream connection is opened. On success, the proxy forwards any bytes received with the CONNECT request before streaming later data. It relays data in both directions with backpressure.

A graceful client write-half close can leave the reply path open. While authorization is pending, the client can still receive a denial or, if authorized, a final reply from the destination. An observed socket error or full closure prevents a late authorization result from starting a connection. After establishment, TCP half-closes allow the other endpoint to finish replying. On full closure, the proxy attempts to forward outstanding data before closing the remaining connection. HTTPS shutdown also depends on the TLS version and peer. Half-close regressions cover plain TCP and TLS 1.3. See [CONNECT in RFC 9110](https://www.rfc-editor.org/rfc/rfc9110.html#section-9.3.6) and [TLS 1.3 closure alerts](https://www.rfc-editor.org/rfc/rfc8446.html#section-6.1).

## Deployment considerations

Achieve-proxy integrates with your application's security and operational policies.

- **Access control.** Use restrictive destination policies and appropriate client authentication when accepting connections from untrusted clients. The examples omit the listener address, so the proxy can accept connections on non-loopback interfaces. Connecting to `localhost` does not limit who else can connect. Bind to a suitable interface or enforce access at the network boundary. HTTPS protects the client-to-proxy connection; client authentication is a separate concern.
- **Destination security.** Authorization takes place before DNS resolution. A hostname decision does not establish which IP address will be dialed. Use allowlisted IP literals or enforce outbound network restrictions when access must be limited to specific addresses.
- **Resource management.** Set authorization deadlines and cancel external lookups where supported. Pending Promises can retain resources indefinitely. Apply admission limits and connection, idle and shutdown deadlines through your application or infrastructure; the module imposes no such limits or cancellation signal of its own.
- **Server shutdown.** Stop new admissions and track CONNECT client sockets. Allow tunnels to finish or close tracked sockets at a shutdown deadline. Detaching the handler or closing the listener alone does not drain existing tunnels.

## Integration

Achieve-proxy works independently with native Node.js HTTP and HTTPS servers. It is part of the [Achieve project](https://highlevellogic.github.io/achieve/) and can connect clients to Achieve servers as well as other TCP services. The integration tests also cover attaching to Achieve 2.2.

See [Using achieve-proxy with Achieve](#using-achieve-proxy-with-achieve) for the Achieve 3.1.5 attachment example.

## Project links

- [High Level Logic homepage](https://highlevellogic.github.io/)
- [achieve-proxy on GitHub](https://github.com/highlevellogic/achieve_proxy)
- [achieve-proxy on npm](https://www.npmjs.com/package/achieve-proxy)
- [Achieve documentation](https://highlevellogic.github.io/achieve/)

## Development

Starting with 0.4.5, run `npm install` and `npm test` from the source archive or repository without an Achieve checkout. The default suite uses local servers and public, test-only TLS credentials. It verifies HTTPS through a CONNECT tunnel to a separate TLS destination. GitHub Actions runs the suite on Windows and Ubuntu with Node.js 22, 24 and 26.

For the optional historical integration test, set `ACHIEVE_V2_PATH` to an external Achieve 2.2.0 checkout and run `npm run test:achieve-v2`.

The separate demonstration exercises all four HTTP and HTTPS proxy/destination combinations and curl proxy authentication with both synchronous and asynchronous callbacks.
