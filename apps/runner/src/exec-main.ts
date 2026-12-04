// Точка входа kityz-exec внутри WSL-дистрибутива: раннер собирает её в /opt/kityz/exec.mjs.
import { main } from './exec.ts';

await main();
