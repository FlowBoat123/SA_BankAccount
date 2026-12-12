const assert = require('node:assert/strict');

const ref = process.env.PHASE2_FOLLOWUP_BASELINE_REF || '20489c26f21d5ac3f694fff08ce4c4507dfaff42';
assert.match(ref, /^[0-9a-f]{40}$/, 'PHASE2_FOLLOWUP_BASELINE_REF must be a full commit SHA');

module.exports = {
  ref,
  source: '.phase2/transfer-baseline-source-' + ref,
  dist: '.phase2/transfer-baseline-dist',
};
