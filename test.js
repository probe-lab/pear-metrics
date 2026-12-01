const { once } = require('events')
const test = require('brittle')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const Hyperswarm = require('hyperswarm')
const createTestnet = require('hyperdht/testnet')
const PearMetrics = require('.')
const entry = require('./lib/entry')

test('requires a swarm', (t) => {
  t.exception(() => new PearMetrics(), /swarm is required/)
})

test('is off until enabled, and off again after disable', async (t) => {
  const metrics = new PearMetrics({ swarm: fakeSwarm(), interval: 10 })
  let samples = 0
  metrics.on('sample', () => samples++)

  await sleep(50)
  t.is(samples, 0, 'no samples before enable')

  await metrics.enable()
  await once(metrics, 'sample')
  await metrics.disable()

  const before = samples
  await sleep(50)
  t.is(samples, before, 'no samples after disable')
})

test('counts only what happens after the opt-in', async (t) => {
  const swarm = fakeSwarm()
  const metrics = new PearMetrics({ swarm, interval: 10 })
  t.teardown(() => metrics.disable())

  swarm.stats.connects.client.attempted = 5
  swarm.dht.stats.requests.timeouts = 7
  await metrics.enable()
  swarm.stats.connects.client.attempted += 2
  swarm.dht.stats.punches.random += 1

  const [sample] = await once(metrics, 'sample')

  t.is(sample.connects.client.attempted, 2)
  t.is(sample.requests.timeouts, 0)
  t.is(sample.punches.random, 1)
})

test('has only the listed fields', async (t) => {
  const metrics = new PearMetrics({ swarm: fakeSwarm(), interval: 10 })
  t.teardown(() => metrics.disable())
  await metrics.enable()

  const [sample] = await once(metrics, 'sample')

  t.alike(Object.keys(sample).sort(), [
    'connects',
    'firewalled',
    'loopLag',
    'natType',
    'process',
    'punches',
    'requests',
    'time'
  ])
  t.absent(JSON.stringify(sample).includes('203.0.113.7'), 'no IP address')
})

test('derives the NAT type', async (t) => {
  const cases = [
    [{ firewalled: false }, 'open'],
    [{ firewalled: true, randomized: true, port: 0 }, 'random'],
    [{ firewalled: true }, 'consistent'],
    [{ firewalled: true, host: null, port: 0 }, 'unknown']
  ]

  for (const [state, expected] of cases) {
    const swarm = fakeSwarm()
    Object.assign(swarm.dht, state)
    const metrics = new PearMetrics({ swarm, interval: 10 })
    await metrics.enable()
    const [sample] = await once(metrics, 'sample')
    await metrics.disable()
    t.is(sample.natType, expected)
  }
})

test('measures a blocked event loop', async (t) => {
  const metrics = new PearMetrics({ swarm: fakeSwarm(), interval: 300 })
  t.teardown(() => metrics.disable())
  await metrics.enable()
  const sample = once(metrics, 'sample')

  await sleep(30)
  const end = Date.now() + 150
  while (Date.now() < end);

  const [{ loopLag }] = await sample

  t.ok(loopLag.p99 >= 100, `p99 ${loopLag.p99} ms shows the block`)
  t.ok(loopLag.p50 < 100, `p50 ${loopLag.p50} ms does not`)
})

test('counts real connections between two swarms', async (t) => {
  const testnet = await createTestnet(3, { teardown: t.teardown })
  const server = new Hyperswarm({ bootstrap: testnet.bootstrap })
  const client = new Hyperswarm({ bootstrap: testnet.bootstrap })
  const serverMetrics = new PearMetrics({ swarm: server, interval: 100 })
  const clientMetrics = new PearMetrics({ swarm: client, interval: 100 })

  t.teardown(
    async () => {
      await serverMetrics.disable()
      await clientMetrics.disable()
      await client.destroy()
      await server.destroy()
    },
    { order: -1 }
  )

  server.on('connection', (conn) => conn.on('error', () => {}))
  client.on('connection', (conn) => conn.on('error', () => {}))

  await serverMetrics.enable()
  await clientMetrics.enable()

  const topic = Buffer.alloc(32, 1)
  const connected = once(client, 'connection')
  await server.join(topic, { server: true, client: false }).flushed()
  client.join(topic, { server: false, client: true })
  await connected

  const [clientSample] = await once(clientMetrics, 'sample')
  const [serverSample] = await once(serverMetrics, 'sample')

  t.ok(clientSample.connects.client.attempted >= 1)
  t.ok(clientSample.connects.client.opened >= 1)
  t.ok(serverSample.connects.server.opened >= 1)
  t.ok(clientSample.requests.responses > 0)
  t.comment(JSON.stringify(clientSample))
})

function fakeSwarm() {
  return {
    connections: new Set(),
    on() {},
    stats: { connects: { client: { attempted: 0, opened: 0 }, server: { opened: 0 } } },
    dht: {
      firewalled: true,
      randomized: false,
      host: '203.0.113.7',
      port: 49737,
      stats: {
        punches: { consistent: 0, random: 0, open: 0 },
        requests: { responses: 0, timeouts: 0 }
      }
    }
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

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

test('proof: the app key creates a proof the collector can check', (t) => {
  const { app, referrer, log } = proofKeys()
  const proof = entry.createProof(app, referrer, log)

  t.is(typeof proof, 'string', 'fits in an entry')
  t.ok(entry.verifyProof(proof, app.publicKey, referrer, log))
})

test('proof: a proof from a wrong secret is rejected', (t) => {
  const { app, referrer, log } = proofKeys()
  const proof = entry.createProof(crypto.keyPair(), referrer, log)

  t.absent(entry.verifyProof(proof, app.publicKey, referrer, log))
})

test('proof: a proof copied to another log or app is rejected', (t) => {
  const { app, referrer, log } = proofKeys()
  const proof = entry.createProof(app, referrer, log)

  t.absent(entry.verifyProof(proof, app.publicKey, referrer, crypto.randomBytes(32)), 'other log')
  t.absent(entry.verifyProof(proof, app.publicKey, crypto.randomBytes(32), log), 'other app')
})

test('proof: bad input returns false', (t) => {
  const { app, referrer, log } = proofKeys()
  const proof = entry.createProof(app, referrer, log)

  const cases = [
    ['null', null],
    ['undefined', undefined],
    ['a number', 42],
    ['an object', { proof }],
    ['bytes', b4a.from(proof, 'hex')],
    ['an empty string', ''],
    ['not hex', 'z'.repeat(proof.length)],
    ['too short', proof.slice(2)],
    ['too long', proof + '00'],
    ['upper case', proof.toUpperCase()]
  ]

  for (const [name, input] of cases) {
    t.is(entry.verifyProof(input, app.publicKey, referrer, log), false, name)
  }
})

function proofKeys() {
  return {
    app: crypto.keyPair(crypto.randomBytes(32)),
    referrer: crypto.randomBytes(32),
    log: crypto.randomBytes(32)
  }
}

function entryKeys() {
  return { log: crypto.randomBytes(32), collector: crypto.encryptionKeyPair() }
}
