import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import {
  dispatchErrorCode,
  logDispatchDiagnostic,
} from '../src/shared/dispatch-diagnostics.js';

test('dispatch diagnostics do not throw when serialization or console output fails', () => {
  const originalInfo = console.info;
  const originalError = console.error;
  console.info = () => {
    throw new Error('console output failed');
  };
  console.error = () => {
    throw new Error('console output failed');
  };

  try {
    const circularFields = {};
    circularFields.self = circularFields;

    assert.doesNotThrow(() => (
      logDispatchDiagnostic('test.serialization_failure', circularFields)
    ));
    assert.doesNotThrow(() => (
      logDispatchDiagnostic('test.console_failure', { value: 'safe' })
    ));
    assert.doesNotThrow(() => (
      logDispatchDiagnostic(
        'test.error_console_failure',
        { value: 'safe' },
        { level: 'error' },
      )
    ));
  } finally {
    console.info = originalInfo;
    console.error = originalError;
  }
});

test('dispatch diagnostic throttling suppresses repeated events for the same key', () => {
  const originalInfo = console.info;
  const emitted = [];
  console.info = (line) => emitted.push(JSON.parse(line));

  try {
    const throttleKey = randomUUID();
    logDispatchDiagnostic(
      'test.throttled',
      { order_id: randomUUID() },
      { throttleKey },
    );
    logDispatchDiagnostic(
      'test.throttled',
      { order_id: randomUUID() },
      { throttleKey },
    );

    assert.equal(emitted.length, 1);
  } finally {
    console.info = originalInfo;
  }
});

test('dispatch error codes safely fall back when code access throws', () => {
  const error = Object.defineProperty({}, 'code', {
    get() {
      throw new Error('code getter failed');
    },
  });

  assert.equal(dispatchErrorCode(error), 'UNKNOWN');
});
