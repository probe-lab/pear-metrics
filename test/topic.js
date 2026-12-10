const test = require('brittle')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const { topic } = require('../lib/format')

test('topic: one for each referrer, the same each time', (t) => {
  const referrer = crypto.randomBytes(32)

  t.is(topic(referrer).byteLength, 32)
  t.alike(topic(referrer), topic(referrer))
  t.unlike(topic(referrer), topic(crypto.randomBytes(32)))
})

test('topic: the format does not change by accident', (t) => {
  // BLAKE2b-256 of the label and the referrer. Made with another tool, not
  // with this package
  t.is(
    b4a.toString(topic(b4a.alloc(32, 1)), 'hex'),
    '3a60209faca44464d8c11140594d4ff6c831d92fc1d66cb28783a6a34c4439ef'
  )
})
