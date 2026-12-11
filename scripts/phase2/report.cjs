const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '../..');
const dir = path.resolve(root, process.env.OUTPUT || 'docs/performance/phase2/results');

const runs = JSON.parse(fs.readFileSync(path.join(dir, 'runs.json'), 'utf8'));
const env = JSON.parse(fs.readFileSync(path.join(dir, 'environment.json'), 'utf8'));
const scenarios = [...new Set(runs.map((r) => r.scenario))];

const median = (xs) => {
  const sorted = [...xs].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
};
const num = (n) => n.toFixed(2);

const summary = scenarios.map((scenario) => {
  const summarize = (variant) => {
    const rows = runs.filter((r) => r.scenario === scenario && r.variant === variant);
    if (rows.length !== env.rounds) {
      throw new Error(`Incomplete runs for ${scenario}/${variant}: expected ${env.rounds}, got ${rows.length}`);
    }
    return {
      rounds: rows.length,
      p50: median(rows.map((r) => r.p50)),
      p95: median(rows.map((r) => r.p95)),
      p99: median(rows.map((r) => r.p99)),
      rps: median(rows.map((r) => r.successRps)),
      p95Min: Math.min(...rows.map((r) => r.p95)),
      p95Max: Math.max(...rows.map((r) => r.p95)),
      requests: rows.reduce((n, r) => n + r.requests, 0),
      errors: rows.reduce((n, r) => n + r.requests - r.successes, 0),
    };
  };

  const baseline = summarize('baseline');
  const improved = summarize('improved');
  return {
    scenario,
    baseline,
    improved,
    p95ReductionPercent: 100 * (1 - improved.p95 / baseline.p95),
    throughputIncreasePercent: 100 * (improved.rps / baseline.rps - 1),
  };
});

fs.writeFileSync(path.join(dir, 'summary.json'), JSON.stringify(summary, null, 2));

const table = summary
  .map(
    (s) =>
      `| ${s.scenario} | ${num(s.baseline.p95)} | ${num(s.improved.p95)} | ${num(s.p95ReductionPercent)}% | ${num(s.baseline.rps)} | ${num(s.improved.rps)} | ${num(s.throughputIncreasePercent)}% |`,
  )
  .join('\n');

const rangeTable = summary
  .map(
    (s) =>
      `| ${s.scenario} | ${num(s.baseline.p95Min)}–${num(s.baseline.p95Max)} | ${num(s.improved.p95Min)}–${num(s.improved.p95Max)} |`,
  )
  .join('\n');

const errorTable = summary
  .map((s) => `| ${s.scenario} | ${s.baseline.errors}/${s.baseline.requests} | ${s.improved.errors}/${s.improved.requests} |`)
  .join('\n');

const pgPlan = (name) => JSON.parse(fs.readFileSync(path.join(dir, `plan-${name}.json`), 'utf8'))[0]['QUERY PLAN'][0];
const offsetPlan = pgPlan('offset');
const seekPlan = pgPlan('seek');

const report = `# Đánh giá truy vấn lịch sử trang sâu — SA_BankAccount (Bước 10)

## Điều kiện thử và môi trường

- Môi trường chạy: **${env.location}** (${env.platform} ${env.release}).
- Commit gốc (OFFSET): \`${env.baselineCommit}\`.
- Commit cải tiến (cursor): \`${env.improvedCommit}\`.
- Thời điểm bắt đầu (UTC): ${env.timestamp}.
- CPU: ${env.cpu.trim()}, ${env.logicalCpus} luồng logic; RAM ${(env.ramBytes / 1073741824).toFixed(1)} GiB.
- Runtime: Node ${env.node}; ${env.postgres}.
- Quy ước đo: ${env.protocol}
- Số lượt lặp: ${env.rounds} lượt × ${env.seconds} giây (sau 2 giây warm-up); kích thước dữ liệu: ${env.historySizes.join(', ')} bản ghi.

## Lệnh tái lập

\`\`\`bash
# 1. Dựng và build bản gốc tại c347c92
npm run phase2:baseline

# 2. Build bản cải tiến hiện tại
npm run build

# 3. Chạy đo OFFSET vs cursor trên DB *_test (ví dụ: PHASE2_DATABASE_URL=..._test)
npm run phase2:benchmark

# 4. Tổng hợp số liệu và xuất báo cáo
npm run phase2:report
\`\`\`

## Kết quả so sánh OFFSET vs Cursor (trung vị ${env.rounds} lượt)

| Kịch bản | p95 gốc (ms) | p95 mới (ms) | Giảm p95 | Gốc (thành công/s) | Mới (thành công/s) | Tăng thông lượng |
|---|---:|---:|---:|---:|---:|---:|
${table}

### Độ dao động p95 và tỷ lệ lỗi

| Kịch bản | Khoảng p95 gốc (ms) | Khoảng p95 mới (ms) |
|---|---:|---:|
${rangeTable}

| Kịch bản | Lỗi / request gốc | Lỗi / request mới |
|---|---:|---:|
${errorTable}

## Bằng chứng ở PostgreSQL — EXPLAIN (ANALYZE, BUFFERS)

Đo trực tiếp trên cùng trang sâu (80% dữ liệu) của tài khoản lớn nhất (${Math.max(...env.historySizes).toLocaleString('en-US')} bản ghi), không kèm \`COUNT(*)\`:

- **OFFSET**: execution time \`${offsetPlan['Execution Time']} ms\`, shared-buffer hits \`${offsetPlan.Plan['Shared Hit Blocks']}\`.
- **Seek (cursor)**: execution time \`${seekPlan['Execution Time']} ms\`, shared-buffer hits \`${seekPlan.Plan['Shared Hit Blocks']}\`, shared-buffer reads \`${seekPlan.Plan['Shared Read Blocks']}\`.

## Giới hạn khi diễn giải

- API cursor mới (\`/transactions/feed\`) chỉ phục vụ duyệt tuần tự nên bỏ \`COUNT(*)\` và không trả tổng số bản ghi (\`total\`), trong khi API cũ (\`/transactions\`) tính cả \`total\`.
- API, PostgreSQL và bộ tạo tải chạy trên cùng máy; không đo lưu lượng đăng nhập (JWT token được ký trước).
- Dữ liệu lịch sử được sinh tổng hợp bằng \`generate_series\` và mỗi lượt đo kéo dài ${env.seconds} giây, nên kết quả chỉ đại diện cho kịch bản và cấu hình đã đo, không suy rộng thành tải tối đa hay cam kết SLA production.

Dữ liệu thô: [runs.json](results/runs.json), [environment.json](results/environment.json), [summary.json](results/summary.json), [plan-offset.json](results/plan-offset.json), [plan-seek.json](results/plan-seek.json).
`;

fs.writeFileSync(path.join(dir, '../REPORT.md'), report);
console.table(
  summary.map((s) => ({
    scenario: s.scenario,
    oldP95: num(s.baseline.p95),
    newP95: num(s.improved.p95),
    p95Reduction: `${num(s.p95ReductionPercent)}%`,
    rpsGain: `${num(s.throughputIncreasePercent)}%`,
  })),
);
