// Versions, platforms, processes and swarm names become keys in the
// collector's database, so they are short and plain.
const NAME = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,31}$/

/**
 * @param {*} value - Anything: the collector checks names from the network.
 * @returns {boolean}
 */
module.exports = function isName(value) {
  return typeof value === 'string' && NAME.test(value)
}
