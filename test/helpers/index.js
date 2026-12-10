const tmp = require('test-tmp')
const Corestore = require('corestore')
const BlindPeer = require('blind-peer')
const crypto = require('hypercore-crypto')
const Hyperswarm = require('hyperswarm')
const createTestnet = require('hyperdht/testnet')
const Wakeup = require('protomux-wakeup')
const entry = require('../../lib/entry')
const token = require('../../lib/token')
const { topic } = require('../../lib/format')

// What the metrics token holds, and the collector's key pair
const APP_COLLECTOR = crypto.encryptionKeyPair()
const APP = {
  referrer: crypto.randomBytes(32),
  collectorPublicKey: APP_COLLECTOR.publicKey
}
const METRICS_TOKEN = token.encode({ ...APP, blindPeers: [] })
const PUBLIC_TOKEN = token.encode({ ...APP, collectorPublicKey: null, blindPeers: [] })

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
    token: METRICS_TOKEN,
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

module.exports = {
  APP,
  APP_COLLECTOR,
  METRICS_TOKEN,
  PUBLIC_TOKEN,
  collectorNetwork,
  connected,
  fakeCollector,
  fakeDHT,
  fakeSwarm,
  holds,
  localEntries,
  options,
  range,
  readLog,
  sendNetwork,
  sleep,
  waitUntil
}
