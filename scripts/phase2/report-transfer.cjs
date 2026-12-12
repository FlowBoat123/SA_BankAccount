const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

function median(values) {
  const sorted = values.filter(value => value !== null).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function render(result) {
  assert.equal(result.schemaVersion, 1, 'Unsupported transfer benchmark result format');
  const lines = [
    '# Transfer benchmark', '',
    '- Measured revision: ' + result.commit,
    '- Original revision: ' + result.baseline,
    '- Runtime: ' + result.platform + ', ' + result.cpu + ', ' + result.logicalCpus + ' logical CPUs available, Node ' + result.node + ', PostgreSQL ' + result.postgres,
    '- ' + result.rounds + ' rounds at ' + result.seconds + ' seconds of load per profile and scenario. Warm-up is excluded.',
    '',
    '| Scenario | Clients | Profile | Success/s | p95 all (ms) | p95 HTTP 201 (ms) | Rejected | Unconfirmed | PG lock waits/snapshot | Reconciled |',
    '| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |',
  ];
  const metric = (rows, read) => median(rows.map(read))?.toFixed(2) ?? '–';
  for (const scenario of ['hot', 'spread']) {
    for (const clients of result.concurrency) {
      for (const { name } of result.profiles) {
        const rows = result.measurements.filter(row => row.scenario === scenario && row.clients === clients && row.profile === name);
        assert.equal(rows.length, result.rounds, 'Missing runs for ' + scenario + '/' + clients + '/' + name);
        const sum = read => rows.reduce((total, row) => total + read(row), 0);
        lines.push('| ' + [
          scenario, clients, name, metric(rows, row => row.successfulPerSecond), metric(rows, row => row.p95Ms),
          metric(rows, row => row.successfulP95Ms),
          sum(row => row.requests - row.accepted - (row.statuses.unconfirmed || 0)),
          sum(row => row.statuses.unconfirmed || 0),
          metric(rows, row => row.postgresLockSamples.lockWaits / row.postgresLockSamples.samples),
          rows.every(row => row.reconciliation?.balancesVerified === 20) ? 'Pass' : 'Fail',
        ].join(' | ') + ' |');
      }
    }
  }
  lines.push(
    '',
    'Throughput, latency, and average PostgreSQL lock waiters are medians across runs. Rejected and unconfirmed requests are totals.',
    'The sampler observes PostgreSQL lock waiters every 100 ms. It does not measure the time individual transactions spend holding locks.',
    'The default submission profile uses compact writes with admission off. The account profile uses the same build with account admission enabled.',
    'HTTP outcomes, database reconciliation, and per-run sample counts are recorded in raw.json.',
    '',
  );
  return lines.join('\n');
}

const output = path.resolve(__dirname, '../..', process.env.TRANSFER_OUTPUT || '.phase2/transfers');
const result = JSON.parse(fs.readFileSync(path.join(output, 'raw.json'), 'utf8'));
fs.writeFileSync(path.join(output, 'summary.md'), render(result));
console.log('Wrote', path.join(output, 'summary.md'));
