'use strict';

function create_chat_history_service({ storage = null } = {}) {
  const adapter = storage && typeof storage.append === 'function' ? storage : null;

  function record_chat({ room_id, sender, text } = {}) {
    if (!adapter || !sender || !text) return;
    adapter.append({
      ts: new Date().toISOString(),
      room_id: room_id || '',
      kind: 'chat',
      sender,
      target: null,
      text,
    });
  }

  function record_recado({ room_id, sender, target, text, color } = {}) {
    if (!adapter || !sender || !text) return;
    adapter.append({
      ts: new Date().toISOString(),
      room_id: room_id || '',
      kind: 'recado',
      sender,
      target: target || null,
      text,
      extra: color ? { color } : undefined,
    });
  }

  async function flush() {
    if (adapter && typeof adapter.flush === 'function') {
      await adapter.flush();
    }
  }

  return {
    record_chat,
    record_recado,
    flush,
  };
}

module.exports = { create_chat_history_service };
