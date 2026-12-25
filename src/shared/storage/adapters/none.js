'use strict';

function create_none_adapter() {
  return {
    name: 'none',
    async init() {},
    accounts: {
      async load_all() {
        return new Map();
      },
      save() {},
      async flush() {},
    },
    chat: {
      append() {},
      async flush() {},
    },
    replays: {
      save() {},
      async get_last_battle_id() {
        return 0;
      },
      async flush() {},
    },
    logs: {
      write() {},
      async flush() {},
    },
    async flush() {},
    async close() {},
  };
}

module.exports = { create_adapter: create_none_adapter };
