/* ===== Team engine (browser port of firm/agents.py — keep both in sync) ===== */
const CFG = {
  WEIGHTS: {"المحلل الفني": 0.6, "محلل العقود": 0.4},
  ENTRY_THRESHOLD: 0.35, CONFLICT_THRESHOLD: 0.5,
  RISK_PER_TRADE: 0.01, STOP_ATR_MULT: 2.0, ENTRY_ZONE_ATR: 0.5, TARGETS_R: [1, 2, 3],
  MAX_LEVERAGE: 10, MAX_ATR_PCT: 0.03, FUNDING_EXTREME: 0.0005, LS_EXTREME: 2.0,
};
const API = "https://fapi.binance.com";
async function getJSON(path, params){
  const r = await fetch(API + path + "?" + new URLSearchParams(params));
  if(!r.ok) throw new Error(r.status === 400 ? "العملة غير موجودة في العقود الآجلة" : "Binance " + r.status);
  return r.json();
}
async function snapshot(symbol){
  const kl = async iv => (await getJSON("/fapi/v1/klines", {symbol, interval: iv, limit: 300}))
    .map(k => ({time: Math.floor(k[0]/1000), open:+k[1], high:+k[2], low:+k[3], close:+k[4], volume:+k[5]}));
  const [k1h, k4h, prem, oiH, ls, t24] = await Promise.all([
    kl("1h"), kl("4h"),
    getJSON("/fapi/v1/premiumIndex", {symbol}),
    getJSON("/futures/data/openInterestHist", {symbol, period: "1h", limit: 25}),
    getJSON("/futures/data/globalLongShortAccountRatio", {symbol, period: "1h", limit: 1}),
    getJSON("/fapi/v1/ticker/24hr", {symbol}),
  ]);
  return {symbol, k1h, k4h,
    funding: {funding_rate: +prem.lastFundingRate, mark_price: +prem.markPrice},
    oi: oiH.map(x => +x.sumOpenInterest),
    ls_ratio: ls.length ? +ls[ls.length-1].longShortRatio : null,
    t24: {chg: +t24.priceChangePercent, high: +t24.highPrice, low: +t24.lowPrice, vol: +t24.quoteVolume}};
}
const last = a => a[a.length-1];
const clamp = x => Math.max(-1, Math.min(1, x));
function ema(v, p){
  if(v.length < p) throw new Error("not enough data");
  const k = 2/(p+1); const out = [v.slice(0,p).reduce((a,b)=>a+b,0)/p];
  for(let i=p;i<v.length;i++) out.push(v[i]*k + last(out)*(1-k));
  return out;
}
function rsi(c, p=14){
  const g=[], l=[];
  for(let i=1;i<c.length;i++){ const ch=c[i]-c[i-1]; g.push(Math.max(ch,0)); l.push(Math.max(-ch,0)); }
  let ag = g.slice(0,p).reduce((a,b)=>a+b,0)/p, al = l.slice(0,p).reduce((a,b)=>a+b,0)/p;
  for(let i=p;i<g.length;i++){ ag=(ag*(p-1)+g[i])/p; al=(al*(p-1)+l[i])/p; }
  return al===0 ? 100 : 100 - 100/(1+ag/al);
}
function macdHist(c){
  let ef = ema(c,12); const es = ema(c,26); ef = ef.slice(ef.length-es.length);
  const line = ef.map((a,i)=>a-es[i]); const sig = ema(line,9);
  return last(line) - last(sig);
}
function atr(k, p=14){
  const tr=[];
  for(let i=1;i<k.length;i++){ const c=k[i], pc=k[i-1].close; tr.push(Math.max(c.high-c.low, Math.abs(c.high-pc), Math.abs(c.low-pc))); }
  let a = tr.slice(0,p).reduce((x,y)=>x+y,0)/p;
  for(let i=p;i<tr.length;i++) a=(a*(p-1)+tr[i])/p;
  return a;
}
function technicalAnalyst(s){
  const R=[]; let sc=0;
  const c4=s.k4h.map(k=>k.close), c1=s.k1h.map(k=>k.close), price=last(c4);
  const e50=last(ema(c4,50)), e200=last(ema(c4,200));
  if(price>e50 && e50>e200){ sc+=0.4; R.push("4h: السعر فوق EMA50 و EMA200 (ترند صاعد)"); }
  else if(price<e50 && e50<e200){ sc-=0.4; R.push("4h: السعر تحت EMA50 و EMA200 (ترند هابط)"); }
  else R.push("4h: المتوسطات متداخلة (ترند غير واضح)");
  const h=macdHist(c4); sc += h>0?0.2:-0.2; R.push(`4h MACD histogram ${h>0?"موجب":"سالب"}`);
  const r1=rsi(c1);
  if(r1>70){ sc-=0.2; R.push(`1h RSI ${r1.toFixed(0)} تشبع شرائي`); }
  else if(r1<30){ sc+=0.2; R.push(`1h RSI ${r1.toFixed(0)} تشبع بيعي`); }
  else { sc += r1>50?0.15:-0.15; R.push(`1h RSI ${r1.toFixed(0)}`); }
  const e20=last(ema(c1,20)); sc += last(c1)>e20?0.2:-0.2; R.push(`1h السعر ${last(c1)>e20?"فوق":"تحت"} EMA20`);
  return {role:"المحلل الفني", score:clamp(sc), reasons:R};
}
function derivativesAnalyst(s){
  const R=[]; let sc=0; const fr=s.funding.funding_rate, f=(fr*100).toFixed(3);
  if(fr>CFG.FUNDING_EXTREME){ sc-=0.4; R.push(`Funding ${f}% مرتفع جداً: اللونق مزدحم`); }
  else if(fr<-CFG.FUNDING_EXTREME){ sc+=0.4; R.push(`Funding ${f}% سالب بقوة: الشورت مزدحم`); }
  else R.push(`Funding ${f}% طبيعي`);
  const oi=s.oi, c1=s.k1h.map(k=>k.close);
  if(oi.length>=2 && oi[0]>0){
    const oc=(last(oi)-oi[0])/oi[0], base=c1[c1.length-oi.length], pc=(last(c1)-base)/base, o=(oc*100).toFixed(1);
    if(oc>0.03 && pc>0){ sc+=0.3; R.push(`OI +${o}% مع صعود السعر: أموال جديدة تدعم الصعود`); }
    else if(oc>0.03 && pc<0){ sc-=0.3; R.push(`OI +${o}% مع نزول السعر: شورتات جديدة`); }
    else if(oc<-0.03) R.push(`OI ${o}%: إغلاق مراكز، الحركة ضعيفة`);
    else R.push(`OI تغيّر ${o}% (محايد)`);
  }
  const ls=s.ls_ratio;
  if(ls!=null){
    if(ls>CFG.LS_EXTREME){ sc-=0.2; R.push(`Long/Short ${ls.toFixed(2)}: أغلب الحسابات لونق (إشارة عكسية)`); }
    else if(ls<1/CFG.LS_EXTREME){ sc+=0.2; R.push(`Long/Short ${ls.toFixed(2)}: أغلب الحسابات شورت (إشارة عكسية)`); }
    else R.push(`Long/Short ${ls.toFixed(2)}`);
  }
  return {role:"محلل العقود", score:clamp(sc), reasons:R};
}
function riskManager(s){
  const price=last(s.k1h).close, atrPct=atr(s.k1h)/price, stop=atrPct*CFG.STOP_ATR_MULT, R=[]; let veto=false;
  if(atrPct>CFG.MAX_ATR_PCT){ veto=true; R.push(`التذبذب عالي جداً (ATR ${(atrPct*100).toFixed(2)}% بالساعة) — لا دخول`); }
  if(Math.abs(s.funding.funding_rate)>CFG.FUNDING_EXTREME*3){ veto=true; R.push("Funding متطرف — خطر تصفية جماعية"); }
  const pos = stop>0 ? CFG.RISK_PER_TRADE/stop : 0;
  const lev = Math.trunc(Math.max(1, Math.min(CFG.MAX_LEVERAGE, 0.5/stop)));
  R.push(`وقف الخسارة المقترح: ${(stop*100).toFixed(2)}% (${CFG.STOP_ATR_MULT.toFixed(1)}×ATR)`);
  R.push(`حجم الصفقة: ${(pos*100).toFixed(0)}% من رأس المال (مخاطرة ${(CFG.RISK_PER_TRADE*100).toFixed(0)}%)`);
  R.push(`أقصى رافعة: ${lev}x`);
  return {veto, reasons:R, atr_pct:atrPct, stop_pct:stop, max_leverage:lev, position_pct:pos};
}
function ceoDecide(price, ops, risk){
  const total = ops.reduce((a,o)=>a+CFG.WEIGHTS[o.role]*o.score, 0);
  const signs = new Set(ops.map(o => o.score>0.1?1 : o.score<-0.1?-1 : 0));
  const conflict = signs.has(1) && signs.has(-1);
  let action = "NO TRADE";
  if(risk.veto) action="NO TRADE";
  else if(conflict && Math.abs(total)<CFG.CONFLICT_THRESHOLD) action="NO TRADE";
  else if(total>=CFG.ENTRY_THRESHOLD) action="LONG";
  else if(total<=-CFG.ENTRY_THRESHOLD) action="SHORT";
  const side = {LONG:1, SHORT:-1}[action] || 0, d = risk.stop_pct;
  if(!side) return {action, total, stop:null, targets:[], zone:null};
  const edge = price*(1 - side*risk.atr_pct*CFG.ENTRY_ZONE_ATR);
  return {action, total, stop: price*(1-side*d), targets: CFG.TARGETS_R.map(r=>price*(1+side*d*r)),
          zone: [Math.min(price,edge), Math.max(price,edge)]};
}
async function analyze(symbol){
  const s = await snapshot(symbol);
  const ops = [technicalAnalyst(s), derivativesAnalyst(s)];
  const risk = riskManager(s), price = last(s.k1h).close, d = ceoDecide(price, ops, risk), oi = s.oi;
  return {symbol, action:d.action, confidence:Math.round(Math.abs(d.total)*100)/100, score:Math.round(d.total*1000)/1000,
    price, stop:d.stop, targets:d.targets, entry_zone:d.zone,
    opinions: ops.map(o=>({role:o.role, score:Math.round(o.score*100)/100, reasons:o.reasons})), risk,
    desk:{funding:s.funding.funding_rate, mark:s.funding.mark_price, ls_ratio:s.ls_ratio,
      oi_change: oi.length>1 && oi[0] ? (last(oi)-oi[0])/oi[0] : null, candles_1h:s.k1h.length, candles_4h:s.k4h.length},
    t24:s.t24, candles:{"1h":s.k1h, "4h":s.k4h}};
}
const safeAnalyze = s => analyze(s).catch(e => ({symbol:s, error: e.message}));
