const test = require('node:test');
const assert = require('node:assert/strict');
const { hasAssignedVenue, movementStatusForAgent } = require('./agent-movement-status');

test('an assigned venue is the source of truth for moved status', () => {
  assert.equal(hasAssignedVenue({ venue: 'Nyabihu market' }), true);
  assert.equal(movementStatusForAgent({ venue: 'Nyabihu market' }, [{ pending: true }]).status, 'MOVED');
  assert.equal(movementStatusForAgent({ venue: '  ' }, [{ successful: true }]).status, 'NOT_MOVED');
  assert.equal(movementStatusForAgent({ venue: 'N/A' }, [{ successful: true }]).status, 'NOT_MOVED');
});

test('agents without a venue are pending only while an unresolved move is pending', () => {
  assert.equal(movementStatusForAgent({ venue: null }, [{ pending: true }]).status, 'PENDING');
  assert.equal(movementStatusForAgent({ venue: '' }, [{ successful: true, pending: false }]).status, 'NOT_MOVED');
  assert.equal(movementStatusForAgent({ fieldLocation: { venue: '  ' } }, []).status, 'NOT_MOVED');
});

test('Moola Plus field venue assignments use the same rule', () => {
  assert.equal(movementStatusForAgent({ fieldLocation: { venue: 'Health centre entrance' } }, []).status, 'MOVED');
});
