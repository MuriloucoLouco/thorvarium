# Thorvarium

Recriação do servidor do antigo jogo Flash multiplayer **Thorvarium**, agora organizado em três módulos independentes:

- **`src/game-server/`** — Servidor TCP do jogo (protocolo FFDK).
- **`src/web/`** — Servidor HTTP simples que serve o **Thorvarium 2** no navegador com **Ruffle** self-hosted (`@ruffle-rs/ruffle`) e uma ponte WebSocket → TCP (`/ws`).
- **`src/bots/`** — Runner de bots e IA orientados por arquivo de configuração (`config/bots.json`).
- **`src/shared/`** — Protocolo compartilhado, logger, camada de armazenamento (`storage/`) e patcher de arquivos `.swf`.

---

## Instalação

Requer **Node.js >= 20**:

```shell
npm install
```

---

## Como rodar

Cada serviço pode ser iniciado de forma independente (por exemplo, em terminais separados):

```shell
# 1. Servidor do jogo (TCP na porta 9000)
npm run server

# 2. Servidor web com Ruffle (HTTP + proxy WS na porta 8080)
npm run web

# 3. Bots configurados em config/bots.json
npm run bots
```

Para economizar RAM (ex.: hospedagem barata), você também pode subir os **3 serviços no mesmo processo Node.js** sem perder a separação dos módulos:

```shell
npm run all
# ou com outro preset de bots / sem bots:
npm run all -- --config config/bots.andrezitos.json
npm run all -- --no-bots
```

Depois de subir o servidor do jogo e o servidor web, abra **http://127.0.0.1:8080** no navegador para jogar **Thorvarium 2**.

> **Suporte a celular / telas touch:** em dispositivos touch (`pointer: coarse`), a interface web ativa automaticamente um cursor virtual em tela cheia (arrastar move o ponteiro dentro da arena, toque rápido clica) e adapta o teclado virtual do Ruffle — sem alterar nada no PC.

> **Também funciona fora do navegador:** se preferir jogar pelo Ruffle Desktop ou Flash Player Standalone, basta abrir `swf/patched/thorvarium2.swf` (ou `1.3` / `1.2`):
> ```shell
> ruffle --tcp-connections allow swf/patched/thorvarium2.swf
> ```

As variáveis de ambiente suportadas (incluindo moderação com `BANNED_IPS`, `RESERVED_USERNAMES` e limites de `/register`/`/identify`/`/ghost`) estão documentadas em [.env.example](.env.example).

### Rodando com Docker

Para subir os 3 serviços (`game-server`, `web` e `bots`) juntos:

```shell
docker compose up --build -d
```

Por padrão o serviço `web` fica acessível em **http://127.0.0.1:8080** e os bots sobem com `config/bots.json` (editável via `BOTS_CONFIG` ou `.env`).

---

## Configurando os Bots (`config/bots.json`)

Os bots são controlados por um arquivo JSON (por padrão **`config/bots.json`**) e ficam na sala aguardando desafios dos jogadores.

Você pode usar o arquivo padrão ou passar outro arquivo via `--config`:

```shell
npm run bots
npm run bots -- --config config/bots.andrezitos.json
npm run bots -- --host 127.0.0.1 --port 9000
```

> **Preset temático (`config/bots.andrezitos.json`):** traz 5 bots inspirados no `r/andreyoung` — `[BOT]CosmeVidro` (`facil`), `[BOT]FrutigerAero` e `[BOT]Andrezitos` (`medio`), `[BOT]Avestruz` e `[BOT]VitoriaRegia` (`dificil`) — cada um com falas próprias no chat e nos recados ingame.

### Exemplo de `config/bots.json`

```json
{
  "server": {
    "host": "127.0.0.1",
    "port": 9000,
    "room": "Thorvarium2"
  },
  "defaults": {
    "actionDelayMs": 400,
    "turnDelayMs": 500,
    "chatCooldownMs": 3500,
    "quiet": false
  },
  "bots": [
    {
      "name": "[BOT]Facil",
      "difficulty": "facil"
    },
    {
      "name": "[BOT]Medio",
      "difficulty": "medio"
    },
    {
      "name": "[BOT]Dificil",
      "difficulty": "dificil",
      "battleOpeners": [
        "Sistemas de combate prontos. Boa sorte!"
      ]
    }
  ]
}
```

### Campos disponíveis

- **`server`**: endereço (`host`, `port`) e sala (`room`, padrão `"Thorvarium2"`) do servidor do jogo.
- **`defaults`**: valores padrão herdados por todos os bots (`actionDelayMs`, `turnDelayMs`, `chatCooldownMs`, `quiet`).
- **`bots`**: lista de bots a conectar. Cada bot aceita:
  - **`name`** *(obrigatório)*: apelido do bot na sala (único).
  - **`difficulty`**: `"facil"`, `"medio"` ou `"dificil"` (padrão: `"medio"`).
  - **`quiet`** *(opcional)*: `true` desativa mensagens de chat e recados ingame.
  - **`enabled`** *(opcional)*: `false` desativa o bot sem removê-lo do JSON.
  - **`chatReplies`**, **`battleOpeners`**, **`battleTaunts`**, **`battleKillLines`** *(opcionais)*: listas de falas personalizadas para o bot.

---

## Patcheando arquivos `.swf`

Os arquivos originais (apontando para `tf.globo.com`) ficam preservados em `swf/original/`. O patcher altera `HOST`, `PORT`, ativa `UseNetwork` e aplica correções idempotentes de compatibilidade (socket no Ruffle, acentuação/quebras de linha, limpeza determinística de torpedos, correção do cronômetro negativo e seleção de armas em telas touch):

```shell
npm run patch -- <entrada.swf> <host> [porta] [saida.swf]
```

Exemplo:

```shell
npm run patch -- swf/original/thorvarium2.swf 127.0.0.1 9000 swf/patched/thorvarium2.swf
```

---

## Comandos de Chat e Banner (MOTD)

Ao entrar na sala, o servidor exibe automaticamente um **banner MOTD** com a quantidade de pilotos/bots online e batalhas em andamento (configurável por `MOTD_ENABLED` e `MOTD_TEXT`).

Comandos disponíveis direto no chat da sala:

- `/help` — lista todos os comandos
- `/motd` — reexibe o banner da sala
- `/me <ação>` — ação em terceira pessoa na sala (estilo IRC/Brasnet)
- `/w <nick> <msg>` (ou `/msg`) — mensagem privada (sussurro)
- `/who` — lista pilotos online e batalhas em andamento
- `/whois [nick]` — mostra tipo, tempo online, status e estatísticas (persistentes para nicks registrados, da sessão para visitantes)
- `/rank` (ou `/top`) — Top 5 pilotos por vitórias
- `/roll [N]` (ou `/dado`) — rola um dado de `1` a `N` (padrão `100`)
- `/register <senha>` — registra seu nick com senha (`scrypt`) e torna suas estatísticas persistentes (por padrão em `data/accounts.json`, ou no banco definido em `STORAGE_BACKEND`; use `STORAGE_ACCOUNTS=none` para desativar)
- `/identify <senha>` — autentica um nick registrado (prazo de `30s` ao entrar na sala, senão o servidor desconecta)
- `/ghost <nick> <senha>` — desconecta quem estiver usando seu nick registrado para você reconectar com ele

---

## Armazenamento, Replays e Logs

A camada de armazenamento (`src/shared/storage/`) suporta **`file`** (padrão), **`sqlite`**, **`postgres`**, **`mongodb`** e **`none`**, carregando drivers externos sob demanda (sem pesar na instalação padrão).

No [.env.example](.env.example), o controle fica centralizado em:

```env
STORAGE_BACKEND=file
#STORAGE_ACCOUNTS=file
STORAGE_CHAT=none
STORAGE_REPLAYS=none
STORAGE_LOGS=none
```

- **Regra geral:** qualquer `STORAGE_*` (`ACCOUNTS`, `CHAT`, `REPLAYS`, `LOGS`) comentado ou omitido faz fallback automático para `STORAGE_BACKEND`. Use `=none` para desativar individualmente.
- **No [.env.example](.env.example) padrão:** apenas contas ficam ativas (`data/accounts.json`); chat, replays e logs ficam `none`.
- **Replays em JSONL (`STORAGE_REPLAYS=file`):** ao final de cada batalha, salva uma linha JSON em `data/replays/battles-YYYY-MM-DD.jsonl` com os jogadores (`is_bot`), `<choices>`, todas as `<jogada>` e o resultado (`winner`, `rounds`, `reason`, `duration_ms`) — sem salvar chat privado nem IPs.
- **Histórico de chat (`STORAGE_CHAT=file`):** salva mensagens e recados em `data/chat/chat-YYYY-MM-DD.jsonl`.
- **Logs em arquivo (`STORAGE_LOGS=file`):** salva em `data/logs/<serviço>.log` no formato `LOG_FORMAT=text` (sem ANSI) ou `json`.

### Usando banco de dados

```shell
# SQLite (arquivo único; usa node:sqlite no Node 22.5+ ou better-sqlite3)
STORAGE_BACKEND=sqlite SQLITE_FILE=data/thorvarium.sqlite npm run all

# Postgres (aceita POSTGRES_URL ou DATABASE_URL)
STORAGE_BACKEND=postgres DATABASE_URL=postgres://usuario:senha@host:5432/thorvarium npm run all

# MongoDB
STORAGE_BACKEND=mongodb MONGODB_URI=mongodb+srv://usuario:senha@cluster/thorvarium npm run all
```

> **Compatibilidade:** as variáveis antigas `RECORD_BATTLES` e `LOG_FILE` continuam sendo aceitas se passadas diretamente em scripts (por exemplo, `LOG_FILE=data/out.log` ativa logs em arquivo).

---

## Arbitragem Autoritativa de Batalhas (`v1` e `v2`)

O servidor simula cada partida em paralelo usando `src/game-server/engine/` (`BattleEngine`, `validator.js`, `geometry_v1.json` e `geometry_v2.json`), tanto nas salas de **Thorvarium 1.2/1.3** (`v1`) quanto na sala de **Thorvarium 2** (`v2`).

Configurável via [.env.example](.env.example):

- `AUTHORITATIVE_BATTLE=1` — ativa/desativa a validação autoritativa.
- `AUTHORITATIVE_MODE=balanced` *(padrão)*:
  - **`balanced`**: bloqueia e aborta imediatamente violações estruturais impossíveis em clientes honestos (XML malformado, modelo/arma inválidos, arma não equipada, teleporte grosseiro, vitória forjada) e apenas registra `[WARN] [SOFT]` + snapshot no replay para divergências sensíveis a `hitTest`/timing entre clientes diferentes (EMP, cooldown de invisibilidade, bordas).
  - **`strict`**: aborta a batalha em qualquer violação (`hard` ou `soft`).
  - **`audit`**: apenas registra violações e snapshots no replay (`violations[]`) sem encerrar partidas.

---

## Testes e Scripts Auxiliares

### Suíte padrão (100% Node.js puro, sem binários externos)

```shell
npm test
```

Inclui testes unitários, integração TCP/WebSocket, bots, storage, `swf_patcher`, fuzzer caótico do protocolo SWF e verificação automática de higiene do repositório (`tests/shared/repo_hygiene.test.js`).

### Scripts isolados (`scripts/`)

Os scripts em `scripts/` são ferramentas opcionais de engenharia reversa e validação diferencial (nunca executados pelo `npm test`):

- **`scripts/extract_swf_v2.js`** — extrai bounds e constantes de geometria diretamente do SWF.
- **`scripts/ruffle_oracle.js`** — utilitário para instrumentar um SWF temporário e coletar estados por turno via `trace()`.
- **`scripts/oracle_differential.js`** — compara o `BattleEngine` em JS contra um binário local do Ruffle (requer informar explicitamente o caminho via `RUFFLE_BIN`):

```shell
RUFFLE_BIN=/caminho/para/ruffle node --test scripts/oracle_differential.js
```
