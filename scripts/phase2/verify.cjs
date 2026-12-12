const assert = require('node:assert/strict');
const { spawnSync, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '../..');
const output = path.resolve(root, process.env.PHASE2_VERIFY_OUTPUT || '.phase2/verification');
const database = new URL(process.env.DATABASE_URL || 'postgresql://localhost/missing');
assert.ok(['postgresql:', 'postgres:'].includes(database.protocol) &&
  decodeURIComponent(database.pathname).endsWith('_test'), 'Use a dedicated PostgreSQL *_test DATABASE_URL');

const jest = 'node_modules/jest/bin/jest.js';
const prisma = 'node_modules/prisma/build/index.js';
const httpTests = fs.readdirSync(path.join(root, 'test/e2e'))
  .filter(file => file.endsWith('.e2e.cjs')).sort().map(file => 'test/e2e/' + file);
assert.ok(httpTests.length, 'No HTTP E2E tests found');

const tasks = [
  ['generate', [prisma, 'generate']],
  ['migrations', [prisma, 'migrate', 'deploy']],
  ['schema-diff', [prisma, 'migrate', 'diff', '--from-config-datasource', '--to-schema', 'prisma/schema.prisma', '--exit-code']],
  ['build', ['node_modules/@nestjs/cli/bin/nest.js', 'build']],
  ['aliases', ['node_modules/tsc-alias/dist/bin/index.js']],
  ['unit', [jest, '--runInBand']],
  ['integration', [jest, '--config', 'jest.integration.config.js', '--runInBand']],
  ['http', ['--test', '--test-concurrency=1', ...httpTests]],
  ['swagger', ['test/swagger.contract.cjs']],
];

const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
const summary = { commit, node: process.version, startedAt: new Date().toISOString(), tasks: [] };
fs.mkdirSync(output, { recursive: true });
for (const [name, args] of tasks) {
  console.log('\n[' + name + ']');
  const started = performance.now();
  const child = spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  const log = (child.stdout || '') + (child.stderr || '') + (child.error ? '\n' + child.error.stack : '');
  fs.writeFileSync(path.join(output, name + '.log'), log);
  console.log(log.trimEnd());
  summary.tasks.push({ name, status: child.status, signal: child.signal, elapsedMs: Math.round(performance.now() - started) });
  fs.writeFileSync(path.join(output, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
  if (child.status !== 0) {
    process.exitCode = child.status || 1;
    break;
  }
}
