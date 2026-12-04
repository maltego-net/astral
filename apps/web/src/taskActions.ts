// Действия над задачей: одни и те же на доске, на экране задачи и на Home (ревью: принять / вернуть).
import type { TaskStatus } from '@kityz/core';
import { api, type Task } from './api.ts';

export function useTaskActions(onError: (e: string | null) => void) {
  const act = (p: Promise<unknown>) => p.then(() => onError(null), (e: Error) => onError(e.message));
  return {
    move: (t: Task, status: TaskStatus) => act(api(`/tasks/${t.id}`, { method: 'PATCH', body: { status } })),
    run: (t: Task) => act(api(`/tasks/${t.id}/run`, { method: 'POST' })),
    accept: (t: Task) => act(api(`/tasks/${t.id}`, { method: 'PATCH', body: { status: 'done' } })),
    push: (t: Task) => act(api(`/tasks/${t.id}/push`, { method: 'POST' })),
    giveBack: (t: Task) => {
      const comment = prompt('What should change? The comment goes to the agent.')?.trim();
      if (comment) void act(api(`/tasks/${t.id}/return`, { method: 'POST', body: { comment } }));
    },
  };
}
export type TaskActions = ReturnType<typeof useTaskActions>;
