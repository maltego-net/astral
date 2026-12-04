// Новая пара VAPID-ключей для Web Push: npm run vapid → строки для .env.
// Смена ключей обнуляет все подписки: телефоны придётся подписать заново.
import webpush from 'web-push';

const k = webpush.generateVAPIDKeys();
console.log(`VAPID_PUBLIC_KEY=${k.publicKey}\nVAPID_PRIVATE_KEY=${k.privateKey}\nVAPID_SUBJECT=mailto:you@example.com`);
