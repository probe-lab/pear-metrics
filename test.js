const test = require('brittle')
const PearMetrics = require('.')

test('exports a class', (t) => {
  t.is(typeof PearMetrics, 'function')
})
