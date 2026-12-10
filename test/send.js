const { EventEmitter, once } = require('events')
const fs = require('fs')
const test = require('brittle')
const Corestore = require('corestore')
const Hyperswarm = require('hyperswarm')
const DHT = require('hyperdht')
const PearMetrics = require('..')
const { topic } = require('../lib/format')
const {
  APP,
  collectorNetwork,
  connected,
  fakeCollector,
  holds,
  options,
  sendNetwork,
  sleep,
  waitUntil
} = require('./helpers')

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
