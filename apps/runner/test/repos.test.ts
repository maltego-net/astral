// Список репозиториев в hello: корень-репо как есть, иначе подпапки с .git; без них — сам корень.
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { reposIn } from '../src/job.ts';

describe('репозитории в корнях', () => {
  it('корень-репо, репо на уровень ниже, пустой корень', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kityz-repos-'));
    const own = path.join(tmp, 'kityz');
    const src = path.join(tmp, 'src');
    const empty = path.join(tmp, 'empty');
    for (const d of [path.join(own, '.git'), path.join(src, 'website', '.git'), path.join(src, 'astral', '.git'), path.join(src, 'notes'), empty]) fs.mkdirSync(d, { recursive: true });
    expect(await reposIn([own, src, empty])).toEqual([own, path.join(src, 'astral'), path.join(src, 'website'), empty]);
  });
});
