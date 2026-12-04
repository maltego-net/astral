// Сессии чата (U1): скрытая задача, группы с SET NULL, поиск по названию и тексту, удаление.
import { describe, expect, it } from 'vitest';
import { openDb } from '../src/db.ts';

const setup = () => {
  const db = openDb(':memory:');
  const mk = (title: string, groupId: string | null = null) =>
    db.sessions.create({ title, groupId, engine: 'claude', model: 'sonnet', effort: 'medium' });
  return { db, mk };
};

describe('sessions db', () => {
  it('moves a group up and stops at the edge', () => {
    const db = openDb(':memory:');
    db.sessionGroups.create('A');
    const b = db.sessionGroups.create('B');
    expect(db.sessionGroups.move(b.id, -1)).toBe(true);
    expect(db.sessionGroups.list().map((g) => g.name)).toEqual(['B', 'A']);
    expect(db.sessionGroups.move(b.id, -1)).toBe(false);
  });

  it('сессия имеет скрытую задачу chat-s-<id>, её нет в доске и todos.get', () => {
    const { db, mk } = setup();
    const s = mk('Первая');
    expect(s.taskId).toBe(`chat-s-${s.id}`);
    expect(s.mode).toBe('edit');
    expect(db.tasks.get(s.taskId)).not.toBeNull();
    expect(db.todos.get(s.taskId)).toBeNull();
    expect(db.todos.remove(s.taskId)).toBe(false);
    expect(db.tasks.get(s.taskId)).not.toBeNull();
    expect(db.todos.list().some((t) => t.id === s.taskId)).toBe(false);
  });

  it('удаление группы: сессии без группы, сообщения на месте', () => {
    const { db, mk } = setup();
    const g = db.sessionGroups.create('Работа');
    const a = mk('A', g.id);
    const b = mk('B', g.id);
    db.sessions.addMessage(a.id, 'user', 'привет');
    db.sessions.addMessage(b.id, 'user', 'пока');
    db.sessionGroups.remove(g.id);
    expect(db.sessions.get(a.id)!.groupId).toBeNull();
    expect(db.sessions.get(b.id)!.groupId).toBeNull();
    expect(db.sessions.messages(a.id)).toHaveLength(1);
    expect(db.sessions.messages(b.id)).toHaveLength(1);
  });

  it('поиск «проект» находит сообщение со словом «проекта» и сессию по названию', () => {
    const { db, mk } = setup();
    const a = mk('Другое');
    const b = mk('Мой Проект');
    const c = mk('Лишнее');
    db.sessions.addMessage(a.id, 'user', 'Расскажи про структуру проекта');
    db.sessions.addMessage(c.id, 'user', 'погода');
    expect(db.sessions.search('проект').map((s) => s.id).sort()).toEqual([a.id, b.id].sort());
  });

  it('удаление сессии: поиск, сообщения пусты, задача осталась', () => {
    const { db, mk } = setup();
    const s = mk('Проект');
    db.sessions.addMessage(s.id, 'user', 'текст проекта');
    db.sessions.remove(s.id);
    expect(db.sessions.search('проект')).toEqual([]);
    expect(db.sessions.messages(s.id)).toEqual([]);
    expect(db.sessions.get(s.id)).toBeNull();
    expect(db.tasks.get(s.taskId)).not.toBeNull();
  });

  it('перемещение в группу и обратно меняет только group_id', () => {
    const { db, mk } = setup();
    const g = db.sessionGroups.create('G');
    const s = mk('S');
    const moved = db.sessions.update(s.id, { groupId: g.id })!;
    expect(moved).toMatchObject({ groupId: g.id, title: 'S', engine: 'claude', model: 'sonnet' });
    const back = db.sessions.update(s.id, { groupId: null })!;
    expect(back).toMatchObject({ groupId: null, title: 'S', engine: 'claude', model: 'sonnet' });
  });
});
