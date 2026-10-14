'use strict';
// VM 内置函数 - IO 模块。
//
// 设计边界（是选择，不是遗漏）：
//   - 提供 print / gui.log，以及不涉及文件系统的时钟 time() / timestamp()。
//   - **不提供** readFile / writeFile / exists / listDir / remove / mkdir / date：
//     VM 路径定位为受约束的执行环境（配合 global_sanitizer、import_policy、execution_budget），
//     不给脚本直接的文件系统与日期对象能力。需要这些能力的脚本请走默认解释器路径。
//   - `sleep` 由 ai_async.js 提供（同步阻塞实现），故不在此重复定义。
//
// 注意：time() 曾经缺失，于是 vm.time() 静默得到 null，任何用 time() 测 VM 耗时的脚本都会
// 得到垃圾结果（例如把 11 秒的负载报成 1ms）。保持它与解释器语义一致：毫秒时间戳。

function createIoBuiltins(vm) {
    return {
        print: (args) => {
            const s = args.map(a => vm.str(a)).join(' ');
            if (!vm.output) {
                vm.output = [];
            }
            vm.output.push(s);
            return null;
        },
        // 与解释器一致：Date.now() 毫秒
        time: () => Date.now(),
        // 与解释器一致：Unix 秒
        timestamp: () => Math.floor(Date.now() / 1000),
        gui: {
            log: (args) => {
                const s = args.map(a => vm.str(a)).join(' ');
                if (!vm._suppressConsoleLog) console.log(s);
                if (!vm.output) {
                    console.log('DEBUG: this.output is undefined in gui logger!');
                    console.log('DEBUG: stack trace:', new Error().stack);
                    vm.output = [];
                }
                vm.output.push(s);
                return null;
            }
        }
    };
}

module.exports = {
    createIoBuiltins
};
