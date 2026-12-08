import test from 'node:test';
import assert from 'node:assert/strict';
import { SLWS } from '../slws.js';

test('compila um programa SLWS e identifica o sistema', () => {
  const program = SLWS.compile('SYSTEM TestSystem\nFUNCTION Main\nEND\nSTART Main\n');
  assert.equal(program.system, 'TestSystem');
});

test('executa o programa de exemplo', async () => {
  const result = await SLWS.run('SYSTEM TestSystem\nFUNCTION Main\n PRINT "ok"\nEND\nSTART Main\n');
  assert.deepEqual(result.output, ['ok']);
});
