const fs = require('fs')
const ReadyResource = require('ready-resource')
const safetyCatch = require('safety-catch')
const { isName } = require('./lib/format')
const Log = require('./lib/log')
const Sampler = require('./lib/sampler')
const Sender = require('./lib/sender')
const Token = require('./lib/token')

class PearMetrics extends ReadyResource {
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

    const { referrer, collectorPublicKey, blindPeers } = Token.decode(token)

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

    this._sampler = new Sampler(swarms, version)
    this._timer = null
    this._log = null
    this._sender = null
    this._queue = Promise.resolve()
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
  // Does nothing after close().
  async enable() {
    await this.ready()
    return this._run(() => this._enable())
  }

  // Opt-out. Stops sampling at once and deletes the log, also one from an
  // earlier run.
  async disable() {
    await this.ready()
    return this._run(() => this._disable())
  }

  // For when the app shuts down, with close(): writes a last sample for the
  // time since the previous one, then stops sampling and keeps the log. Call
  // it before the swarm is destroyed.
  _close() {
    return this._run(async () => {
      if (this.enabled) this._tick()
      await this._stop()
    })
  }

  async _enable() {
    if (this._log !== null || this.closing !== null) return

    this._log = new Log(this.storage, this.collectorPublicKey)
    await this._log.ready()

    if (!this.offline) {
      this._sender = new Sender(this.dht, this._log.store, this._log.core, {
        referrer: this.referrer,
        blindPeers: this.blindPeers,
        lookupInterval: this.lookupInterval
      })
    }

    this._sampler.start()
    this._timer = setInterval(() => this._tick(), this.interval)

    // A first sample at once, so the collector sees the install without a wait
    // of one interval. It has no counts: it starts at the opt-in.
    this._tick()
  }

  async _disable() {
    await this._stop()
    await fs.promises.rm(this.storage, { recursive: true, force: true })
  }

  async _stop() {
    if (this.enabled) {
      clearInterval(this._timer)
      this._timer = null
      this._sampler.stop()
    }

    if (this._log === null) return

    await this._log.flush()

    if (this._sender !== null) {
      await this._sender.close()
      this._sender = null
    }

    await this._log.close()
    this._log = null
  }

  _tick() {
    const sample = this._sampler.sample(this._sender === null ? null : this.dht)
    this.emit('sample', sample)
    this._log.append({ type: 'sample', ...sample })
    this._log.drop(this.retention)
  }

  // enable(), disable() and close() run one after another, so that one does
  // not change the log while another opens or closes it
  _run(fn) {
    const run = this._queue.then(fn)
    this._queue = run.catch(safetyCatch)
    return run
  }
}

module.exports = PearMetrics
