'use strict';

function accepted(user) {
  return `<font color="#ffff00" size="12">O jogador <font size="12" color="#ffffff">${user.username}</font> aceitou seu desafio. Clique <a href="asfunction:jogar,${user.username}"><u>aqui</u></a> para jogar.</font><BR>`;
}

function refused(user) {
  return `<font color="#33ff00">O jogador <font size="12" color="#ffffff">${user.username}</font> recusou seu desafio.</font><BR>`;
}

function playing(user, opponent, is_mac_roman = false) {
  // \x87 e \x8b são á/ã em MacRoman; \xe1 e \xe3 são em Latin-1
  const esta = is_mac_roman ? 'est\x87' : 'est\xe1';
  const nao = is_mac_roman ? 'n\x8bo' : 'n\xe3o';
  return `<font color="#33ff00">O jogador <font size="12" color="#ffffff">${user.username}</font> ${esta} numa batalha com <font size="12" color="#ffffff">${opponent.username}</font> e ${nao} pode aceitar seu desafio.</font><BR>`;
}

function newbattle(user, opponent) {
  return `<font color="#ffffff" size="12">Nova batalha! ${user.username} X ${opponent.username}.</font><BR>`;
}

function battle_won(user, opponent, rounds) {
  return `<font color="#ffffff" size="12">Batalha encerrada: ${user.username} derrotou ${opponent.username}. A batalha durou ${rounds} rounds.</font><BR>`;
}

function battle_draw(user, opponent, rounds) {
  return `<font color="#ffffff" size="12">Batalha encerrada: ${user.username} e ${opponent.username} empataram. A batalha durou ${rounds} rounds.</font><BR>`;
}

function backtochat(user) {
  return `<font color="#ffffff" size="12">${user.username} voltou para a sala.</font><BR>`;
}

function chat(user, text) {
  return `<font size="12" color="#ffffff">[${user.username}]</font><font color="#cccccc"> ${text}</font><BR>`;
}

function recado(user, text, color) {
  return `<font color="${color}">${user.username} - ${text}</font><BR>`;
}

module.exports = {
  accepted,
  refused,
  playing,
  newbattle,
  battle_won,
  battle_draw,
  backtochat,
  chat,
  recado,
};
