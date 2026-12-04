// docs/CONFIG.md не расходится со схемами .env (6.6); каждая переменная описана в .env.example.
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
// @ts-expect-error — .mjs без типов
import { envExampleDocs, render } from '../config-doc.mjs';
import { Env as OrchestratorEnv } from '../../apps/orchestrator/src/env.ts';
import { Env as RunnerEnv } from '../../apps/runner/src/env.ts';

const ROOT = path.resolve(import.meta.dirname, '../..');

describe('docs/CONFIG.md', () => {
  it('сгенерирован из текущих схем (node scripts/config-doc.mjs)', () => {
    expect(fs.readFileSync(path.join(ROOT, 'docs/CONFIG.md'), 'utf8')).toBe(render());
  });
  it('каждая переменная схем есть в .env.example с описанием', () => {
    const docs = envExampleDocs(fs.readFileSync(path.join(ROOT, '.env.example'), 'utf8')) as Record<string, string>;
    const keys = [...Object.keys(OrchestratorEnv.shape), ...Object.keys(RunnerEnv.shape)].filter((k) => k !== 'NODE_ENV');
    expect(keys.filter((k) => !docs[k])).toEqual([]);
  });
});
