#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { SLWS, SLWSError } from '../slws.js';

const [command, file, ...args] = process.argv.slice(2);

if (command !== 'run' || !file) {
  process.stderr.write('Uso: slws run <arquivo.slws>\n');
  process.exitCode = 2;
} else {
  try {
    if (!file.endsWith('.slws')) throw new Error('O arquivo precisa ter a extensão .slws');
    const source = await readFile(resolve(file), 'utf8');
    const result = await SLWS.run(source);
    for (const line of result.output ?? []) process.stdout.write(String(line) + '\n');
  } catch (error) {
    const normalized = error instanceof SLWSError ? error : error;
    process.stderr.write((normalized.code ? normalized.code + ': ' : '') + normalized.message + '\n');
    process.exitCode = 1;
  }
}
