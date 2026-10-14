module.exports = {
  roots: ['<rootDir>/tests'],
  modulePathIgnorePatterns: ['<rootDir>/editors/vscode'],
  testPathIgnorePatterns: ['<rootDir>/node_modules/', '<rootDir>/dist/'],
  // 项目现有测试是独立 node 脚本（test-*.js，由 tests/test-suite.js 编排），
  // 不是 jest 用例；这里只匹配标准 jest 命名，避免 jest 误把 runner 脚本当用例跑而失败。
  // 将来若新增 jest 风格测试（*.test.js / *.spec.js），放 tests/ 下即会被自动发现。
  testMatch: ['<rootDir>/tests/**/*.test.js', '<rootDir>/tests/**/*.spec.js'],
  passWithNoTests: true,
};
