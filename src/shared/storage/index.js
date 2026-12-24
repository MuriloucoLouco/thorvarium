'use strict';

const { load_storage_config } = require('./config.js');
const { load_adapter } = require('./loader.js');

function create_storage(config_overrides = {}, options = {}) {
  const config = Object.freeze({ ...load_storage_config(), ...config_overrides });
  const adapters = new Map();

  function get_adapter(backend_name) {
    if (adapters.has(backend_name)) {
      return adapters.get(backend_name);
    }
    const mod = load_adapter(backend_name);
    const adapter = mod.create_adapter(config, options);
    adapters.set(backend_name, adapter);
    return adapter;
  }

  const accounts_adapter = get_adapter(config.accounts_storage);
  const chat_adapter = get_adapter(config.chat_history_storage);
  const replays_adapter = get_adapter(config.replays_storage);
  const logs_adapter = get_adapter(config.logs_storage);

  return {
    config,
    accounts: accounts_adapter.accounts,
    chat: chat_adapter.chat,
    replays: replays_adapter.replays,
    logs: logs_adapter.logs,
    async init() {
      await Promise.all([...adapters.values()].map((a) => a.init()));
    },
    async flush() {
      await Promise.all([...adapters.values()].map((a) => a.flush()));
    },
    async close() {
      await Promise.all([...adapters.values()].map((a) => a.close()));
    },
  };
}

module.exports = { create_storage, load_storage_config };
