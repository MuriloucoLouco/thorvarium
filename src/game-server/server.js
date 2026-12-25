'use strict';

const net = require('net');
const { load_config } = require('./config.js');
const { create_logger } = require('../shared/logger.js');
const { create_store } = require('./state/store.js');
const { create_moderation } = require('./services/moderation.js');
const { create_battle_recorder } = require('./services/recorder.js');
const { create_accounts_service } = require('./services/accounts.js');
const { create_chat_history_service } = require('./services/chat_history.js');
const { create_stats_service } = require('./services/stats.js');
const { create_storage } = require('../shared/storage/index.js');
const { create_socket_framer, safe_write } = require('../shared/protocol/framing.js');
const { load_policy_xml, parse_xml_message, build_exception, build_heartbeat } = require('../shared/protocol/xml.js');
const { create_router } = require('./handlers/router.js');

function handle_raw_message(ctx, socket, state, raw_message) {
  state.last_seen = Date.now();
  ctx.logger.debug('RECEBIDO >>>', raw_message);

  const parsed = parse_xml_message(raw_message);
  if (!parsed.ok) {
    ctx.logger.warn(`XML inválido de ${state.ip}: ${parsed.error.message}`);
    safe_write(socket, build_exception(0), ctx.config.max_write_queue_bytes);
    return;
  }

  const res = ctx.router.route(parsed.root, socket);
  if (!res) return;

  ctx.logger.debug('RESPOSTA XML >>>', res);
  safe_write(socket, res, ctx.config.max_write_queue_bytes);
}

function handle_connection(ctx, socket) {
  const ip = socket.remoteAddress || 'unknown';

  if (ctx.moderation.is_banned(ip)) {
    ctx.logger.warn(`Conexão recusada de IP banido (${ip}).`);
    socket.destroy();
    return;
  }

  if (!ctx.moderation.register_connection(ip)) {
    ctx.logger.warn(`Limite de conexões por IP atingido (${ip}), recusando conexão.`);
    socket.destroy();
    return;
  }

  const state = { ip, last_seen: Date.now() };
  ctx.sockets.set(socket, state);
  ctx.logger.info(`Conexão aberta: ${ip}`);

  let cleaned_up = false;
  function cleanup() {
    if (cleaned_up) return;
    cleaned_up = true;
    ctx.sockets.delete(socket);
    const user = ctx.store.get_user_by_socket(socket);
    if (user) {
      ctx.logger.info(`Usuário desconectado: ${ctx.logger.format_user(user)}`);
      ctx.router.disconnect_user(user);
    }
    ctx.moderation.release_connection(ip, socket);
  }

  const framer = create_socket_framer({
    max_packet_bytes: ctx.config.max_packet_bytes,
    on_overflow(size) {
      ctx.logger.warn(`Pacote excedeu limite (${size} bytes) de ${ip}; encerrando conexão.`);
      socket.destroy();
    },
    on_message: (raw_message) => handle_raw_message(ctx, socket, state, raw_message),
  });

  socket.on('data', (chunk) => framer.push(chunk));
  socket.on('close', () => {
    framer.reset();
    cleanup();
  });
  socket.on('error', (err) => {
    if (err.code === 'EPIPE' || err.code === 'ECONNRESET') {
      ctx.logger.debug(`Erro de socket (${err.code}) de ${ip}`);
    } else {
      ctx.logger.warn(`Erro de socket de ${ip}: ${err.message}`);
    }
    cleanup();
  });
}

function tick_heartbeat(ctx, now = Date.now()) {
  ctx.store.prune_expired_challenges(now);

  for (const [socket, state] of ctx.sockets.entries()) {
    if (socket.destroyed) {
      ctx.sockets.delete(socket);
      continue;
    }

    if (now - state.last_seen > ctx.config.heartbeat_timeout_ms) {
      ctx.logger.warn(`Timeout de inatividade para ${state.ip}; desconectando.`);
      socket.destroy();
      continue;
    }

    if (ctx.store.get_user_by_socket(socket)) {
      safe_write(socket, ctx.heartbeat_xml, ctx.config.max_write_queue_bytes);
    }
  }
}

function create_server(overrides = {}) {
  const config = Object.freeze({ ...load_config(), ...overrides });
  const owns_storage = !overrides.storage;
  const storage_overrides = {
    ...(config.storage_config || {}),
    ...(overrides.storage_config || {}),
    ...(overrides.accounts_file !== undefined ? { accounts_file: overrides.accounts_file } : {}),
    ...(overrides.replays_dir !== undefined ? { replays_dir: overrides.replays_dir } : {}),
    ...(overrides.log_file !== undefined ? { log_file: overrides.log_file } : {}),
    ...(overrides.log_format !== undefined ? { log_format: overrides.log_format } : {}),
  };
  if (overrides.log_file && (!overrides.storage_config || !overrides.storage_config.logs_storage)) {
    storage_overrides.logs_storage = 'file';
  }
  if (overrides.record_battles && storage_overrides.replays_storage === 'none') {
    storage_overrides.replays_storage = storage_overrides.backend || 'file';
  }
  const storage = overrides.storage || create_storage(storage_overrides);
  const use_storage_log_sink = storage.config && storage.config.logs_storage !== 'none';
  const replays_enabled = Boolean(config.record_battles) || (storage.config && storage.config.replays_storage !== 'none');

  const logger = create_logger({
    debug_mode: config.debug_mode,
    silent: Boolean(overrides.silent),
    log_file: use_storage_log_sink ? '' : config.log_file,
    log_format: config.log_format,
    service: 'game-server',
    sink: use_storage_log_sink ? storage.logs : null,
  });

  const recorder = create_battle_recorder({
    enabled: replays_enabled,
    dir: config.replays_dir,
    storage: storage.replays,
    logger,
  });

  const accounts = create_accounts_service({
    accounts_file: config.accounts_file,
    storage: storage.accounts,
    logger,
  });

  const chat_history = create_chat_history_service({
    storage: storage.chat,
  });

  const stats = create_stats_service({ accounts });

  const store = create_store({
    max_users: config.max_users,
    challenge_ttl_ms: config.challenge_ttl_ms,
  });

  const moderation = create_moderation({
    max_connections_per_ip: config.max_connections_per_ip,
    trusted_proxy_ips: config.trusted_proxy_ips,
    trusted_proxy_max_connections: config.trusted_proxy_max_connections,
    banned_ips: config.banned_ips,
    reserved_usernames: config.reserved_usernames,
    chat_rate_limit_max: config.chat_rate_limit_max,
    chat_rate_limit_window_ms: config.chat_rate_limit_window_ms,
    login_rate_limit_max: config.login_rate_limit_max,
    login_rate_limit_window_ms: config.login_rate_limit_window_ms,
    auth_rate_limit_max: config.auth_rate_limit_max,
    auth_rate_limit_window_ms: config.auth_rate_limit_window_ms,
    register_rate_limit_max: config.register_rate_limit_max,
    register_rate_limit_window_ms: config.register_rate_limit_window_ms,
    register_global_rate_limit_max: config.register_global_rate_limit_max,
  });

  const policy_xml = load_policy_xml(overrides.policy_path);
  const router = create_router({ store, moderation, recorder, accounts, chat_history, stats, config, logger, policy_xml });

  const ctx = {
    config,
    logger,
    store,
    moderation,
    router,
    sockets: new Map(), // socket -> { ip, last_seen }
    heartbeat_xml: build_heartbeat(),
  };

  const server = net.createServer((socket) => handle_connection(ctx, socket));
  let heartbeat_timer = null;

  function start() {
    return (async () => {
      await storage.init();
      await accounts.init();
      if (storage.replays && typeof storage.replays.get_last_battle_id === 'function') {
        try {
          const last_battle_id = await storage.replays.get_last_battle_id();
          if (Number.isFinite(last_battle_id) && last_battle_id > 0) {
            store.set_next_battle_id(last_battle_id + 1);
          }
        } catch (err) {
          logger.warn(`Falha ao recuperar último battle_id do storage: ${err.message}`);
        }
      }
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(config.port, config.host, () => {
          server.removeListener('error', reject);
          heartbeat_timer = setInterval(() => tick_heartbeat(ctx), config.heartbeat_interval_ms);
          heartbeat_timer.unref(); // não impede o processo de encerrar sozinho
          const addr = server.address();
          if (config.debug_mode) logger.debug('DEBUG MODE ativo');
          logger.info(`Servidor Thorvarium rodando em ${addr.address}:${addr.port}`);
          resolve(addr);
        });
      });
    })();
  }

  function stop() {
    return new Promise((resolve) => {
      if (heartbeat_timer) {
        clearInterval(heartbeat_timer);
        heartbeat_timer = null;
      }
      for (const socket of ctx.sockets.keys()) {
        socket.destroy();
      }
      ctx.sockets.clear();
      const finish = () => {
        logger.close();
        Promise.resolve()
          .then(() => accounts.flush())
          .then(() => chat_history.flush())
          .then(() => (owns_storage ? storage.close() : storage.flush()))
          .catch(() => {})
          .finally(resolve);
      };
      if (!server.listening) {
        finish();
        return;
      }
      server.close(finish);
    });
  }

  return {
    server,
    store,
    moderation,
    accounts,
    chat_history,
    storage,
    stats,
    config,
    start,
    stop,
    run_heartbeat_tick: (now) => tick_heartbeat(ctx, now),
  };
}

module.exports = { create_server };
