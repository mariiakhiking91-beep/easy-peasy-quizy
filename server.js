const http=require('http'),fs=require('fs'),path=require('path'),crypto=require('crypto');
const PORT=process.env.PORT||3000;
const rooms={};
const DATA=path.join(__dirname,'data.json');
let db={users:{},invites:{}};
const {Pool}=require('pg');
const pool=process.env.DATABASE_URL?new Pool({connectionString:process.env.DATABASE_URL,ssl:{rejectUnauthorized:false},max:3}):null;
async function init(){
  if(pool){
    await pool.query('create table if not exists kv(k text primary key, v jsonb not null)');
    const r=await pool.query("select v from kv where k='db'");
    if(r.rows[0])db=r.rows[0].v;
  }else{try{db=JSON.parse(fs.readFileSync(DATA,'utf8'))}catch{}}
}
let chain=Promise.resolve();
function save(){
  const s=JSON.stringify(db);
  if(!pool){try{fs.writeFileSync(DATA,s)}catch{}return}
  chain=chain.then(()=>pool.query("insert into kv(k,v) values('db',$1) on conflict(k) do update set v=excluded.v",[s])).catch(e=>console.error('save error',e.message));
}
const OWNER_KEY=process.env.OWNER_KEY||'';
const PER=3;
function newUser(){const token=crypto.randomBytes(16).toString('hex');const codes=[];
  for(let i=0;i<PER;i++){const c=crypto.randomBytes(5).toString('hex').toUpperCase();db.invites[c]={used:false};codes.push(c)}
  db.users[token]={codes};save();return token}
function authed(req){const m=/(?:^|; )auth=([a-f0-9]+)/.exec(req.headers.cookie||'');return m&&db.users[m[1]]?m[1]:null}

const rid=()=>crypto.randomBytes(6).toString('hex');
function score(p){return Object.keys(p.marks).length}
function board(r){return Object.entries(r.players).map(([id,p])=>({name:p.name,score:score(p)})).sort((a,b)=>b.score-a.score)}
function view(r,role,pid){
  const q=r.questions[r.idx];
  const base={phase:r.phase,idx:r.idx,total:r.questions.length,code:r.code,count:Object.keys(r.players).length};
  if(role==='host'){
    base.q=q?q.q:null;base.a=q?q.a:null;
    base.players=Object.entries(r.players).map(([id,p])=>({id,name:p.name,answer:p.answers[r.idx]??null,ok:!!p.marks[r.idx],score:score(p)}));
    base.board=board(r);
  }else{
    const p=r.players[pid];if(!p)return{phase:'gone'};
    base.q=q&&r.phase!=='lobby'?q.q:null;
    base.mine=p.answers[r.idx]??null;base.score=score(p);base.name=p.name;
    if(r.phase==='reveal'){base.a=q.a;base.ok=!!p.marks[r.idx]}
    if(r.phase==='reveal'||r.phase==='end')base.board=board(r);
  }
  return base;
}
function push(r){for(const c of r.clients){c.res.write('data: '+JSON.stringify(view(r,c.role,c.pid))+'\n\n')}}
function body(req){return new Promise(ok=>{let d='';req.on('data',c=>{d+=c;if(d.length>2e5)req.destroy()});req.on('end',()=>{try{ok(JSON.parse(d||'{}'))}catch{ok({})}})})}
const json=(res,o,s=200)=>{res.writeHead(s,{'Content-Type':'application/json'});res.end(JSON.stringify(o))};
const server=http.createServer(async(req,res)=>{
  const u=new URL(req.url,'http://x');
  if(req.method==='GET'&&u.pathname==='/'){res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});return res.end(fs.readFileSync(path.join(__dirname,'index.html')))}
  if(req.method==='POST'&&u.pathname==='/api/enter'){
    const b=await body(req);const code=String(b.code||'').trim();let token;
    if(OWNER_KEY&&code===OWNER_KEY){if(!(db.owner&&db.users[db.owner])){db.owner=newUser();save()}token=db.owner}
    else{const inv=db.invites[code.toUpperCase()];if(!inv||inv.used)return json(res,{error:'bad'},403);inv.used=true;token=newUser()}
    res.writeHead(200,{'Content-Type':'application/json','Set-Cookie':'auth='+token+'; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax'});
    return res.end('{"ok":1}');
  }
  const me=authed(req);if(!me)return json(res,{error:'auth'},401);
  if(u.pathname==='/api/me')return json(res,{invites:db.users[me].codes.map(c=>({code:c,used:db.invites[c].used}))});
  if(u.pathname==='/api/events'){
    const r=rooms[u.searchParams.get('code')];if(!r)return json(res,{error:'no room'},404);
    const role=u.searchParams.get('role'),pid=u.searchParams.get('pid');
    if(role==='host'&&u.searchParams.get('token')!==r.token)return json(res,{error:'denied'},403);
    res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache',Connection:'keep-alive'});
    const c={res,role,pid};r.clients.add(c);
    res.write('data: '+JSON.stringify(view(r,role,pid))+'\n\n');
    const ka=setInterval(()=>res.write(': ka\n\n'),20000);
    req.on('close',()=>{clearInterval(ka);r.clients.delete(c)});return;
  }
  if(req.method!=='POST')return json(res,{error:'nf'},404);
  const b=await body(req);
  if(u.pathname==='/api/create'){
    const qs=(b.questions||[]).filter(x=>x&&x.q).slice(0,200).map(x=>({q:String(x.q).slice(0,500),a:String(x.a||'').slice(0,300)}));
    if(!qs.length)return json(res,{error:'empty'},400);
    let code;do{code=String(Math.floor(1000+Math.random()*9000))}while(rooms[code]);
    rooms[code]={code,token:rid(),questions:qs,idx:-1,phase:'lobby',players:{},clients:new Set()};
    return json(res,{code,token:rooms[code].token});
  }
  const r=rooms[b.code];if(!r)return json(res,{error:'no room'},404);
  if(u.pathname==='/api/join'){
    const name=String(b.name||'').trim().slice(0,24);if(!name)return json(res,{error:'name'},400);
    const pid=rid();r.players[pid]={name,answers:{},marks:{}};push(r);return json(res,{pid});
  }
  if(u.pathname==='/api/answer'){
    const p=r.players[b.pid];if(!p||r.phase!=='question')return json(res,{error:'closed'},400);
    p.answers[r.idx]=String(b.text||'').slice(0,300);push(r);return json(res,{ok:1});
  }
  if(u.pathname==='/api/host'){
    if(b.token!==r.token)return json(res,{error:'denied'},403);
    if(b.action==='next'){if(r.idx+1>=r.questions.length){r.phase='end'}else{r.idx++;r.phase='question'}}
    if(b.action==='reveal'&&r.phase==='question')r.phase='reveal';
    if(b.action==='mark'){const p=r.players[b.pid];if(p){if(p.marks[r.idx])delete p.marks[r.idx];else p.marks[r.idx]=1}}
    push(r);return json(res,{ok:1});
  }
  json(res,{error:'nf'},404);
});
init().then(()=>server.listen(PORT,()=>console.log('http://localhost:'+PORT+(pool?' (database)':' (file)')))).catch(e=>{console.error(e);process.exit(1)});
