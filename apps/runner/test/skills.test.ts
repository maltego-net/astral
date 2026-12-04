// Библиотека навыков: раннер читает навыки Claude Code и Codex, плагины и каталоги маркетплейсов из домашней папки.
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { frontmatter, scanSkills } from '../src/skills.ts';

const put = (file: string, text: string) => (fs.mkdirSync(path.dirname(file), { recursive: true }), fs.writeFileSync(file, text));

describe('библиотека навыков', () => {
  it('шапка SKILL.md: строка, кавычки, блок >', () => {
    expect(frontmatter('---\nname: a\ndescription: "Quoted: text"\n---\nbody')).toEqual({ name: 'a', description: 'Quoted: text' });
    expect(frontmatter('---\r\nname: b\r\ndescription: >\r\n  two\r\n  lines\r\nlicense: x\r\n---\r\n')).toEqual({ name: 'b', description: 'two lines' });
    expect(frontmatter('no header')).toEqual({});
  });

  it('навыки, плагины с их навыками, включённость, каталог маркетплейса; мусор пропускается', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kityz-skills-'));
    const c = path.join(home, '.claude');
    put(path.join(c, 'skills', 'graphify', 'SKILL.md'), '---\nname: graphify\ndescription: Knowledge graph\n---\n');
    fs.mkdirSync(path.join(c, 'skills', 'not-a-skill'), { recursive: true });
    put(path.join(home, '.codex', 'skills', 'humanizer', 'SKILL.md'), '---\nname: humanizer\ndescription: >\n  Remove AI tells\n---\n');
    const plug = path.join(c, 'plugins', 'cache', 'mk', 'vercel', '1.0.0');
    put(path.join(plug, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'vercel', description: 'Deploy things', version: '1.0.0' }));
    put(path.join(plug, 'skills', 'deploy', 'SKILL.md'), '---\nname: deploy\ndescription: Deploy to Vercel\n---\n');
    put(path.join(c, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: { 'vercel@mk': [{ scope: 'user', installPath: plug, version: '1.0.0' }], 'broken@mk': [{}] } }));
    put(path.join(c, 'settings.json'), JSON.stringify({ enabledPlugins: { 'vercel@mk': true } }));
    const mk = path.join(c, 'plugins', 'marketplaces', 'mk');
    put(path.join(mk, '.claude-plugin', 'marketplace.json'), JSON.stringify({ name: 'mk', plugins: [{ name: 'vercel', description: 'Deploy things', category: 'deployment' }, { name: 'ponytail', description: 'Lazy code' }, { description: 'no name' }] }));
    put(path.join(c, 'plugins', 'known_marketplaces.json'), JSON.stringify({ mk: { installLocation: mk }, gone: { installLocation: path.join(home, 'nowhere') } }));

    const cat = await scanSkills(home);
    expect(cat.skills).toEqual([
      { name: 'graphify', description: 'Knowledge graph', engine: 'claude', source: 'personal' },
      { name: 'humanizer', description: 'Remove AI tells', engine: 'codex', source: 'personal' },
      { name: 'deploy', description: 'Deploy to Vercel', engine: 'claude', source: 'plugin vercel' },
    ]);
    expect(cat.plugins).toEqual([{ id: 'vercel@mk', name: 'vercel', marketplace: 'mk', version: '1.0.0', description: 'Deploy things', enabled: true, skills: ['deploy'] }]);
    expect(cat.marketplaces).toEqual([
      { name: 'mk', plugins: [{ name: 'vercel', description: 'Deploy things', category: 'deployment' }, { name: 'ponytail', description: 'Lazy code', category: '' }] },
      { name: 'gone', plugins: [] },
    ]);
    expect(await scanSkills(path.join(home, 'empty'))).toMatchObject({ skills: [], plugins: [], marketplaces: [] });
    // под кем раннер и его claude — для готовой команды на экране
    expect(cat.host).toMatchObject({ user: os.userInfo().username, claude: expect.stringMatching(/claude/) });
  });
});
