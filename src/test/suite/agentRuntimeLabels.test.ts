import * as assert from 'assert';
import { getAgentRuntimeLabel, getAgentRuntimeWorkingText } from '../../shared/agentRuntimeLabels';

suite('Agent runtime labels', () => {
  test('uses Pi engine label by default', () => {
    assert.strictEqual(getAgentRuntimeLabel(), 'Pi engine');
    assert.strictEqual(getAgentRuntimeWorkingText(), 'Pi engine is working');
    assert.strictEqual(getAgentRuntimeWorkingText({ ellipsis: true }), 'Pi engine is working...');
  });
});
