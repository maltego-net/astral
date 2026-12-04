// Профили сайтов и словарь финальных слов робот-браузера: config/browser-sites/*.yaml, config/browser-commit-words.yaml.
import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';
import { CommitWords, SiteProfile } from '@kityz/core';

export function loadSites(configDir: string): Map<string, SiteProfile> {
  const dir = path.join(configDir, 'browser-sites');
  const sites = new Map<string, SiteProfile>();
  for (const f of fs.existsSync(dir) ? fs.readdirSync(dir).filter((x) => x.endsWith('.yaml')).sort() : []) {
    const r = SiteProfile.safeParse(parse(fs.readFileSync(path.join(dir, f), 'utf8')));
    if (!r.success) throw new Error(`${path.join(dir, f)}:\n${z.prettifyError(r.error)}`);
    if (`${r.data.id}.yaml` !== f) throw new Error(`${path.join(dir, f)}: id "${r.data.id}" must match the file name`);
    sites.set(r.data.id, r.data);
  }
  return sites;
}

export function loadWords(configDir: string): CommitWords {
  const file = path.join(configDir, 'browser-commit-words.yaml');
  const r = CommitWords.safeParse(parse(fs.readFileSync(file, 'utf8')));
  if (!r.success) throw new Error(`${file}:\n${z.prettifyError(r.error)}`);
  return r.data;
}
