# AGENTS.md

## Project

achieve-proxy is a dependency-free HTTP/1.x CONNECT tunneling module for Node.js 22 or later. It attaches to native Node.js HTTP and HTTPS servers. The application owns the server, TLS configuration, and access policy. Achieve is optional.

`proxy.attach(server, authorize)` requires a callback that can return a decision directly or through a Promise. The callback receives the CONNECT request and a copy of the validated destination. Only literal `true` opens a tunnel. `proxy.authenticationRequired(challenge)` produces a 407 challenge decision. The application implements authentication and authorization.

## Development

- Run `npm test` from the repository root and `git diff --check` before handing off changes.
- Preserve challenge validation, authorization before upstream dialing, destination isolation, bidirectional streaming and backpressure, and socket cleanup and half-close behavior. Preserve attachment, detachment, and ordinary HTTP request behavior. Use loopback fixtures for network tests.
- Keep changes narrowly scoped. Avoid unrelated refactoring, dependency changes, formatting, and cleanup. Preserve existing local work.
- Codex may make ordinary task-scoped changes and run development commands and tests without separate approval. Staging, committing, pushing, publishing, deploying, and other external actions require explicit authorization. Obtain explicit approval before destructive or difficult-to-recover actions outside ordinary task-scoped editing.
