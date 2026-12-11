// Benchmark/operator child process. Metrics travel over IPC, never an HTTP route.
require('reflect-metadata');
const path = require('node:path');
const dist = path.resolve(process.argv[2] || path.join(__dirname, '../../dist'));
const { createApplication } = require(path.join(dist, 'bootstrap.js'));
const { MoneyMovementTelemetry } = require(path.join(dist, 'common/observability/money-movement-telemetry.js'));

async function main() {
  if (!process.send) throw new Error('Start diagnostic-server with child_process.fork() and IPC enabled');
  const app = await createApplication();
  let closing = false;
  const send = message => { if (process.connected) process.send(message); };
  const close = async () => {
    if (closing) return;
    closing = true;
    await app.close();
  };
  process.on('disconnect', () => {
    close().catch(error => { console.error(error); process.exitCode = 1; });
  });
  try {
    if (!process.connected) { await close(); return; }
    const telemetry = app.get(MoneyMovementTelemetry);
    await app.listen(Number(process.env.PORT || 3318), '127.0.0.1');
    if (!process.connected) { await close(); return; }
    process.on('message', message => {
      if (!message || closing) return;
      const { id, command } = message;
      if (command === 'snapshot') send({ id, snapshot: telemetry.snapshot() });
      else if (command === 'reset') {
        telemetry.reset();
        send({ id, reset: true });
      } else if (command === 'close') {
        close().then(() => {
          send({ id, closed: true });
          if (process.connected) process.disconnect();
        }).catch(error => {
          console.error(error);
          process.exitCode = 1;
          if (process.connected) process.disconnect();
        });
      } else send({ id, error: 'UNKNOWN_COMMAND' });
    });
    send({ ready: true, url: await app.getUrl() });
  } catch (error) {
    await close();
    throw error;
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; if (process.connected) process.disconnect(); });
