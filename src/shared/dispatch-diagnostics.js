const diagnosticWindowMilliseconds = 60_000;
const maximumTrackedDiagnostics = 5000;
const lastDiagnosticAt = new Map();

function shouldEmit(event, throttleKey) {
  const now = Date.now();
  const key = `${event}:${throttleKey}`;
  const lastEmittedAt = lastDiagnosticAt.get(key);
  if (
    lastEmittedAt !== undefined
    && now - lastEmittedAt < diagnosticWindowMilliseconds
  ) {
    return false;
  }

  for (const [trackedKey, emittedAt] of lastDiagnosticAt) {
    if (now - emittedAt >= diagnosticWindowMilliseconds) {
      lastDiagnosticAt.delete(trackedKey);
    }
  }
  if (lastDiagnosticAt.size >= maximumTrackedDiagnostics) {
    const oldestKey = lastDiagnosticAt.keys().next().value;
    if (oldestKey !== undefined) {
      lastDiagnosticAt.delete(oldestKey);
    }
  }

  lastDiagnosticAt.set(key, now);
  return true;
}

export function logDispatchDiagnostic(event, fields = {}, options = {}) {
  try {
    if (
      options.throttleKey
      && !shouldEmit(event, options.throttleKey)
    ) {
      return;
    }

    const serialized = JSON.stringify({
      timestamp: new Date().toISOString(),
      ...fields,
      event,
    });
    if (typeof serialized !== 'string') {
      return;
    }

    const write = options.level === 'error' ? console.error : console.info;
    write(serialized);
  } catch {
    // Diagnostics are best-effort and must never affect application behavior.
  }
}

export function dispatchErrorCode(error) {
  try {
    if (typeof error?.code === 'string') {
      return error.code;
    }
    if (typeof error?.name === 'string') {
      return error.name;
    }
  } catch {
    return 'UNKNOWN';
  }
  return 'UNKNOWN';
}
