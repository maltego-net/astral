// Заглушка whisper-cli для тестов (6.1): пишет <of>.json как настоящий -oj; язык и текст — из имени модели.
import fs from 'node:fs';
const a = process.argv.slice(2);
const arg = (k) => a[a.indexOf(k) + 1];
if (!fs.existsSync(arg('-f'))) process.exit(2);
if (arg('-m').includes('slow')) await new Promise((r) => setTimeout(r, 5_000));
if (arg('-m').includes('crash')) process.exit(3);
fs.writeFileSync(`${arg('-of')}.json`, JSON.stringify({ result: { language: 'ru' }, transcription: [{ text: ' напомни завтра в девять' }, { text: ' позвонить в банк' }] }));
