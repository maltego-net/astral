// Робот-браузер (6.2): словарь финальных слов (все слова из config), readScope из моих фраз, частные адреса.
import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { CommitWords, commitKind, commitPatterns, hostAllowed, parseReadScope, privateHost, scopeMatches, scopeStems } from '../src/index.ts';

const words = CommitWords.parse(parse(fs.readFileSync(new URL('../../../config/browser-commit-words.yaml', import.meta.url), 'utf8')));
const patterns = commitPatterns(words);

describe('финальные слова', () => {
  it('каждое слово словаря (en/de/ru) — финальное, в любом регистре и внутри фразы', () => {
    for (const [kind, langs] of Object.entries(words))
      for (const w of Object.values(langs).flat()) {
        const cap = w[0]!.toUpperCase() + w.slice(1);
        expect(commitKind(`${cap} now`, patterns), w).toBe(kind);
        expect(commitKind(`Jetzt ${w.toUpperCase()}`, patterns), w).toBe(kind);
      }
  });
  it('удаление аккаунта важнее удаления, оплата — pay', () => {
    expect(commitKind('Delete account', patterns)).toBe('delete_account');
    expect(commitKind('Удалить аккаунт', patterns)).toBe('delete_account');
    expect(commitKind('Zahlungspflichtig bestellen', patterns)).toBe('pay');
    expect(commitKind('Отправить', patterns)).toBe('send');
  });
  it('похожие, но не финальные слова', () => {
    for (const n of ['Download', 'Search', 'Posteingang', 'Facebook', 'Notebook', 'Sender', 'Bookmarks', 'Отправка', 'Chats', 'Settings', 'Удалённые'])
      expect(commitKind(n, patterns), n).toBeNull();
  });
});

describe('readScope', () => {
  it('из моих фраз', () => {
    expect(parseReadScope('Что ответил Никита?')).toEqual({ contact: 'Никита', lastN: 20 });
    expect(parseReadScope('что мне написала мама в WhatsApp')).toEqual({ contact: 'мама', lastN: 20 });
    expect(parseReadScope('прочитай переписку с Никитой, последние 10')?.lastN).toBe(10);
    expect(parseReadScope('прочитай переписку с Никитой')?.contact).toBe('Никитой');
    expect(parseReadScope('What did Anna reply?')?.contact).toBe('Anna');
    expect(parseReadScope('Was hat Jonas geschrieben?')?.contact).toBe('Jonas');
    expect(parseReadScope('show me emails from Bank')?.contact).toBe('Bank');
    expect(parseReadScope('Напиши Никите купить молоко')).toBeNull();
    expect(parseReadScope('Plan the week')).toBeNull();
  });
  it('основы слов: падежи совпадают с заголовком чата, другие имена — нет', () => {
    expect(scopeMatches(scopeStems('Никитой'), 'Никита')).toBe(true);
    expect(scopeMatches(scopeStems('маме'), 'Мама ❤️')).toBe(true);
    expect(scopeMatches(scopeStems('Анной'), 'Анна')).toBe(true);
    expect(scopeMatches(scopeStems('Никита'), 'Nikita')).toBe(false);
    expect(scopeMatches(scopeStems('Анна'), 'Андрей')).toBe(false);
    expect(scopeMatches([], 'Никита')).toBe(false);
  });
});

describe('адреса', () => {
  it('LAN, tailnet, loopback, link-local, ULA и числовые IP — частные', () => {
    for (const h of ['localhost', '127.0.0.1', '10.0.0.1', '172.16.5.4', '192.168.178.1', '100.101.102.103', '169.254.1.1', '[::1]', 'fd00::1', 'fe80::1', '::ffff:192.168.1.1', '2130706433', '0x7f000001', 'fritz.box', 'myserver.example.ts.net', 'printer.local'])
      expect(privateHost(h), h).toBe(true);
    for (const h of ['web.whatsapp.com', '157.240.1.1', '8.8.8.8', '2a03:2880::1', 'mail.google.com']) expect(privateHost(h), h).toBe(false);
  });
  it('домены профиля: сам и поддомены, не суффиксы', () => {
    expect(hostAllowed('web.whatsapp.com', ['web.whatsapp.com'])).toBe(true);
    expect(hostAllowed('static.web.whatsapp.com', ['web.whatsapp.com'])).toBe(true);
    expect(hostAllowed('evilweb.whatsapp.com', ['web.whatsapp.com'])).toBe(false);
    expect(hostAllowed('web.whatsapp.com.evil.io', ['web.whatsapp.com'])).toBe(false);
  });
});
