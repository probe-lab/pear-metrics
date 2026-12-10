const test = require('brittle')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const entry = require('../lib/entry')

test('entry: the collector key unseals an entry', (t) => {
  const { log, collector } = entryKeys()
  const value = { type: 'sample', firewalled: true, natType: 'consistent' }

  const sealed = entry.seal(value, log, collector.publicKey)

  t.alike(entry.unseal(sealed, log, collector), value)
  t.absent(b4a.toString(sealed).includes('consistent'), 'no readable content')
})

test('entry: a wrong key does not unseal an entry', (t) => {
  const { log, collector } = entryKeys()
  const sealed = entry.seal({ type: 'sample' }, log, collector.publicKey)

  t.is(entry.unseal(sealed, log, crypto.encryptionKeyPair()), null)
})

test('entry: an entry copied into another log is rejected', (t) => {
  const { log, collector } = entryKeys()
  const sealed = entry.seal({ type: 'sample' }, log, collector.publicKey)

  t.is(entry.unseal(sealed, crypto.randomBytes(32), collector), null)
})

test('entry: without a collector key, an entry is plain', (t) => {
  const { log } = entryKeys()
  const value = { type: 'sample', firewalled: true, natType: 'consistent' }

  const plain = entry.seal(value, log, null)

  t.alike(JSON.parse(b4a.toString(plain)), { ...value, log: b4a.toString(log, 'hex') })
})

test('entry: a plain entry copied into another log is rejected', (t) => {
  const { log } = entryKeys()
  const plain = entry.seal({ type: 'sample' }, log, null)

  t.alike(entry.unseal(plain, log, null), { type: 'sample' })
  t.is(entry.unseal(plain, crypto.randomBytes(32), null), null)
})

test('entry: an entry of the wrong kind is rejected', (t) => {
  const { log, collector } = entryKeys()
  const sealed = entry.seal({ type: 'sample' }, log, collector.publicKey)
  const plain = entry.seal({ type: 'sample' }, log, null)

  t.is(entry.unseal(sealed, log, null), null, 'sealed, read as plain')
  t.is(entry.unseal(plain, log, collector), null, 'plain, read as sealed')
})

test('entry: bad input returns null', (t) => {
  const { log, collector } = entryKeys()
  const hex = b4a.toString(log, 'hex')
  const sealedText = (text) => crypto.encrypt(b4a.from(text), collector.publicKey)

  const cases = [
    ['null', null],
    ['undefined', undefined],
    ['a string', 'entry'],
    ['a number', 42],
    ['an object', { log: hex }],
    ['empty bytes', b4a.alloc(0)],
    ['random bytes', crypto.randomBytes(100)],
    ['too large', b4a.alloc(entry.MAX_ENTRY_SIZE + 1)],
    ['sealed text that is not JSON', sealedText('not json')],
    ['sealed JSON null', sealedText('null')],
    ['sealed JSON array', sealedText(`["${hex}"]`)],
    ['sealed JSON number', sealedText('5')],
    ['sealed JSON string', sealedText(`"${hex}"`)],
    ['sealed object without log', sealedText('{"type":"sample"}')],
    ['sealed object with a log that is not a string', sealedText('{"log":5}')]
  ]

  for (const [name, input] of cases) {
    t.is(entry.unseal(input, log, collector), null, name)
  }
})

test('entry: seal refuses values it cannot send', (t) => {
  const { log, collector } = entryKeys()
  const seal = (value) => () => entry.seal(value, log, collector.publicKey)

  t.exception(seal(null), /must be an object/)
  t.exception(seal([1, 2]), /must be an object/)
  t.exception(seal({ log: 'other' }), /log is reserved/)
  t.exception(seal({ text: 'x'.repeat(entry.MAX_ENTRY_SIZE) }), /too large/)
})

function entryKeys() {
  return { log: crypto.randomBytes(32), collector: crypto.encryptionKeyPair() }
}
