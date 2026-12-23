'use strict';

function push_chunk(state, chunk) {
  if (!Buffer.isBuffer(chunk)) {
    chunk = Buffer.from(chunk, 'latin1');
  }
  if (chunk.length === 0) return;

  state.buffer = state.buffer.length === 0 ? chunk : Buffer.concat([state.buffer, chunk]);

  // XMLSocket do Flash separa cada mensagem com byte nulo (\0)
  let null_index = state.buffer.indexOf(0);
  while (null_index !== -1) {
    if (null_index > state.max_packet_bytes) {
      state.buffer = Buffer.alloc(0);
      if (state.on_overflow) state.on_overflow(null_index);
      return;
    }

    const frame = state.buffer.subarray(0, null_index);
    state.buffer = state.buffer.subarray(null_index + 1);
    if (frame.length > 0) {
      state.on_message(frame.toString('latin1'));
    }

    null_index = state.buffer.indexOf(0);
  }

  if (state.buffer.length > state.max_packet_bytes) {
    const size = state.buffer.length;
    state.buffer = Buffer.alloc(0);
    if (state.on_overflow) state.on_overflow(size);
  }
}

function create_socket_framer({ max_packet_bytes = 65536, on_message, on_overflow }) {
  const state = {
    buffer: Buffer.alloc(0),
    max_packet_bytes,
    on_message,
    on_overflow,
  };

  return {
    push: (chunk) => push_chunk(state, chunk),
    reset: () => {
      state.buffer = Buffer.alloc(0);
    },
  };
}

function safe_write(socket, payload, max_write_queue_bytes = 256 * 1024) {
  if (!socket || socket.destroyed || !socket.writable) {
    return false;
  }

  if (socket.writableLength > max_write_queue_bytes) {
    socket.destroy(new Error('Write queue overflow (slow client)'));
    return false;
  }

  try {
    socket.write(payload + '\0', 'latin1');
    return true;
  } catch (_) {
    return false;
  }
}

module.exports = { create_socket_framer, safe_write };
