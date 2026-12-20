require('dotenv').config();
const express = require('express');
const cors    = require('cors');
const Stripe  = require('stripe');
const jwt     = require('jsonwebtoken');
const crypto  = require('crypto');
const axios   = require('axios');
const multer  = require('multer');
const { referenceDuration } = require('./video-duration');
const { v2: cloudinary } = require('cloudinary');

const app    = express();
const stripe = Stripe(process.env.STRIPE_SECRET_KEY);
const upload = multer({ storage: multer.memoryStorage() });

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key:    process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});

app.use(cors({ 
  origin: [
    'https://imagineoneclick.com',
    'https://www.imagineoneclick.com',
    'https://sage-hummingbird-722846.netlify.app'
  ] 
}));
app.use('/webhook', express.raw({ type: 'application/json' }));
app.use(express.json());

// Priced in USD because the customers are American. This account settles in
// MXN, so Stripe converts each charge at payout — that's supported and needs
// no extra setup. (Side effect: Adaptive Pricing stays dormant, since it only
// runs when the price currency is also a settlement currency.)
const PACKS = {
  starter:  { credits: 5,  amount: 499,  label: '5 credits' },
  standard: { credits: 20, amount: 1499, label: '20 credits' },
  pro:      { credits: 50, amount: 2999, label: '50 credits' },
  value:    { credits: 100, amount: 4999, label: '100 credits' },
};


function generationError(source) {
  const data = source?.response?.data || source;
  const detail = data?.data || data;
  const message = [detail?.error, detail?.message, data?.message, source?.message]
    .map(value => typeof value === 'string' ? value : value?.message || '').join(' ');
  const flagged = source?.errorCode === 'CONTENT_FLAGGED' ||
    [detail?.code, data?.code, detail?.error?.code].some(code => String(code) === '1200') ||
    /potentially sensitive|content.{0,30}(?:flagged|moderation|safety|policy)|nsfw|safety.{0,20}(?:check|filter|block)/i.test(message);
  const error = new Error(flagged
    ? 'This generation was blocked by the content safety check. Please try a different reference image or video.'
    : 'Generation could not be completed. Please try again later.');
  error.errorCode = flagged ? 'CONTENT_FLAGGED' : 'GENERATION_FAILED';
  return error;
}

function issueToken(credits) {
  const jti = crypto.randomUUID();
  const token = jwt.sign({ credits, jti }, process.env.JWT_SECRET);
  return { token, credits };
}
// Uploads straight to WaveSpeed's own storage using the key we already have.
// Two steps: ask for a signed URL, then PUT the bytes to it. Max 200 MiB,
// files kept 7 days — plenty, since references only need to outlive the job.
// (Cloudinary is no longer used for this. Its config above is left in place
// in case you want it back; delete it whenever you like.)
async function uploadToWaveSpeed(buffer, filename, contentType) {
  const init = await axios.post(
    'https://api.wavespeed.ai/api/v3/media/uploads',
    { filename: filename || 'upload.bin', size: buffer.length, content_type: contentType },
    { headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${process.env.WAVESPEED_API_KEY}`,
    } }
  );

  const data = init.data?.data;
  const put = data?.upload;
  if (!put?.url || !data?.download_url) throw new Error('Could not start upload to WaveSpeed');

  await axios.put(put.url, buffer, {
    headers: put.headers || { 'Content-Type': contentType },
    maxBodyLength: Infinity,
    maxContentLength: Infinity,
  });

  return data.download_url;
}
const videoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 100 * 1024 * 1024, files: 20 },
});

const VIDEO_CREDITS_PER_SECOND = { '480p': 0.5, '720p': 1, '1080p': 2 };
function videoCost(resolution, duration) {
  return Math.ceil(duration * (VIDEO_CREDITS_PER_SECOND[resolution] || 1));
}
app.post('/video-quote', videoUpload.single('video'), async (req, res) => {
  try {
    const measured = await referenceDuration(req.file);
    res.json({ ...measured, costs: Object.fromEntries(
      Object.keys(VIDEO_CREDITS_PER_SECOND).map(q => [q, videoCost(q, measured.duration)])
    ) });
  } catch (error) { res.status(400).json({ error: error.message }); }
});
// Rescue a generation that finished on WaveSpeed after we stopped waiting —
// or one lost to a redeploy. Get the prediction ID from your WaveSpeed
// dashboard (or the Railway log) and call this with your DEV_CREDITS_KEY.
app.get('/video-recover', async (req, res) => {
  const key = process.env.DEV_CREDITS_KEY;
  if (!key || req.query.key !== key) {
    return res.status(404).send('Cannot GET /video-recover');
  }
  const id = req.query.prediction_id;
  if (!id) return res.status(400).json({ error: 'Pass prediction_id.' });

  try {
    const r = await axios.get(
      `https://api.wavespeed.ai/api/v3/predictions/${id}/result`,
      { headers: { 'Authorization': `Bearer ${process.env.WAVESPEED_API_KEY}` } }
    );
    res.json({
      status: r.data?.data?.status,
      outputs: r.data?.data?.outputs || [],
    });
  } catch (err) {
    res.status(500).json({ error: err.response?.data?.message || err.message });
  }
});
const {pool,setup,route,raw,who,balance,reserve,finish,account,move,pay,valid,fail,uuid}=require('./studio');
app.get('/studio-ready',route(async(req,res)=>{await pool.query('select 1');res.json({parallel:true,referrals:true})}));
const referrals=require('./referrals');
referrals.register(app,require('./studio'));
app.post('/studio-account',route(account));
app.post('/studio-transfer',route(move));
app.post('/studio-guest',route(async(req,res)=>res.json(issueToken(0))));
app.get('/credits',route(async(req,res)=>res.json({credits:raw(req)?await balance(await who(req)):0})));
app.post('/create-checkout',route(async(req,res)=>{
 const owner=raw(req)?await who(req):'';

  const ref=await referrals.checkout(pool,owner);
  if(req.body.ref&&req.body.ref!==ref)fail('Referral status changed. Reopen Buy credits to check.');
  const { pack } = req.body;
  const packData = PACKS[pack];
  if (!packData) return res.status(400).json({ error: 'Invalid pack.' });
  // checkout() only returns a code for eligible first account purchases.
  const bonus = ref ? referrals.bonusFor(packData.credits) : 0;
  const product = {
    name: `Imagine · ${packData.label}${bonus ? ' + ' + bonus + ' FREE' : ''}`,
    description: bonus
      ? `${packData.credits + bonus} credits total for images and video, including your first-purchase bonus.`
      : `${packData.credits} credits for images and video`
  };
  const frontendUrl = process.env.FRONTEND_URL || 'http://localhost:8080';
  try {
    const session = await stripe.checkout.sessions.create({
      payment_method_types: ['card'],
      line_items: [{ price_data: { currency: 'usd', unit_amount: packData.amount, product_data: product }, quantity: 1 }],
      mode: 'payment',
      success_url: `${frontendUrl}/?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${frontendUrl}/`,
      metadata: { owner, ref, pack, credits: String(packData.credits) },
    });
    res.json({ sessionId: session.id });
  } catch (err) {
    res.status(500).json({ error: 'Could not create checkout session.' });
  }

}));
async function creditPayment(s,key){
 const pack=PACKS[s.metadata.pack];
 if(!pack||s.mode!=='payment'||s.payment_status!=='paid'||s.amount_total!==pack.amount||s.currency!=='usd')fail('Payment not completed.',402);
 if(s.metadata.owner&&s.metadata.owner!==key)fail('Please return to the browser or account used to pay.',403);
 await pay(s.id,key,pack.credits,s.metadata.owner===key?s.metadata.ref:'');
}
app.get('/confirm-purchase',route(async(req,res)=>{
 const s=await stripe.checkout.sessions.retrieve(req.query.session_id);
 let token=raw(req);
 if(!token){
 if(s.metadata.owner)fail('Sign in to the purchasing account.',403);
 const jti=crypto.createHmac('sha256',process.env.JWT_SECRET).update(s.id).digest('hex').slice(0,32).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/,'$1-$2-$3-$4-$5');
 token=jwt.sign({jti,credits:0},process.env.JWT_SECRET);
 }
 const key=await who({headers:{authorization:'Bearer '+token}});
 await creditPayment(s,key);
 res.json({token,credits:await balance(key)});
}));
app.post('/webhook',route(async(req,res)=>{
 let e;
 try{e=stripe.webhooks.constructEvent(req.body,req.headers['stripe-signature'],process.env.STRIPE_WEBHOOK_SECRET)}catch{fail('Invalid webhook')}
 const s=e.data.object;
 if(e.type==='checkout.session.completed'&&s.metadata?.owner&&s.payment_status==='paid')await creditPayment(s,s.metadata.owner);
 res.json({received:true})
}));
async function submitImage(req){
 const headshot=true;

  const prompt = headshot ? 'Photorealistic close-up portrait of the reference image, looking directly at the camera with a calm neutral expression, soft natural makeup, bare shoulders and upper chest, soft even studio lighting, plain light gray seamless background, high detail skin texture, sharp focus on the eyes, professional beauty photography, 85mm lens, shallow depth of field' : req.body?.prompt || '';
  const ratio = headshot ? '3:4' : req.body?.ratio || '1:1';
    let refImageUrls = [];
    if (req.files && req.files.length > 0) {
      const uploads = req.files.map(f => uploadToWaveSpeed(f.buffer, f.originalname, f.mimetype));
      refImageUrls = await Promise.all(uploads);
    }

    // Use image-edit model if reference images provided, otherwise text-to-image
    let endpoint, requestBody;

    if (headshot) {
      endpoint = 'https://api.wavespeed.ai/api/v3/google/nano-banana-pro/edit';
      requestBody = {
        prompt,
        images: refImageUrls,
        aspect_ratio: ratio,
        resolution: '1k',
        output_format: 'png',
      };
    } else if (refImageUrls.length > 0) {
      endpoint = 'https://api.wavespeed.ai/api/v3/alibaba/wan-2.7/image-edit';
      requestBody = {
        prompt: prompt.trim().slice(0, 800),
        images: refImageUrls.slice(0, 3),
        size: size,
        seed: -1,
      };
    } else {
      endpoint = 'https://api.wavespeed.ai/api/v3/alibaba/wan-2.7/text-to-image';
      requestBody = {
        prompt: prompt.trim().slice(0, 800),
        size: size,
        seed: -1,
      };
    }

    const submitRes = await axios.post(endpoint, requestBody, {
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${process.env.WAVESPEED_API_KEY}`,
      },
    });

    const predictionId = submitRes.data?.data?.id;
    if (!predictionId) throw new Error('No prediction ID returned');

 return predictionId;
}
async function submitVideo(job,files){

  job.status = 'uploading';
  const ofKind = (prefix) => files.filter(f => f.fieldname.startsWith(prefix));

  const send = (f) => uploadToWaveSpeed(f.buffer, f.originalname, f.mimetype);
  const [images, videos, audios] = await Promise.all([
    Promise.all(ofKind('img_').map(send)),
    Promise.all(ofKind('vid_').map(send)),
    Promise.all(ofKind('aud_').map(send)),
  ]);
  console.log(`Video job ${job.id} uploaded ${images.length} img / ${videos.length} vid / ${audios.length} aud`);

  const body = {
    prompt: job.prompt.slice(0, 800),
    resolution: job.resolution,
    aspect_ratio: job.aspect,
    duration: job.duration,
    enable_audio: true,
    enable_prompt_expansion: true,
  };
  if (images.length) body.reference_images = images.slice(0, 10);
  if (videos.length) body.reference_videos = videos.slice(0, 5);
  if (audios.length) body.reference_audios = audios.slice(0, 5);

  const submitRes = await axios.post(
    'https://api.wavespeed.ai/api/v3/alibaba/wan-3.0/reference-to-video',
    body,
    { headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${process.env.WAVESPEED_API_KEY}`,
    } }
  );

  const predictionId = submitRes.data?.data?.id;
  if (!predictionId) throw new Error('No prediction ID returned');

 return predictionId;
}
async function start(req,res,id,kind,cost,submit){
 const owner=await who(req);
 const credits=await reserve(owner,id,kind,cost);
 res.json({jobId:id,status:'processing',newToken:raw(req),credits,cost});
 try{
 const prediction=await submit();
 await pool.query('UPDATE ioc_job SET prediction=$2 WHERE id=$1',[id,prediction]);
 }catch(e){await finish(id,null,generationError(e).errorCode)}
}
app.post('/generate',upload.single('ref_0'),route(async(req,res)=>{
 if(!req.file?.mimetype.startsWith('image/')||req.body.preset!=='studio-headshot')fail('Add a reference photo.');
 req.files=[req.file];
 await start(req,res,req.body.receipt,'image',1,()=>submitImage(req));
}));
app.post('/generate-video',videoUpload.any(),route(async(req,res)=>{
 if(req.body.preset!=='reference-swap')fail('Add your references.');

  const usePreset = req.body?.preset === 'reference-swap';
  if (usePreset) {
    const files = req.files || [];
    if (files.length !== 2 || !files.some(f => f.fieldname === 'img_0' && f.mimetype.startsWith('image/')) ||
        !files.some(f => f.fieldname === 'vid_0' && f.mimetype.startsWith('video/'))) {
      return res.status(400).json({ error: 'Add one image and one video to generate.' });
    }
  }
  const prompt = usePreset ? `Replace the woman in Video 1 with the exact woman from Image 1.
Image 1 is the sole and complete source of identity:
- Face, facial features, skin tone, and style
- Hair (style, length, color, texture)
- Body shape, proportions, height, build, and physical details

Strictly preserve from Video 1 with zero changes:
- Every motion, gesture, pose, expressions and action frame-by-frame
- Camera movement, framing, and angles
- Outfit, clothing details, and accessories
- Lighting, shadows, and color grading
- Background, environment, and all other elements
Maintain perfect temporal consistency across the entire video. No identity drift, no morphing, no artifacts. The final result must look like the original Video 1 performance, but performed by the woman from Image 1.` : (req.body?.prompt || '').trim();
  const aspect     = req.body?.aspect_ratio || '16:9';
  const resolution = ['480p', '720p', '1080p'].includes(req.body?.resolution) ? req.body.resolution : '720p';

  // Measure the uploaded file; client-supplied seconds never determine billing.
  const videoFiles = (req.files || []).filter(f => f.fieldname.startsWith('vid_'));
  if (videoFiles.length !== 1) return res.status(400).json({ error: 'Add exactly one reference video.' });
  let duration;
  try { ({ duration } = await referenceDuration(videoFiles[0])); }
  catch (error) { return res.status(400).json({ error: error.message }); }

  const cost = videoCost(resolution, duration);
  if (Number(req.body?.duration) !== duration || Number(req.body?.expected_cost) !== cost) {
    return res.status(409).json({ error: 'Video length or cost changed. Refresh the page and add your reference again.', duration, cost });
  }

 const id=req.body.receipt||uuid();
 await start(req,res,id,'video',cost,()=>submitVideo({id,prompt,resolution,aspect,duration},req.files));
}));
let polling=false;
async function poll(){
 if(polling)return;
 polling=true;
 try{
 const jobs=(await pool.query("SELECT *,extract(epoch from now()-created) AS age FROM ioc_job WHERE state='processing'")).rows;
 await Promise.allSettled(jobs.map(async j=>{
 if(!j.prediction){if(j.age>600)await finish(j.id,null,'GENERATION_FAILED');return}
 try{
 const r=await axios.get('https://api.wavespeed.ai/api/v3/predictions/'+encodeURIComponent(j.prediction)+'/result',{headers:{Authorization:'Bearer '+process.env.WAVESPEED_API_KEY},timeout:12000});
 const d=r.data?.data;
 if(d?.status==='completed'&&d.outputs?.[0])return await finish(j.id,d.outputs[0]);
 if(['failed','cancelled','timeout','deleted'].includes(d?.status))return await finish(j.id,null,generationError(r.data).errorCode);
 }catch{}
 if(j.age>1800)await finish(j.id,null,'GENERATION_FAILED');
 }));
 }finally{polling=false}
}
app.get(['/image-job/:id','/video-job/:id','/studio-job/:id'],route(async(req,res)=>{
 if(!valid(req.params.id))fail('Unknown job.',404);
 const j=(await pool.query('SELECT * FROM ioc_job WHERE id=$1',[req.params.id])).rows[0];
 if(!j||(!(req.path.startsWith('/video-job/')&&j.kind==='video'&&!raw(req))&&j.wallet!==await who(req)))fail('Unknown job.',404);
 const result={id:j.id,status:j.state,credits:await balance(j.wallet)};
 if(j.state==='failed')Object.assign(result,{error:'Generation failed.',errorCode:j.reason,creditsRestored:true});
 if(j.state==='completed')result[j.kind+'Url']=j.output;
 if(req.path.startsWith('/image-job/'))result.newToken=raw(req);
 res.json(result);
}));
const PORT=process.env.PORT||3000;
module.exports={app,poll};
if(!module.parent||module.parent.filename.endsWith('server.js')){
 setup().then(()=>{setInterval(()=>poll().catch(()=>console.error('Retrying studio checks')),3000);app.listen(PORT,()=>console.log('Studio ready'))}).catch(e=>{console.error('Studio startup failed',e.code);process.exit(1)});
}
