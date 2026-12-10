const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const zustand = require('zustand');
const root = path.resolve(__dirname, '../..');

// 执行实际 TypeScript 源码，桥和浏览器边界由各行为用例控制；不产出临时编译文件。
function loadSource(relative, mocks = {}, globals = {}) {
  const filename = path.join(root, relative);
  const source = fs.readFileSync(filename, 'utf8');
  const { outputText } = ts.transpileModule(source, { fileName: filename, compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
    jsx: ts.JsxEmit.ReactJSX,
  } });
  const module = { exports: {} };
  const context = vm.createContext({ module, exports: module.exports,
    require(name) {
      if (Object.hasOwn(mocks, name)) return mocks[name];
      if (name === 'zustand') return zustand;
      throw new Error(`未模拟的依赖 ${name}`);
    }, URL, console, Date, Map, Set, Promise, Error, Uint8Array,
    setTimeout, clearTimeout, ...globals,
  });
  vm.runInContext(outputText, context, { filename });
  return module.exports;
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
async function flush() {
  for (let i = 0; i < 16; i++) await Promise.resolve();
}

module.exports = { loadSource, deferred, flush };
