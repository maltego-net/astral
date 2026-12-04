// Пауза очереди и «стоп всем» — нужны строке статуса на каждом экране, поэтому отдельно от ленивого экрана System.
import { api, useApi, useLive } from './api.ts';

export function usePaused() {
  const { data, setData } = useApi<{ paused: boolean }>('/control');
  useLive((d) => d.type === 'control.updated' && setData(d.data));
  return data?.paused ?? false;
}

/** «Стоп всем» с подтверждением: отменяет бегущие запуски и ставит очередь на паузу. */
export async function stopAll() {
  if (!confirm('Stop all agents? Running jobs are cancelled and the queue is paused.')) return;
  try {
    await api('/control/stop-all', { method: 'POST' });
  } catch (e) {
    alert((e as Error).message);
  }
}
