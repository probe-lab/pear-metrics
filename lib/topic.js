// The DHT topic of one app. The collectors announce themselves on it, and the
// installs find them there.
const b4a = require('b4a')
const crypto = require('hypercore-crypto')

const COLLECTORS = b4a.from('pear-metrics/collectors')

/**
 * @param {Buffer} referrer - The app's referrer key, from the app token.
 * @returns {Buffer} The topic: 32 bytes, a hash of a fixed label and the
 *   referrer.
 */
module.exports = function topic(referrer) {
  return crypto.hash([COLLECTORS, referrer])
}
