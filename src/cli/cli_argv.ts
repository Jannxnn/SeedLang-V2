import { printUsage, printVersion } from './cli_usage';
import { initProject } from './cli_dev_tools';

export type CliMode = 'general' | 'vm' | 'web' | 'agent' | 'game' | 'graphics';

export interface ParsedCli {
  mode: CliMode;
  filePath?: string;
  evalCode?: string;
  options: Record<string, unknown>;
  /** Handled by main after parse (async REPL). */
  startRepl?: boolean;
  /** Handled by main after parse. */
  startDebugger?: boolean;
}

/** Parse argv (without `node` / script path). Help/version/init exit the process here. */
export function parseCliArgs(argv: string[]): ParsedCli {
  // CUDA 选项同时支持 `--cu-kernel=pixel` 和 `--cu-kernel pixel` 两种写法。
  // 解析器本身没有通用的 `--opt=value` 拆分，所以在这里先把等号形式摊平。
  argv = argv.flatMap((a) => {
    if (/^--cu-(?:kernel|out|precision)=/.test(a)) {
      const eq = a.indexOf('=');
      return [a.slice(0, eq), a.slice(eq + 1)];
    }
    return [a];
  });
  let mode: CliMode = 'general';
  let filePath: string | undefined;
  let evalCode: string | undefined;
  const options: Record<string, unknown> = {};
  let startRepl = false;
  let startDebugger = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];

    switch (arg) {
      case '--help':
      case '-h':
        printUsage();
        process.exit(0);
        break;
      case '--version':
      case '-v':
        printVersion();
        process.exit(0);
        break;
      case '--eval':
      case '-e':
        evalCode = argv[++i];
        break;
      case '--repl':
        startRepl = true;
        break;
      case '--debugger':
        startDebugger = true;
        break;
      case '--vm':
        mode = 'vm';
        break;
      case '--web':
        mode = 'web';
        filePath = argv[++i];
        break;
      case '--agent':
        mode = 'agent';
        filePath = argv[++i];
        break;
      case '--game':
        mode = 'game';
        filePath = argv[++i];
        break;
      case '--graphics':
        mode = 'graphics';
        filePath = argv[++i];
        break;
      case '--output':
      case '-o':
        options.output = argv[++i];
        break;
      case '--ast':
        options.ast = true;
        break;
      case '--ast-db': {
        const dbPath = argv[++i];
        if (!dbPath || dbPath.startsWith('-')) {
          console.error('--ast-db 需要一个数据库路径，例如: --ast-db .seedlang_ast.db');
          process.exit(2);
        }
        options.astDb = dbPath;
        break;
      }
      case '--tokens':
        options.tokens = true;
        break;
      case '--debug':
        options.debug = true;
        break;
      case '--watch':
      case '-w':
        options.watch = true;
        break;
      case '--compile':
      case '-c':
        options.compile = true;
        break;
      case '--js-cache':
        options.jsCache = argv[++i];
        break;
      case '--format':
        options.format = true;
        break;
      case '--lint':
        options.lint = true;
        break;
      case '--stats':
        options.stats = true;
        break;
      case '--init':
        initProject();
        process.exit(0);
        break;
      case '--minify':
        options.minify = true;
        break;
      case '--source-map':
        options.sourceMap = true;
        break;
      case '--no-memo':
        options.noMemo = true;
        break;
      case '--compile-c':
        options.compileC = true;
        break;
      case '--compile-cu':
        options.compileCu = true;
        break;
      case '--cu-precision': {
        const p = argv[++i];
        if (p === 'float' || p === 'double') options.cuPrecision = p;
        else {
          console.error('--cu-precision 只接受 float 或 double（默认 float）');
          process.exit(2);
        }
        break;
      }
      case '--cu-kernel': {
        const k = argv[++i];
        if (!k || k.startsWith('-')) {
          console.error('--cu-kernel 需要一个函数名（种子里的 fn 名字，形如 fn pixel(x, y)）');
          process.exit(2);
        }
        options.cuKernel = k;
        break;
      }
      case '--cu-out': {
        const v = argv[++i];
        const parts = String(v || '').split(',').map(s => s.trim()).filter(Boolean);
        if (parts.length !== 3) {
          console.error('--cu-out 需要三个全局名，形如 --cu-out=ri,gi,bi（红、绿、蓝）');
          process.exit(2);
        }
        options.cuOut = parts;
        break;
      }
      case '--cu-window':
        options.cuWindow = true;
        break;
      case '--subsystem': {
        const sub = argv[++i];
        if (sub === 'windows' || sub === 'console') options.clcSubsystem = sub;
        break;
      }
      case '--clc-strict':
        options.clcStrict = true;
        break;
      case '--clc-cache':
        options.clcCache = argv[++i];
        break;
      case '--clc-require-native':
        options.clcRequireNative = true;
        break;
      case '--parallel':
        options.parallel = true;
        break;
      case '--acae-diagnostics':
        options.acaeDiagnostics = true;
        break;
      case '--acae-fuse':
        options.acaeFuseRangeLoops = true;
        break;
      case '--gpu':
        options.gpu = true;
        break;
      case '--cuda':
        options.cuda = true;
        options.gpu = true;
        break;
      case '--verbose':
        options.verbose = true;
        break;
      case '--time':
        options.time = true;
        break;
      default:
        if (!arg.startsWith('--') && !arg.startsWith('-')) {
          filePath = arg;
        }
        break;
    }
  }

  return { mode, filePath, evalCode, options, startRepl, startDebugger };
}
