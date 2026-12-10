const { EventEmitter } = require('events')
const fs = require('fs')
const b4a = require('b4a')
const BlindPeering = require('blind-peering')
const Corestore = require('corestore')
const crypto = require('hypercore-crypto')
const HyperswarmStats = require('hyperswarm-stats')
const Wakeup = require('protomux-wakeup')
const safetyCatch = require('safety-catch')
const { platform } = require('which-runtime')
const entry = require('./lib/entry')
const { isName, topic } = require('./lib/format')
const LoopLag = require('./lib/loop-lag')
const retention = require('./lib/retention')
const Token = require('./lib/token')
const { readConnects, readDht, subtract, natType } = require('./lib/network')

// The most collectors that an install connects to
const COLLECTORS = 3

// Times before the next lookups after a connection to a collector closed, in
// ms. After the last one, only the lookup on the timer is left.
const BACKOFF = [1000, 2000, 5000, 15_000, 30_000, 60_000]

// A connection that stayed open for this long was a good one: the next wait
// is the first one again
const STABLE = 10_000

class PearMetrics extends EventEmitter {
  constructor({
    swarms,
    version,
    dht,
    storage,
    token,
    interval = 60_000,
    lookupInterval = 5 * 60_000,
    retention = 7 * 24 * 60 * 60_000,
    offline = false
  } = {}) {
    super()

    if (!swarms || Object.keys(swarms).length === 0) throw new Error('swarms is required')
    if (!version) throw new Error('version is required')
    if (!isName(version)) throw new Error('invalid version')
    for (const name of Object.keys(swarms)) {
      if (!isName(name)) throw new Error('invalid swarm name: ' + name)
    }
    if (!storage) throw new Error('storage is required')
    if (!token) throw new Error('token is required')

    const { referrer, appSecret, collectorPublicKey, blindPeers } = Token.decode(token)

    // The swarms to measure, by name: { game: gameSwarm, updater: updaterSwarm }
    this.swarms = swarms
    this.version = version // of the app

    // Reaches the collectors and the blind peers. Owned by the app: never
    // destroyed here. When it is a measured node, its DHT requests show in the
    // samples.
    this.dht = dht || Object.values(swarms)[0].dht
    this.storage = storage
    this.referrer = referrer
    this.collectorPublicKey = collectorPublicKey
    this.blindPeers = blindPeers
    this.interval = interval

    // Time between lookups of the topic, while there are fewer than three
    // connections to collectors
    this.lookupInterval = lookupInterval
    // Time to keep an entry of the log on the device, in ms
    this.retention = retention
    this.offline = offline // for tests: the log stays on the device

    this._appKeyPair = crypto.keyPair(appSecret)
    this._stats = null

    // One entry per DHT node, under the name of the first swarm that uses it,
    // so a node shared by two swarms is counted once
    this._nodes = new Map()
    for (const [name, swarm] of Object.entries(swarms)) {
      if (!this._nodes.has(swarm.dht)) this._nodes.set(swarm.dht, name)
    }

    this._baseline = null
    this._start = 0
    this._loopLag = new LoopLag()
    this._timer = null
    this._store = null
    this._log = null
    this._appending = Promise.resolve()
    this._wakeup = null
    this._lookupTimer = null
    this._query = null
    this._collectors = new Map() // the connections, by collector key
    this._retryTimer = null
    this._tries = 0 // waits of BACKOFF that are used up
    // The node resumes after a suspend: the lookups start again from the
    // first wait. A lookup from before the suspend would block them.
    this._onresume = () => {
      if (this._query !== null) this._query.destroy()
      this._retry(true)
    }
    this._blind = null
  }

  get enabled() {
    return this._timer !== null
  }

  // Key of this install's log, or null while the log is closed. A new opt-in
  // after an opt-out gives a new key.
  get key() {
    return this._log === null ? null : this._log.key
  }

  // Opt-in. Creates the log on the first opt-in, and reuses it after a restart.
  async enable() {
    if (this._store !== null) return

    await this._openLog()
    this._send()

    // Created on the first opt-in and kept, because it adds a listener to the swarm
    if (this._stats === null) {
      this._stats = {}
      for (const [name, swarm] of Object.entries(this.swarms)) {
        this._stats[name] = new HyperswarmStats(swarm)
      }
    }

    // Activity from before the opt-in is never reported
    this._baseline = this._readCounters()
    this._start = Date.now()
    this._loopLag.start()
    this._timer = setInterval(() => this._tick(), this.interval)

    // A first sample at once, so the collector sees the install without a wait
    // of one interval. It has no counts: it starts at the opt-in.
    this._tick()
  }

  // Opt-out. Stops sampling at once and deletes the log, also one from an
  // earlier run.
  async disable() {
    await this._stop()
    await fs.promises.rm(this.storage, { recursive: true, force: true })
  }

  // For when the app shuts down: writes a last sample for the time since the
  // previous one, then stops sampling and keeps the log. Call it before the
  // swarm is destroyed.
  async close() {
    if (this.enabled) this._tick()
    await this._stop()
  }

  async _stop() {
    if (this.enabled) {
      clearInterval(this._timer)
      this._timer = null
      this._baseline = null
      this._loopLag.stop()
    }

    await this._appending

    if (this._wakeup !== null) {
      clearInterval(this._lookupTimer)
      this.dht.off('resume', this._onresume)
      clearTimeout(this._retryTimer)
      this._retryTimer = null
      this._tries = 0
      if (this._query !== null) this._query.destroy()
      this._query = null
      for (const socket of this._collectors.values()) socket.destroy()
      this._collectors.clear()
      this._wakeup.destroy()
      this._wakeup = null
    }

    if (this._blind !== null) {
      await this._blind.close()
      this._blind = null
    }

    if (this._store !== null) {
      await this._store.close()
      this._store = null
      this._log = null
    }
  }

  async _openLog() {
    this._store = new Corestore(this.storage)
    this._log = this._store.get({ name: 'metrics' })
    await this._log.ready()

    if (this._log.length === 0) {
      const proof = entry.createProof(this._appKeyPair, this.referrer, this._log.key)
      this._append({ type: 'join', proof })
      await this._appending
    }
  }

  // Gives the log to the collectors on the topic of the app, and keeps it at
  // the blind peers, filed under the referrer so the collector finds it. Runs
  // in the background: the app does not wait for the network.
  _send() {
    if (this.offline) return

    // Names the log to each collector: a collector takes no log without it
    this._wakeup = new Wakeup()
    this._wakeup.session(this.referrer, {
      onpeeractive: (peer, session) =>
        session.announce(peer, [{ key: this._log.key, length: this._log.length }])
    })
    this._lookup()
    this._lookupTimer = setInterval(() => this._lookup(), this.lookupInterval)
    this.dht.on('resume', this._onresume)

    if (this.blindPeers.length === 0) return

    this._blind = new BlindPeering(this.dht, this._store, {
      blindPeers: this.blindPeers.map((key) => ({ key }))
    })
    this._blind.addCoreBackground(this._log, { target: this.referrer, referrer: this.referrer })
  }

  // Connects to the collectors on the topic, until there are three
  _lookup() {
    if (this._collectors.size >= COLLECTORS || this.dht.destroyed || this.dht.suspended) return
    if (this._query !== null && !this._query.destroyed) return // one at a time

    this._query = this.dht.lookup(topic(this.referrer))
    this._query.on('error', safetyCatch)
    this._query.on('data', ({ peers }) => {
      for (const { publicKey } of peers) this._connect(publicKey)
    })
  }

  // One connection for each collector key. After it closes, the topic is
  // looked up again: a collector has a new key after a restart.
  _connect(key) {
    const id = b4a.toString(key, 'hex')
    if (this._collectors.size >= COLLECTORS || this._collectors.has(id)) return
    if (b4a.equals(key, this.dht.defaultKeyPair.publicKey)) return // this install

    const socket = this.dht.connect(key)
    const wakeup = this._wakeup
    let openedAt = 0

    this._collectors.set(id, socket)
    this._store.replicate(socket)
    this._wakeup.addStream(socket)

    socket.on('error', safetyCatch)
    socket.on('open', () => {
      openedAt = Date.now()
    })
    socket.on('close', () => {
      if (this._wakeup !== wakeup) return // closed by _stop()
      this._collectors.delete(id)

      this._retry(openedAt > 0 && Date.now() - openedAt >= STABLE)
    })
  }

  // Looks up the topic after each wait that is left, also when a lookup
  // finds no collector, while there are fewer than three connections.
  // `restart` starts again from the first wait.
  _retry(restart) {
    if (restart) {
      clearTimeout(this._retryTimer)
      this._retryTimer = null
      this._tries = 0
    }
    if (this._retryTimer !== null || this._tries === BACKOFF.length) return

    const wait = BACKOFF[this._tries++]

    // Not all installs at the same time, after a collector was away
    this._retryTimer = setTimeout(
      () => {
        this._retryTimer = null
        this._lookup()
        if (this._collectors.size < COLLECTORS) this._retry(false)
      },
      wait + Math.random() * 0.5 * wait
    )
  }

  _tick() {
    const sample = this._sample()
    this.emit('sample', sample)
    this._append({ type: 'sample', ...sample })
    this._drop()
  }

  // Appends run one after another, so close() can wait for the last one
  _append(value) {
    const log = this._log
    const sealed = entry.seal(value, log.key, this.collectorPublicKey)
    this._appending = this._appending.then(() => log.append(sealed)).catch(safetyCatch)
  }

  // Drops the entries that are older than the retention, after the appends.
  // The newest entry stays: a collector that sees the log for the first time
  // reads it.
  _drop() {
    const log = this._log
    this._appending = this._appending
      .then(() => retention.drop(log, log.length - 1, this.retention))
      .catch(safetyCatch)
  }

  _readCounters() {
    const swarms = {}
    for (const [name, stats] of Object.entries(this._stats)) {
      swarms[name] = { connects: readConnects(stats) }
    }

    const dht = {}
    for (const name of this._nodes.values()) dht[name] = readDht(this._stats[name].dhtStats)

    return { swarms, dht }
  }

  // Every field is listed here on purpose: do not spread the stats objects,
  // they also hold data we must not collect, such as IP addresses
  _sample() {
    const { swarms, dht } = subtract(this._readCounters(), this._baseline)

    for (const [node, name] of this._nodes) {
      dht[name] = {
        firewalled: node.firewalled,
        natType: natType(node),
        sends: this._wakeup !== null && node === this.dht,
        ...dht[name]
      }
    }

    return {
      time: Date.now(),
      start: this._start,
      version: this.version,
      platform,
      process: 'worker',
      swarms,
      dht,
      loopLag: this._loopLag.read()
    }
  }
}

module.exports = PearMetrics
