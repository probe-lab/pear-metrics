const { EventEmitter } = require('events')
const fs = require('fs')
const BlindPeering = require('blind-peering')
const Corestore = require('corestore')
const crypto = require('hypercore-crypto')
const HyperswarmStats = require('hyperswarm-stats')
const safetyCatch = require('safety-catch')
const { platform } = require('which-runtime')
const entry = require('./lib/entry')
const isName = require('./lib/name')
const LoopLag = require('./lib/loop-lag')
const Token = require('./lib/token')
const { readConnects, readDht, subtract, natType } = require('./lib/network')

class PearMetrics extends EventEmitter {
  constructor({ swarms, version, dht, storage, token, interval = 60_000 } = {}) {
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
    // Reaches the blind peers. Owned by the app: never destroyed here. When it
    // is a measured node, its DHT requests show in the samples.
    this.dht = dht || Object.values(swarms)[0].dht
    this.storage = storage
    this.referrer = referrer
    this.collectorPublicKey = collectorPublicKey
    this.blindPeers = blindPeers
    this.interval = interval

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

  // Keeps the log at the blind peers, filed under the referrer so the collector
  // finds it. Runs in the background: the app does not wait for the network.
  _send() {
    if (this.blindPeers.length === 0) return

    this._blind = new BlindPeering(this.dht, this._store, {
      blindPeers: this.blindPeers.map((key) => ({ key }))
    })
    this._blind.addCoreBackground(this._log, { target: this.referrer, referrer: this.referrer })
  }

  _tick() {
    const sample = this._sample()
    this.emit('sample', sample)
    this._append({ type: 'sample', ...sample })
  }

  // Appends run one after another, so close() can wait for the last one
  _append(value) {
    const log = this._log
    const sealed = entry.seal(value, log.key, this.collectorPublicKey)
    this._appending = this._appending.then(() => log.append(sealed)).catch(safetyCatch)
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
        sends: this._blind !== null && node === this.dht,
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
