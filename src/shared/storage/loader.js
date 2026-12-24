'use strict';

function require_optional(pkg_name, backend_name) {
  try {
    return require(pkg_name);
  } catch (err) {
    if (err && err.code === 'MODULE_NOT_FOUND' && String(err.message).includes(`'${pkg_name}'`)) {
      throw new Error(
        `Backend "${backend_name}" configurado, mas o pacote "${pkg_name}" não está instalado. ` +
        `Execute: npm install ${pkg_name}`
      );
    }
    throw err;
  }
}

function load_adapter(backend_name) {
  switch (backend_name) {
    case 'none':
      return require('./adapters/none.js');
    case 'file':
      return require('./adapters/file.js');
    case 'sqlite':
      return require('./adapters/sqlite.js');
    case 'postgres':
      return require('./adapters/postgres.js');
    case 'mongodb':
      return require('./adapters/mongodb.js');
    default:
      throw new Error(`Backend de armazenamento desconhecido: "${backend_name}".`);
  }
}

module.exports = { require_optional, load_adapter };
