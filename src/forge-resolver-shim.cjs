// Forge's production bundler concatenates ESM app modules without wiring the
// default-export interop for CJS modules, so `new Resolver()` on the class's
// default import crashes at runtime. Requiring through a .cjs shim keeps the
// CommonJS interop webpack generates for plain CJS modules.
const mod = require('@forge/resolver');
module.exports = mod.default || mod;
