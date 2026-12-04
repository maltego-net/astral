// npm run eval:memory (6.4, не в CI): 40 синтетических записей + 30 запросов ru/de/en → recall@5 поиска памяти
// (тот же ранг, что у блока Memory и recall). Цель ≥ 0.85; ниже — отчёт и вопрос владельцу про локальные эмбеддинги.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from '../src/db.ts';
import { memoryService } from '../src/memory/service.ts';
import { loadAgents, loadZones } from '../src/personas.ts';

const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const agents = loadAgents(REPO);
const db = openDb(':memory:');
const mem = memoryService({
  db, store: null, mode: () => 'normal', zones: loadZones(path.resolve(REPO)), persona: (id) => agents.get(id as never)?.persona, agentIds: [...agents.keys()],
  broadcast: () => {}, notify: () => {}, tz: () => 'Europe/Berlin',
});

const RECORDS: [id: string, type: 'preference' | 'decision' | 'fact' | 'episode', text: string][] = [
  ['m-r00001', 'preference', 'Предпочитает pnpm, не npm, в JS-проектах'],
  ['m-r00002', 'preference', 'Prefers TypeScript strict mode in every package'],
  ['m-r00003', 'preference', 'Mag kurze Commit-Nachrichten auf Englisch'],
  ['m-r00004', 'preference', 'Не любит, когда агенты пишут длинные отчёты — хочет коротко'],
  ['m-r00005', 'preference', 'Prefers dark mode and monochrome UI without emoji'],
  ['m-r00006', 'preference', 'Тесты пишутся только там, где ошибку не видно глазами'],
  ['m-r00007', 'decision', 'Kityz: node:sqlite вместо better-sqlite3 — меньше нативных зависимостей'],
  ['m-r00008', 'decision', 'Web app is built with Vite and React 19, no Next.js'],
  ['m-r00009', 'decision', 'Robot browser runs only on the server under its own user'],
  ['m-r00010', 'decision', 'Vault ist die Wahrheit, die Datenbank nur ein Index'],
  ['m-r00011', 'decision', 'Голос распознаётся локально через whisper.cpp, без облака'],
  ['m-r00012', 'decision', 'Deploys go through scripts/deploy/update.sh, never by hand'],
  ['m-r00013', 'fact', 'The home server runs Ubuntu 24.04 with 8 GB RAM'],
  ['m-r00014', 'fact', 'Владелец живёт в Берлине, часовой пояс Europe/Berlin'],
  ['m-r00015', 'fact', 'Der Besitzer arbeitet in Teilzeit und besucht abends einen Kurs'],
  ['m-r00016', 'fact', 'The orchestrator listens on 127.0.0.1:7420 behind tailscale serve'],
  ['m-r00017', 'fact', 'Кошек зовут Lead, Sec и Life'],
  ['m-r00018', 'fact', 'Obsidian vault is synced with git on the server'],
  ['m-r00019', 'fact', 'Lint runs with biome, formatting with prettier'],
  ['m-r00020', 'fact', 'Выписки из банка приходят в CSV'],
  ['m-r00021', 'fact', 'Die Kurstermine kommen als iCal-Abo'],
  ['m-r00022', 'fact', 'The runner on the PC uses WSL with a separate kityz distro'],
  ['m-r00023', 'fact', 'Сервер доступен только из tailnet, порты наружу закрыты'],
  ['m-r00024', 'fact', 'Brief is sent at 07:30 on weekdays and 09:00 on weekends'],
  ['m-r00025', 'fact', 'Desktop island is a Tauri app with a global hotkey'],
  ['m-r00026', 'episode', '2026-10-10 Деплой упал: не хватило места на /var, почистил journald'],
  ['m-r00027', 'episode', '2026-10-08 The calendar import broke on a DST change and was fixed'],
  ['m-r00028', 'episode', '2026-10-05 Flaky test in runner.test.ts under full parallel load'],
  ['m-r00029', 'episode', '2026-10-03 Gitleaks blocked a commit with a fake API key in a fixture'],
  ['m-r00030', 'episode', '2026-09-30 WhatsApp Web selectors changed, snapshot refused until fixed'],
  ['m-r00031', 'fact', 'Lead plans epics, Dev writes code, Mia designs'],
  ['m-r00032', 'preference', 'Hält Meetings lieber am Nachmittag'],
  ['m-r00033', 'preference', 'Не пьёт чай после 18:00'],
  ['m-r00034', 'fact', 'Weekly review is generated on Sunday at 18:00'],
  ['m-r00035', 'decision', 'Миграции БД на сервер — только после бэкапа и согласия владельца'],
  ['m-r00036', 'fact', 'Push notifications use VAPID web push, quiet hours are off'],
  ['m-r00037', 'preference', 'Prefers German for reports and English for the UI'],
  ['m-r00038', 'fact', 'Money is tracked in cents, the Excel file stays the owner\'s'],
  ['m-r00039', 'decision', 'Ein Commit pro Schritt, Push direkt danach'],
  ['m-r00040', 'fact', 'The app token lives only in .env and the phone\'s local storage'],
];
const QUERIES: [q: string, expect: string][] = [
  ['Создай новый проект на Vite и поставь зависимости через pnpm', 'm-r00001'],
  ['Set up tsconfig for the new package', 'm-r00002'],
  ['Schreib eine Commit-Nachricht für den Fix', 'm-r00003'],
  ['Напиши отчёт о проделанной работе', 'm-r00004'],
  ['Redesign the settings screen, keep it monochrome', 'm-r00005'],
  ['Нужно ли писать тесты для этой формы?', 'm-r00006'],
  ['Which sqlite library do we use?', 'm-r00007'],
  ['Add a new page to the React web app', 'm-r00008'],
  ['Wo läuft der Robot-Browser?', 'm-r00009'],
  ['Die Datenbank ist inkonsistent mit dem Vault — was gilt?', 'm-r00010'],
  ['Улучши распознавание голоса', 'm-r00011'],
  ['Deploy the new version to the server', 'm-r00012'],
  ['How much RAM does the server have?', 'm-r00013'],
  ['Какой часовой пояс у владельца?', 'm-r00014'],
  ['Plane meine Woche zwischen Kurs und Arbeit', 'm-r00015'],
  ['Why does the orchestrator not answer on port 7420?', 'm-r00016'],
  ['Как зовут кошек?', 'm-r00017'],
  ['Vault sync conflict after git pull', 'm-r00018'],
  ['Fix the lint errors', 'm-r00019'],
  ['Импортируй выписку из банка', 'm-r00020'],
  ['Die Kurstermine fehlen im Kalender', 'm-r00021'],
  ['The runner cannot see the repo in WSL', 'm-r00022'],
  ['Почему деплой упал на сервере?', 'm-r00026'],
  ['Calendar times are wrong after the clock change', 'm-r00027'],
  ['runner.test.ts failed again', 'm-r00028'],
  ['Gitleaks blocks my commit', 'm-r00029'],
  ['WhatsApp snapshot is refused', 'm-r00030'],
  ['Когда лучше поставить встречу — после обеда?', 'm-r00032'],
  ['Можно ли применить миграцию на сервере?', 'm-r00035'],
  ['Where is the app token stored?', 'm-r00040'],
];

const now = new Date().toISOString();
for (const [id, type, text] of RECORDS)
  db.memory.insert({
    id, scope: 'dev', type, text, about: 'me', importance: 2, expiresAt: null, source: 'me', sourceJob: null, sourceTask: null, trust: 'direct', status: 'active',
    supersedes: null, pinned: false, editedByMe: false, inVault: false, noticed: true, tags: [], hash: mem.hash(text), vaultHash: '', createdAt: now,
  });
let hits = 0;
const misses: string[] = [];
for (const [q, want] of QUERIES) {
  const top = mem.rank(['dev', 'team'], q).slice(0, 5).map((r) => r.item.id);
  if (top.includes(want)) hits++;
  else misses.push(`  ✗ ${q}\n      want ${want}: ${RECORDS.find((r) => r[0] === want)![2]}\n      got  ${top.map((id) => RECORDS.find((r) => r[0] === id)?.[2].slice(0, 50)).join(' | ') || '—'}`);
}
const r5 = hits / QUERIES.length;
console.log(`recall@5 = ${r5.toFixed(2)} (${hits}/${QUERIES.length}), target ≥ 0.85`);
if (misses.length) console.log(`misses:\n${misses.join('\n')}`);
if (r5 < 0.85) console.log('Below target: ask the owner about local embeddings (do not add them without a decision).');
