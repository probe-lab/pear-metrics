const { EventEmitter } = require('events')
const fs = require('fs')
const BlindPeering = require('blind-peering')
const Corestore = require('corestore')
const DHT = require('hyperdht')
const crypto = require('hypercore-crypto')
const HyperswarmStats = require('hyperswarm-stats')
const safetyCatch = require('safety-catch')
const entry = require('./lib/entry')
const LoopLag = require('./lib/loop-lag')
const Token = require('./lib/token')
const { readCounters, subtract, natType } = require('./lib/network')

class PearMetrics extends EventEmitter {
  constructor({ swarm, storage, token, bootstrap, interval = 60_000 } = {}) {
    super()

    if (!swarm) throw new Error('swarm is required')
    if (!storage) throw new Error('storage is required')
    if (!token) throw new Error('token is required')

    const { referrer, appSecret, collectorPublicKey, blindPeers } = Token.decode(token)

    this.swarm = swarm
    this.storage = storage
    this.referrer = referrer
    this.collectorPublicKey = collectorPublicKey
    this.blindPeers = blindPeers
    this.bootstrap = bootstrap
    this.interval = interval

    this._appKeyPair = crypto.keyPair(appSecret)
    this._stats = null
    this._baseline = null
    this._loopLag = new LoopLag()
    this._timer = null
    this._store = null
    this._log = null
    this._appending = Promise.resolve()

    // Its own DHT node for sending, separate from the measured swarm. Null
    // while closed, and when the token has no blind peers.
    this.dht = null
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
    if (this._stats === null) this._stats = new HyperswarmStats(this.swarm)

    // Activity from before the opt-in is never reported
    this._baseline = readCounters(this._stats)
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
      await this.dht.destroy()
      this._blind = null
      this.dht = null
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

    this.dht = new DHT({ bootstrap: this.bootstrap })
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

  // Every field is listed here on purpose: do not spread the stats objects,
  // they also hold data we must not collect, such as IP addresses
  _sample() {
    return {
      time: Date.now(),
      process: 'worker',
      firewalled: this._stats.dhtStats.isFirewalled,
      natType: natType(this.swarm.dht),
      ...subtract(readCounters(this._stats), this._baseline),
      loopLag: this._loopLag.read()
    }
  }
}

module.exports = PearMetrics
