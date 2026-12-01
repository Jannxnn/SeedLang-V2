## 改了什么

<!-- 一句话说清楚，不要写"修复了一些问题" -->

## 为什么

<!-- 关联 issue：Closes #123 -->

## 怎么验证的

<!-- 勾选实际跑过的，没跑的别勾 -->

- [ ] `npm test`（quick + standard）
- [ ] `node tests/test-suite.js --full`
- [ ] 涉及 CLC / 自举：`npm run verify:clc-fixedpoint`
- [ ] 涉及 CLC / 自举：`npm run verify:clc-seed -- --stage0=source`
- [ ] 涉及 VM 种子：`npm run verify:vm-compiler-seed` / `verify:vm-core-seed`
- [ ] 手工跑了示例（写明哪个）

## 检查项

- [ ] 没有提交生成物（`dist/`、`*.exe`、`--compile-c` 产生的 `.c`、截图调试产物）
- [ ] 改了行为就同步了 `docs/` 与 `CHANGELOG.md`
- [ ] 新增门禁/测试时，确认它在 CI 里**能变红**（不是永远 SKIP）
- [ ] 提交信息说明了动机，而不只是动作
