// Every module of Node loads, with the same names in it. What does not work yet says so when somebody uses it.
process.removeAllListeners('warning');
const { builtinModules } = require('node:module');

/** These depend on the C library, and on how the image's Node was built. */
const OTHERS = ['SIGUNUSED', 'RTLD_DEEPBIND', 'noProcessWarnings'];

for (const name of builtinModules.filter((name) => !name.startsWith('_')).sort()) {
  try {
    console.log(name, Object.keys(require(name)).filter((key) => !OTHERS.includes(key)).sort().join(' '));
  } catch (error) {
    console.log(name, 'does not load:', error.message);
  }
}
