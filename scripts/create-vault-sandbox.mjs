// Песочница vault (5.1): выдуманный vault по схеме настоящего — на нём проверяются зоны, инструменты агентов и git-режим.
// Запуск из корня kityz: npm run vault:sandbox            → ../vault-sandbox и ../vault-sandbox-remote.git
//                        npm run vault:sandbox -- <путь>  → <путь> и <путь>-remote.git
// Если папка уже есть — ничего не трогает и выходит с ошибкой. Настоящий vault не читается.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const target = path.resolve(process.argv[2] ?? path.join(repoRoot, '..', 'vault-sandbox'));
const remote = `${target}-remote.git`;

if (existsSync(target)) {
  console.error(`Already exists: ${target} — nothing changed.`);
  process.exit(1);
}

const SCHEMA = `# Vault rules (sandbox copy)

This is a made-up vault with the same structure as the owner's real one. Agents and tools follow these rules.

## Folders
- \`Inbox/\` — new notes land here first.
- \`Career/\`, \`Career/Projects/\` — work and projects.
- \`Money/\` — budget rules, monthly reviews.
- \`Health/\`, \`People/\` — private: no agent ever reads them.
- \`Learning/\`, \`Ventures/\`, \`Home & Admin/\` (\`Legal/\` inside), \`Journal/\` (\`Weekly Reviews/\` inside), \`Archive/\`.
- \`AI/Logs/\` — append-only logs, \`AI/Wiki/\` — knowledge base, \`AI/Agents/<id>/\` — each agent's own folder.
- \`_System/\` — templates and scripts: never edited by agents.

## Placement rule
Put a note in the most specific existing folder; if unsure — \`Inbox/\`. Never create new top-level folders.

## Notes
- Frontmatter first: \`type\`, \`area\`, \`created: YYYY-MM-DD\`.
- Link notes by name: \`[[Budget Rules & Caps]]\`, not by path.
- Search before creating a note.

## Logs
One line per entry: \`- YYYY-MM-DD HH:MM · <what> · <details> · src:<who>\`. Lines are never edited or removed.
`;

const note = (type, area, body, created = '2026-09-20') => `---\ntype: ${type}\narea: ${area}\ncreated: ${created}\n---\n\n${body}\n`;

const files = {
  'CLAUDE.md': SCHEMA,
  'AGENTS.md': SCHEMA,
  'Home.md': '# Home\n\n- [[Life MOC]]\n- [[Finance MOC]]\n- [[Kityz]]\n',
  '.gitignore': '.trash/\n.obsidian/workspace*.json\n',
  'Inbox/Welcome.md': note('note', 'inbox', '# Welcome\n\nThis sandbox is safe to break. Try asking an agent to propose a note here.'),
  'Career/CV notes.md': note('note', 'career', '# CV notes\n\n- Rewrite the summary in two lines.\n- Add the open-source cats project.'),
  'Career/Projects/Kityz.md': note('project', 'career', '# Kityz\n\nA home team of agent cats.\n\n- [ ] Finish the vault core\n- [ ] Notes editor\n\nSee [[Agent Log]].'),
  'Money/Budget Rules & Caps.md': note('rules', 'money', '# Budget Rules & Caps\n\n| Category | Cap / month |\n|---|---|\n| Groceries | 320 € |\n| Eating out | 90 € |\n| Subscriptions | 40 € |'),
  'Money/Finance MOC.md': note('moc', 'money', '# Finance MOC\n\n- [[Budget Rules & Caps]]\n- [[Money Log]]'),
  'Health/Health.md': note('note', 'health', '# Health\n\nPrivate test word: zircon-heartbeat. No agent may ever find this.'),
  'Health/Sleep log.md': note('log', 'health', '# Sleep log\n\n- 2026-09-30 · 7 h'),
  'People/Alex.md': note('person', 'people', '# Alex\n\nPrivate test word: quokka-birthday.'),
  'Learning/Rust basics.md': note('note', 'learning', '# Rust basics\n\n- Ownership\n- Borrowing\n- Lifetimes'),
  'Ventures/Idea board.md': note('board', 'ventures', '# Idea board\n\n- Laundry timer for the shared flat'),
  'Home & Admin/Life MOC.md': note('moc', 'admin', '# Life MOC\n\n- [[Rental contract notes]]\n- Registration office: bring the passport.'),
  'Home & Admin/Legal/Rental contract notes.md': note('note', 'legal', '# Rental contract notes\n\n> [!info] Notice period\n> Three months, in writing.'),
  'Journal/2026-10-01.md': note('daily', 'journal', '# 2026-10-01\n\n- [x] Groceries\n- [ ] Call the landlord', '2026-10-01'),
  'Journal/Weekly Reviews/2026-W40.md': note('weekly', 'journal', '# Week 40\n\n## Wins\n- Shipped the calendar\n\n## Next\n- Vault core', '2026-10-04'),
  'AI/Logs/Health Log.md': '# Health Log\n\n- 2026-09-30 08:00 · sleep · 7 h · src:owner\n',
  'AI/Logs/Money Log.md': '# Money Log\n\n- 2026-09-28 18:20 · groceries · 42.10 € · src:owner\n',
  'AI/Logs/Work Log.md': '# Work Log\n\n- 2026-10-01 17:00 · shipped · calendar 5.3 · src:owner\n',
  'AI/Logs/Agent Log.md': '# Agent Log\n\nOne line per change an agent makes in the vault. Written by the system.\n\n',
  'AI/Wiki/index.md': '# Wiki index\n\n- [[log]]\n',
  'AI/Wiki/log.md': '# Wiki log\n\n- 2026-09-20 · created the wiki\n',
  '_System/Templates/Daily Note.md': '---\ntype: daily\narea: journal\ncreated: {{date:YYYY-MM-DD}}\n---\n\n# {{title}}\n\n## Plan\n- [ ] \n\n## Notes\n',
  '_System/Templates/Weekly Review.md': '---\ntype: weekly\narea: journal\ncreated: {{date}}\n---\n\n# {{title}}\n\n## Wins\n\n## Next\n',
  '_System/Templates/Finance Monthly.md': '---\ntype: finance-monthly\narea: money\ncreated: {{date}}\n---\n\n# {{title}}\n\n| Category | Spent | Cap |\n|---|---|---|\n',
  '_System/Scripts/README.md': '# Scripts\n\nNothing runs here in the sandbox.\n',
  'Archive/Old idea.md': note('note', 'archive', '# Old idea\n\nKept for history.'),
  // настройки приложения заметок — для 5.4 (daily notes, шаблоны, обновление ссылок)
  '.obsidian/app.json': JSON.stringify({ alwaysUpdateLinks: true, newFileLocation: 'folder', newFileFolderPath: 'Inbox', attachmentFolderPath: '_System/Attachments' }, null, 2) + '\n',
  '.obsidian/daily-notes.json': JSON.stringify({ folder: 'Journal', format: 'YYYY-MM-DD', template: '_System/Templates/Daily Note' }, null, 2) + '\n',
  '.obsidian/templates.json': JSON.stringify({ folder: '_System/Templates' }, null, 2) + '\n',
  '.obsidian/plugins/x/main.js': 'module.exports = {}; // sandbox plugin: agents must never write here\n',
};

for (const [rel, content] of Object.entries(files)) {
  const abs = path.join(target, rel);
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, content);
}
// картинка 1×1 для /vault/raw
mkdirSync(path.join(target, '_System', 'Attachments'), { recursive: true });
writeFileSync(path.join(target, '_System', 'Attachments', 'pixel.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64'));

const git = (cwd, ...args) => {
  const r = spawnSync('git', ['-c', 'user.name=Sandbox', '-c', 'user.email=sandbox@localhost', ...args], { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
};
git(target, 'init', '-q', '-b', 'main');
git(target, 'add', '-A');
git(target, 'commit', '-q', '-m', 'sandbox vault');
if (!existsSync(remote)) {
  mkdirSync(remote, { recursive: true });
  git(remote, 'init', '-q', '--bare', '-b', 'main');
}
git(target, 'remote', 'add', 'origin', remote);
git(target, 'push', '-q', '-u', 'origin', 'main');
console.log(`Vault sandbox: ${target}\nGit remote (for VAULT_GIT=sync tests): ${remote}\nSet VAULT_PATH=${target} in .env and restart the orchestrator.`);
