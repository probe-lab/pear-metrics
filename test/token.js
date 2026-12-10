const test = require('brittle')
const z32 = require('z32')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const token = require('../lib/token')

test('token: decodes to what was encoded, sealed and public', (t) => {
  for (const count of [0, 1, 3]) {
    const sealed = tokenFields(count)
    const open = { ...tokenFields(count), collectorPublicKey: null }

    t.alike(token.decode(token.encode(sealed)), sealed, `sealed, ${count} blind peers`)
    t.alike(token.decode(token.encode(open)), open, `public, ${count} blind peers`)
  }
})

test('token: is one z32 string', (t) => {
  t.ok(/^[ybndrfg8ejkmcpqxot1uwisza345h769]+$/.test(token.encode(tokenFields())))
})

test('token: the format does not change by accident', (t) => {
  const fields = {
    referrer: b4a.alloc(32, 1),
    collectorPublicKey: b4a.alloc(32, 3),
    blindPeers: [b4a.alloc(32, 4)]
  }

  // version 2, the referrer, flags 1, the collector key, one blind peer: 99 bytes
  t.is(
    token.encode(fields),
    'yeyonyebyryonyebyryonyebyryonyebyryonyebyryonyebyryonyedycbogyadycbogyadycbogyadycbogyadycbogyadycbogyadycyoebyryonyebyryonyebyryonyebyryonyebyryonyebyryonyeby'
  )

  // version 2, the referrer, flags 0, one blind peer: 67 bytes
  t.is(
    token.encode({ ...fields, collectorPublicKey: null }),
    'yeyonyebyryonyebyryonyebyryonyebyryonyebyryonyebyryonyybyonyebyryonyebyryonyebyryonyebyryonyebyryonyebyryony'
  )
})

test('token: rejects bad input', (t) => {
  const good = token.encode(tokenFields())
  const bytes = z32.decode(good)

  const cases = [
    ['bytes, not a string', bytes],
    ['empty', ''],
    ['not z32', '!' + good.slice(1)],
    ['too short', z32.encode(bytes.subarray(0, bytes.byteLength - 1))],
    ['extra bytes', z32.encode(b4a.concat([bytes, b4a.alloc(1)]))],
    ['unknown version', z32.encode(b4a.concat([b4a.from([3]), bytes.subarray(1)]))]
  ]

  for (const [name, input] of cases) {
    t.exception(() => token.decode(input), /invalid token/, name)
  }
})

test('token: encode refuses keys of the wrong size', (t) => {
  t.exception(() => token.encode({ ...tokenFields(), referrer: b4a.alloc(31) }))
  t.exception(() => token.encode({ ...tokenFields(), blindPeers: [b4a.alloc(33)] }))
})

function tokenFields(count = 2) {
  return {
    referrer: crypto.randomBytes(32),
    collectorPublicKey: crypto.randomBytes(32),
    blindPeers: Array.from({ length: count }, () => crypto.randomBytes(32))
  }
}
