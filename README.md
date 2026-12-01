# Pear Metrics

Opt-in metrics for Pear apps.

This package is in early development. It collects samples inside the app. It does not store or send them yet.

## Usage

```js
const Hyperswarm = require('hyperswarm')
const PearMetrics = require('pear-metrics')

const swarm = new Hyperswarm() // the swarm you want to measure
const metrics = new PearMetrics({ swarm, interval: 60_000 })

metrics.on('sample', (sample) => console.log(sample))

await metrics.enable() // after the user opts in
await metrics.disable()
```

Metrics are off until you call `enable()`.

## Sample

| Field        | Content                                                                  |
| ------------ | ------------------------------------------------------------------------ |
| `time`       | Time of the sample, in milliseconds                                      |
| `process`    | Process type, `worker` for now                                           |
| `firewalled` | The DHT's firewalled flag                                                |
| `natType`    | `open`, `consistent`, `random` or `unknown`, derived from the DHT        |
| `connects`   | Outgoing connections attempted and opened, incoming connections opened   |
| `punches`    | Holepunch attempts: `consistent`, `random`, `open`                       |
| `requests`   | DHT request `responses` and `timeouts`                                   |
| `loopLag`    | Event loop lag `p50` and `p99` in milliseconds since the previous sample |

`connects`, `punches` and `requests` are totals since `enable()`. A connection that starts before `enable()` and opens after it adds to `opened` only.

There is no count of incoming connection attempts or of successful holepunches.

## Development

```
npm install
npm test
npm run test:bare
```

## License

Apache-2.0
