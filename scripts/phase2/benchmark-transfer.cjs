const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const { randomUUID, createHash } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { Client } = require('pg');
const fixtures = require('./transfer-fixtures.cjs');

const root = path.resolve(__dirname, '../..');
const baseline = require('./transfer-baseline.cjs');
const databaseUrl = new URL(process.env.PHASE2_DATABASE_URL || process.env.DATABASE_URL || 'postgresql://localhost/missing');
const output = path.resolve(root, process.env.TRANSFER_OUTPUT || '.phase2/transfers');
const secret = randomUUID();

function integer(value, label, max) {
  const number = Number(value);
  assert.ok(Number.isSafeInteger(number) && number > 0 && number <= max, label + ' must be an integer from 1 to ' + max);
  return number;
}

function git(...args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true }).trim();
}

function percentile(sorted, fraction) {
  return sorted.length ? sorted[Math.ceil(fraction * sorted.length) - 1] : null;
}

async function availablePort() {
  const listener = net.createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const { port } = listener.address();
  await new Promise((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
  return port;
}

async function stop(child) {
  if (child.exitCode !== null || child.signalCode !== null || !child.pid) return;
  const closed = once(child, 'exit');
  child.kill();
  const forceStop = setTimeout(() => child.kill('SIGKILL'), 10000);
  try {
    await closed;
  } finally {
    clearTimeout(forceStop);
  }
}

async function start(profile, applicationName) {
  const port = await availablePort();
  const base = 'http://127.0.0.1:' + port + '/api/v1';
  const url = new URL(databaseUrl.href);
  url.searchParams.set('application_name', applicationName);
  const child = spawn(process.execPath, [path.join(root, profile.dist, 'main.js')], {
    cwd: root,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      PORT: String(port),
      DATABASE_URL: url.href,
      JWT_ACCESS_SECRET: secret,
      JWT_ACCESS_TTL: '2h',
      BCRYPT_ROUNDS: '12',
      TRANSFER_COMPACT_WRITE: 'on',
      TRANSFER_ADMISSION: profile.admission,
      TRANSFER_ACTIVE_LIMIT: '8',
      TRANSFER_QUEUE_LIMIT: '128',
      TRANSFER_QUEUE_WAIT_MS: '3000',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let logs = '';
  let spawnError;
  child.on('error', error => { spawnError = error; });
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', chunk => { logs = (logs + chunk).slice(-6000); });
  }
  try {
    const deadline = performance.now() + 15000;
    while (performance.now() < deadline && !spawnError && child.exitCode === null && child.signalCode === null) {
      const ready = await fetch(base + '/accounts', { signal: AbortSignal.timeout(500) }).catch(() => null);
      if (ready) {
        await ready.body?.cancel();
        if (ready.status === 401) return { base, child };
      }
      await delay(100);
    }
    throw new Error('Could not start ' + profile.name + ': ' + (spawnError || logs));
  } catch (error) {
    await stop(child);
    throw error;
  }
}

async function load(base, fixture, scenario, clients, seconds, sampler, applicationName) {
  const auth = 'Bearer ' + fixtures.accessToken(fixture, secret);
  const requests = new Map();
  const times = [];
  const acceptedTimes = [];
  const statuses = {};
  const errorCodes = {};
  const sample = { samples: 0, connections: 0, lockWaits: 0, peakLockWaits: 0 };
  let sequence = 0;
  let sampling = true;
  let samplingError;
  const started = performance.now();
  const deadline = started + seconds * 1000;
  const samples = (async () => {
    while (sampling) {
      const { rows: [row] } = await sampler.query(
        "SELECT count(*)::int AS connections, count(*) FILTER (WHERE wait_event_type = 'Lock')::int AS waits " +
        'FROM pg_stat_activity WHERE datname = current_database() AND application_name = $1', [applicationName],
      );
      sample.samples++;
      sample.connections += row.connections;
      sample.lockWaits += row.waits;
      sample.peakLockWaits = Math.max(sample.peakLockWaits, row.waits);
      await delay(100);
    }
  })().catch(error => { samplingError = error; });

  async function worker(index) {
    while (performance.now() < deadline) {
      const request = fixtures.requestFor(fixture, scenario, index, ++sequence);
      const startedAt = performance.now();
      let status = 'unconfirmed';
      let errorCode;
      try {
        const response = await fetch(base + '/transfers', {
          method: 'POST',
          signal: AbortSignal.timeout(10000),
          headers: { Authorization: auth, 'Content-Type': 'application/json', 'Idempotency-Key': request.key },
          body: JSON.stringify({
            sourceAccountId: request.source.id,
            destinationAccountNumber: request.destination.number,
            amount: String(fixtures.transferAmount),
          }),
        });
        const body = await response.text();
        status = String(response.status);
        if (response.status >= 400) {
          try {
            errorCode = JSON.parse(body).error?.code || 'UNSPECIFIED';
          } catch {
            errorCode = 'INVALID_RESPONSE';
          }
        }
      } catch (error) {
        errorCode = error.name;
      }
      const elapsed = performance.now() - startedAt;
      times.push(elapsed);
      request.outcome = status === '201' ? 'accepted' : status === 'unconfirmed' ? 'unconfirmed' : 'rejected';
      if (request.outcome === 'accepted') acceptedTimes.push(elapsed);
      requests.set(request.key, request);
      statuses[status] = (statuses[status] || 0) + 1;
      if (errorCode) errorCodes[errorCode] = (errorCodes[errorCode] || 0) + 1;
    }
  }

  let elapsedSeconds;
  try {
    await Promise.all(Array.from({ length: clients }, (_, index) => worker(index)));
    elapsedSeconds = (performance.now() - started) / 1000;
  } finally {
    sampling = false;
    await samples;
  }
  if (samplingError) throw samplingError;
  assert.ok(sample.connections > 0, 'PostgreSQL never observed the benchmark API connection: ' + JSON.stringify({ statuses, errorCodes }));
  times.sort((a, b) => a - b);
  acceptedTimes.sort((a, b) => a - b);
  return {
    requests,
    metrics: {
      requests: times.length,
      accepted: acceptedTimes.length,
      elapsedSeconds,
      successfulPerSecond: acceptedTimes.length / elapsedSeconds,
      p95Ms: percentile(times, 0.95),
      successfulP95Ms: percentile(acceptedTimes, 0.95),
      statuses,
      errorCodes,
      postgresLockSamples: sample,
    },
  };
}

async function runScenario(profile, scenario, clients, seconds, db, sampler) {
  let fixture;
  let warmupFixture;
  let server;
  try {
    warmupFixture = await fixtures.seed(db);
    const applicationName = 'phase2-' + randomUUID();
    server = await start(profile, applicationName);
    await load(server.base, warmupFixture, scenario, clients, 1, sampler, applicationName);
    fixture = await fixtures.seed(db);
    const { requests, metrics } = await load(server.base, fixture, scenario, clients, seconds, sampler, applicationName);
    await stop(server.child);
    return { ...metrics, reconciliation: await fixtures.reconcile(db, fixture, requests) };
  } finally {
    if (server) await stop(server.child);
    await fixtures.cleanup(db, fixture);
    await fixtures.cleanup(db, warmupFixture);
  }
}

async function main() {
  assert.ok(['postgres:', 'postgresql:'].includes(databaseUrl.protocol) &&
    decodeURIComponent(databaseUrl.pathname).endsWith('_test'), 'Set DATABASE_URL to a dedicated PostgreSQL *_test database');
  const rounds = integer(process.env.TRANSFER_ROUNDS || 3, 'TRANSFER_ROUNDS', 20);
  const seconds = integer(process.env.TRANSFER_SECONDS || 10, 'TRANSFER_SECONDS', 120);
  const concurrency = [...new Set((process.env.TRANSFER_CLIENTS || '10,50').split(',')
    .map(value => integer(value, 'TRANSFER_CLIENTS', 256)))];
  const commit = git('rev-parse', 'HEAD');
  assert.equal(git('status', '--porcelain', '--untracked-files=no'), '', 'Commit tracked changes before measuring');
  const lockHash = createHash('sha256').update(fs.readFileSync(path.join(root, 'package-lock.json'))).digest('hex');
  const baselineDist = baseline.dist;
  const provenance = JSON.parse(fs.readFileSync(path.join(root, baselineDist, 'provenance.json'), 'utf8'));
  assert.deepEqual(provenance, { commit: baseline.ref, lockHash, node: process.version }, 'Rebuild the baseline using npm run phase2:transfer:baseline');
  const profiles = [
    { name: 'step02', dist: baselineDist, commit: baseline.ref, admission: 'off' },
    { name: 'submission', dist: 'dist', commit, admission: 'off' },
    { name: 'submission-account', dist: 'dist', commit, admission: 'account' },
  ];
  const db = new Client({ connectionString: databaseUrl.href });
  const sampler = new Client({ connectionString: databaseUrl.href, query_timeout: 2000 });
  try {
    await db.connect();
    await sampler.connect();
    const { rows: [postgres] } = await db.query('SHOW server_version');
    const result = {
      schemaVersion: 1, commit, lockHash, baseline: baseline.ref, node: process.version,
      postgres: postgres.server_version, platform: process.platform, cpu: os.cpus()[0]?.model,
      logicalCpus: os.availableParallelism(), totalMemoryBytes: os.totalmem(),
      startedAt: new Date().toISOString(), rounds, seconds, concurrency, profiles, measurements: [],
    };
    fs.mkdirSync(output, { recursive: true });
    for (let round = 0; round < rounds; round++) {
      const order = profiles.slice(round % profiles.length).concat(profiles.slice(0, round % profiles.length));
      for (const scenario of ['hot', 'spread']) {
        for (const clients of concurrency) {
          for (const profile of order) {
            const metrics = await runScenario(profile, scenario, clients, seconds, db, sampler);
            const measurement = { round: round + 1, profile: profile.name, scenario, clients, ...metrics };
            result.measurements.push(measurement);
            console.log(JSON.stringify(measurement));
          }
        }
      }
    }
    fs.writeFileSync(path.join(output, 'raw.json'), JSON.stringify(result, null, 2) + '\n');
  } finally {
    await Promise.all([db.end(), sampler.end()]);
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
