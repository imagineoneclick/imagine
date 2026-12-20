const {Pool}=require('pg');
const crypto=require('crypto'),jwt=require('jsonwebtoken'),axios=require('axios');
const pool=new Pool({connectionString:process.env.IOC_DATABASE_URL,max:8,connectionTimeoutMillis:8000});
pool.on('error',()=>console.error('Idle studio connection lost'));
const secret=process.env.JWT_SECRET;
const uuid=()=>crypto.randomUUID();
const valid=id=>/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id);
function fail(message,status=400){throw Object.assign(new Error(message),{publicStatus:status})}
async function transaction(fn){
 const c=await pool.connect();
 try{await c.query('BEGIN');const result=await fn(c);await c.query('COMMIT');return result}
 catch(e){await c.query('ROLLBACK');throw e}finally{c.release()}
}
const referrals=require('./referrals');
async function setup(){
 await pool.query(`CREATE TABLE IF NOT EXISTS ioc_wallet(id text PRIMARY KEY,balance integer NOT NULL CHECK(balance>=0));
 CREATE TABLE IF NOT EXISTS ioc_job(id uuid PRIMARY KEY,wallet text NOT NULL REFERENCES ioc_wallet(id),kind text NOT NULL,cost integer NOT NULL CHECK(cost>0),state text NOT NULL DEFAULT 'processing',prediction text,output text,reason text,created timestamptz DEFAULT now());
 CREATE INDEX IF NOT EXISTS ioc_owner ON ioc_job(wallet,created);
 CREATE TABLE IF NOT EXISTS ioc_payment(id text PRIMARY KEY,wallet text NOT NULL REFERENCES ioc_wallet(id),amount integer NOT NULL);
 CREATE TABLE IF NOT EXISTS ioc_transfer(id uuid PRIMARY KEY,source text,destination text,amount integer,created timestamptz DEFAULT now());${referrals.schema}`);
}
function route(fn){return async(req,res)=>{
 res.set('Cache-Control','no-store');
 try{await fn(req,res)}catch(e){
 if(!e.publicStatus)console.error('Studio operation failed',req.route.path,e.code||e.name);
 if(!res.headersSent)res.status(e.publicStatus||503).json({error:e.publicStatus?e.message:'Service unavailable. Please try again.'});
 }
}}
async function wallet(token){
 let p;
 try{p=jwt.verify(token,secret,{algorithms:['HS256']})}catch{fail('Please sign in again or check your guest balance.',401)}
 if(p.studio==='account'&&valid(p.sub))return 'a:'+p.sub;
 if(!valid(p.jti)||!Number.isSafeInteger(p.credits)||p.credits<0)fail('Invalid credit token.',401);
 const id='g:'+p.jti;
 await pool.query('INSERT INTO ioc_wallet VALUES($1,$2) ON CONFLICT DO NOTHING',[id,p.credits]);
 return id
}
const raw=req=>(req.headers.authorization||'').replace(/^Bearer /,'');
const who=req=>wallet(raw(req));
async function balance(id){return (await pool.query('SELECT balance FROM ioc_wallet WHERE id=$1',[id])).rows[0].balance}
async function reserve(owner,id,kind,cost){
 if(!valid(id))fail('Invalid receipt.');
 return transaction(async c=>{
 const row=(await c.query('UPDATE ioc_wallet SET balance=balance-$2 WHERE id=$1 AND balance >= $2 RETURNING balance',[owner,cost])).rows[0];
 if(!row)fail('Not enough credits. This costs '+cost+'.',402);
 const added=await c.query('INSERT INTO ioc_job(id,wallet,kind,cost) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',[id,owner,kind,cost]);
 if(!added.rowCount)fail('Already submitted.',409);
 return row.balance;
 });
}
async function finish(id,url,reason){
 return transaction(async c=>{
 const row=(await c.query("UPDATE ioc_job SET state=$2,output=$3,reason=$4 WHERE id=$1 AND state='processing' RETURNING wallet,cost",[id,url?'completed':'failed',url||null,reason||null])).rows[0];
 if(row&&!url)await c.query('UPDATE ioc_wallet SET balance=balance+$2 WHERE id=$1',[row.wallet,row.cost]);
 })
}
async function account(req,res){
 const r=await axios.get('https://imagineoneclick.com/.netlify/identity/user',{headers:{Authorization:'Bearer '+raw(req)},timeout:9000,maxRedirects:0,validateStatus:()=>true});
 const id=r.data?.id;
 if(r.status!==200||!valid(id)||!r.data.confirmed_at)fail('Please verify your email and sign in again.',401);
 const key='a:'+id;
 await pool.query('INSERT INTO ioc_wallet VALUES($1,0) ON CONFLICT DO NOTHING',[key]);
 res.json({token:jwt.sign({studio:'account',sub:id},secret,{expiresIn:'15m'}),credits:await balance(key)})
}
async function move(req,res){
 const to=await who(req),from=await wallet(req.body.guest);
 if(!to.startsWith('a:')||!from.startsWith('g:')||!valid(req.body.receipt))fail('Invalid transfer.');
 await transaction(async c=>{
 const rows=(await c.query('SELECT * FROM ioc_wallet WHERE id IN ($1,$2) ORDER BY id FOR UPDATE',[from,to])).rows;
 const n=rows.find(r=>r.id===from).balance;
 if(!n)return;
 if(n!==req.body.amount|| (await c.query("SELECT 1 FROM ioc_job WHERE wallet=$1 AND state='processing'",[from])).rowCount)fail('Check the guest balance after pending jobs finish.',409);
 const added=await c.query('INSERT INTO ioc_transfer(id,source,destination,amount) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',[req.body.receipt,from,to,n]);
 if(!added.rowCount)return;
 await c.query('UPDATE ioc_wallet SET balance=0 WHERE id=$1',[from]);
 await c.query('UPDATE ioc_wallet SET balance=balance+$2 WHERE id=$1',[to,n]);
 });
 res.json({credits:await balance(to)})
}
async function pay(id,key,amount,ref=''){
 await transaction(async c=>{
 const inviter=await referrals.lock(c,key,amount,ref);
 const added=await c.query('INSERT INTO ioc_payment VALUES($1,$2,$3) ON CONFLICT DO NOTHING',[id,key,amount]);
 if(added.rowCount)await c.query('UPDATE ioc_wallet SET balance=balance+$2 WHERE id=$1',[key,amount]);
 else if((await c.query('SELECT wallet FROM ioc_payment WHERE id=$1',[id])).rows[0].wallet!==key)fail('Return to the account or browser used for checkout.',403);
 if(added.rowCount&&inviter)await referrals.grant(c,key,inviter,id,ref);
 })
}
module.exports={transaction,pool,setup,route,raw,who,balance,reserve,finish,account,move,pay,valid,fail,uuid};
