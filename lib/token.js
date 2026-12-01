// The app token: everything an install needs, as one z32 string. Built like a
// Keet invite: compact-encoding with a version number first, then z32.
const c = require('compact-encoding')
const z32 = require('z32')

const VERSION = 1

const BlindPeers = c.array(c.fixed32)

const Token = {
  preencode(state, t) {
    c.uint.preencode(state, VERSION)
    c.fixed32.preencode(state, t.referrer)
    c.fixed32.preencode(state, t.appSecret)
    c.fixed32.preencode(state, t.collectorPublicKey)
    BlindPeers.preencode(state, t.blindPeers)
  },
  encode(state, t) {
    c.uint.encode(state, VERSION)
    c.fixed32.encode(state, t.referrer)
    c.fixed32.encode(state, t.appSecret)
    c.fixed32.encode(state, t.collectorPublicKey)
    BlindPeers.encode(state, t.blindPeers)
  },
  decode(state) {
    if (c.uint.decode(state) !== VERSION) throw new Error('unknown version')

    return {
      referrer: c.fixed32.decode(state),
      appSecret: c.fixed32.decode(state),
      collectorPublicKey: c.fixed32.decode(state),
      blindPeers: BlindPeers.decode(state)
    }
  }
}

/**
 * Encodes the app token.
 *
 * @param {object} fields
 * @param {Buffer} fields.referrer - The app's referrer key at the blind peer.
 * @param {Buffer} fields.appSecret - The app secret. Installs make the key pair
 *   for the membership proof from it.
 * @param {Buffer} fields.collectorPublicKey - The collector's encryption
 *   public key.
 * @param {Buffer[]} fields.blindPeers - Keys of the blind peers that installs
 *   send their logs to.
 * @returns {string} The token as one z32 string.
 * @throws If a key is not 32 bytes.
 */
exports.encode = function encode(fields) {
  return z32.encode(c.encode(Token, fields))
}

/**
 * Decodes an app token.
 *
 * @param {string} token - The token from `encode`.
 * @returns {{ referrer: Buffer, appSecret: Buffer, collectorPublicKey: Buffer,
 *   blindPeers: Buffer[] }} The fields given to `encode`.
 * @throws If the input is not a valid token of this version.
 */
exports.decode = function decode(token) {
  if (typeof token !== 'string') throw new Error('invalid token: not a string')

  try {
    const buffer = z32.decode(token)
    const state = c.state(0, buffer.byteLength, buffer)
    const fields = Token.decode(state)

    if (state.start !== state.end) throw new Error('extra bytes at the end')

    return fields
  } catch (err) {
    throw new Error('invalid token: ' + err.message)
  }
}
