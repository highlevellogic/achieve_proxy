# Verification

Run `npm install && npm test` with Node.js 22 or later. The default tests use
loopback servers and require no external Achieve installation.

## Public TLS fixtures

`fixtures/test-only-key.pem` is an intentionally public private key generated
solely for these tests. Never use it for real services or install the certificate
in a system trust store. The matching self-signed `test-only-cert.pem` is a
non-CA server certificate for localhost and 127.0.0.1, valid from 2020 through
2099. Clients trust it per connection and retain normal TLS verification.

## Optional Achieve 2.2 integration

Set `ACHIEVE_V2_PATH` to an external directory named `achieve` containing
the original Achieve 2.2.0 package.json and achieve.js. Run
`npm run test:achieve-v2` from the proxy repository. For example, in PowerShell

```powershell
$env:ACHIEVE_V2_PATH = 'C:\vendor\achieve'
npm run test:achieve-v2
```

This separate test checks that ordinary HTTP and a CONNECT tunnel coexist on
the historical server. It requires the external implementation and fails if
that implementation is missing.
