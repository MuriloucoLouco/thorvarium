# Thorvarium

Recriação do servidor do antigo jogo Flash multiplayer **Thorvarium**, agora organizado em três módulos independentes:

- **`src/game-server/`** — Servidor TCP do jogo (protocolo FFDK).
- **`src/web/`** — Servidor HTTP simples que serve o **Thorvarium 2** no navegador com **Ruffle** self-hosted (`@ruffle-rs/ruffle`) e uma ponte WebSocket → TCP (`/ws`).
- **`src/bots/`** — Runner de bots e IA orientados por arquivo de configuração (`config/bots.json`).
- **`src/shared/`** — Protocolo compartilhado, logger e patcher de arquivos `.swf`.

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

Depois de subir o servidor do jogo e o servidor web, abra **http://127.0.0.1:8080** no navegador para jogar **Thorvarium 2**.

> **Também funciona fora do navegador:** se preferir jogar pelo Ruffle Desktop ou Flash Player Standalone, basta abrir `swf/patched/thorvarium2.swf` (ou `1.3` / `1.2`):
> ```shell
> ruffle --tcp-connections allow swf/patched/thorvarium2.swf
> ```

As variáveis de ambiente suportadas (incluindo moderação com `BANNED_IPS` e `RESERVED_USERNAMES`) estão documentadas em [.env.example](.env.example).

### Rodando com Docker

Para subir os 3 serviços (`game-server`, `web` e `bots`) juntos:

```shell
docker compose up --build -d
```

Por padrão o serviço `web` fica acessível em **http://127.0.0.1:8080** e os bots sobem com `config/bots.andrezitos.json` (editável via `BOTS_CONFIG` ou `.env`).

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

Os arquivos originais (apontando para `tf.globo.com`) ficam preservados em `swf/original/`. O patcher altera `HOST`, `PORT`, ativa `UseNetwork` e aplica as correções de compatibilidade do Ruffle:

```shell
npm run patch -- <entrada.swf> <host> [porta] [saida.swf]
```

Exemplo:

```shell
npm run patch -- swf/original/thorvarium2.swf 127.0.0.1 9000 swf/patched/thorvarium2.swf
```

---

## Testes

```shell
npm test
```
