// Транспорт десктопа: REST и живые дельты идут через Rust (invoke / события). Токена, URL и сети в JS нет.
import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import type { Delta, Transport } from '@kityz/web/src/api.ts';

export const tauriTransport: Transport = {
  request: (method, path, body) => invoke<{ status: number; data: unknown }>('api', { method, path, body: body ?? null }),
  async live(h) {
    // Rust держит соединение сам и переподключается; здесь — подписка до первого обрыва (api.ts позовёт live снова)
    const offs: UnlistenFn[] = [];
    const stop = () => offs.splice(0).forEach((f) => f());
    offs.push(await listen<string>('ui-delta', (e) => h.message(JSON.parse(e.payload) as Delta)));
    offs.push(
      await listen<boolean>('ui-status', (e) => {
        if (e.payload) h.open();
        else (stop(), h.close());
      }),
    );
    if (await invoke<boolean>('live_start')) h.open();
  },
  authed: () => true, // есть ли токен, знает только Rust; без него запросы вернут 401 и откроются настройки
};
