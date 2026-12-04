// Пуш напрямую (6.5), когда оркестратор лежит: его некому отправить. Запускает root-сборщик kityz-health
// (`systemctl start kityz-push-direct.service`, не чаще раза в 6 ч); сам сервис — под kityz, VAPID-ключи из
// /etc/kityz/orchestrator.env, подписки — из БД (только чтение).
//   node scripts/deploy/push-direct.mjs /var/lib/kityz/kityz.db
import { DatabaseSync } from 'node:sqlite';
import webpush from 'web-push';

const file = process.argv[2];
const { VAPID_PUBLIC_KEY: pub, VAPID_PRIVATE_KEY: priv, VAPID_SUBJECT: subject } = process.env;
if (!file || !pub || !priv || !subject) {
  console.error('usage: VAPID_* in env; node push-direct.mjs <kityz.db>');
  process.exit(1);
}
const db = new DatabaseSync(file, { readOnly: true });
const subs = db.prepare('SELECT endpoint, p256dh, auth FROM push_subscriptions').all();
const payload = JSON.stringify({ title: 'Kityz is down', body: 'The orchestrator has not been running for over 5 minutes. Check the server.', tag: 'orchestrator-down', urgent: true, url: '/' });
let sent = 0;
for (const s of subs) {
  try {
    await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, payload, { TTL: 6 * 3600, urgency: 'high', vapidDetails: { subject, publicKey: pub, privateKey: priv } });
    sent++;
  } catch (e) {
    console.error(`push failed: ${e.statusCode ?? e.message} (${new URL(s.endpoint).host})`);
  }
}
console.log(`push-direct: ${sent}/${subs.length}`);
