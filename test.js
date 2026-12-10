const { EventEmitter, once } = require('events')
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
const Wakeup = require('protomux-wakeup')
const PearMetrics = require('.')
const entry = require('./lib/entry')
const token = require('./lib/token')
const { topic } = require('./lib/format')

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

test('samples at once on opt-in, without waiting for the interval', async (t) => {
  const metrics = new PearMetrics(await options(t, { interval: 60_000 }))
  t.teardown(() => metrics.disable())
  const samples = []
  metrics.on('sample', (sample) => samples.push(sample))

  await metrics.enable()

  t.is(samples.length, 1, 'one sample before enable() returns')
  t.is(samples[0].swarms.app.connects.client.attempted, 0, 'no counts yet')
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
  const samples = []
  metrics.on('sample', (sample) => samples.push(sample))

  await metrics.enable()
  const key = metrics.key
  await once(metrics, 'sample')
  await metrics.close()
  const [sample] = samples // the one at the opt-in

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
  const samples = []
  metrics.on('sample', (sample) => samples.push(sample))

  await metrics.enable()
  const key = metrics.key
  await once(metrics, 'sample')
  await metrics.close()
  const [sample] = samples // the one at the opt-in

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

  t.is(
    samples.length,
    2,
    'the sample at the opt-in and the last one, before the first interval ends'
  )

  const blocks = await readLog(metrics.storage, key)
  t.is(blocks.length, 3, 'join entry, the sample at the opt-in and the last sample')
  t.alike(entry.unseal(blocks[2], key, APP_COLLECTOR), { type: 'sample', ...samples[1] })
})

test('log: opt-out writes no last sample', async (t) => {
  const metrics = new PearMetrics(await options(t, { interval: 60_000 }))
  let samples = 0
  metrics.on('sample', () => samples++)

  await metrics.enable()
  t.is(samples, 1, 'the sample at the opt-in')
  await metrics.disable()

  t.is(samples, 1, 'no sample at the opt-out')
})

test('log: keeps entries for 7 days by default', async (t) => {
  const metrics = new PearMetrics(await options(t))
  t.is(metrics.retention, 7 * 24 * 60 * 60_000)
})

test('log: drops the entries that are older than the retention, but not the join entry and the newest one', async (t) => {
  const metrics = new PearMetrics(await options(t, { retention: 300 }))

  await metrics.enable()
  const key = metrics.key
  await sleep(1500)
  await metrics.close()

  const kept = await localEntries(metrics.storage, key)
  const length = kept.at(-1) + 1
  t.is(kept[0], 0, 'the join entry stays')
  t.absent(kept.includes(1), 'the first sample is dropped')
  t.ok(kept.length > 2, `the newest samples stay (${kept.length - 1} of ${length - 1})`)
  t.alike(kept.slice(1), range(kept[1], length), 'only old entries are dropped')
})

test('log: drops entries from before a restart', async (t) => {
  const opts = await options(t, { retention: 600 })

  const before = new PearMetrics(opts)
  await before.enable()
  const key = before.key
  await sleep(400)
  await before.close()
  const length = (await localEntries(opts.storage, key)).length

  await sleep(700)
  const after = new PearMetrics(opts)
  await after.enable()
  await once(after, 'sample')
  await after.close()

  const kept = await localEntries(opts.storage, key)
  t.is(kept[0], 0, 'the join entry stays')
  t.absent(kept.includes(1), 'the first sample is dropped')
  t.ok(kept.at(-1) >= length, 'the new samples stay')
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

test('send: offline, no network', async (t) => {
  const dht = {
    on() {
      t.fail('used the DHT node')
    }
  }
  const metrics = new PearMetrics(await options(t, { dht, offline: true }))
  t.teardown(() => metrics.close())

  await metrics.enable()
  const [sample] = await once(metrics, 'sample')

  t.pass('enabled without the DHT node')
  t.is(sample.dht.app.sends, false, 'no node sends')
})

test("send: a collector gets the log over the swarm's DHT node", async (t) => {
  const { bootstrap, collectors, opts } = await collectorNetwork(t, 1)
  const swarm = new Hyperswarm({ bootstrap })
  t.teardown(() => swarm.destroy(), { order: 0 })

  const metrics = new PearMetrics({ ...opts, swarms: { app: swarm } })
  await metrics.enable()
  const key = metrics.key
  const [sample] = await once(metrics, 'sample')

  t.ok(await holds(t, collectors[0], key), 'join entry and a sample arrive')
  t.is(sample.dht.app.sends, true, 'the sample says which node sends')
  t.is(swarm.connections.size, 0, 'the swarm gets no connection')

  await metrics.close()
  t.absent(swarm.dht.destroyed, "the app's DHT node stays open")
})

test('send: the blind peer and a collector get the log', async (t) => {
  const { bootstrap, blindPeer, opts } = await sendNetwork(t)
  const collector = await fakeCollector(t, bootstrap)
  const dht = new DHT({ bootstrap })
  t.teardown(() => dht.destroy(), { order: 0 })

  const metrics = new PearMetrics({ ...opts, dht })
  await metrics.enable()
  const key = metrics.key

  t.ok(await holds(t, blindPeer, key), 'the blind peer')
  t.ok(await holds(t, collector, key), 'the collector')

  await metrics.close()
})

test('send: five collectors on the topic, the install connects to three', async (t) => {
  const { bootstrap, collectors, opts } = await collectorNetwork(t, 5)
  const dht = new DHT({ bootstrap })
  t.teardown(() => dht.destroy(), { order: 0 })

  const lookup = dht.lookup.bind(dht)
  let lookups = 0
  dht.lookup = (target) => {
    lookups++
    return lookup(target)
  }

  const metrics = new PearMetrics({ ...opts, dht, lookupInterval: 200 })
  await metrics.enable()
  const key = metrics.key

  t.ok(await waitUntil(() => connected(collectors).length === 3), 'three connections')
  for (const collector of connected(collectors)) {
    t.ok(await holds(t, collector, key), 'join entry and a sample arrive')
  }

  const before = lookups
  await sleep(1000)
  t.is(connected(collectors).length, 3, 'no more connections later')
  t.is(lookups, before, 'and no lookup while there are three')

  await metrics.close()
})

test('send: the install does not connect to itself', async (t) => {
  const { bootstrap, collectors, opts } = await collectorNetwork(t, 1)
  const dht = new DHT({ bootstrap })
  t.teardown(() => dht.destroy(), { order: 0 })

  // The app's node is on the topic too, with the key that the install has
  let connections = 0
  const server = dht.createServer((socket) => {
    connections++
    socket.on('error', () => {})
  })
  await server.listen()
  await dht.announce(topic(APP.referrer), dht.defaultKeyPair).finished()

  const metrics = new PearMetrics({ ...opts, dht, lookupInterval: 200 })
  await metrics.enable()

  t.ok(await holds(t, collectors[0], metrics.key), 'the collector gets the log')
  await sleep(1000)
  t.is(connections, 0)

  await metrics.close()
})

test('send: the install opens no log other than its own', async (t) => {
  const { bootstrap, collectors, opts } = await collectorNetwork(t, 1)
  const dht = new DHT({ bootstrap })
  t.teardown(() => dht.destroy(), { order: 0 })

  // A collector that has the log of a different install. It names that log
  // to each peer, and offers all its logs on each connection.
  const [{ swarm, store, wakeup }] = collectors
  const other = store.get({ name: 'other' })
  await other.append('entry')
  wakeup.session(APP.referrer, {
    onpeeradd: (peer, session) => session.announce(peer, [{ key: other.key, length: 1 }])
  })
  swarm.on('connection', (connection) => store.replicate(connection))

  const metrics = new PearMetrics({ ...opts, dht })
  await metrics.enable()
  const key = metrics.key

  t.ok(await holds(t, collectors[0], key), 'the collector gets the log')
  await metrics.close()

  const installStore = new Corestore(metrics.storage)
  const logs = []
  for await (const discoveryKey of installStore.list()) logs.push(discoveryKey)
  await installStore.close()

  t.is(logs.length, 1, 'only its own log in the store')
})

test('send: one connection to each collector', async (t) => {
  const { bootstrap, collectors, opts } = await collectorNetwork(t, 2)
  const dht = new DHT({ bootstrap })
  t.teardown(() => dht.destroy(), { order: 0 })

  // Counts also the connections that a swarm drops as duplicates
  const connections = [0, 0]
  collectors[0].swarm.server.on('connection', () => connections[0]++)
  collectors[1].swarm.server.on('connection', () => connections[1]++)

  const metrics = new PearMetrics({ ...opts, dht, lookupInterval: 200 })
  await metrics.enable()
  const key = metrics.key

  t.ok(await holds(t, collectors[0], key), 'the first collector gets the log')
  t.ok(await holds(t, collectors[1], key), 'the second collector gets the log')

  await sleep(1000)
  t.alike(connections, [1, 1], 'no more after the next lookups')

  await metrics.close()
})

test('send: a connection closes, the install connects to a different collector', async (t) => {
  const { bootstrap, collectors, opts } = await collectorNetwork(t, 5)
  const dht = new DHT({ bootstrap })
  t.teardown(() => dht.destroy(), { order: 0 })

  const metrics = new PearMetrics({ ...opts, dht })
  await metrics.enable()
  const key = metrics.key

  await waitUntil(() => connected(collectors).length === 3)
  const [closed, ...open] = connected(collectors)
  await closed.swarm.destroy()

  // Before the next lookup on the timer, which is 5 minutes away
  t.ok(await waitUntil(() => connected(collectors).length === 3), 'three connections again')
  const added = connected(collectors).find((collector) => !open.includes(collector))
  t.ok(added && (await holds(t, added, key)), 'the new collector gets the log')

  await metrics.close()
})

test('send: no collector on the topic, one that starts later gets all entries', async (t) => {
  const { bootstrap, opts } = await collectorNetwork(t, 0)
  const dht = new DHT({ bootstrap })
  t.teardown(() => dht.destroy(), { order: 0 })

  const metrics = new PearMetrics({ ...opts, dht, lookupInterval: 200 })
  let entries = 1 // the join entry
  metrics.on('sample', () => entries++)
  await metrics.enable()
  const key = metrics.key

  await waitUntil(() => entries >= 10)
  const kept = entries
  const collector = await fakeCollector(t, bootstrap)

  t.ok(await holds(t, collector, key, kept), 'also the entries from before it started')

  await metrics.close()
})

test('send: a collector starts again with a new key, the install finds it', async (t) => {
  const { bootstrap, collectors, opts } = await collectorNetwork(t, 1)
  const dht = new DHT({ bootstrap })
  t.teardown(() => dht.destroy(), { order: 0 })

  const metrics = new PearMetrics({ ...opts, dht })
  await metrics.enable()
  const key = metrics.key

  t.ok(await holds(t, collectors[0], key), 'the collector gets the log')
  await collectors[0].swarm.destroy()

  // Starts after the first lookup that follows the closed connection, which
  // finds no collector. The lookup on the timer is 5 minutes away.
  await sleep(2000)
  const restarted = await fakeCollector(t, bootstrap)

  t.ok(await holds(t, restarted, key), 'the new collector gets the log')

  await metrics.close()
})

test('send: after a suspend and a resume of the DHT node, the install connects again', async (t) => {
  const { bootstrap, collectors, opts } = await collectorNetwork(t, 1)
  const dht = new DHT({ bootstrap })
  t.teardown(() => dht.destroy(), { order: 0 })

  const lookup = dht.lookup.bind(dht)
  let lookups = 0
  dht.lookup = (target) => {
    lookups++
    return lookup(target)
  }

  const metrics = new PearMetrics({ ...opts, dht })
  await metrics.enable()
  await waitUntil(() => connected(collectors).length === 1)
  await dht.suspend()

  t.ok(await waitUntil(() => connected(collectors).length === 0), 'suspend closes the connection')

  // Longer than the wait after a closed connection
  const before = lookups
  await sleep(2000)
  t.is(lookups, before, 'no lookup on a suspended node')

  // The lookup on the timer is 5 minutes away
  await dht.resume()
  t.ok(await waitUntil(() => connected(collectors).length === 1), 'connected again')

  await metrics.close()
})

test('send: after a resume of the DHT node, the install looks up the topic again', async (t) => {
  const { bootstrap, opts } = await collectorNetwork(t, 0)
  const dht = new DHT({ bootstrap })
  t.teardown(() => dht.destroy(), { order: 0 })

  const metrics = new PearMetrics({ ...opts, dht })
  await metrics.enable()
  const key = metrics.key

  // No connection closes, and the lookup on the timer is 5 minutes away
  await dht.suspend()
  const collector = await fakeCollector(t, bootstrap)
  await dht.resume()

  t.ok(await holds(t, collector, key), 'the collector gets the log')

  await metrics.close()
})

test('send: close keeps the log and closes the connections', async (t) => {
  const { bootstrap, collectors, opts } = await collectorNetwork(t, 1)
  const dht = new DHT({ bootstrap })
  t.teardown(() => dht.destroy(), { order: 0 })

  const lookup = dht.lookup.bind(dht)
  let lookups = 0
  dht.lookup = (target) => {
    lookups++
    return lookup(target)
  }

  const metrics = new PearMetrics({ ...opts, dht })
  await metrics.enable()
  await waitUntil(() => connected(collectors).length === 1)
  await metrics.close()

  t.ok(fs.existsSync(metrics.storage), 'log kept')
  t.ok(await waitUntil(() => connected(collectors).length === 0), 'connection closed')

  // Longer than the wait after a closed connection
  const before = lookups
  await sleep(2000)
  t.is(lookups, before, 'no lookup after close')
  t.is(connected(collectors).length, 0, 'and no new connection')
})

test('send: opt-out deletes the log and closes the connections', async (t) => {
  const { bootstrap, collectors, opts } = await collectorNetwork(t, 2)
  const dht = new DHT({ bootstrap })
  t.teardown(() => dht.destroy(), { order: 0 })

  const metrics = new PearMetrics({ ...opts, dht })
  await metrics.enable()
  await waitUntil(() => connected(collectors).length === 2)
  await metrics.disable()

  t.absent(fs.existsSync(metrics.storage), 'log deleted')
  t.ok(await waitUntil(() => connected(collectors).length === 0), 'connections closed')
})

test('send: one lookup at a time, and close stops it', async (t) => {
  let lookups = 0
  let destroyed = 0
  const query = {
    destroyed: false,
    on() {},
    destroy() {
      destroyed++
    }
  }
  const dht = {
    on() {},
    off() {},
    lookup() {
      lookups++
      return query
    }
  }
  const metrics = new PearMetrics(await options(t, { dht, offline: false, lookupInterval: 10 }))

  await metrics.enable()
  await sleep(100)
  await metrics.close()

  t.is(lookups, 1, 'no second lookup while the first runs')
  t.is(destroyed, 1, 'close stops the lookup')
})

test('send: a resume stops a lookup that is open, and close removes the listener', async (t) => {
  let lookups = 0
  const dht = new EventEmitter()
  dht.lookup = () => {
    lookups++
    const query = {
      destroyed: false,
      on() {},
      destroy() {
        query.destroyed = true
      }
    }
    return query
  }
  const metrics = new PearMetrics(await options(t, { dht, offline: false }))

  await metrics.enable()
  dht.emit('resume')

  // Longer than the first wait
  await sleep(1600)
  t.is(lookups, 2, 'the lookup after the resume runs')

  await metrics.close()
  t.is(dht.listenerCount('resume'), 0)
})

test('send: no error when the app destroys the DHT node before close', async (t) => {
  const { bootstrap, collectors, opts } = await collectorNetwork(t, 1)
  const dht = new DHT({ bootstrap })

  const metrics = new PearMetrics({ ...opts, dht, lookupInterval: 200 })
  await metrics.enable()
  await waitUntil(() => connected(collectors).length === 1)
  await dht.destroy()

  await sleep(500)
  await metrics.close()
  t.pass('the next lookups do nothing')
})

test("send: the app's DHT node is usable after close", async (t) => {
  const { bootstrap, collectors, opts } = await collectorNetwork(t, 1)
  const dht = new DHT({ bootstrap })
  t.teardown(() => dht.destroy(), { order: 0 })

  const metrics = new PearMetrics({ ...opts, dht })
  await metrics.enable()
  await waitUntil(() => connected(collectors).length === 1)
  await metrics.close()
  await waitUntil(() => connected(collectors).length === 0)

  const socket = dht.connect(collectors[0].swarm.keyPair.publicKey)
  socket.on('error', () => {})
  t.ok(await socket.opened, 'it connects to a peer')
  socket.destroy()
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
  const opts = await options(t, { token: sendToken, offline: false })
  return { bootstrap: testnet.bootstrap, blindPeer, opts }
}

// A test network with collectors on the topic of the app, and no blind peer
async function collectorNetwork(t, count) {
  const testnet = await createTestnet(3)
  t.teardown(() => testnet.destroy(), { order: 1 })

  const collectors = []
  for (let i = 0; i < count; i++) collectors.push(await fakeCollector(t, testnet.bootstrap))

  const opts = await options(t, { offline: false })
  return { bootstrap: testnet.bootstrap, collectors, opts }
}

// What an install sees of a collector: it is a server on the topic of the
// app, and it replicates each log that a peer names, on the stream of that peer
async function fakeCollector(t, bootstrap) {
  const swarm = new Hyperswarm({ bootstrap })
  const store = new Corestore(await tmp(t))
  const wakeup = new Wakeup()

  t.teardown(
    async () => {
      await swarm.destroy()
      await store.close()
    },
    { order: 0 }
  )

  wakeup.session(APP.referrer, {
    onannounce: (logs, peer) => {
      for (const { key } of logs) {
        const log = store.get({ key })
        log.replicate(peer.stream)
        log.download({ start: 0, end: -1 })
      }
    }
  })
  swarm.on('connection', (connection) => {
    connection.on('error', () => {})
    wakeup.addStream(connection)
  })
  await swarm.join(topic(APP.referrer), { server: true, client: false }).flushed()

  return { swarm, store, wakeup }
}

function connected(collectors) {
  return collectors.filter((collector) => collector.swarm.connections.size > 0)
}

// True when the blind peer or the collector holds the join entry and a sample,
// or the first `length` entries, and the collector key unseals them
async function holds(t, peer, key, length = 2) {
  const held = peer.store.get({ key })
  await held.ready()
  t.teardown(() => held.close(), { order: -1 })

  if (!(await waitUntil(() => held.contiguousLength >= length))) return false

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
    offline: true,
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

// The entries of a log that are on the device
async function localEntries(storage, key) {
  const store = new Corestore(storage)
  const core = store.get({ key })
  await core.ready()

  const entries = []
  for (let i = 0; i < core.length; i++) if (await core.has(i)) entries.push(i)

  await store.close()
  return entries
}

function range(start, end) {
  return Array.from({ length: end - start }, (_, i) => start + i)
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
