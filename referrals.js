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
CREATE INDEX IF NOT EXISTS ioc_rewards_owner ON ioc_rewards(inviter);
CREATE TABLE IF NOT EXISTS ioc_welcome_code (
 buyer text PRIMARY KEY REFERENCES ioc_wallet(id), code text NOT NULL
);
CREATE TABLE IF NOT EXISTS ioc_welcome_bonus (
 buyer text PRIMARY KEY REFERENCES ioc_wallet(id), payment text UNIQUE NOT NULL REFERENCES ioc_payment(id),
 code text NOT NULL, credits integer NOT NULL CHECK(credits IN (5,10,15)), created timestamptz DEFAULT now()
);`;
const promo='IMAGINE';
const bonusFor=amount=>({20:5,50:10,100:15})[amount]||0;
function normalize(v){return typeof v==='string'?v.trim().toUpperCase():''}
const available=code=>/^[A-Z0-9]{4,16}$/.test(code)&&!/^(ADMIN|SUPPORT|STRIPE|OFFICIAL|IMAGINEONECLICK|STAFF|SYSTEM)/.test(code);
async function paid(c,id){
 return (await c.query('SELECT 1 FROM ioc_payment WHERE wallet=$1 LIMIT 1',[id])).rows.length>0
}
async function invitation(c,id){
 // Keep codes chosen before the welcome campaign unless explicitly replaced.
 return (await c.query('SELECT code FROM ioc_welcome_code WHERE buyer=$1',[id])).rows[0]||
   (await c.query('SELECT code FROM ioc_invites WHERE buyer=$1',[id])).rows[0]
}
async function summary(c,id){
 const code=(await c.query('SELECT code FROM ioc_codes WHERE owner=$1',[id])).rows[0]?.code;
 const count=(await c.query('SELECT count(*)::int AS n FROM ioc_rewards WHERE inviter=$1',[id])).rows[0].n;
 const eligible=!await paid(c,id);
 return {welcome:true,code:code||null,count,earned:count*5,eligible,applied:eligible?(await invitation(c,id))?.code||null:null};
}
function register(app,{who,pool,transaction,route,fail}){
 const invalid=()=>fail('Enter a valid referral code.');
 app.post('/studio-referrals',route(async(req,res)=>{
 const {action='summary'}=req.body||{},code=normalize(req.body?.code);
 if(action==='validate'){
 if(code===promo)return res.json({code});
 if(!available(code))invalid();
 const found=await pool.query('SELECT code FROM ioc_codes WHERE code=$1',[code]);
 if(!found.rows.length)invalid();
 return res.json({code})
 }
 const id=await who(req);
 if(!id.startsWith('a:'))fail('Sign in to use referrals.',403);
 if(action==='summary')return res.json(await summary(pool,id));
 if(code===promo&&action==='check')return res.json({available:false});
 if(code===promo&&action==='claim')fail('That code is reserved. Choose a different code.');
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
 if(code!==promo){
 const row=(await c.query('SELECT owner FROM ioc_codes WHERE code=$1',[code])).rows[0];
 if(!row)invalid();
 if(row.owner===id)fail('You can’t use your own referral code.');
 }
 await c.query('INSERT INTO ioc_welcome_code(buyer,code) VALUES($1,$2) ON CONFLICT(buyer) DO UPDATE SET code=EXCLUDED.code',[id,code]);
 }else invalid();
 return summary(c,id)
 }))
 }));
}
async function checkout(pool,id){
 if(!id.startsWith('a:')||await paid(pool,id))return '';
 return (await invitation(pool,id))?.code||''
}
// The payment code comes from verified Stripe session metadata set at checkout.
// A later change to the selected code must not redirect an existing session's reward.
async function lock(c,id,amount,code){
 const credits=id.startsWith('a:')&&code?bonusFor(amount):0;
 const owner=credits&&code!==promo?(await c.query('SELECT owner FROM ioc_codes WHERE code=$1',[code])).rows[0]?.owner:null;
 await c.query('SELECT id FROM ioc_wallet WHERE id IN ($1,$2) ORDER BY id FOR UPDATE',[id,owner||id]);
 if(!credits||owner===id||(!owner&&code!==promo)||await paid(c,id))return null;
 return {credits,owner}
}
async function grant(c,buyer,{credits,owner},payment,code){
 const awarded=await c.query('INSERT INTO ioc_welcome_bonus(buyer,payment,code,credits) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',[buyer,payment,code,credits]);
 if(!awarded.rowCount)return;
 await c.query('UPDATE ioc_wallet SET balance=balance+$2 WHERE id=$1',[buyer,credits]);
 if(!owner)return;
 const r=await c.query('INSERT INTO ioc_rewards(buyer,inviter,payment,code) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',[buyer,owner,payment,code]);
 if(r.rowCount)await c.query('UPDATE ioc_wallet SET balance=balance+5 WHERE id=$1',[owner]);
}
module.exports={schema,register,checkout,lock,grant,bonusFor};
