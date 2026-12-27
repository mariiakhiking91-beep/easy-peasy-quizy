const http=require('http'),fs=require('fs'),path=require('path'),crypto=require('crypto');
const PORT=process.env.PORT||3000;
const DATA=path.join(__dirname,'data.json');
let db={users:{},invites:{},teams:{},quizzes:{}};
const {Pool}=require('pg');
const pool=process.env.DATABASE_URL?new Pool({connectionString:process.env.DATABASE_URL,ssl:{rejectUnauthorized:false},max:3}):null;
async function init(){
  if(pool){
    await pool.query('create table if not exists kv(k text primary key, v jsonb not null)');
    await pool.query('create table if not exists images(id text primary key, mime text not null, data bytea not null)');
    const r=await pool.query("select v from kv where k='db'");
    if(r.rows[0])db=r.rows[0].v;
  }else{try{db=JSON.parse(fs.readFileSync(DATA,'utf8'))}catch{}}
  db.users=db.users||{};db.invites=db.invites||{};db.teams=db.teams||{};db.quizzes=db.quizzes||{};
}
const UP=path.join(__dirname,'uploads');
async function putImg(mime,buf){const id=uid();
  if(pool)await pool.query('insert into images(id,mime,data) values($1,$2,$3)',[id,mime,buf]);
  else{fs.mkdirSync(UP,{recursive:true});fs.writeFileSync(path.join(UP,id+'.bin'),buf);fs.writeFileSync(path.join(UP,id+'.mime'),mime)}
  return id}
async function getImg(id){
  if(!/^[a-f0-9]{10}$/.test(id))return null;
  if(pool){const r=await pool.query('select mime,data from images where id=$1',[id]);return r.rows[0]||null}
  try{return{mime:fs.readFileSync(path.join(UP,id+'.mime'),'utf8'),data:fs.readFileSync(path.join(UP,id+'.bin'))}}catch{return null}}
let chain=Promise.resolve();
function save(){
  const s=JSON.stringify(db);
  if(!pool){try{fs.writeFileSync(DATA,s)}catch{}return}
  chain=chain.then(()=>pool.query("insert into kv(k,v) values('db',$1) on conflict(k) do update set v=excluded.v",[s])).catch(e=>console.error('save error',e.message));
}
const uid=()=>crypto.randomBytes(5).toString('hex');
const OWNER_KEY=process.env.OWNER_KEY||'';
const DEMO_KEY=process.env.DEMO_KEY||'';
const PER=3;
function newUser(){const token=crypto.randomBytes(16).toString('hex');const codes=[];
  for(let i=0;i<PER;i++){const c=crypto.randomBytes(5).toString('hex').toUpperCase();db.invites[c]={used:false};codes.push(c)}
  db.users[token]={codes};save();return token}
function authed(req){const m=/(?:^|; )auth=([a-f0-9]+)/.exec(req.headers.cookie||'');return m&&db.users[m[1]]?m[1]:null}
const isOwner=t=>!!t&&db.owner===t;
const isDemo=t=>!!t&&db.demo===t;
const myTeam=t=>{for(const [id,x] of Object.entries(db.teams))if(x.by===t||(x.members||[]).some(m=>m.u===t))return{id,...x};return null};
const canAns=(tm,t)=>!!tm&&(tm.by===t||(tm.members||[]).some(m=>m.u===t&&m.ans));
const K=(r,q)=>r+'-'+q;
let game=null;
const clients=new Set();

function tot(tid,upto){let s=0;const p=game.pts[tid]||{};for(const k in p){const r=+k.split('-')[0];if(upto===undefined||r<upto)s+=p[k]}return s}
function boardRows(){
  const fin=game.phase==='final';
  return game.teamIds.filter(id=>db.teams[id]).map(id=>({id,name:db.teams[id].name,score:fin?tot(id):tot(id,game.ri+1),prev:fin?tot(id):tot(id,game.ri)}));
}
function gview(token){
  if(!game)return null;
  const rd=game.quiz.rounds[game.ri];
  const g={id:game.id,phase:game.phase,ri:game.ri,qi:game.qi,rounds:game.quiz.rounds.length,now:Date.now(),ansStart:game.ansStart||Date.now(),rname:rd.name,rnote:rd.note||'',qname:game.quiz.name,nq:rd.questions.length};
  if(game.phase==='board'||game.phase==='final')g.board=boardRows();
  if(isOwner(token)){
    g.qs=rd.questions.map(q=>({q:q.q,max:q.max,a:q.a,opts:q.opts||[],img:q.img||null,aimg:q.aimg||null}));
    g.teams=game.teamIds.filter(id=>db.teams[id]).map(id=>({
      id,name:db.teams[id].name,size:db.teams[id].size,
      answers:rd.questions.map((q,i)=>(game.ans[id]||{})[K(game.ri,i)]??null),
      pts:rd.questions.map((q,i)=>(game.pts[id]||{})[K(game.ri,i)]??null),
      total:tot(id),roundPts:tot(id,game.ri+1)-tot(id,game.ri)}));
  }else if(isDemo(token)){
    if(game.phase==='q'&&game.qi>=0){const q=rd.questions[game.qi];g.q=q.q;g.opts=q.opts||[];g.img=q.img||null;g.max=q.max}
    if(game.phase==='answers')g.review=rd.questions.map(q=>({q:q.q,img:q.img||null,a:q.a,aimg:q.aimg||null}));
  }else{
    const t=myTeam(token);
    if(!t||!game.teamIds.includes(t.id))g.out=true;
    else{
      g.team=t.name;g.canAnswer=canAns(t,token);
      if(game.phase==='answers')g.review=rd.questions.map((q,i)=>({q:q.q,img:q.img||null,a:q.a,aimg:q.aimg||null,mine:(game.ans[t.id]||{})[K(game.ri,i)]??null}));
      if(game.phase==='q'&&game.qi>=0){const q=rd.questions[game.qi];g.q=q.q;g.opts=q.opts||[];g.img=q.img||null;g.max=q.max;g.mine=(game.ans[t.id]||{})[K(game.ri,game.qi)]??null}
    }
  }
  return g;
}
function view(token){
  const o=isOwner(token);
  const v={role:o?'owner':isDemo(token)?'demo':'player',teams:Object.entries(db.teams).map(([id,t])=>({id,name:t.name,size:t.size})),game:gview(token)};
  if(o)v.quizzes=Object.entries(db.quizzes).map(([id,q])=>({id,name:q.name,total:q.total,rounds:q.rounds,ready:q.rounds.length===q.total&&q.rounds.every(r=>r.questions.length>0)}));
  else if(!isDemo(token)){const t=myTeam(token);if(t){const cap=t.by===token,ms=t.members||[];
    v.team={id:t.id,name:t.name,size:t.size,captain:cap,canAnswer:canAns(t,token),answerers:ms.filter(m=>m.ans).map(m=>m.name)};
    if(cap){v.team.members=ms.map(m=>({id:m.id,name:m.name,ans:!!m.ans}));v.team.codes=(t.codes||[]).map(c=>({code:c,used:!!(db.invites[c]&&db.invites[c].used)}))}
  }else v.team=null}
  return v;
}
function pushAll(){for(const c of clients){try{c.res.write('data: '+JSON.stringify(view(c.token))+'\n\n')}catch{}}}
function body(req,lim=3e5){return new Promise(ok=>{let d='';req.on('data',c=>{d+=c;if(d.length>lim)req.destroy()});req.on('end',()=>{try{ok(JSON.parse(d||'{}'))}catch{ok({})}})})}
const json=(res,o,s=200)=>{res.writeHead(s,{'Content-Type':'application/json'});res.end(JSON.stringify(o))};

const server=http.createServer(async(req,res)=>{
  const u=new URL(req.url,'http://x');
  if(req.method==='GET'&&u.pathname==='/'){res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'});return res.end(fs.readFileSync(path.join(__dirname,'index.html')))}
  if(req.method==='POST'&&u.pathname==='/api/enter'){
    const b=await body(req);const code=String(b.code||'').trim();let token;
    if(OWNER_KEY&&code===OWNER_KEY){if(!(db.owner&&db.users[db.owner])){db.owner=newUser();save()}token=db.owner}
    else if(DEMO_KEY&&code===DEMO_KEY){if(!(db.demo&&db.users[db.demo])){db.demo=crypto.randomBytes(16).toString('hex');db.users[db.demo]={codes:[]};save()}token=db.demo}
    else{const inv=db.invites[code.toUpperCase()];if(!inv)return json(res,{error:'bad'},403);
      if(inv.used){if(inv.user&&db.users[inv.user])token=inv.user;else return json(res,{error:'bad'},403)}
      else if(inv.team){const tm=db.teams[inv.team];if(!tm)return json(res,{error:'bad'},403);
        token=crypto.randomBytes(16).toString('hex');db.users[token]={codes:[]};inv.used=true;inv.user=token;
        tm.members=tm.members||[];tm.members.push({id:uid(),u:token,name:'Игрок '+(tm.members.length+1),ans:false});save()}
      else{inv.used=true;token=newUser();inv.user=token;save()}}
    res.writeHead(200,{'Content-Type':'application/json','Set-Cookie':'auth='+token+'; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax'});
    return res.end('{"ok":1}');
  }
  if(req.method==='POST'&&u.pathname==='/api/logout'){res.writeHead(200,{'Content-Type':'application/json','Set-Cookie':'auth=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax'});return res.end('{"ok":1}')}
  const me=authed(req);if(!me)return json(res,{error:'auth'},401);
  if(u.pathname==='/api/me')return json(res,{invites:db.users[me].codes.map(c=>({code:c,used:db.invites[c].used}))});
  if(u.pathname==='/api/events'){
    res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache',Connection:'keep-alive','X-Accel-Buffering':'no'});
    const c={res,token:me};clients.add(c);
    res.write('data: '+JSON.stringify(view(me))+'\n\n');
    const ka=setInterval(()=>res.write(': ka\n\n'),20000);
    req.on('close',()=>{clearInterval(ka);clients.delete(c)});return;
  }
  if(req.method==='GET'&&u.pathname.startsWith('/img/')){
    const im=await getImg(u.pathname.slice(5));if(!im)return json(res,{error:'nf'},404);
    res.writeHead(200,{'Content-Type':im.mime,'Cache-Control':'private, max-age=31536000, immutable'});return res.end(im.data)}
  if(req.method!=='POST')return json(res,{error:'nf'},404);
  const b=await body(req,u.pathname==='/api/upload'?2.5e6:3e5);const owner=isOwner(me);
  const bad=(m,s=400)=>json(res,{error:m},s);
  const done=(o={})=>{pushAll();return json(res,{ok:1,...o})};
  if((u.pathname.startsWith('/api/quiz')||u.pathname.startsWith('/api/game')||u.pathname==='/api/upload'||u.pathname==='/api/invite/new')&&!owner)return bad('Только для ведущего',403);

  switch(u.pathname){
  case '/api/invite/new':{
    const n=Math.min(50,Math.max(1,parseInt(b.n)||1));
    for(let i=0;i<n;i++){const c=crypto.randomBytes(5).toString('hex').toUpperCase();db.invites[c]={used:false};db.users[me].codes.push(c)}
    save();return json(res,{ok:1});
  }
  case '/api/upload':{
    const m=/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+\/=]+)$/.exec(String(b.data||''));
    if(!m)return bad('Нужна картинка JPG, PNG или WebP');
    const buf=Buffer.from(m[2],'base64');if(buf.length>1.5e6)return bad('Картинка слишком большая');
    return json(res,{ok:1,id:await putImg(m[1],buf)});
  }
  case '/api/team/create':{
    if(owner||isDemo(me))return bad('Эта роль не создаёт команду');
    if(game)return bad('Игра уже идёт');
    if(myTeam(me))return bad('У вас уже есть команда');
    const name=String(b.name||'').trim().slice(0,30),size=parseInt(b.size);
    if(!name||!(size>=1&&size<=30))return bad('Введите название команды и число игроков (от 1 до 30)');
    const ex=Object.values(db.teams).map(t=>t.size),all=[...ex,size];
    if(Math.max(...all)-Math.min(...all)>1)return bad('Ошибка: в командах должно быть примерно поровну игроков (разница не больше 1). Сейчас есть команды на '+ex.join(', ')+' чел., а вы ввели '+size+'.');
    db.teams[uid()]={name,size,by:me};save();return done();
  }
  case '/api/team/invite':{
    const t=myTeam(me);if(!t||t.by!==me)return bad('Только создатель команды');
    const tm=db.teams[t.id];tm.codes=tm.codes||[];
    if(tm.codes.length>=Math.max(0,tm.size-1))return bad('Приглашений больше нет: в команде '+tm.size+' чел.');
    const c=crypto.randomBytes(5).toString('hex').toUpperCase();db.invites[c]={used:false,team:t.id};tm.codes.push(c);save();return done();
  }
  case '/api/team/role':{
    const t=myTeam(me);if(!t||t.by!==me)return bad('Только создатель команды');
    const m=(db.teams[t.id].members||[]).find(x=>x.id===b.memberId);if(!m)return bad('Игрок не найден');
    m.ans=!!b.on;save();return done();
  }
  case '/api/team/delete':{
    const t=db.teams[b.id];if(!t)return bad('Команда не найдена');
    if(!owner&&t.by!==me)return bad('Нельзя',403);
    if(game)return bad('Игра уже идёт');
    delete db.teams[b.id];save();return done();
  }
  case '/api/quiz/create':{
    const name=String(b.name||'').trim().slice(0,60),n=parseInt(b.rounds);
    if(!name||!(n>=1&&n<=20))return bad('Введите название квиза и число раундов (1–20)');
    const id=uid();db.quizzes[id]={name,total:n,rounds:[]};save();return done({id});
  }
  case '/api/quiz/rename':{
    const qz=db.quizzes[b.quizId];if(!qz)return bad('Квиз не найден');
    const name=String(b.name||'').trim().slice(0,60);if(!name)return bad('Введите название квиза');
    qz.name=name;save();return done();
  }
  case '/api/quiz/delete':{delete db.quizzes[b.quizId];save();return done()}
  case '/api/quiz/round':{
    const qz=db.quizzes[b.quizId];if(!qz)return bad('Квиз не найден');
    const name=String(b.name||'').trim().slice(0,60);
    const qs=(Array.isArray(b.questions)?b.questions:[]).map(x=>({q:String(x.q||'').trim().slice(0,500),max:Math.min(1000,Math.max(1,parseInt(x.max)||1)),a:String(x.a||'').trim().slice(0,500),opts:Array.isArray(x.opts)?x.opts.map(v=>String(v||'').trim().slice(0,200)).slice(0,6):[],c:parseInt(x.c)||0,img:/^[a-f0-9]{10}$/.test(x.img||'')?x.img:null,aimg:/^[a-f0-9]{10}$/.test(x.aimg||'')?x.aimg:null})).filter(x=>x.q);
    for(const x of qs){if(x.opts.length){x.opts=x.opts.filter(Boolean);if(x.opts.length<2)return bad('В вопросе с вариантами нужно минимум 2 варианта');if(x.c<0||x.c>=x.opts.length)x.c=0;x.a='ABCDEF'[x.c]+') '+x.opts[x.c]}else delete x.c}
    const note=String(b.note||'').trim().slice(0,300);
    if(!name)return bad('Введите название раунда');
    if(!qs.length)return bad('Добавьте хотя бы один вопрос');
    if(Number.isInteger(b.idx)&&qz.rounds[b.idx])qz.rounds[b.idx]={name,note,questions:qs};
    else{if(qz.rounds.length>=qz.total)return bad('Все раунды уже созданы');qz.rounds.push({name,note,questions:qs})}
    save();return done();
  }
  case '/api/quiz/round/delete':{
    const qz=db.quizzes[b.quizId];if(!qz||!qz.rounds[b.idx])return bad('Не найдено');
    qz.rounds.splice(b.idx,1);save();return done();
  }
  case '/api/game/start':{
    const qz=db.quizzes[b.quizId];
    if(!qz||qz.rounds.length!==qz.total||!qz.rounds.every(r=>r.questions.length))return bad('Квиз не готов: создайте все раунды');
    if(game)return bad('Игра уже идёт');
    const ids=Object.keys(db.teams);if(!ids.length)return bad('Нет команд');
    game={id:uid(),quiz:JSON.parse(JSON.stringify(qz)),teamIds:ids,ri:0,qi:-1,phase:'q',ans:{},pts:{}};
    return done();
  }
  case '/api/game':{
    if(!game)return bad('Игры нет');
    const rd=game.quiz.rounds[game.ri],a=b.action;
    if(a==='next'&&game.phase==='q'&&game.qi+1<rd.questions.length)game.qi++;
    else if(a==='endRound'&&game.phase==='q')game.phase='roundEnd';
    else if(a==='showAnswers'&&game.phase==='roundEnd'){game.phase='answers';game.ansStart=Date.now()}
    else if(a==='showBoard'&&(game.phase==='roundEnd'||game.phase==='answers'))game.phase='board';
    else if(a==='nextRound'&&game.phase==='board'&&game.ri+1<game.quiz.rounds.length){game.ri++;game.qi=-1;game.phase='q'}
    else if(a==='finish'&&game.phase==='board'&&game.ri+1>=game.quiz.rounds.length)game.phase='final';
    else if(a==='grade'&&(game.phase==='q'||game.phase==='roundEnd'||game.phase==='answers')){
      const q=rd.questions[b.qi];if(!q||!game.teamIds.includes(b.teamId))return bad('Не найдено');
      const p=Math.min(q.max,Math.max(0,parseInt(b.pts)||0));
      (game.pts[b.teamId]=game.pts[b.teamId]||{})[K(game.ri,b.qi)]=p;
    }
    else if(a==='close')game=null;
    return done();
  }
  case '/api/answer':{
    const t=myTeam(me);
    if(owner||!t||!game||!game.teamIds.includes(t.id)||game.phase!=='q'||game.qi<0)return bad('Сейчас отвечать нельзя');
    if(!canAns(t,me))return bad('Отвечать может создатель команды или игрок с ролью отвечающего');
    const cq=game.quiz.rounds[game.ri].questions[game.qi];let txt;
    if(cq.opts&&cq.opts.length){const j=parseInt(b.choice);if(!(j>=0&&j<cq.opts.length))return bad('Выберите вариант');txt='ABCDEF'[j]+') '+cq.opts[j]}
    else txt=String(b.text||'').slice(0,300);
    (game.ans[t.id]=game.ans[t.id]||{})[K(game.ri,game.qi)]=txt;
    return done();
  }
  }
  json(res,{error:'nf'},404);
});
init().then(()=>server.listen(PORT,()=>console.log('http://localhost:'+PORT+(pool?' (database)':' (file)')))).catch(e=>{console.error(e);process.exit(1)});
