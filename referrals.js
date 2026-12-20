// Referral records are independent of browser balances and generation receipts.
const schema=`
CREATE TABLE IF NOT EXISTS ioc_codes (
 code text PRIMARY KEY CHECK(code ~ '^[A-Z0-9]{4,16}$'),
 owner text UNIQUE NOT NULL REFERENCES ioc_wallet(id) CHECK(owner LIKE 'a:%'),
 created timestamptz DEFAULT now()
);
CREATE TABLE IF NOT EXISTS ioc_invites (
 buyer text PRIMARY KEY REFERENCES ioc_wallet(id) CHECK(buyer LIKE 'a:%'),
 code text NOT NULL REFERENCES ioc_codes(code),
 created timestamptz DEFAULT now()
);
CREATE TABLE IF NOT EXISTS ioc_rewards (
 buyer text PRIMARY KEY REFERENCES ioc_wallet(id), inviter text NOT NULL REFERENCES ioc_wallet(id),
 payment text UNIQUE NOT NULL REFERENCES ioc_payment(id), code text NOT NULL REFERENCES ioc_codes(code),
 created timestamptz DEFAULT now(),CHECK(buyer<>inviter)
);
CREATE INDEX IF NOT EXISTS ioc_rewards_owner ON ioc_rewards(inviter);`;
function normalize(v){return typeof v==='string'?v.trim().toUpperCase():''}
const available=code=>/^[A-Z0-9]{4,16}$/.test(code)&&!/^(ADMIN|SUPPORT|STRIPE|OFFICIAL|IMAGINEONECLICK|STAFF|SYSTEM)/.test(code);
async function paid(c,id){
 return (await c.query('SELECT 1 FROM ioc_payment WHERE wallet=$1 LIMIT 1',[id])).rows.length>0
}
async function invitation(c,id){
 return (await c.query('SELECT code,owner FROM ioc_invites JOIN ioc_codes USING(code) WHERE buyer=$1',[id])).rows[0]
}
async function summary(c,id){
 const code=(await c.query('SELECT code FROM ioc_codes WHERE owner=$1',[id])).rows[0]?.code;
 const count=(await c.query('SELECT count(*)::int AS n FROM ioc_rewards WHERE inviter=$1',[id])).rows[0].n;
 const eligible=!await paid(c,id);
 return {code:code||null,count,earned:count*5,eligible,applied:eligible?(await invitation(c,id))?.code||null:null};
}
function register(app,{who,pool,transaction,route,fail}){
 const invalid=()=>fail('Enter a valid referral code.');
 app.post('/studio-referrals',route(async(req,res)=>{
 const {action='summary'}=req.body||{},code=normalize(req.body?.code);
 if(action==='validate'){
 if(!available(code))invalid();
 const found=await pool.query('SELECT code FROM ioc_codes WHERE code=$1',[code]);
 if(!found.rows.length)invalid();
 return res.json({code})
 }
 const id=await who(req);
 if(!id.startsWith('a:'))fail('Sign in to use referrals.',403);
 if(action==='summary')return res.json(await summary(pool,id));
 if(!available(code))fail('Choose another code with 4–16 letters or numbers.');
 if(action==='check'){
 const found=await pool.query('SELECT 1 FROM ioc_codes WHERE code=$1',[code]);
 return res.json({available:!found.rows.length})
 }
 res.json(await transaction(async c=>{
 await c.query('SELECT id FROM ioc_wallet WHERE id=$1 FOR UPDATE',[id]);
 if(action==='claim'){
 const inserted=await c.query('INSERT INTO ioc_codes(code,owner) VALUES($1,$2) ON CONFLICT DO NOTHING',[code,id]);
 if(!inserted.rowCount){
 const own=await summary(c,id);
 if(!own.code)fail('That code is taken. Please choose another.',409);
 return own
 }
 }else if(action==='apply'){
 if(await paid(c,id))fail('Referral bonuses are only for a first purchase.');
 const row=(await c.query('SELECT owner FROM ioc_codes WHERE code=$1',[code])).rows[0];
 if(!row)invalid();
 if(row.owner===id)fail('You can’t use your own referral code.');
 const old=await invitation(c,id);
 if(old&&old.code!==code)fail('You already have a referral code applied.');
 if(!old)await c.query('INSERT INTO ioc_invites(buyer,code) VALUES($1,$2)',[id,code]);
 }else invalid();
 return summary(c,id)
 }))
 }));
}
async function checkout(pool,id){
 if(!id.startsWith('a:')||await paid(pool,id))return '';
 return (await invitation(pool,id))?.code||''
}
// Lock both balances in a consistent order before checking first purchase.
async function lock(c,id,amount,code){
 const referral=amount>=20&&id.startsWith('a:')&&code?await invitation(c,id):null;
 const other=referral?.code===code&&referral?.owner!==id?referral?.owner:null;
 await c.query('SELECT id FROM ioc_wallet WHERE id IN ($1,$2) ORDER BY id FOR UPDATE',[id,other||id]);
 return other&&!await paid(c,id)?other:null
}
async function grant(c,buyer,inviter,payment,code){
 const r=await c.query('INSERT INTO ioc_rewards(buyer,inviter,payment,code) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',[buyer,inviter,payment,code]);
 if(r.rowCount)await c.query('UPDATE ioc_wallet SET balance=balance+5 WHERE id IN ($1,$2)',[buyer,inviter])
}
module.exports={schema,register,checkout,lock,grant};
