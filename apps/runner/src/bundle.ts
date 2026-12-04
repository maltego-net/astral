// Код исполнителя для дистрибутива: самодостаточные ESM-файлы (исполнитель, Team MCP, приёмник вложений) (зависимости внутри), собирает rolldown.
import { fileURLToPath } from 'node:url';
import { rolldown } from 'rolldown';

async function one(input: string): Promise<string> {
  const b = await rolldown({ input, platform: 'node', logLevel: 'silent' });
  const { output } = await b.generate({ format: 'esm', codeSplitting: false });
  await b.close();
  return output[0].code;
}

export async function buildExec(): Promise<Record<string, string>> {
  return {
    'exec.mjs': await one(fileURLToPath(new URL('./exec-main.ts', import.meta.url))),
    'team-mcp.mjs': await one(fileURLToPath(import.meta.resolve('@kityz/team-mcp/main'))),
    'kityz-recv.mjs': await one(fileURLToPath(new URL('./recv-main.ts', import.meta.url))),
  };
}
