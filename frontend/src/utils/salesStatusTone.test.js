import { test } from 'node:test';
import assert from 'node:assert/strict';
import { salesStatusTone } from './salesStatusTone.js';

test('sales badge tones handle supported display aliases and unknown values', () => {
  for (const [label, tone] of [
    ['Booked', 'active'], [' PAID ', 'active'], ['Partially-Paid', 'pending'],
    ['follow_up', 'pending'], ['Overdue', 'danger'], ['Draft', 'neutral'],
    ['Cancelled', 'neutral'], ['Website Enquiry', 'info'], [null, 'info']
  ]) {
    assert.equal(salesStatusTone(label), tone);
  }
});
