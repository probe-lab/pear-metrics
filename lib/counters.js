// Counters that the app defines, such as the games that were started. Each
// label of a counter has a fixed list of values, so no free text, such as a
// user name, can get into a sample.
const { isName } = require('./format')

// Prometheus names. A counter name ends in _total.
const COUNTER_NAME = /^[a-zA-Z][a-zA-Z0-9_]*_total$/
const LABEL_NAME = /^[a-zA-Z][a-zA-Z0-9_]*$/

// The collector puts these labels on each metric
const RESERVED = ['version', 'platform', 'process']

// The most bytes of JSON that the app counters can take in a sample, with
// each count at its largest. An entry is 4 KB at most.
const MAX_SIZE = 2048

// The JSON of one count takes at least this many bytes: "a":9007199254740991,
const MIN_COUNT_SIZE = 21

class Counter {
  /**
   * @param {Array<[string, string[]]>} labels - The names of the labels and
   *   their values, in the order of the sample.
   */
  constructor(labels) {
    this._labels = labels

    // One count for each combination of label values. The key is the values,
    // joined by '/'. A name never has a '/'.
    this._counts = new Map()
    for (const values of combinations(labels.map(([, values]) => values))) {
      this._counts.set(values.join('/'), 0)
    }
  }

  /**
   * Adds to the count. Throws if a label or a value is not declared.
   *
   * @param {object} [labels] - One value for each label, such as
   *   { result: 'win' }. Leave it out for a counter without labels.
   * @param {number} [n] - Default 1.
   */
  inc(labels = {}, n = 1) {
    if (typeof labels === 'number') return this.inc({}, labels)
    if (!Number.isSafeInteger(n) || n < 0) throw new Error('invalid increment: ' + n)

    const key = this._key(labels)
    this._counts.set(key, this._counts.get(key) + n)
  }

  // _reset() and _read() are for Counters only: a count that drops makes the
  // collector skip the samples.
  _reset() {
    for (const key of this._counts.keys()) this._counts.set(key, 0)
  }

  // A number without labels. With labels, a tree in the order of the labels:
  // { result: { win: { mode: { solo: 3 } } } }. `fill` replaces each count.
  _read(fill = null) {
    if (this._labels.length === 0) return fill ?? this._counts.get('')

    const tree = {}
    for (const [key, count] of this._counts) {
      const values = key.split('/')
      const last = values.length - 1

      let node = tree
      for (let i = 0; i < last; i++) node = child(child(node, this._labels[i][0]), values[i])
      child(node, this._labels[last][0])[values[last]] = fill ?? count
    }
    return tree
  }

  _key(labels) {
    if (typeof labels !== 'object' || labels === null) throw new Error('invalid labels')
    if (Object.keys(labels).length !== this._labels.length) throw new Error('invalid labels')

    const values = []
    for (const [name, allowed] of this._labels) {
      const value = Object.hasOwn(labels, name) ? labels[name] : undefined
      if (!allowed.includes(value)) throw new Error(`invalid value of label ${name}: ${value}`)
      values.push(value)
    }
    return values.join('/')
  }
}

module.exports = class Counters {
  constructor() {
    this._counters = new Map()
  }

  /**
   * @param {string} name - Such as games_started_total.
   * @param {object} [opts]
   * @param {Object<string, string[]>} [opts.labels] - The values of each
   *   label, such as { result: ['win', 'loss'] }.
   * @returns {Counter}
   */
  add(name, { labels = {} } = {}) {
    if (!isName(name) || !COUNTER_NAME.test(name)) throw new Error('invalid counter name: ' + name)
    if (this._counters.has(name)) throw new Error('counter exists: ' + name)

    const list = Object.entries(labels)
    for (const [label, values] of list) checkLabel(label, values)

    // Before the counts are made: a count takes at least MIN_COUNT_SIZE bytes
    const counts = list.reduce((product, [, values]) => product * values.length, 1)
    if (this._size() + counts * MIN_COUNT_SIZE > MAX_SIZE) throw tooLarge()

    const counter = new Counter(list)
    this._counters.set(name, counter)

    if (this._size() > MAX_SIZE) {
      this._counters.delete(name)
      throw tooLarge()
    }

    return counter
  }

  // Counts start at 0, like the other counters of a sample
  reset() {
    for (const counter of this._counters.values()) counter._reset()
  }

  read(fill = null) {
    const app = {}
    for (const [name, counter] of this._counters) app[name] = counter._read(fill)
    return app
  }

  // Of the JSON when each count is at its largest
  _size() {
    return JSON.stringify(this.read(Number.MAX_SAFE_INTEGER)).length
  }
}

function checkLabel(name, values) {
  if (!isName(name) || !LABEL_NAME.test(name) || RESERVED.includes(name)) {
    throw new Error('invalid label name: ' + name)
  }
  if (!Array.isArray(values) || values.length === 0) {
    throw new Error(`label ${name} needs a list of values`)
  }
  for (const value of values) {
    if (!isName(value)) throw new Error(`invalid value of label ${name}: ${value}`)
  }
  if (new Set(values).size !== values.length) {
    throw new Error(`label ${name} has a value twice`)
  }
}

function tooLarge() {
  return new Error('too many app counters: they take more than ' + MAX_SIZE + ' bytes')
}

// Each combination of one value from each list
function combinations(lists) {
  let result = [[]]
  for (const list of lists) result = result.flatMap((values) => list.map((v) => [...values, v]))
  return result
}

// The object under a name. Names such as 'constructor' are on every object,
// so it checks for an own property.
function child(node, name) {
  if (!Object.hasOwn(node, name)) node[name] = {}
  return node[name]
}
