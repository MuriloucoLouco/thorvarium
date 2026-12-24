'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { create_store } = require('../../src/game-server/state/store.js');

describe('store: gerenciamento de memória O(1) e ciclo de vida', () => {
  it('cria usuários, impede duplicatas case-insensitive e respeita max_users', () => {
    const store = create_store({ max_users: 2 });
    const s1 = { id: 1 };
    const s2 = { id: 2 };
    const s3 = { id: 3 };

    const r1 = store.create_user('Piloto', s1);
    assert.ok(r1.user);
    assert.equal(store.get_user_by_socket(s1), r1.user);
    assert.equal(store.get_user_by_username('PILOTO'), r1.user);

    const dup = store.create_user('piloto', s2);
    assert.equal(dup.error, 'username');

    const r2 = store.create_user('Outro', s2);
    assert.ok(r2.user);

    const full = store.create_user('Terceiro', s3);
    assert.equal(full.error, 'server_full');
  });

  it('gerencia entrada/saída de salas e remove salas vazias automaticamente', () => {
    const store = create_store();
    const { user: u1 } = store.create_user('Alice', { id: 1 });
    const { user: u2 } = store.create_user('Bob', { id: 2 });

    store.enter_room(u1.clientID, 'Thorvarium2');
    store.enter_room(u2.clientID, 'Thorvarium2');
    assert.equal(store.get_room_users('Thorvarium2').length, 2);

    // Trocar de sala remove da sala anterior
    const { previous_room_id } = store.enter_room(u1.clientID, 'Thorvarium');
    assert.equal(previous_room_id, 'Thorvarium2');
    assert.equal(store.get_room_users('Thorvarium2').length, 1);
    assert.equal(store.get_room_users('Thorvarium').length, 1);

    store.leave_room(u2.clientID);
    assert.equal(store.rooms.has('Thorvarium2'), false);
    store.leave_room(u1.clientID);
    assert.equal(store.rooms.has('Thorvarium'), false);
  });

  it('expira desafios por TTL e limpa batalhas/referências ao remover usuário', () => {
    const store = create_store({ challenge_ttl_ms: 1000 });
    const { user: u1 } = store.create_user('Alice', { id: 1 });
    const { user: u2 } = store.create_user('Bob', { id: 2 });

    store.enter_room(u1.clientID, 'Thorvarium2');
    store.enter_room(u2.clientID, 'Thorvarium2');

    store.create_challenge(u1.clientID, u2.clientID, 1000);
    assert.equal(store.has_challenge(u1.clientID, u2.clientID, 1500), true);
    assert.equal(store.has_challenge(u1.clientID, u2.clientID, 2500), false);

    // Novo desafio -> aceita -> inicia batalha
    store.create_challenge(u1.clientID, u2.clientID, 3000);
    const battle = store.start_battle(u1.clientID, u2.clientID, 3100);
    assert.ok(battle);
    assert.equal(store.is_in_battle_with(u1.clientID, u2.clientID), true);
    assert.equal(store.get_opponent(u1.clientID), u2);
    assert.equal(store.get_opponent(u2.clientID), u1);

    // Remover u1 deve encerrar a batalha e liberar u2 sem reter referência
    const removed = store.remove_user(u1.clientID);
    assert.equal(removed.roomID, 'Thorvarium2');
    assert.equal(removed.opponent, u2);
    assert.equal(store.get_opponent(u2.clientID), null);
    assert.equal(store.get_battle_for_user(u2.clientID), null);
    assert.equal(store.battles.size, 0);

    store.remove_user(u2.clientID);
    assert.deepEqual(store.get_stats(), { users: 0, rooms: 0, challenges: 0, battles: 0 });
  });
});
