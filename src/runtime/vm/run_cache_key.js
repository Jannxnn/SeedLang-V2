'use strict';

/**
 * 字节码 / JIT 缓存的**文本键**：源码 + import 解析基准。
 *
 * 为什么必须带上 sourcePath：普通 `import "<文件>"` 是在**编译期**内联展开的
 * （见 `compiler.js` 的 `_inlineFileImports`），内联结果取决于"相对哪个目录找文件"。
 * 缓存若只按源码正文做键，同一段文本在不同目录（典型场景：各测试往自己的临时目录
 * 写一份内容相同的 `lib.seed`）会命中别人编译出的字节码 —— 静默跑错模块，
 * 而且只在"先跑过另一个目录"时才复现。
 *
 * 未设置 sourcePath 时原样返回，缓存键与行为跟改动前完全一致。
 * 读取 VM 实例上的 `_sourcePath`（由构造选项 / run 的 sourcePath 选项设置）。
 */
function runCacheKey(owner, code) {
    const sourcePath = owner && owner._vm ? owner._vm._sourcePath : null;
    return sourcePath ? code + '\u0000' + sourcePath : code;
}

module.exports = {
    runCacheKey
};
