const cp=require('child_process'),path=require('path'),fs=require('fs');
const env={...process.env,PATH:`C://msys64//ucrt64//bin;${process.env.PATH}`};
const GCC='C://msys64//ucrt64//bin//gcc.exe';
const TESTS=[{name:'nested',n:'25000'},{name:'loop',n:'1000000000'},{name:'array',n:'80000000'}];
const ARCH=[['base','-march=x86-64'],['v2','-march=x86-64-v2'],['v3','-march=x86-64-v3'],['v4','-march=x86-64-v4'],['native','-march=native']];
function sh(c,a){const r=cp.spawnSync(c,a,{stdio:['ignore','pipe','pipe'],env,encoding:'utf8'});if(r.status!==0)throw new Error(path.basename(c)+': '+String(r.stderr).slice(0,200));}
function run(exe,t){const t0=process.hrtime.bigint();const r=cp.spawnSync(exe,[],{stdio:['ignore','pipe','pipe'],env:{...env,BENCH_N:t.n,BENCH_REPS:'1'},encoding:'utf8'});if(r.status!==0)throw new Error('exit '+r.status);return {ms:Number(process.hrtime.bigint()-t0)/1e6,out:String(r.stdout).trim()};}
function med(x){const s=[...x].sort((a,b)=>a-b);const m=Math.floor(s.length/2);return s.length%2?s[m]:(s[m-1]+s[m])/2;}
for(const t of TESTS){
  const exes={};
  for(const [id,a] of ARCH){const e=path.join(__dirname,`${t.name}__arch_${id}.exe`);sh(GCC,['-O3',a,path.join(__dirname,`${t.name}.c`),'-o',e,'-lm']);exes[id]=e;}
  for(const id in exes) run(exes[id],t);
  const ratios={},outs={};for(const [id] of ARCH){ratios[id]=[];outs[id]=new Set();}
  for(let r=0;r<3;r++){const order=ARCH.map((_,i)=>ARCH[(i+r)%ARCH.length]);const ms={};
    for(const [id] of order){const res=run(exes[id],t);ms[id]=res.ms;outs[id].add(res.out);}
    for(const [id] of ARCH) ratios[id].push(ms[id]/ms['native']);}
  const ok=new Set(ARCH.map(([id])=>[...outs[id]].join('|'))).size===1;
  console.log(`── ${t.name} ${ok?'输出一致':'⚠输出不一致'}`);
  for(const [id] of ARCH) console.log(`   -march=${id.padEnd(7)} ${med(ratios[id]).toFixed(3)}x vs native`);
  console.log();
}
