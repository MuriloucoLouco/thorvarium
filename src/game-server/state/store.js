'use strict';

const crypto = require('crypto');

function allocate_client_id(state) {
  if (state.users_by_id.size >= state.max_users) {
    return null;
  }

  // Tentativas aleatórias rápidas
  for (let attempt = 0; attempt < 32; attempt++) {
    const candidate = crypto.randomInt(1, state.max_users + 1);
    if (!state.users_by_id.has(candidate)) {
      return candidate;
    }
  }

  // Fallback determinístico linear sem recursão
  const start = crypto.randomInt(1, state.max_users + 1);
  for (let offset = 0; offset < state.max_users; offset++) {
    const candidate = ((start - 1 + offset) % state.max_users) + 1;
    if (!state.users_by_id.has(candidate)) {
      return candidate;
    }
  }

  return null;
}

function create_user(state, username, socket) {
  const lower = username.toLowerCase();
  if (state.user_id_by_lower_name.has(lower)) {
    return { error: 'username' };
  }

  const clientID = allocate_client_id(state);
  if (clientID === null) {
    return { error: 'server_full' };
  }

  const user = {
    clientID,
    username,
    lower_username: lower,
    roomID: '',
    groupID: 'participants',
    seatID: 'MyseatID',
    socket,
    connected_at: Date.now(),
  };

  state.users_by_id.set(clientID, user);
  state.user_id_by_socket.set(socket, clientID);
  state.user_id_by_lower_name.set(lower, clientID);

  return { user };
}

function get_user_by_id(state, clientID) {
  const id = typeof clientID === 'number'
    ? clientID
    : Number.parseInt(String(clientID), 10);
  if (!Number.isFinite(id)) {
    return null;
  }
  return state.users_by_id.get(id) || null;
}

function get_user_by_socket(state, socket) {
  const id = state.user_id_by_socket.get(socket);
  if (id === undefined) {
    return null;
  }
  return state.users_by_id.get(id) || null;
}

function get_user_by_username(state, username) {
  if (typeof username !== 'string') {
    return null;
  }
  const id = state.user_id_by_lower_name.get(username.toLowerCase());
  if (id === undefined) {
    return null;
  }
  return state.users_by_id.get(id) || null;
}

function has_username(state, username) {
  if (typeof username !== 'string') {
    return false;
  }
  return state.user_id_by_lower_name.has(username.toLowerCase());
}

function get_room_users(state, roomID) {
  if (!roomID) {
    return [];
  }
  const member_ids = state.rooms.get(roomID);
  if (!member_ids || member_ids.size === 0) {
    return [];
  }

  const list = [];
  for (const id of member_ids) {
    const user = state.users_by_id.get(id);
    if (user) {
      list.push(user);
    }
  }
  return list;
}

function leave_room(state, clientID) {
  const user = get_user_by_id(state, clientID);
  if (!user || !user.roomID) {
    return '';
  }

  const old_room_id = user.roomID;
  const members = state.rooms.get(old_room_id);
  if (members) {
    members.delete(user.clientID);
    if (members.size === 0) {
      state.rooms.delete(old_room_id);
    }
  }
  user.roomID = '';
  return old_room_id;
}

function enter_room(state, clientID, roomID) {
  const user = get_user_by_id(state, clientID);
  if (!user || !roomID) {
    return { previous_room_id: '' };
  }

  const previous_room_id = user.roomID;
  if (previous_room_id && previous_room_id !== roomID) {
    leave_room(state, user.clientID);
  }

  let members = state.rooms.get(roomID);
  if (!members) {
    members = new Set();
    state.rooms.set(roomID, members);
  }
  members.add(user.clientID);
  user.roomID = roomID;

  return { previous_room_id };
}

function prune_expired_challenges(state, now = Date.now()) {
  for (const [key, ch] of state.challenges.entries()) {
    if (ch.expires_at <= now) {
      state.challenges.delete(key);
    }
  }
}

function create_challenge(state, from_id, to_id, now = Date.now()) {
  prune_expired_challenges(state, now);
  const key = `${from_id}:${to_id}`;
  const challenge = {
    from_id,
    to_id,
    created_at: now,
    expires_at: now + state.challenge_ttl_ms,
  };
  state.challenges.set(key, challenge);
  return challenge;
}

function has_challenge(state, from_id, to_id, now = Date.now()) {
  const key = `${from_id}:${to_id}`;
  const ch = state.challenges.get(key);
  if (!ch) {
    return false;
  }
  if (ch.expires_at <= now) {
    state.challenges.delete(key);
    return false;
  }
  return true;
}

function remove_challenge(state, from_id, to_id) {
  return state.challenges.delete(`${from_id}:${to_id}`);
}

function clear_challenges_for_user(state, clientID) {
  for (const [key, ch] of state.challenges.entries()) {
    if (ch.from_id === clientID || ch.to_id === clientID) {
      state.challenges.delete(key);
    }
  }
}

function start_battle(state, p1_id, p2_id, now = Date.now()) {
  if (p1_id === p2_id) {
    return null;
  }
  if (state.battle_id_by_user_id.has(p1_id) || state.battle_id_by_user_id.has(p2_id)) {
    return null;
  }

  const id = state.next_battle_id++;
  const battle = { id, p1: p1_id, p2: p2_id, started_at: now };
  state.battles.set(id, battle);
  state.battle_id_by_user_id.set(p1_id, id);
  state.battle_id_by_user_id.set(p2_id, id);
  remove_challenge(state, p1_id, p2_id);
  remove_challenge(state, p2_id, p1_id);
  return battle;
}

function get_battle_for_user(state, clientID) {
  const battle_id = state.battle_id_by_user_id.get(clientID);
  if (battle_id === undefined) {
    return null;
  }
  return state.battles.get(battle_id) || null;
}

function get_opponent(state, clientID) {
  const battle = get_battle_for_user(state, clientID);
  if (!battle) {
    return null;
  }
  const opponent_id = battle.p1 === clientID ? battle.p2 : battle.p1;
  return state.users_by_id.get(opponent_id) || null;
}

function is_in_battle_with(state, user_id_a, user_id_b) {
  const battle = get_battle_for_user(state, user_id_a);
  if (!battle) {
    return false;
  }
  return (
    (battle.p1 === user_id_a && battle.p2 === user_id_b) ||
    (battle.p1 === user_id_b && battle.p2 === user_id_a)
  );
}

function end_battle_for_user(state, clientID) {
  const battle = get_battle_for_user(state, clientID);
  if (!battle) {
    return null;
  }

  state.battles.delete(battle.id);
  state.battle_id_by_user_id.delete(battle.p1);
  state.battle_id_by_user_id.delete(battle.p2);

  const opponent_id = battle.p1 === clientID ? battle.p2 : battle.p1;
  return {
    battle,
    opponent: state.users_by_id.get(opponent_id) || null,
  };
}

function remove_user(state, clientID) {
  const user = get_user_by_id(state, clientID);
  if (!user) {
    return null;
  }

  const roomID = leave_room(state, user.clientID);
  const ended_battle = end_battle_for_user(state, user.clientID);
  clear_challenges_for_user(state, user.clientID);

  state.users_by_id.delete(user.clientID);
  state.user_id_by_socket.delete(user.socket);
  state.user_id_by_lower_name.delete(user.lower_username);

  return {
    user,
    roomID,
    opponent: ended_battle ? ended_battle.opponent : null,
  };
}

function get_stats(state) {
  return {
    users: state.users_by_id.size,
    rooms: state.rooms.size,
    challenges: state.challenges.size,
    battles: state.battles.size,
  };
}

function set_next_battle_id(state, next_id) {
  const parsed = Number.parseInt(String(next_id), 10);
  if (Number.isFinite(parsed) && parsed > state.next_battle_id) {
    state.next_battle_id = parsed;
  }
  return state.next_battle_id;
}

function create_store({ max_users = 99999, challenge_ttl_ms = 60000, initial_battle_id = 1 } = {}) {
  const parsed_initial = Number.parseInt(String(initial_battle_id), 10);
  const state = {
    max_users,
    challenge_ttl_ms,
    users_by_id: new Map(),
    user_id_by_socket: new Map(),
    user_id_by_lower_name: new Map(),
    rooms: new Map(), // roomID -> Set<clientID>
    challenges: new Map(), // `${from_id}:${to_id}` -> { from_id, to_id, created_at, expires_at }
    battles: new Map(), // battle_id -> { id, p1, p2, started_at }
    battle_id_by_user_id: new Map(), // clientID -> battle_id
    next_battle_id: Number.isFinite(parsed_initial) && parsed_initial >= 1 ? parsed_initial : 1,
  };

  return {
    rooms: state.rooms,
    challenges: state.challenges,
    battles: state.battles,
    create_user: (username, socket) => create_user(state, username, socket),
    get_user_by_id: (clientID) => get_user_by_id(state, clientID),
    get_user_by_socket: (socket) => get_user_by_socket(state, socket),
    get_user_by_username: (username) => get_user_by_username(state, username),
    has_username: (username) => has_username(state, username),
    get_room_users: (roomID) => get_room_users(state, roomID),
    enter_room: (clientID, roomID) => enter_room(state, clientID, roomID),
    leave_room: (clientID) => leave_room(state, clientID),
    prune_expired_challenges: (now) => prune_expired_challenges(state, now),
    create_challenge: (from_id, to_id, now) => create_challenge(state, from_id, to_id, now),
    has_challenge: (from_id, to_id, now) => has_challenge(state, from_id, to_id, now),
    remove_challenge: (from_id, to_id) => remove_challenge(state, from_id, to_id),
    clear_challenges_for_user: (clientID) => clear_challenges_for_user(state, clientID),
    set_next_battle_id: (next_id) => set_next_battle_id(state, next_id),
    start_battle: (p1_id, p2_id, now) => start_battle(state, p1_id, p2_id, now),
    get_battle_for_user: (clientID) => get_battle_for_user(state, clientID),
    get_opponent: (clientID) => get_opponent(state, clientID),
    is_in_battle_with: (a, b) => is_in_battle_with(state, a, b),
    end_battle_for_user: (clientID) => end_battle_for_user(state, clientID),
    remove_user: (clientID) => remove_user(state, clientID),
    get_stats: () => get_stats(state),
  };
}

module.exports = { create_store };
