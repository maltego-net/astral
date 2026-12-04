// MCP-протокол без CLI: клиент SDK ↔ наш сервер через in-memory транспорт.
import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createTeamServer, httpApi, type TeamApi } from '../src/server.ts';

async function connect(api: TeamApi) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createTeamServer(api).connect(a);
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(b);
  return client;
}
const text = (r: Awaited<ReturnType<Client['callTool']>>) => (r.content as { text: string }[])[0]!.text;

describe('Team MCP сервер', () => {
  it('все инструменты раздела 7 с описаниями и схемами; allowed прячет неразрешённые', async () => {
    const client = await connect(async () => '');
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(['activity_summary', 'ask_boss', 'browser_back', 'browser_click', 'browser_commit', 'browser_download', 'browser_needs_owner', 'browser_open', 'browser_press', 'browser_screenshot', 'browser_scroll', 'browser_select', 'browser_snapshot', 'browser_type', 'browser_upload', 'browser_wait', 'calendar_free', 'calendar_range', 'create_event', 'create_task', 'delete_event', 'dura_get', 'dura_search', 'get_brief', 'get_document', 'learn_recent', 'list_my_todos', 'list_tasks', 'manage_task', 'money_summary', 'propose_deadline', 'propose_money_entries', 'read_inbox', 'recall', 'remember', 'request_approval', 'send_message', 'submit_findings', 'update_event', 'update_status', 'update_task', 'vault_append', 'vault_list', 'vault_propose', 'vault_read', 'vault_search', 'vault_write', 'write_handoff']);
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createTeamServer(async () => '', ['ask_boss', 'recall']).connect(a);
    const limited = new Client({ name: 'test', version: '0' });
    await limited.connect(b);
    expect((await limited.listTools()).tools.map((t) => t.name).sort()).toEqual(['ask_boss', 'recall']);
    const ask = tools.find((t) => t.name === 'ask_boss')!;
    expect(ask.description).toMatch(/WAIT/);
    expect(Object.keys(ask.inputSchema.properties ?? {})).toEqual(['question', 'options']);
  });

  it('вызов уходит в API с аргументами; ответ API — текст для агента; ошибка API — isError', async () => {
    const calls: [string, unknown][] = [];
    const client = await connect(async (tool, args) => {
      calls.push([tool, args]);
      if (tool === 'send_message') throw new Error('budget used up');
      return 'The owner answered: REST';
    });
    const r = await client.callTool({ name: 'ask_boss', arguments: { question: 'REST или GraphQL?', options: ['REST', 'GraphQL'] } });
    expect(text(r)).toBe('The owner answered: REST');
    expect(calls).toEqual([['ask_boss', { question: 'REST или GraphQL?', options: ['REST', 'GraphQL'] }]]);

    const bad = await client.callTool({ name: 'send_message', arguments: { to: 'me', text: 'hi' } });
    expect(bad.isError).toBe(true);
    expect(text(bad)).toBe('budget used up');
  });

  it('vault_read с картинкой: ответ оркестратора → блок image с его mimeType (без mimeType — JPEG, как у скриншота)', async () => {
    const replies: Record<string, object> = { vault_read: { text: 'Vault note', image: 'iVBORw0KGgo=', mimeType: 'image/png' }, browser_screenshot: { text: 'Screenshot', image: '/9j/' } };
    const fake = (async (url: URL) => new Response(JSON.stringify(replies[url.pathname.split('/').pop()!]))) as unknown as typeof fetch;
    const client = await connect(httpApi('http://orch.invalid/', 'token', fake));
    const r = await client.callTool({ name: 'vault_read', arguments: { path: 'Career/Projects/Moodboard.png' } });
    expect(r.content).toEqual([{ type: 'text', text: 'Vault note' }, { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' }]);
    const s = await client.callTool({ name: 'browser_screenshot', arguments: {} });
    expect((s.content as { mimeType?: string }[])[1]).toMatchObject({ type: 'image', mimeType: 'image/jpeg' });
  });

  it('неверные аргументы отклоняются схемой до API', async () => {
    let called = false;
    const client = await connect(async () => ((called = true), ''));
    const r = await client.callTool({ name: 'send_message', arguments: { to: 'nobody', text: 'hi' } }).catch((e: Error) => ({ isError: true, content: [{ text: e.message }] }));
    expect(r.isError).toBe(true);
    expect(called).toBe(false);
  });
});
