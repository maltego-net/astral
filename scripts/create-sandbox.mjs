// Создаёт репозиторий-песочницу, где агенты тренируются, не трогая настоящие проекты.
// Запуск из корня kityz: npm run sandbox            → ../crew-sandbox (рядом с kityz)
//                        npm run sandbox -- <путь>  → в указанную папку
// Если папка уже есть — ничего не трогает и выходит с ошибкой.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const target = path.resolve(process.argv[2] ?? path.join(repoRoot, '..', 'crew-sandbox'));

if (existsSync(target)) {
  console.error(`Уже существует: ${target} — ничего не меняю.`);
  process.exit(1);
}

const files = {
  'README.md': `# crew-sandbox

Training ground for HomeCrew agents (Kevin & co). Nothing here matters — agents may break it.
Recreate from scratch: delete the folder and run \`npm run sandbox\` in the kityz repo.

- \`src/math.js\` — small utilities with known gaps (see TODOs).
- \`npm test\` — Node's built-in test runner, no dependencies.

Good first tasks for an agent:
1. Add tests for \`average()\` and fix the empty-array case.
2. Implement \`median()\` with tests.
3. Add JSDoc to every export.
`,
  '.gitignore': 'node_modules/\n.DS_Store\n',
  '.gitattributes': '* text=auto eol=lf\n',
  'package.json': JSON.stringify(
    { name: 'crew-sandbox', private: true, type: 'module', scripts: { test: 'node --test' } },
    null,
    2,
  ) + '\n',
  'src/math.js': `export function sum(values) {
  return values.reduce((acc, v) => acc + v, 0);
}

// TODO: returns NaN for an empty array — should throw a clear error instead.
export function average(values) {
  return sum(values) / values.length;
}

// TODO: median(values) — not implemented yet.
`,
  'test/math.test.js': `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sum } from '../src/math.js';

test('sum adds numbers', () => {
  assert.equal(sum([1, 2, 3]), 6);
});

test('sum of empty array is 0', () => {
  assert.equal(sum([]), 0);
});
`,
};

for (const [rel, content] of Object.entries(files)) {
  const file = path.join(target, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

const git = (...args) => {
  const r = spawnSync('git', args, { cwd: target, encoding: 'utf8' });
  if (r.status !== 0) {
    console.error(`git ${args.join(' ')} failed:\n${r.stderr}`);
    process.exit(1);
  }
};
git('init', '-b', 'main');
git('add', '-A');
git('commit', '-m', 'chore: sandbox for HomeCrew agents');

const test = spawnSync(process.execPath, ['--test'], { cwd: target, encoding: 'utf8' });
console.log(`Песочница создана: ${target}`);
console.log(test.status === 0 ? 'npm test в песочнице: OK' : `npm test в песочнице упал:\n${test.stdout}${test.stderr}`);
process.exit(test.status === 0 ? 0 : 1);
