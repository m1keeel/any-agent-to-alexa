#!/usr/bin/env node
const scenario = process.env.AATA_ALEXACLI_SCENARIO ?? 'ok'

function exitWith(code, stderr) {
  process.stderr.write(stderr)
  process.exit(code)
}

if (scenario === 'auth-network-dns') {
  exitWith(
    2,
    'Error: authentication failed: token exchange request failed: Post "https://api.amazon.com/ap/exchangetoken/cookies": dial tcp: lookup api.amazon.com: no such host\n',
  )
}
if (scenario === 'network-dns') {
  exitWith(
    1,
    'Error: authentication failed: token exchange request failed: Post "https://api.amazon.com/ap/exchangetoken/cookies": dial tcp: lookup api.amazon.com: no such host\n',
  )
}
if (scenario === 'network-refused') {
  exitWith(
    1,
    'Error: dial tcp 127.0.0.1:443: connect: connection refused (ECONNREFUSED)\n',
  )
}
if (scenario === 'network-timeout') {
  exitWith(1, 'Error: read tcp: i/o timeout\n')
}
if (scenario === 'network-deadline') {
  exitWith(
    1,
    'Error: authentication token request failed: context deadline exceeded\n',
  )
}
if (scenario === 'network-read-tcp') {
  exitWith(
    1,
    'Error: authentication token refresh failed: read tcp 10.0.0.1:443: connection reset\n',
  )
}
if (scenario === 'network-misbehaving') {
  exitWith(
    1,
    'Error: authentication token exchange failed: server misbehaving\n',
  )
}
process.stdout.write('ok\n')
process.exit(0)
