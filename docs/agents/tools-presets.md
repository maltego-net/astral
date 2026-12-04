# Права инструментов команды для будущих персон

Устарело как пример: действующие права — блоки `tools:` в `agents/*/persona.yaml`; ниже исходные пресеты шага 3.5.

Felix, Stuart, Barsik, Dave и Bob появятся на шаге 3.5. Ниже блоки `tools:` для их `persona.yaml`.
Источник правды — `ROLE_TOOLS` в `packages/core/src/team.ts`: если блока `tools:` в persona.yaml нет,
действуют права роли оттуда. Права проверяет оркестратор по токену запуска; MCP-сервер лишь прячет лишнее.

```yaml
# agents/lead/persona.yaml — Felix, тимлид
tools:
  allow: [send_message, read_inbox, create_task, update_task, update_status, write_handoff, ask_boss, request_approval, remember, recall]
  create_task_for: [any]
  send_to: [any]
  recall_scope: all          # читает память всех, пишет только в свою
```

```yaml
# agents/design/persona.yaml — Stuart, дизайнер
tools:
  allow: [send_message, read_inbox, create_task, update_task, update_status, write_handoff, ask_boss, request_approval, remember, recall]
  create_task_for: [self]
  send_to: [lead, team, me]
  recall_scope: own
  execute: [push_branch]
```

```yaml
# agents/sec/persona.yaml — Barsik, безопасность: находки — Felix и мне, без действий класса A
tools:
  allow: [send_message, read_inbox, create_task, update_task, update_status, write_handoff, ask_boss, request_approval, remember, recall]
  create_task_for: [lead, me]
  send_to: [lead, team, me]
  recall_scope: own
  execute: []
```

```yaml
# agents/legal/persona.yaml (Dave) и agents/acc/persona.yaml (Bob)
tools:
  allow: [send_message, read_inbox, create_task, update_task, update_status, ask_boss, request_approval, remember, recall]
  create_task_for: [me]
  send_to: [lead, me]
  recall_scope: own
```
