import { test } from 'vitest';
import assert from 'node:assert/strict';
import { readReplayScriptMetadata } from '../script.ts';

test('readReplayScriptMetadata extracts timeout and retries from context header', () => {
  const metadata = readReplayScriptMetadata(
    'context platform=ios timeout=45000\ncontext retries=2 device="iPhone 17"\nopen "Demo"\n',
  );

  assert.equal(metadata.platform, 'ios');
  assert.equal(metadata.timeoutMs, 45000);
  assert.equal(metadata.retries, 2);
});

test('readReplayScriptMetadata accepts one positive step timeout in milliseconds', () => {
  const script = 'context timeout=8000 stepTimeout=1500\nwait 100';
  assert.deepEqual(readReplayScriptMetadata(script), { timeoutMs: 8000, stepTimeoutMs: 1500 });
  for (const value of ['', '0', '-1', '1.5', '100ms', '2147483648', '2 stepTimeout=2']) {
    assert.throws(() => readReplayScriptMetadata(`context stepTimeout=${value}`), {
      code: 'INVALID_ARGS',
    });
  }
});

test('readReplayScriptMetadata rejects duplicate metadata keys in context header', () => {
  assert.throws(
    () =>
      readReplayScriptMetadata(
        'context platform=ios timeout=45000\ncontext platform=ios retries=2\nopen "Demo"\n',
      ),
    { code: 'INVALID_ARGS', message: /Duplicate replay test metadata "platform"/ },
  );
});

test('readReplayScriptMetadata rejects conflicting metadata keys in context header', () => {
  assert.throws(
    () =>
      readReplayScriptMetadata(
        'context platform=ios timeout=45000\ncontext retries=2 timeout=5000\nopen "Demo"\n',
      ),
    { code: 'INVALID_ARGS', message: /Conflicting replay test metadata "timeoutMs"/ },
  );
});
