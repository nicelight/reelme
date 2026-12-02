---
description: Pure SDD spec registry and planned-spec index.
status: active
last_updated: 2026-11-21
source_of_truth:
  - .memory-bank/spec-index.md
---
# SDD Spec Index

## Purpose
- Keep a concise registry of existing and planned SDD specs.
- Read this index before creating new specs or doing serious design-pressure work.
- Keep readiness, open design questions, backbone status, and routing handoffs in [.memory-bank/spec-backbone.md](spec-backbone.md).
- Feature `spec_design_status` lives in feature frontmatter, not in this index.
- `/spec-design` routes below mean initial backbone creation; accepted
  backbone/shared-contract changes use `/spec-redesign`.

## Spec Registry
| Type | Path | Status | Scope | Change route |
|---|---|---|---|---|
| governance | [.memory-bank/constitution.md](constitution.md) | active | Top governing policy. | /constitution |
| visual | [DESIGN.md](../DESIGN.md) | approved 2026-11-17; implemented TASK-020 | Экран результатов A: точный визуальный эталон и motion. | Прямое задание оператора |
| behavior | [.memory-bank/states/results-display.md](states/results-display.md) | active | Сетка 3×3, очереди, таймер N, предзагрузка, действия оператора и ручное скрытие. | Прямое задание оператора |
| architecture | [.memory-bank/architecture/system-architecture.md](architecture/system-architecture.md) | active | Серверная основа, модули и развёртывание ReelMe. | /spec-design; затем /spec-redesign |
| data | [.memory-bank/domains/core-domain.md](domains/core-domain.md) | active | Идентичность сессии, снимок слота, файлы, даты и номера. | /spec-design |
| lifecycle | [.memory-bank/states/lifecycle-map.md](states/lifecycle-map.md) | active | Обработка, выдача, восстановление и удаление. | /spec-design |
| invariants | [.memory-bank/invariants.md](invariants.md) | planned | Global MUST/NEVER rules when evidence exists. | /spec-init or initial /spec-design; post-acceptance /spec-redesign |
| glossary | [.memory-bank/glossary.md](glossary.md) | active | Термины ReelMe: слот, фотосессия, мероприятие, номер, подтверждения. | /spec-init or initial /spec-design; post-acceptance /spec-redesign |
| contract | [.memory-bank/contracts/boundary-map.md](contracts/boundary-map.md) | active | Canonical accepted module/change-unit dependency graph and boundary contracts. | initial /spec-design, post-acceptance /spec-redesign, or /feature-to-tasks |
| contract | [.memory-bank/contracts/http-api.md](contracts/http-api.md) | active | Каталог, съёмка, экран, архив и выдача; payloads, ошибки и повторы. | /spec-design |
| contract | [.memory-bank/contracts/access.md](contracts/access.md) | active | Права, сроки входа, ключ установки и ссылки посетителя. | /spec-design |
| contract | [.memory-bank/contracts/integrations.md](contracts/integrations.md) | active | Камера, SMTP, очередь fal и хранение медиа. | /spec-design |
| behavior | [docs/slot-setup/matrix.md](../docs/slot-setup/matrix.md) | agreed | Согласованные настройки, люди/кадры, пересъёмка, промпты, параметры видео и трактовки лимитов API. | Прямое задание оператора |
| data | [src/shared/slot-setup-matrix.json](../src/shared/slot-setup-matrix.json) | active | Машинный каталог допустимых наборов, возможностей API и путей к 813 готовым промптам. | Прямое задание оператора |
| foundation | [.memory-bank/foundation.md](foundation.md) | active | Принятое отсутствие отдельной Foundation-очереди. | /spec-design |
| testing | [.memory-bank/testing/strategy.md](testing/strategy.md) | active | Framework baseline testing policy. | explicit project-level user decision |

### photoPrint

Целевые контракты сервиса в `services/photo/`. Статус относится к проектированию.

| Type | Path | Status | Scope | Change route |
|---|---|---|---|---|
| architecture | [Карта репозитория](../SDD/repository-layout.md) | active | Владение кодом, сборка, независимый запуск | /spec-design |
| data | [SQLite и файлы](../SDD/photo-video-storage.md) | active | Границы транзакций и восстановление | /spec-design |
| behavior | [Фотослот](../SDD/photo-slot.md) | active | Снимок настроек, тест и съёмка | /spec-design |
| integration | [Обработка](../SDD/photo-processing.md) | active | Входы, результаты, ошибки и повторы семи моделей | /spec-design |
| contract | [HTTP API Photo](../SDD/photo-http-api.md) | active | Редактор, установка и выдача | /spec-design |
| policy | [Доступ к результатам](../SDD/photo-delivery.md) | active | Гость, архив, общая галерея и срок | /spec-design |
| integration | [Печать на Windows](../SDD/photo-print.md) | draft | Настройки, отпечаток и открытые решения по оборудованию | /spec-design |

## Planned Specs

Обязательных новых спецификаций для текущей очереди нет. Ниже — возможные темы
при появлении конкретной потребности; действующие источники перечислены выше.
| Area | Expected path | Needed by | Notes |
|---|---|---|---|
| user_scenarios | .memory-bank/user-scenarios.md | /prd-to-features, /spec-design | Create only when scenario evidence exists or gaps must be explicit. |
| interface_contract_specs | .memory-bank/contracts/*, .memory-bank/testing/*, and .memory-bank/runbooks/* | /spec-design, /foundation-to-tasks, /feature-to-tasks | Generate/update Interface Specification and only applicable Component/API/Event/Data contracts, protocol/agent/tool I/O, boundary compatibility, evidence/redaction, safety/security, testing, runbook, or verification contracts. Data Contract defines payloads crossing a boundary. |
| data_specs | .memory-bank/domains/* and .memory-bank/states/* | /spec-design, /feature-to-tasks | Generate/update Data Specification for internal models, DB schemas, storage/persistence/migrations, internal data formats, validation/serialization rules, lifecycle, retention, seed, or runtime data paths. |
| foundation_substrate_specs | .memory-bank/architecture/*, .memory-bank/contracts/*, .memory-bank/domains/*, .memory-bank/states/*, .memory-bank/testing/*, .memory-bank/runbooks/* | /foundation-to-tasks | Apply Architecture, Interfaces/Contracts, and Data lenses to the walking-skeleton proof path. Generate only applicable subject-based substrate contracts/specs. Product-level detail reuses or extends those paths later. |
| subject_feature_concerns | .memory-bank/contracts/*, .memory-bank/domains/*, .memory-bank/states/*, .memory-bank/testing/*, .memory-bank/runbooks/*, or .memory-bank/guides/* | /feature-to-tasks | Discover existing canonical specs first; create only missing subject-based concerns and link exact paths from features/tasks. |

## Broken / Missing Links
- TBD

## Update Rules
- Keep this file as index/registry only: types, canonical paths, statuses,
  scopes, change routes, and broken links.
- Canonical identity is the path. Do not add a separate spec key, feature owner,
  `used_by`, or reverse-usage copy; derive usage from feature/task links.
- Do not add global backbone status, backbone matrices, feature status maps, long hard rules, or open design question dumps here.
- Use [.memory-bank/spec-backbone.md](spec-backbone.md) for pre-PRD readiness, decomposition inputs, global backbone status, matrix, and handoffs.
- Use linked specs or ADRs for detailed decisions, rationale, contracts, state transitions, schemas, invariants, and testing rules.
