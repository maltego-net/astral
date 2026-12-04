// Точка входа Team MCP (stdio). Запускает CLI движка по конфигу от раннера:
//   KITYZ_API — адрес оркестратора (http://127.0.0.1:7420/), KITYZ_JOB_TOKEN — токен этого запуска,
//   KITYZ_CWD — рабочая папка запуска (для approval_prompt; задаёт раннер, не модель).
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { allowedTools, createTeamServer, httpApi } from './server.ts';

const base = process.env.KITYZ_API;
const token = process.env.KITYZ_JOB_TOKEN;
if (!base || !token) {
  console.error('team-mcp: KITYZ_API and KITYZ_JOB_TOKEN are required');
  process.exit(1);
}
// stdout занят протоколом MCP — логировать только в stderr
await createTeamServer(httpApi(base, token), (await allowedTools(base, token)) ?? undefined, process.env.KITYZ_CWD || undefined).connect(new StdioServerTransport());
