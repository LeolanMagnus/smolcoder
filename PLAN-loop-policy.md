# План модификации smolcoder/slopcoder: per-request loop-политика (loop_passes)

> Черновик плана, пишется частями по мере анализа кодовой базы.
> Репозиторий: slopcoder v0.22.0 (TypeScript, src/ → dist/ через tsc, тесты node --test в test/*.test.js).

## 1. Что показал анализ кодовой базы

- **Провайдеры模型-серверов** находятся в `src/providers/`:
  - `ollama.ts` — нативный `/api/chat` (не OpenAI-compat); тело собирается в
    `chatScheduled()` через `makeBody(stream, think)`.
  - `lmstudio.ts` — **OpenAI-совместимый `/v1/chat/completions`**; тело собирается
    в `chatScheduled()` в объекте `base`, затем `chain()` добавляет `stream`/`stream_options`
    и деградирует при 4xx. Именно этот путь подходит для Strata
    (`/v1/chat/completions` + поля `loop_passes`, `loop_direct_t1`).
- **Типы запроса**: `src/providers/types.ts` → `ChatOptions`
  (`onToken`, `onThinking`, `onToolCallProgress`, `signal`, `effortOverride?: Effort`,
  `maxTokens`, `timeoutMs`, `idleTimeoutMs`, `background`). Сюда добавляются
  `loopPasses?: number` и `loopDirectT1?: boolean` — per-request переопределение,
  по тому же образцу, что уже существующий `effortOverride`.
- **Единственное место, где агент отправляет запрос модели за ход пользователя**:
  `src/agent.ts` → `chatWithRetry()` (строка ~784: `this.provider.chat(this.messages, this.tools, {...})`).
  Текст текущей задачи доступен в `runTurn()` как `requestNote` / `this.currentRequest`.
  Значит решение о loop-режиме вычисляется **один раз на ход** в `runTurn()` и
  пробрасывается в `chatWithRetry()` → `ChatOptions`.
- **Гранулярность**: в теле одного хода (`agentLoop: while`) `chatWithRetry` вызывается
  многократно (tool-циклы). Поля `loop_passes` уходят в **каждом** HTTP-запросе этого
  хода — это и есть «уровень отдельного запроса к модели»; сам ход получает одну политику.
- **Pattern graceful fallback уже в проекте**: `LmStudioProvider.effortUnsupported` —
  при `4xx` с именем параметра в сообщении (`/returned 4\d\d/ + /reasoning|effort/i`)
  поле удаляется из тела и запрос повторяется, латч `unsupported` запоминается.
  Тот же паттерн применим к `loop_passes` / `loop_direct_t1`: обычный Ollama/LM Studio
  без Strata не сломается — при отказе поля перестают отправляться.
  (Для Ollama-провайдера поля вообще не отправляются: у него нативный API, не OpenAI-compat.)
- **Конфигурация**: `src/config.ts` (`~/.slopcoder.json`, `Config`, `loadConfig/saveConfig/updateConfig`).
  **CLI**: `src/index.ts` → `parseArgs()` (флаги `--mode/--model/--ctx/--effort/--print/--web`).
  **Сессия**: `src/session.ts` → `SessionPrefs`, `makeProvider()`, SLASH_COMMANDS (`/effort`, `/mode`).
  Префикс env-переменных в репозитории — `SLOPCODER_*` (напр. `SLOPCODER_KEEP_ALIVE`),
  но по ТЗ имена `SMOLCODER_*` → поддерживаем **оба** префикса (SMOLCODER_* приоритетнее).

## 2. Какие файлы будут изменены и почему

| Файл | Изменение | Зачем |
|---|---|---|
| `src/loop-policy.ts` (новый) | Классификатор + чтение env/конфига | Изолированный, тестируемый модуль правил; пороги/ключевые слова меняются без правки агента |
| `src/providers/types.ts` | `ChatOptions.loopPasses`, `ChatOptions.loopDirectT1` | Каноническая форма per-request переопределения для всех провайдеров |
| `src/providers/lmstudio.ts` | Поля `loop_passes` / `loop_direct_t1` в `base` + латч `loopUnsupported` | Тело `/v1/chat/completions` — точка отправки Strata; fallback при 4xx |
| `src/agent.ts` | `runTurn()` решает политику, `chatWithRetry()` пробрасывает в `chat()` | Текст задачи известен в начале хода; все запросы tool-цикла получают один `loop_passes` |
| `src/config.ts` | `Config.loopPolicy`, `Config.loopPasses` | Персистентная конфигурация (`~/.slopcoder.json`) |
| `src/index.ts` | Флаги `--loop <auto\|always\|never>`, `--loop-passes <N>`, HELP | Переопределение через командную строку |
| `src/session.ts` | `SessionPrefs.loop/loopPasses`, передача в Agent | Ручной режим в интерактивной сессии имеет приоритет над авто |
| `src/context.ts` | `loopPasses: 1` для summarize-вызова | Компакция — рутинная суммаризация, не требует обдумывания |
| `test/loop-policy.test.js` (новый) | Юнит-тесты классификатора + `loopBodyFields()` | Требование ТЗ №5 |
| `test/providers.test.js` | Тело lmstudio содержит/не содержит `loop_passes` | Интеграционная проверка формы запроса |
| `README.md`, `docs/how-it-works.md` | Раздел «Loop-политика» | Требование ТЗ №6 |

## 3. Детали дизайна `src/loop-policy.ts`

```ts
export type LoopMode = "auto" | "always" | "never";

export interface LoopDecision {
  loopPasses: number;       // 1 = fast (без доп. проходов), N>=2 = обдумывание
  loopDirectT1: boolean;    // оптимизированный обход прямых не-думающих запросов
  reason: "keyword" | "explicit-fast" | "explicit-loop" | "policy" | "default";
}

// Правила — данные, не код: легко расширять/локализовать.
export const LOOP_TRIGGERS  = /архитектур|спроектир|проект(иров)?|модул(ь|ей)|интерфейс|отлад|найди причин|дебаг|инвариант|согласованн|консистент|рефактор|мигрир|сложн|оптимиз|безопасн|подумай|проанализируй|глубок|почему|как работает/i;
export const FAST_TRIGGERS  = /быстро|быстренько|комментар|привет|спасибо|просто|переимен|формат|стиль|opisani|docs?\/readme|добавь строку|создай файл|fix typo|typo/i;
```

Порядок решений в `decideLoop(text, opts)` (первое совпадение выигрывает):

1. `policy === "never"` → `{ loopPasses: undefined (не трогать), reason:"policy" }` — поле вообще не уходит в тело (обратная совместимость с обычным Ollama).
2. `policy === "always"` → `loopPasses = N` (из конфига/env, default 2).
3. `FAST_TRIGGERS` в тексте задачи → `loopPasses = 1, loopDirectT1 = true` (fast-режим; явное «быстро» — самый сильный сигнал).
4. `LOOP_TRIGGERS` → `loopPasses = N`.
5. Иначе default: `loopPasses = 1` (дешевле и быстрее; глубина — только по триггеру).

**Приоритет источников конфигурации** (сверху вниз):
явный флаг CLI `--loop/--loop-passes` > env `SMOLCODER_LOOP_POLICY`/`SMOLCODER_LOOP_PASSES`
(и синонимы `SLOPCODER_*`, TЗ просит SMOLCODER_*) > `~/.slopcoder.json`
(`loopPolicy`, `loopPasses`) > дефолт `auto` / `2`.

## 4. Интеграция в HTTP-тело (`lmstudio.ts`)

```ts
// chatScheduled():
const base: Record<string, unknown> = { model, messages, temperature: 0, max_tokens, ... };
if (opts.loopPasses !== undefined && !this.loopUnsupported) base.loop_passes = opts.loopPasses;
if (opts.loopDirectT1 && !this.loopUnsupported) base.loop_direct_t1 = true;
```

Латч по образцу `effortUnsupported` (~555-559):

```ts
if (/returned 4\d\d/.test(msg) && /loop_passes|loop_direct_t1|unknown (field|parameter)/i.test(msg)) {
  this.loopUnsupported = true;   // Strata-специфичные поля не поддержаны
  delete body.loop_passes; delete body.loop_direct_t1;
  return attempt();              // один повтор без полей
}
```

`ollama.ts` (нативный `/api/chat`) поля **не отправляет**: Strata отдаёт OpenAI-compat,
этот путь её не касается — минимум кода, ноль риска для Ollama.

## 5. Сквозной путь в агенте

- `runTurn(userInput)` (~324): `this.turnLoop = decideLoop(requestNote, this.loopCfg)` — одно решение на ход;
- `chatWithRetry` (~784): `...this.turnLoop ? { loopPasses: turnLoop.loopPasses, loopDirectT1: turnLoop.loopDirectT1 } : {}` — все запросы tool-цикла хода получают один `loop_passes`;
- ручной выбор (`/effort`, `--loop never`) не ломает: `never` → поля не уходят вовсе, поведение как раньше.

## 6. Шаги работ (чек-лист)

- [x] Разведка: точка тела запроса = `lmstudio.ts chatScheduled base`; ход = `agent.ts runTurn → chatWithRetry`.
- [x] `src/loop-policy.ts` + unit-тест `test/loop-policy.test.js`.
- [x] `ChatOptions.loopPasses/loopDirectT1` (types.ts) + `lmstudio.ts` body + латч.
- [x] `agent.ts`: решение в `runTurn`, проброс в `chatWithRetry`.
- [x] `config.ts` (`loopPolicy`, `loopPasses`) + `index.ts` (`--loop`, `--loop-passes`, HELP).
- [x] `session.ts` (prefs) — минимум: env+CLI+config, сессионный UI не трогаем (YAGNI).
- [x] Тесты: классификатор (`test/loop-policy.test.js`), тело lmstudio с/без полей (`test/loop-body.test.js`).
- [x] `README.md` + `docs/how-it-works.md`: раздел «Loop-политика».
