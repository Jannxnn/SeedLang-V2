const cp=require('child_process'),path=require('path'),fs=require('fs');
const ROOT=path.resolve(__dirname,'..','..');
const env={...process.env,PATH:`C://msys64//ucrt64//bin;${process.env.PATH}`};
const GCC='C://msys64//ucrt64//bin//gcc.exe';
const TESTS=[{name:'fib',n:'42',reps:'3'},{name:'loop',n:'1000000000'},{name:'array',n:'80000000'},{name:'nested',n:'25000'},{name:'string',n:'20000000'},{name:'math',n:'50000000'}];
const V=[['cur','-O3','-march=native'],['v4+lto','-O3','-march=x86-64-v4','-flto'],['v3+lto','-O3','-march=x86-64-v3','-flto']];
function sh(c,a){const r=cp.spawnSync(c,a,{stdio:['ignore','pipe','pipe'],env,encoding:'utf8'});if(r.status!==0)throw new Error(path.basename(c)+': '+String(r.stderr).slice(0,200));}
function run(exe,t){const t0=process.hrtime.bigint();const r=cp.spawnSync(exe,[],{stdio:['ignore','pipe','pipe'],env:{...env,BENCH_N:t.n,BENCH_REPS:t.reps||'1'},encoding:'utf8'});if(r.status!==0)throw new Error('exit '+r.status);return {ms:Number(process.hrtime.bigint()-t0)/1e6,out:String(r.stdout).trim()};}
function med(x){const s=[...x].sort((a,b)=>a-b);const m=Math.floor(s.length/2);return s.length%2?s[m]:(s[m-1]+s[m])/2;}
const res={};
for(const t of TESTS){
  const c=path.join(__dirname,t.name+'.c');
  if(!fs.existsSync(c)) sh(process.execPath,[path.join(ROOT,'dist','cli.js'),path.join(ROOT,'bench','honest','seedlang',t.name+'.seed'),'--compile-c','--no-memo','-o',c]);
  const exes={};
  for(const [id,...f] of V){const e=path.join(__dirname,`${t.name}__b_${id.replace(/\+/g,'_')}.exe`);sh(GCC,[...f,c,'-o',e,'-lm']);exes[id]=e;}
  for(const id in exes) run(exes[id],t);
  const ratios={},outs={};for(const [id] of V){ratios[id]=[];outs[id]=new Set();}
  for(let r=0;r<3;r++){const order=V.map((_,i)=>V[(i+r)%V.length]);const ms={};
    for(const [id] of order){const x=run(exes[id],t);ms[id]=x.ms;outs[id].add(x.out);}
    for(const [id] of V) ratios[id].push(ms[id]/ms['cur']);}
  const ok=new Set(V.map(([id])=>[...outs[id]].join('|'))).size===1;
  console.log(`${t.name.padEnd(7)} ${ok?'ok ':'⚠  '}` + V.map(([id])=>`${id}=${med(ratios[id]).toFixed(3)}x`).join('  '));
  res[t.name]=Object.fromEntries(V.map(([id])=>[id,med(ratios[id])]));
}
const avg=V.map(([id])=>[id,med(TESTS.map(t=>res[t.name][id]))]);
console.log('\n中位比（vs 当前生产配置 -O3 -march=native）:');
for(const [id,r] of avg) console.log(`  ${id.padEnd(8)} ${r.toFixed(3)}x`);
