// browserd (6.2): робот-браузер на сервере. Запуск — systemd-юнит kityz-browserd (пользователь kityz-browser).
//   BROWSERD_SOCKET  — unix-сокет (по умолчанию /run/kityz-browser/browserd.sock)
//   BROWSERD_PROFILE — профиль Chromium с моими логинами (по умолчанию /var/lib/kityz-browser/profile, 0700)
//   KITYZ_CONFIG     — папка config репо (профили сайтов, словарь финальных слов)
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSites, loadWords } from './config.ts';
import { Robot } from './robot.ts';
import { serve } from './server.ts';

const configDir = process.env.KITYZ_CONFIG ?? fileURLToPath(new URL('../../../config/', import.meta.url));
const socket = process.env.BROWSERD_SOCKET ?? '/run/kityz-browser/browserd.sock';
const profileDir = process.env.BROWSERD_PROFILE ?? '/var/lib/kityz-browser/profile';
const log = (m: string) => console.log(`browserd: ${m}`);

const robot = new Robot({ profileDir: path.resolve(profileDir), sites: loadSites(configDir), words: loadWords(configDir), log });
await robot.start();
await serve(robot, socket, log);
log(`listening on ${socket}`);
const stop = () => void robot.stop().finally(() => process.exit(0));
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
