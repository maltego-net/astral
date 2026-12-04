// Ключ шифрования секретов в БД (ссылки календарей, 5.3): npm run secret → строка для .env.
// Смена ключа делает сохранённые ссылки нечитаемыми: календари придётся добавить заново.
import { randomBytes } from 'node:crypto';

console.log(`SECRETS_KEY=${randomBytes(32).toString('base64')}`);
