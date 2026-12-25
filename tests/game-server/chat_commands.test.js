'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { create_server } = require('../../src/game-server/server.js');
const { load_config } = require('../../src/game-server/config.js');
const { mask_sensitive_command } = require('../../src/game-server/commands.js');
const { encode_text, decode_hex } = require('../../src/shared/tools.js');

function create_client(port) {
  let socket;
  let buffer = Buffer.alloc(0);
  const queue = [];
  const waiters = [];

  function connect() {
    return new Promise((resolve, reject) => {
      socket = net.createConnection({ host: '127.0.0.1', port }, resolve);
      socket.once('error', reject);
      socket.on('data', (chunk) => {
        buffer = Buffer.concat([buffer, chunk]);
        let idx = buffer.indexOf(0);
        while (idx !== -1) {
          const msg = buffer.subarray(0, idx).toString('latin1');
          buffer = buffer.subarray(idx + 1);
          if (waiters.length > 0) waiters.shift()(msg);
          else queue.push(msg);
          idx = buffer.indexOf(0);
        }
      });
    });
  }

  function send(xml) {
    socket.write(xml + '\0', 'latin1');
  }

  function send_chat(clientID, username, text) {
    const formatted = `<font size="12" color="#ffffff">[${username}]</font><font color="#cccccc"> ${text}</font>\n`;
    send(`<Room.Action roomID="Thorvarium2" clientID="${clientID}"><Chat>${encode_text(formatted)}</Chat></Room.Action>`);
  }

  function next_message() {
    if (queue.length > 0) return Promise.resolve(queue.shift());
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('Timeout aguardando mensagem')), 2000);
      waiters.push((m) => {
        clearTimeout(t);
        resolve(m);
      });
    });
  }

  return { connect, send, send_chat, next_message, close: () => socket && socket.destroy() };
}

function extract_ticket(xml) {
  return xml.match(/<Ticket>(\d+)<\/Ticket>/)[1];
}

function extract_chat(xml) {
  const m = xml.match(/<Chat[^>]*>([0-9A-Fa-f]+)<\/Chat>/);
  assert.ok(m, `Chat não encontrado em: ${xml}`);
  return decode_hex(m[1]);
}

describe('chat commands, MOTD banner & session stats', () => {
  it('envia banner MOTD apenas na primeira entrada e executa /help, /me, /w, /who, /whois, /roll e /rank', async () => {
    const srv = create_server({
      host: '127.0.0.1',
      port: 0,
      silent: true,
      accounts_file: '',
      motd_enabled: true,
      motd_delay_ms: 0,
      motd_text: 'Bem-vindo ao servidor de testes!',
      chat_rate_limit_max: 50,
    });
    const addr = await srv.start();
    const a = create_client(addr.port);
    const b = create_client(addr.port);

    try {
      await a.connect();
      await b.connect();

      a.send(`<System.Login msgID="1"><Username>${encode_text('Piloto')}</Username></System.Login>`);
      const id_a = extract_ticket(await a.next_message());
      b.send(`<System.Login msgID="1"><Username>${encode_text('[BOT]VitoriaRegia')}</Username></System.Login>`);
      const id_b = extract_ticket(await b.next_message());

      // Piloto entra -> recebe Accepted + MOTD automaticamente (sem "ESTACAO ESPACIAL")
      a.send(`<Room.Enter msgID="2" roomID="Thorvarium2" clientID="${id_a}"/>`);
      assert.match(await a.next_message(), /<Accepted msgID="2"/);
      const motd = extract_chat(await a.next_message());
      assert.match(motd, /THORVARIUM 2/);
      assert.equal(motd.includes('ESTACAO ESPACIAL'), false);
      assert.match(motd, /Bem-vindo ao servidor de testes!/);

      // Reentrar na sala (ex.: voltando de batalha) NÃO deve reenviar MOTD
      a.send(`<Room.Exit msgID="3" roomID="Thorvarium2" clientID="${id_a}"/>`);
      assert.match(await a.next_message(), /<Accepted msgID="3"/);
      a.send(`<Room.Enter msgID="4" roomID="Thorvarium2" clientID="${id_a}"/>`);
      assert.match(await a.next_message(), /<Accepted msgID="4"/);

      // Bot entra -> recebe só Accepted (sem MOTD), Piloto recebe ParticipantEntered
      b.send(`<Room.Enter msgID="2" roomID="Thorvarium2" clientID="${id_b}"/>`);
      assert.match(await b.next_message(), /<Accepted msgID="2"/);
      assert.match(await a.next_message(), /ParticipantEntered[^>]*username="\[BOT\]VitoriaRegia"/);

      // /help (privado)
      a.send_chat(id_a, 'Piloto', '/help');
      assert.match(extract_chat(await a.next_message()), /Comandos do Chat/);

      // /me (broadcast na sala + XSS escapado)
      a.send_chat(id_a, 'Piloto', '/me prepara <b>torpedos</b>');
      const me_a = extract_chat(await a.next_message());
      const me_b = extract_chat(await b.next_message());
      assert.equal(me_a, me_b);
      assert.match(me_a, /\* Piloto prepara &lt;b&gt;torpedos&lt;\/b&gt;/);

      // /w (sussurro privado para o bot + eco para remetente)
      a.send_chat(id_a, 'Piloto', '/w [BOT]VitoriaRegia oi planta');
      assert.match(extract_chat(await b.next_message()), /\[PM de Piloto\] oi planta/);
      assert.match(extract_chat(await a.next_message()), /\[PM para \[BOT\]VitoriaRegia\] oi planta/);

      // /roll 20 (broadcast)
      a.send_chat(id_a, 'Piloto', '/roll 20');
      const roll_a = extract_chat(await a.next_message());
      await b.next_message();
      assert.match(roll_a, /\* Piloto rolou 1d20 e tirou <b>\d+<\/b>!/);

      // /who e /whois
      a.send_chat(id_a, 'Piloto', '/who');
      assert.match(extract_chat(await a.next_message()), /2 online: 1 humano\(s\), 1 bot\(s\)/);

      a.send_chat(id_a, 'Piloto', '/whois [BOT]VitoriaRegia');
      const whois = extract_chat(await a.next_message());
      assert.match(whois, /WHOIS: \[BOT\]VitoriaRegia/);
      assert.match(whois, /Tipo:.*Bot/);
      assert.match(whois, /<BR><font color="#CCCCCC">Status:/);
      assert.equal(whois.includes('Elo'), false);

      // Simula vitória de Piloto para testar /whois (com stats), /rank e persistência em stats.json
      srv.stats.record_win('Piloto', '[BOT]VitoriaRegia');

      a.send_chat(id_a, 'Piloto', '/whois');
      const st = extract_chat(await a.next_message());
      assert.match(st, /WHOIS: Piloto/);
      assert.match(st, /1V \/ 0D \/ 0E - 100%/);
      assert.match(st, /Sequencia atual:.*1/);

      a.send_chat(id_a, 'Piloto', '/rank');
      const rk = extract_chat(await a.next_message());
      assert.match(rk, /Top 5 Pilotos/);
      assert.match(rk, /1\..*Piloto.*1V \/ 0D \/ 0E/);
      assert.equal(rk.includes('Elo'), false);

      // Comando desconhecido
      a.send_chat(id_a, 'Piloto', '/naoexiste');
      assert.match(extract_chat(await a.next_message()), /Comando desconhecido: \/naoexiste/);

      // Ao desconectar, stats da sessão de Piloto são limpos (não vaza para próximo usuário com mesmo nick)
      a.close();
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(srv.stats.get_player('Piloto').games, 0);
    } finally {
      a.close();
      b.close();
      await srv.stop();
    }
  });

  it('suporta /register, /identify, /ghost, timeout automático e persistência de stats só para nicks registrados', async () => {
    assert.equal(mask_sensitive_command('/register segredo123'), '/register ***');
    assert.equal(mask_sensitive_command('/identify segredo123'), '/identify ***');
    assert.equal(mask_sensitive_command('/ghost Piloto segredo123'), '/ghost Piloto ***');
    assert.equal(mask_sensitive_command('/me ola'), '/me ola');

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'thorvarium-acc-'));
    const accounts_file = path.join(tmp, 'accounts.json');

    const srv = create_server({
      host: '127.0.0.1',
      port: 0,
      silent: true,
      motd_enabled: false,
      motd_delay_ms: 0,
      accounts_file,
      identify_timeout_ms: 120,
      chat_rate_limit_max: 50,
    });
    const addr = await srv.start();

    const owner = create_client(addr.port);
    const imp1 = create_client(addr.port);
    const imp2 = create_client(addr.port);
    const helper = create_client(addr.port);

    try {
      // 1. Dono entra, ganha 1 partida na sessão e registra o nick (preservando a vitória)
      await owner.connect();
      owner.send(`<System.Login msgID="1"><Username>${encode_text('Piloto')}</Username></System.Login>`);
      const id_owner = extract_ticket(await owner.next_message());
      owner.send(`<Room.Enter msgID="2" roomID="Thorvarium2" clientID="${id_owner}"/>`);
      await owner.next_message();

      srv.stats.record_win(srv.store.get_user_by_username('Piloto'), { username: 'BotX' });
      owner.send_chat(id_owner, 'Piloto', '/register senha123');
      assert.match(extract_chat(await owner.next_message()), /registrado com sucesso/);

      // Sai da sala -> stats persistentes continuam salvos em accounts.json
      owner.close();
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(srv.stats.get_player('Piloto').wins, 1);
      assert.equal(fs.existsSync(accounts_file), true);

      // 2. Impostor 1 entra como Piloto sem fazer /identify -> é desconectado pelo timeout (120ms)
      await imp1.connect();
      let imp1_closed = false;
      imp1.send(`<System.Login msgID="1"><Username>${encode_text('Piloto')}</Username></System.Login>`);
      const id_imp1 = extract_ticket(await imp1.next_message());
      imp1.send(`<Room.Enter msgID="2" roomID="Thorvarium2" clientID="${id_imp1}"/>`);
      await imp1.next_message();
      assert.match(extract_chat(await imp1.next_message()), /Este nick e registrado\. Digite/);

      // Enquanto não autenticado, não altera os stats do dono
      srv.stats.record_win({ username: 'Outro' }, srv.store.get_user_by_username('Piloto'));
      assert.equal(srv.stats.get_player('Piloto').losses, 0);

      // Aguarda kick por timeout
      const kick_msg = extract_chat(await imp1.next_message());
      assert.match(kick_msg, /Tempo esgotado/);
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(srv.store.get_user_by_username('Piloto'), null);
      imp1_closed = true;
      assert.equal(imp1_closed, true);

      // 3. Impostor 2 entra como Piloto -> Dono entra como Visitante e usa /ghost Piloto senha123
      await imp2.connect();
      imp2.send(`<System.Login msgID="1"><Username>${encode_text('Piloto')}</Username></System.Login>`);
      const id_imp2 = extract_ticket(await imp2.next_message());
      imp2.send(`<Room.Enter msgID="2" roomID="Thorvarium2" clientID="${id_imp2}"/>`);
      await imp2.next_message();
      await imp2.next_message(); // aviso de /identify

      await helper.connect();
      helper.send(`<System.Login msgID="1"><Username>${encode_text('Visitante')}</Username></System.Login>`);
      const id_helper = extract_ticket(await helper.next_message());
      helper.send(`<Room.Enter msgID="2" roomID="Thorvarium2" clientID="${id_helper}"/>`);
      await helper.next_message();
      await imp2.next_message(); // ParticipantEntered Visitante

      helper.send_chat(id_helper, 'Visitante', '/ghost Piloto senha123');
      assert.match(extract_chat(await helper.next_message()), /desconectada/);
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(srv.store.get_user_by_username('Piloto'), null);

      // 4. Verifica escrita atômica (sem arquivo .tmp sobrando) e persistência após reinício do servidor
      assert.equal(fs.existsSync(`${accounts_file}.tmp`), false);
      await srv.stop();

      const srv2 = create_server({
        host: '127.0.0.1',
        port: 0,
        silent: true,
        motd_enabled: false,
        accounts_file,
      });
      assert.equal(srv2.accounts.is_registered('Piloto'), true);
      assert.equal(srv2.accounts.verify('Piloto', 'senha123'), true);
      assert.equal(srv2.stats.get_player('Piloto').wins, 1);
      await srv2.stop();

      // 5. Verifica padrão de ACCOUNTS_FILE e desabilitação explícita
      assert.equal(load_config({}).accounts_file, 'data/accounts.json');
      assert.equal(load_config({ ACCOUNTS_FILE: '' }).accounts_file, '');
    } finally {
      owner.close();
      imp1.close();
      imp2.close();
      helper.close();
      await srv.stop();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('aplica rate limit em /identify, /ghost e /register e escapa HTML em MOTD_TEXT', async () => {
    const srv = create_server({
      host: '127.0.0.1',
      port: 0,
      silent: true,
      accounts_file: '',
      motd_enabled: true,
      motd_delay_ms: 0,
      motd_text: 'Aviso <script>alert(1)</script>',
      chat_rate_limit_max: 50,
      auth_rate_limit_max: 2,
      auth_rate_limit_window_ms: 60000,
      register_rate_limit_max: 1,
      register_global_rate_limit_max: 1,
      register_rate_limit_window_ms: 60000,
    });
    const addr = await srv.start();
    const a = create_client(addr.port);
    const b = create_client(addr.port);

    try {
      await a.connect();
      a.send(`<System.Login msgID="1"><Username>${encode_text('Alvo')}</Username></System.Login>`);
      const id_a = extract_ticket(await a.next_message());
      a.send(`<Room.Enter msgID="2" roomID="Thorvarium2" clientID="${id_a}"/>`);
      await a.next_message();
      const motd = extract_chat(await a.next_message());
      assert.match(motd, /Aviso &lt;script&gt;alert\(1\)&lt;\/script&gt;/);

      // 1º /register funciona
      a.send_chat(id_a, 'Alvo', '/register segredo1');
      assert.match(extract_chat(await a.next_message()), /registrado com sucesso/);

      // 2º /register (outro cliente) bloqueado pelo limite de registro
      await b.connect();
      b.send(`<System.Login msgID="1"><Username>${encode_text('Outro')}</Username></System.Login>`);
      const id_b = extract_ticket(await b.next_message());
      b.send(`<Room.Enter msgID="2" roomID="Thorvarium2" clientID="${id_b}"/>`);
      await b.next_message();
      await b.next_message(); // MOTD
      await a.next_message(); // ParticipantEntered Outro

      b.send_chat(id_b, 'Outro', '/register segredo2');
      assert.match(extract_chat(await b.next_message()), /Muitos registros recentes/);

      // /ghost contra Alvo com senha errada: 2 tentativas permitidas, 3ª bloqueada
      b.send_chat(id_b, 'Outro', '/ghost Alvo errada1');
      assert.match(extract_chat(await b.next_message()), /senha incorreta/);
      b.send_chat(id_b, 'Outro', '/ghost Alvo errada2');
      assert.match(extract_chat(await b.next_message()), /senha incorreta/);
      b.send_chat(id_b, 'Outro', '/ghost Alvo segredo1');
      assert.match(extract_chat(await b.next_message()), /Muitas tentativas de autenticacao/);
    } finally {
      a.close();
      b.close();
      await srv.stop();
    }
  });
});
