// Заметки (5.4) поверх VaultStore: ссылки (backlinks / outgoing), переименование с обновлением ссылок, шаблоны,
// новая заметка по правилам vault и daily note. `dailyNote` — общая для приложения и брифа 5.5.
import fs from 'node:fs';
import path from 'node:path';
import { formatDate, localParts, noteName, parseLinks, renameLinkText, renderTemplate, resolveLink, type LinkTarget, type LocalParts, type TemplateLocale } from '@kityz/core';
import { mergeProps } from '@kityz/core/frontmatter';
import type { Db } from '../db.ts';
import type { VaultStore } from './store.ts';

export interface NotesConfig {
  vaultName: string;
  newFolder: string;
  attachments: string;
  templates: string;
  daily: { folder: string; format: string; template: string };
}

/** Настройки из `.obsidian/*.json` (папка новых заметок, шаблоны, daily notes); нет файла — значения по правилам vault. */
export function notesConfig(root: string, vaultName?: string): NotesConfig {
  const read = (f: string): Record<string, unknown> => {
    try {
      const v = JSON.parse(fs.readFileSync(path.join(root, '.obsidian', f), 'utf8')) as unknown;
      return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  };
  const str = (v: unknown, d: string) => (typeof v === 'string' && v.trim() ? v.trim().replace(/^\/+|\/+$/g, '') : d);
  const app = read('app.json');
  const daily = read('daily-notes.json');
  return {
    vaultName: vaultName || path.basename(root),
    newFolder: app.newFileLocation === 'root' ? '' : str(app.newFileFolderPath, 'Inbox'),
    attachments: str(app.attachmentFolderPath, '_System/Attachments'),
    templates: str(read('templates.json').folder, '_System/Templates'),
    daily: { folder: str(daily.folder, 'Journal'), format: str(daily.format, 'YYYY-MM-DD'), template: str(daily.template, '_System/Templates/Daily Note') },
  };
}

const fail = (message: string, statusCode: number, extra: object = {}) => Object.assign(new Error(message), { statusCode, ...extra });
const withMd = (p: string) => (/\.md$/i.test(p) ? p : `${p}.md`);
const today = (p: LocalParts) => formatDate('YYYY-MM-DD', p);

export function notesService(o: { store: VaultStore; db: Db; config: NotesConfig; tz: () => string; now?: () => number; locale?: () => TemplateLocale }) {
  const { store, db, config } = o;
  const now = () => localParts((o.now ?? Date.now)(), o.tz());
  const files = (): LinkTarget[] => db.vault.notes();

  /** Текст ссылки на файл: имя, если оно уникально в vault, иначе путь без `.md` (правило vault — по имени). */
  const linkText = (p: string, list: readonly LinkTarget[]) => {
    const name = noteName(p).toLowerCase();
    return list.filter((f) => noteName(f.path).toLowerCase() === name).length > 1 ? p.replace(/\.md$/i, '') : noteName(p);
  };

  /** type и area всех заметок (для выпадающих списков свойств и area новой заметки). Кэш 30 с. */
  let cache: { at: number; rows: { path: string; type?: string; area?: string }[] } | null = null;
  function scan() {
    const t = (o.now ?? Date.now)();
    if (cache && t - cache.at < 30_000) return cache.rows;
    const rows = files()
      .filter((f) => /\.md$/i.test(f.path))
      .map((f) => {
        try {
          const fm = store.read(f.path).frontmatter;
          return { path: f.path, ...(typeof fm?.type === 'string' && { type: fm.type }), ...(typeof fm?.area === 'string' && { area: fm.area }) };
        } catch {
          return { path: f.path };
        }
      });
    cache = { at: t, rows };
    return rows;
  }
  /** `area` новой заметки: самое частое значение у заметок той же верхней папки, иначе имя папки строчными. */
  function areaFor(p: string): string {
    const top = p.includes('/') ? p.split('/')[0]! : '';
    if (!top) return 'inbox';
    const count = new Map<string, number>();
    for (const r of scan()) if (r.area && r.path.startsWith(`${top}/`)) count.set(r.area, (count.get(r.area) ?? 0) + 1);
    return [...count].sort((a, b) => b[1] - a[1])[0]?.[0] ?? top.toLowerCase();
  }

  /** Заметка с таким именем уже есть (без учёта регистра, в любой папке) — путь к ней. */
  const existing = (p: string) => {
    const name = noteName(p).toLowerCase();
    return files().find((f) => noteName(f.path).toLowerCase() === name)?.path ?? null;
  };

  function create(p: string, content: string) {
    const ex = existing(p);
    if (ex) throw fail('Note exists — open it?', 409, { existing: ex });
    return store.create(p, content, 'me');
  }

  function render(template: string, title: string, parts = now()) {
    const t = store.read(withMd(template));
    return renderTemplate(t.content ?? '', { title, now: parts, locale: o.locale?.() });
  }

  /**
   * Переписать ссылки на `from` (теперь `to`) в заметках `sources`. `old` — файлы до переименования: по ним решается,
   * указывала ли ссылка на `from`; ссылки, которые и сейчас ведут на `to` (alias, тот же `[[Name]]`), не трогаются.
   */
  function relink(from: string, to: string, old: readonly LinkTarget[], cur: readonly LinkTarget[], sources: readonly string[], apply: boolean) {
    const target = linkText(to, cur);
    const updated: { path: string; links: number }[] = [];
    const failed: { path: string; error: string }[] = [];
    for (const src of sources) {
      const was = src === to ? from : src;
      const at = apply ? src : was;
      try {
        const f = store.read(at);
        if (f.content === null) continue;
        let text = f.content;
        let n = 0;
        for (const l of parseLinks(f.content).reverse()) {
          if (!l.name || resolveLink(l.name, was, old) !== from || resolveLink(l.name, src, cur) === to) continue;
          const raw = text.slice(l.start, l.end);
          const next = renameLinkText(raw, target);
          if (next !== raw) (text = text.slice(0, l.start) + next + text.slice(l.end), n++);
        }
        if (!n) continue;
        if (apply) store.write(at, text, f.hash, 'me');
        updated.push({ path: src, links: n });
      } catch (e) {
        failed.push({ path: src, error: (e as Error).message });
      }
    }
    return { updated, failed };
  }

  /** Заметки, в которых есть ссылка, разрешающаяся в `from` по списку `old`. */
  const linkingTo = (from: string, to: string, old: readonly LinkTarget[]) => [
    ...new Set(db.vault.allLinks().filter((l) => l.toName && resolveLink(l.toName, l.from === to ? from : l.from, old) === from).map((l) => (l.from === from ? to : l.from))),
  ];

  return {
    config,
    files,
    values() {
      const uniq = (k: 'type' | 'area') => [...new Set(scan().flatMap((r) => (r[k] ? [r[k]] : [])))].sort();
      return { type: uniq('type'), area: uniq('area') };
    },
    resolve: (name: string, from: string) => resolveLink(name, from, files()),
    recent: (limit = 10) => db.vault.recent(limit),

    links(p: string) {
      const list = files();
      const me = list.find((f) => f.path === p);
      const names = [noteName(p), p.replace(/\.md$/i, ''), ...(/\.md$/i.test(p) ? [`${noteName(p)}.md`] : []), ...(me?.aliases ?? [])];
      const backlinks = db.vault.linksTo(names).filter((l) => l.from !== p && resolveLink(l.toName, l.from, list) === p);
      const outgoing = db.vault.linksFrom(p).map((l) => ({ ...l, path: resolveLink(l.toName, p, list) }));
      return { backlinks, outgoing };
    },

    /** Предпросмотр «Update N links in M notes»: ничего не пишет. */
    renamePreview(from: string, to: string) {
      const old = files();
      const cur = old.map((f) => (f.path === from ? { ...f, path: to } : f));
      const r = relink(from, to, old, cur, linkingTo(from, to, old), false);
      return { links: r.updated.reduce((n, u) => n + u.links, 0), notes: r.updated.length, files: r.updated };
    },

    rename(from: string, to: string, ifHash: string) {
      if (from === to) throw fail('the new name is the same', 400);
      const old = files();
      const sources = linkingTo(from, to, old);
      const moved = store.move(from, to, ifHash, 'me');
      return { path: moved.path, hash: moved.hash, ...relink(from, to, old, files(), sources, true) };
    },

    /** Повтор для заметок, которые не обновились (конфликт): `from` уже переименован в `to`. */
    relinkRetry(from: string, to: string, paths: string[]) {
      const cur = files();
      const me = cur.find((f) => f.path === to);
      const old = [...cur.filter((f) => f.path !== to), { path: from, aliases: me?.aliases ?? [] }];
      return relink(from, to, old, cur, paths, true);
    },

    templates(): { path: string; name: string }[] {
      try {
        return store.list(config.templates).filter((e) => e.type === 'file' && /\.md$/i.test(e.name)).map((e) => ({ path: e.path, name: noteName(e.path) }));
      } catch {
        return [];
      }
    },

    /** Текст шаблона с подставленными переменными — для «Insert template» в редакторе. */
    renderTemplate: (template: string, title: string, parts?: LocalParts) => render(template, title, parts),

    /** Новая заметка: в папке новых заметок, frontmatter по правилам vault (`type: atomic`, `area` по папке, `created`). */
    newNote(title: string, folder = config.newFolder, template?: string) {
      const clean = title.trim().replace(/[\\/:*?"<>|#^[\]]/g, ' ').replace(/\s+/g, ' ').trim();
      if (!clean) throw fail('give the note a name', 400);
      const p = withMd(folder ? `${folder}/${clean}` : clean);
      const parts = now();
      const base = template ? render(template, clean, parts) : '';
      const content = mergeProps(base, { type: 'atomic', area: areaFor(p) }, { created: today(parts) });
      const r = create(p, content);
      return { path: r.path, hash: r.hash };
    },

    /** Daily note на дату `YYYY-MM-DD`: есть — открыть, нет — создать из шаблона Daily Note. */
    dailyNote(date: string, who = 'me') {
      const [y, m, d] = date.split('-').map(Number) as [number, number, number];
      const n = now();
      const parts: LocalParts = { ...n, year: y, month: m, day: d, weekday: new Date(Date.UTC(y, m - 1, d)).getUTCDay() };
      const title = formatDate(config.daily.format, parts, o.locale?.());
      const p = withMd(`${config.daily.folder}/${title}`);
      try {
        const f = store.read(p);
        return { path: f.path, hash: f.hash, created: false };
      } catch (e) {
        if ((e as { statusCode?: number }).statusCode !== 404) throw e;
      }
      let text = '';
      try {
        text = render(config.daily.template, title, parts);
      } catch {}
      const r = store.create(p, text, who);
      return { path: r.path, hash: r.hash, created: true };
    },
  };
}
export type NotesService = ReturnType<typeof notesService>;
