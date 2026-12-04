// Точка входа kityz-recv в дистрибутиве (/opt/kityz/kityz-recv.mjs, владелец root).
import { recvMain } from './recv.ts';

void recvMain(process.argv.slice(2));
