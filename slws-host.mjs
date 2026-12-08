import { SLWS, SLWSError } from './slws.js';

// Language-neutral JSON bridge. One JSON request is read from stdin; one response is written to stdout.
let input = '';
for await (const chunk of process.stdin) input += chunk;

try {
  const request = JSON.parse(input || '{}');
  if (request.op !== 'run' || typeof request.source !== 'string') {
    throw new SLWSError("Expected { op: 'run', source: string }", { code: 'SLWS_BRIDGE_REQUEST_ERROR' });
  }
  const result = await SLWS.run(request.source, request.options || {});
  process.stdout.write(JSON.stringify({ ok: true, result }));
} catch (error) {
  const normalized = error instanceof SLWSError
    ? error
    : new SLWSError(error?.message || String(error), { code: 'SLWS_BRIDGE_ERROR' });
  process.stdout.write(JSON.stringify({ ok: false, error: normalized.toJSON() }));
  process.exitCode = 1;
}
