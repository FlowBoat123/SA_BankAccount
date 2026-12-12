// Build a detached, pinned source snapshot using the same installed dependencies.
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '../..');
const transfer = process.argv.includes('--transfer') ? require('./transfer-baseline.cjs') : null;
const commit = transfer?.ref || 'c347c921d77ba533cfacd8e180feccef720be013';
const source = path.join(root, transfer?.source || '.phase2/baseline-source');
const output = path.join(root, transfer?.dist || '.phase2/baseline-dist');

function run(cmd, args, cwd = root) {
  execFileSync(cmd, args, { cwd, stdio: 'inherit', windowsHide: true });
}

fs.mkdirSync(path.dirname(source), { recursive: true });
if (!fs.existsSync(source)) {
  run('git', ['worktree', 'add', '--detach', source, commit]);
}

const actual = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: source, encoding: 'utf8' }).trim();
if (actual !== commit) {
  throw new Error(`Unexpected baseline worktree revision: ${actual} (expected ${commit})`);
}

const sourceModules = path.join(source, 'node_modules');
if (!fs.existsSync(sourceModules)) {
  fs.symlinkSync(
    path.join(root, 'node_modules'),
    sourceModules,
    process.platform === 'win32' ? 'junction' : 'dir',
  );
}

run(process.execPath, [path.join(root, 'node_modules/@nestjs/cli/bin/nest.js'), 'build'], source);
run(process.execPath, [path.join(root, 'node_modules/tsc-alias/dist/bin/index.js')], source);

const outputParent = path.dirname(output);
if (fs.realpathSync(outputParent) !== fs.realpathSync(path.join(root, '.phase2')) ||
    fs.realpathSync(outputParent) !== path.join(fs.realpathSync(root), '.phase2') ||
    (fs.existsSync(output) && fs.realpathSync(output) !== path.join(fs.realpathSync(outputParent), path.basename(output)))) {
  throw new Error('Baseline output must be inside the workspace .phase2 directory');
}
fs.rmSync(output, { recursive: true, force: true });
fs.mkdirSync(output, { recursive: true });
fs.cpSync(path.join(source, 'dist'), output, { recursive: true });
const lockHash = createHash('sha256').update(fs.readFileSync(path.join(root, 'package-lock.json'))).digest('hex');
fs.writeFileSync(path.join(output, 'provenance.json'), JSON.stringify({ commit, lockHash, node: process.version }) + '\n');
console.log('Baseline built at', commit);
