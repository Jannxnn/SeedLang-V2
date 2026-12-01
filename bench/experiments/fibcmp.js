const cp=require('child_process'),path=require('path');
const env={...process.env,PATH:`C://msys64//clang64//bin;C://msys64//ucrt64//bin;${process.env.PATH}`};
const V=['fib_g_v4','fib_g_lto','fib_c_v4','fib_c_lto'];
function run(id){const t=process.hrtime.bigint();const r=cp.spawnSync(path.join(__dirname,id+'.exe'),[],{stdio:['ignore','pipe','pipe'],env:{...env,BENCH_N:'42',BENCH_REPS:'3'},encoding:'utf8'});if(r.status!==0)throw new Error(id+' exit '+r.status);return {ms:Number(process.hrtime.bigint()-t)/1e6,out:String(r.stdout).trim()};}
const outs={};for(const v of V){const r=run(v);outs[v]=r.out;}
console.log('输出一致性:', new Set(Object.values(outs)).size===1 ? '全部相同 = '+Object.values(outs)[0] : '⚠ 不一致 '+JSON.stringify(outs));
const acc={};for(const v of V)acc[v]=[];
for(let i=0;i<5;i++){const ord=V.map((_,k)=>V[(k+i)%V.length]);const ms={};for(const v of ord)ms[v]=run(v).ms;for(const v of V)acc[v].push(ms[v]);}
const med=x=>{const s=[...x].sort((a,b)=>a-b);return s[Math.floor(s.length/2)];};
for(const v of V)console.log(`  ${v.padEnd(10)} ${med(acc[v]).toFixed(0)}ms`);
