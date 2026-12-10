// Interactive operator for collecting snapshots from the API child process.
const { fork } = require('node:child_process');
const { createInterface } = require('node:readline');
const { writeFile } = require('node:fs/promises');
const { resolve, join } = require('node:path');
const { tmpdir } = require('node:os');
const output = resolve(process.argv[2] || join(tmpdir(), 'phase2-telemetry.json'));
const child = fork(join(__dirname, 'diagnostic-server.cjs'), [], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
let input;
let nextId = 0;
let closing = false;
let writes = Promise.resolve();
const commands = new Map();

child.on('message', message => {
  if (message.ready) {
    console.log(`API: ${message.url}/api/v1\nSnapshot file: ${output}\nCommands: snapshot, reset, close`);
    input = createInterface({ input: process.stdin, output: process.stdout });
    input.on('line', line => {
      const command = line.trim();
      if (!['snapshot', 'reset', 'close'].includes(command) || closing) return;
      if (command === 'close') closing = true;
      const id = ++nextId;
      commands.set(id, command);
      child.send({ id, command });
    });
    input.on('close', () => {
      if (!closing && child.connected) { closing = true; child.send({ command: 'close' }); }
    });
    return;
  }
  const command = commands.get(message.id);
  commands.delete(message.id);
  if (message.snapshot) {
    const document = { capturedAt: new Date().toISOString(), ...message.snapshot };
    writes = writes.then(() => writeFile(output, JSON.stringify(document, null, 2) + '\n'))
      .then(() => console.log(`Snapshot saved: ${output}`))
      .catch(error => { console.error(error); process.exitCode = 1; });
  } else if (message.reset) console.log('Telemetry reset.');
  else if (message.error) console.error(`${command}: ${message.error}`);
});
child.on('error', error => { console.error(error); process.exitCode = 1; input?.close(); });
child.on('exit', (code, signal) => {
  closing = true;
  input?.close();
  if (code !== 0 || signal) { console.error(`Diagnostic server exited: ${code ?? signal}`); process.exitCode = 1; }
});
process.on('SIGINT', () => {
  if (!closing && child.connected) { closing = true; child.send({ command: 'close' }); }
});
