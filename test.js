const { once } = require('events')
const fs = require('fs')
const test = require('brittle')
const tmp = require('test-tmp')
const Corestore = require('corestore')
const BlindPeer = require('blind-peer')
const z32 = require('z32')
const b4a = require('b4a')
const crypto = require('hypercore-crypto')
const Hyperswarm = require('hyperswarm')
const DHT = require('hyperdht')
const createTestnet = require('hyperdht/testnet')
const PearMetrics = require('.')
const entry = require('./lib/entry')
const token = require('./lib/token')
const topic = require('./lib/topic')

test('requires at least one swarm', (t) => {
  t.exception(() => new PearMetrics(), /swarms is required/)
  t.exception(() => new PearMetrics({ swarms: {} }), /swarms is required/)
})

test('is off until enabled, and off again after disable', async (t) => {
  const metrics = new PearMetrics(await options(t))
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
  const metrics = new PearMetrics(await options(t, { swarms: { app: swarm } }))
  t.teardown(() => metrics.disable())

  swarm.stats.connects.client.attempted = 5
  swarm.dht.stats.requests.timeouts = 7
  await metrics.enable()
  swarm.stats.connects.client.attempted += 2
  swarm.dht.stats.punches.random += 1

  const [sample] = await once(metrics, 'sample')

  t.is(sample.swarms.app.connects.client.attempted, 2)
  t.is(sample.dht.app.requests.timeouts, 0)
  t.is(sample.dht.app.punches.random, 1)
})

test('counters are totals since start', async (t) => {
  const swarm = fakeSwarm()
  const opts = await options(t, { swarms: { app: swarm } })
  const metrics = new PearMetrics(opts)

  const before = Date.now()
  await metrics.enable()
  swarm.stats.connects.client.opened += 2
  const [first] = await once(metrics, 'sample')
  swarm.stats.connects.client.opened += 1
  const [second] = await once(metrics, 'sample')
  await metrics.close()

  t.is(first.swarms.app.connects.client.opened, 2)
  t.is(second.swarms.app.connects.client.opened, 3)
  t.ok(first.start >= before && first.start <= first.time, 'time of the opt-in')
  t.is(second.start, first.start)

  await sleep(5)
  const restarted = new PearMetrics(opts)
  t.teardown(() => restarted.disable())
  await restarted.enable()
  swarm.stats.connects.client.opened += 4
  const [third] = await once(restarted, 'sample')

  t.is(third.swarms.app.connects.client.opened, 4, 'from 0 after a restart')
  t.ok(third.start > second.start, 'with a new start')
})

test('measures each named swarm, and a shared DHT node once', async (t) => {
  const game = fakeSwarm()
  const updater = fakeSwarm()
  const chat = fakeSwarm({ dht: game.dht }) // shares the game swarm's node
  const swarms = { game, updater, chat }
  const metrics = new PearMetrics(await options(t, { swarms }))
  t.teardown(() => metrics.disable())

  await metrics.enable()
  game.stats.connects.client.attempted += 1
  chat.stats.connects.client.attempted += 3
  game.dht.stats.requests.responses += 4
  updater.dht.stats.requests.responses += 5
  updater.dht.firewalled = false

  const [sample] = await once(metrics, 'sample')

  t.alike(Object.keys(sample.swarms), ['game', 'updater', 'chat'])
  t.is(sample.swarms.game.connects.client.attempted, 1)
  t.is(sample.swarms.chat.connects.client.attempted, 3)
  t.alike(Object.keys(sample.dht), ['game', 'updater'], 'one entry per DHT node')
  t.is(sample.dht.game.requests.responses, 4)
  t.is(sample.dht.updater.requests.responses, 5)
  t.is(sample.dht.updater.natType, 'open')
  t.is(sample.dht.game.natType, 'consistent')
})

test('has only the listed fields', async (t) => {
  const metrics = new PearMetrics(await options(t))
  t.teardown(() => metrics.disable())
  await metrics.enable()

  const [sample] = await once(metrics, 'sample')

  t.alike(Object.keys(sample).sort(), [
    'dht',
    'loopLag',
    'platform',
    'process',
    'start',
    'swarms',
    'time',
    'version'
  ])
  t.alike(Object.keys(sample.swarms.app), ['connects'])
  t.alike(Object.keys(sample.dht.app).sort(), [
    'firewalled',
    'natType',
    'punches',
    'requests',
    'sends'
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
    const metrics = new PearMetrics(await options(t, { swarms: { app: swarm } }))
    await metrics.enable()
    const [sample] = await once(metrics, 'sample')
    await metrics.disable()
    t.is(sample.dht.app.natType, expected)
  }
})

test('measures a blocked event loop', async (t) => {
  const metrics = new PearMetrics(await options(t, { interval: 300 }))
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
  const serverMetrics = new PearMetrics(
    await options(t, { swarms: { app: server }, interval: 100 })
  )
  const clientMetrics = new PearMetrics(
    await options(t, { swarms: { app: client }, interval: 100 })
  )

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

  t.ok(clientSample.swarms.app.connects.client.attempted >= 1)
  t.ok(clientSample.swarms.app.connects.client.opened >= 1)
  t.ok(serverSample.swarms.app.connects.server.opened >= 1)
  t.ok(clientSample.dht.app.requests.responses > 0)
  t.comment(JSON.stringify(clientSample))
})

test('samples carry the app version and the platform', async (t) => {
  const metrics = new PearMetrics(await options(t, { version: '1.4.2' }))
  t.teardown(() => metrics.disable())
  await metrics.enable()

  const [sample] = await once(metrics, 'sample')

  t.is(sample.version, '1.4.2')
  t.ok(['darwin', 'linux', 'win32', 'ios', 'android'].includes(sample.platform), sample.platform)
})

test('requires a version, storage and a valid token', (t) => {
  const swarms = { app: fakeSwarm() }

  const version = '1.0.0'
  const storage = 'x'

  t.exception(() => new PearMetrics({ swarms, storage, token: APP_TOKEN }), /version is required/)
  t.exception(() => new PearMetrics({ swarms, version, token: APP_TOKEN }), /storage is required/)
  t.exception(() => new PearMetrics({ swarms, version, storage }), /token is required/)
  t.exception(() => new PearMetrics({ swarms, version, storage, token: 'abc' }), /invalid token/)
})

test('refuses names that the collector would ignore', (t) => {
  const opts = { swarms: { app: fakeSwarm() }, version: '1.0.0', storage: 'x', token: APP_TOKEN }

  for (const version of ['1.0.0-rc.1+build_2', 'v1']) {
    t.execution(() => new PearMetrics({ ...opts, version }), version)
  }
  for (const version of ['1/2', '1 0', '../x', '-1', 'x'.repeat(33), 100]) {
    t.exception(() => new PearMetrics({ ...opts, version }), /invalid version/)
  }
  for (const name of ['a/b', '', '__proto__x']) {
    t.exception(() => new PearMetrics({ ...opts, swarms: { [name]: fakeSwarm() } }), /swarm name/)
  }
})

test('log: starts with a join entry, then sealed samples', async (t) => {
  const metrics = new PearMetrics(await options(t))
  t.is(metrics.key, null, 'no log before enable')

  await metrics.enable()
  const key = metrics.key
  const [sample] = await once(metrics, 'sample')
  await metrics.close()

  const blocks = await readLog(metrics.storage, key)
  const [join, first] = blocks.map((block) => entry.unseal(block, key, APP_COLLECTOR))

  t.is(join.type, 'join')
  t.ok(entry.verifyProof(join.proof, APP_PUBLIC_KEY, APP.referrer, key), 'valid proof')
  t.alike(first, { type: 'sample', ...sample })
  t.absent(
    blocks.some((block) => b4a.toString(block).includes('natType')),
    'no readable content'
  )
})

test('log: with a public token, the entries are plain', async (t) => {
  const metrics = new PearMetrics(await options(t, { token: PUBLIC_TOKEN }))

  await metrics.enable()
  const key = metrics.key
  const [sample] = await once(metrics, 'sample')
  await metrics.close()

  const blocks = await readLog(metrics.storage, key)
  const [join, first] = blocks.map((block) => JSON.parse(b4a.toString(block)))

  t.is(join.type, 'join')
  t.ok(entry.verifyProof(join.proof, APP_PUBLIC_KEY, APP.referrer, key), 'valid proof')
  t.alike(first, { type: 'sample', ...sample, log: b4a.toString(key, 'hex') })
})

test('log: an install keeps its log after a restart', async (t) => {
  const opts = await options(t)

  const before = new PearMetrics(opts)
  await before.enable()
  const first = before.key
  await once(before, 'sample')
  await before.close()

  const after = new PearMetrics(opts)
  await after.enable()
  const second = after.key
  await once(after, 'sample')
  await after.close()

  t.alike(second, first, 'same log')

  const blocks = await readLog(opts.storage, second)
  const types = blocks.map((block) => entry.unseal(block, second, APP_COLLECTOR).type)
  t.is(types.filter((type) => type === 'join').length, 1, 'one join entry')
  t.is(types[0], 'join', 'join entry first')
})

test('log: opt-out deletes the log, a new opt-in starts a new one', async (t) => {
  const metrics = new PearMetrics(await options(t))

  await metrics.enable()
  const first = metrics.key
  await once(metrics, 'sample')
  await metrics.disable()

  t.absent(fs.existsSync(metrics.storage), 'storage deleted')
  t.is(metrics.key, null)

  await metrics.enable()
  t.teardown(() => metrics.disable())
  t.unlike(metrics.key, first, 'new log key')
})

test('log: opt-out deletes a log from an earlier run', async (t) => {
  const opts = await options(t)

  const before = new PearMetrics(opts)
  await before.enable()
  await before.close()
  t.ok(fs.existsSync(opts.storage))

  const after = new PearMetrics(opts)
  await after.disable()

  t.absent(fs.existsSync(opts.storage), 'storage deleted')
})

test('log: close writes a last sample', async (t) => {
  const metrics = new PearMetrics(await options(t, { interval: 60_000 }))
  const samples = []
  metrics.on('sample', (sample) => samples.push(sample))

  await metrics.enable()
  const key = metrics.key
  await metrics.close()

  t.is(samples.length, 1, 'one sample, before the first interval ends')

  const blocks = await readLog(metrics.storage, key)
  t.is(blocks.length, 2, 'join entry and the last sample')
  t.alike(entry.unseal(blocks[1], key, APP_COLLECTOR), { type: 'sample', ...samples[0] })
})

test('log: opt-out writes no last sample', async (t) => {
  const metrics = new PearMetrics(await options(t, { interval: 60_000 }))
  let samples = 0
  metrics.on('sample', () => samples++)

  await metrics.enable()
  await metrics.disable()

  t.is(samples, 0)
})

test("send: the blind peer gets the log over the swarm's DHT node", async (t) => {
  const { bootstrap, blindPeer, opts } = await sendNetwork(t)
  const swarm = new Hyperswarm({ bootstrap })
  t.teardown(() => swarm.destroy(), { order: 0 })

  const metrics = new PearMetrics({ ...opts, swarms: { app: swarm } })
  await metrics.enable()
  const key = metrics.key
  const [sample] = await once(metrics, 'sample')

  t.ok(await holds(t, blindPeer, key), 'join entry and a sample arrive')
  t.is(sample.dht.app.sends, true, 'the sample says which node sends')

  await metrics.close()
  t.absent(swarm.dht.destroyed, "the app's DHT node stays open")
})

test('send: dht option, for a node that is not measured', async (t) => {
  const { bootstrap, blindPeer, opts } = await sendNetwork(t)
  const dht = new DHT({ bootstrap })
  t.teardown(() => dht.destroy(), { order: 0 })

  const metrics = new PearMetrics({ ...opts, dht })
  await metrics.enable()
  const key = metrics.key
  const [sample] = await once(metrics, 'sample')

  t.ok(await holds(t, blindPeer, key), 'join entry and a sample arrive')
  t.is(sample.dht.app.sends, false, 'the measured node does not send')

  await metrics.disable()
  t.absent(dht.destroyed, "the app's DHT node stays open")
})

test('send: no blind peers in the token, no network', async (t) => {
  const dht = {
    on() {
      t.fail('used the DHT node')
    }
  }
  const metrics = new PearMetrics(await options(t, { dht }))
  t.teardown(() => metrics.close())

  await metrics.enable()
  await once(metrics, 'sample')

  t.pass('enabled without the DHT node')
})

async function sendNetwork(t) {
  const testnet = await createTestnet(3)
  const blindPeer = new BlindPeer(await tmp(t), { bootstrap: testnet.bootstrap })
  await blindPeer.listen()

  t.teardown(
    async () => {
      await blindPeer.close()
      await testnet.destroy()
    },
    { order: 1 }
  )

  const sendToken = token.encode({ ...APP, blindPeers: [blindPeer.publicKey] })
  const opts = await options(t, { token: sendToken })
  return { bootstrap: testnet.bootstrap, blindPeer, opts }
}

// True when the blind peer holds the join entry and a sample, and the
// collector can unseal them
async function holds(t, blindPeer, key) {
  const held = blindPeer.store.get({ key })
  await held.ready()
  t.teardown(() => held.close(), { order: -1 })

  if (!(await waitUntil(() => held.contiguousLength >= 2))) return false

  const join = entry.unseal(await held.get(0), key, APP_COLLECTOR)
  return join !== null && join.type === 'join'
}

async function waitUntil(fn, ms = 10000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (await fn()) return true
    await sleep(50)
  }
  return false
}

async function options(t, opts) {
  return {
    swarms: { app: fakeSwarm() },
    version: '1.0.0',
    interval: 10,
    storage: (await tmp(t)) + '/pear-metrics',
    token: APP_TOKEN,
    ...opts
  }
}

async function readLog(storage, key) {
  const store = new Corestore(storage)
  const core = store.get({ key })
  await core.ready()

  const blocks = []
  for (let i = 0; i < core.length; i++) blocks.push(await core.get(i))

  await store.close()
  return blocks
}

function fakeSwarm({ dht = fakeDHT() } = {}) {
  return {
    connections: new Set(),
    on() {},
    stats: { connects: { client: { attempted: 0, opened: 0 }, server: { opened: 0 } } },
    dht
  }
}

function fakeDHT() {
  return {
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
    appSecret: b4a.alloc(32, 2),
    collectorPublicKey: b4a.alloc(32, 3),
    blindPeers: [b4a.alloc(32, 4)]
  }

  // version 2, two keys, flags 1, the collector key, one blind peer: 131 bytes
  t.is(
    token.encode(fields),
    'yeyonyebyryonyebyryonyebyryonyebyryonyebyryonyebyryonyonyebyryonyebyryonyebyryonyebyryonyebyryonyebyryonyrbogyadycbogyadycbogyadycbogyadycbogyadycbogyadycbogyeryonyebyryonyebyryonyebyryonyebyryonyebyryonyebyryo'
  )

  // version 2, two keys, flags 0, one blind peer: 99 bytes
  t.is(
    token.encode({ ...fields, collectorPublicKey: null }),
    'yeyonyebyryonyebyryonyebyryonyebyryonyebyryonyebyryonyonyebyryonyebyryonyebyryonyebyryonyebyryonyebyryonyyyoebyryonyebyryonyebyryonyebyryonyebyryonyebyryonyeby'
  )
})

test('token: refuses version 1', (t) => {
  const { referrer, appSecret, collectorPublicKey, blindPeers } = tokenFields(1)
  const bytes = [
    b4a.from([1]),
    referrer,
    appSecret,
    collectorPublicKey,
    b4a.from([1]),
    ...blindPeers
  ]

  t.exception(() => token.decode(z32.encode(b4a.concat(bytes))), /unknown version/)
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

function tokenFields(count = 2) {
  return {
    referrer: crypto.randomBytes(32),
    appSecret: crypto.randomBytes(32),
    collectorPublicKey: crypto.randomBytes(32),
    blindPeers: Array.from({ length: count }, () => crypto.randomBytes(32))
  }
}

function entryKeys() {
  return { log: crypto.randomBytes(32), collector: crypto.encryptionKeyPair() }
}

// What the app token holds, and the collector's key pair
const APP_SECRET = crypto.randomBytes(32)
const APP_COLLECTOR = crypto.encryptionKeyPair()
const APP_PUBLIC_KEY = crypto.keyPair(APP_SECRET).publicKey
const APP = {
  referrer: crypto.randomBytes(32),
  appSecret: APP_SECRET,
  collectorPublicKey: APP_COLLECTOR.publicKey
}
const APP_TOKEN = token.encode({ ...APP, blindPeers: [] })
const PUBLIC_TOKEN = token.encode({ ...APP, collectorPublicKey: null, blindPeers: [] })
