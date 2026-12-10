// Gives the log to the collectors on the topic of the app, and keeps it at the
// blind peers, filed under the referrer so the collector finds it. Runs in the
// background: the app does not wait for the network.
const b4a = require('b4a')
const BlindPeering = require('blind-peering')
const Wakeup = require('protomux-wakeup')
const safetyCatch = require('safety-catch')
const { topic } = require('./format')

// The most collectors that an install connects to
const COLLECTORS = 3

// Times before the next lookups after a connection to a collector closed, in
// ms. After the last one, only the lookup on the timer is left.
const BACKOFF = [1000, 2000, 5000, 15_000, 30_000, 60_000]

// A connection that stayed open for this long was a good one: the next wait
// is the first one again
const STABLE = 10_000

module.exports = class Sender {
  /**
   * @param {HyperDHT} dht - Reaches the collectors and the blind peers. Owned
   *   by the app: never destroyed here.
   * @param {Corestore} store - The store of the log.
   * @param {Hypercore} core - The log.
   * @param {object} opts
   * @param {Buffer} opts.referrer - From the metrics token.
   * @param {Buffer[]} opts.blindPeers - From the metrics token.
   * @param {number} opts.lookupInterval - Time between lookups of the topic,
   *   while there are fewer than three connections to collectors, in ms.
   */
  constructor(dht, store, core, { referrer, blindPeers, lookupInterval }) {
    this.dht = dht
    this.store = store
    this.core = core
    this.referrer = referrer

    this._closed = false
    this._query = null
    this._collectors = new Map() // the connections, by collector key
    this._retryTimer = null
    this._tries = 0 // waits of BACKOFF that are used up

    // The node resumes after a suspend: the lookups start again from the
    // first wait. A lookup from before the suspend would block them.
    this._onresume = () => {
      if (this._query !== null) this._query.destroy()
      this._resetBackoff()
      this._retry()
    }

    // Names the log to each collector: a collector takes no log without it
    this._wakeup = new Wakeup()
    this._wakeup.session(referrer, {
      onpeeractive: (peer, session) =>
        session.announce(peer, [{ key: core.key, length: core.length }])
    })

    this._lookup()
    this._lookupTimer = setInterval(() => this._lookup(), lookupInterval)
    dht.on('resume', this._onresume)

    this._blind = null
    if (blindPeers.length > 0) {
      this._blind = new BlindPeering(dht, store, {
        blindPeers: blindPeers.map((key) => ({ key }))
      })
      this._blind.addCoreBackground(core, { target: referrer, referrer })
    }
  }

  async close() {
    this._closed = true

    clearInterval(this._lookupTimer)
    clearTimeout(this._retryTimer)
    this.dht.off('resume', this._onresume)
    if (this._query !== null) this._query.destroy()
    for (const socket of this._collectors.values()) socket.destroy()
    this._collectors.clear()
    this._wakeup.destroy()

    if (this._blind !== null) await this._blind.close()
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
    let openedAt = 0

    this._collectors.set(id, socket)
    this.store.replicate(socket)
    this._wakeup.addStream(socket)

    socket.on('error', safetyCatch)
    socket.on('open', () => {
      openedAt = Date.now()
    })
    socket.on('close', () => {
      if (this._closed) return
      this._collectors.delete(id)

      if (openedAt > 0 && Date.now() - openedAt >= STABLE) this._resetBackoff()
      this._retry()
    })
  }

  _resetBackoff() {
    clearTimeout(this._retryTimer)
    this._retryTimer = null
    this._tries = 0
  }

  // Looks up the topic after each wait that is left, also when a lookup
  // finds no collector, while there are fewer than three connections
  _retry() {
    if (this._retryTimer !== null || this._tries === BACKOFF.length) return

    const wait = BACKOFF[this._tries++]

    // Not all installs at the same time, after a collector was away
    this._retryTimer = setTimeout(
      () => {
        this._retryTimer = null
        this._lookup()
        if (this._collectors.size < COLLECTORS) this._retry()
      },
      wait + Math.random() * 0.5 * wait
    )
  }
}
