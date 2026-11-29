/* ===== Team engine (browser port of firm/agents.py — keep both in sync) =====
   Strategy: multi-timeframe trend-following with confluence.
   4h decides the direction (EMA50/200 + ADX + market structure + MACD), 1h times the entry
   (EMA9/21 momentum, RSI pullback, volume), BTC acts as a market-regime filter, and the CEO
   never trades against the 4h trend. Stops sit behind the last 24h swing (bounded by ATR). */
const CFG = {
  WEIGHTS: {"المحلل الفني": 0.6, "محلل العقود": 0.4},
  ENTRY_THRESHOLD: 0.35, CONFLICT_THRESHOLD: 0.5,
  RISK_PER_TRADE: 0.01, ENTRY_ZONE_ATR: 0.5, TARGETS_R: [1, 2, 3],
  STOP_BUFFER_ATR: 0.3, STOP_MIN_ATR: 1.2, STOP_MAX_ATR: 3.0, SWING_LOOKBACK: 24,
  ADX_TREND: 20, MAX_LEVERAGE: 10, MAX_ATR_PCT: 0.03, FUNDING_EXTREME: 0.0005, LS_EXTREME: 2.0,
};
const API = "https://fapi.binance.com";
async function getJSON(path, params){
  const r = await fetch(API + path + "?" + new URLSearchParams(params));
  if(!r.ok) throw new Error(r.status === 400 ? "العملة غير موجودة في العقود الآجلة" : "Binance " + r.status);
  return r.json();
}
/* BTC 4h trend, shared by every coin in one meeting (cached ~50s) */
let btcCache = {t:0, p:null};
function btcTrend(){
  if(btcCache.p && Date.now() - btcCache.t < 50000) return btcCache.p;
  btcCache.t = Date.now();
  btcCache.p = getJSON("/fapi/v1/klines", {symbol:"BTCUSDT", interval:"4h", limit:300}).then(a => {
    const c = a.map(k => +k[4]), p = last(c), e50 = last(ema(c,50)), e200 = last(ema(c,200));
    return p>e50 && e50>e200 ? 1 : p<e50 && e50<e200 ? -1 : 0;
  }).catch(() => null);
  return btcCache.p;
}
async function snapshot(symbol){
  const kl = async iv => (await getJSON("/fapi/v1/klines", {symbol, interval: iv, limit: 300}))
    .map(k => ({time: Math.floor(k[0]/1000), open:+k[1], high:+k[2], low:+k[3], close:+k[4], volume:+k[5]}));
  const [k1h, k4h, prem, oiH, ls, t24, btc] = await Promise.all([
    kl("1h"), kl("4h"),
    getJSON("/fapi/v1/premiumIndex", {symbol}),
    getJSON("/futures/data/openInterestHist", {symbol, period: "1h", limit: 25}),
    getJSON("/futures/data/globalLongShortAccountRatio", {symbol, period: "1h", limit: 1}),
    getJSON("/fapi/v1/ticker/24hr", {symbol}),
    symbol === "BTCUSDT" ? null : btcTrend(),
  ]);
  return {symbol, k1h, k4h, btc,
    funding: {funding_rate: +prem.lastFundingRate, mark_price: +prem.markPrice},
    oi: oiH.map(x => +x.sumOpenInterest),
    ls_ratio: ls.length ? +ls[ls.length-1].longShortRatio : null,
    t24: {chg: +t24.priceChangePercent, high: +t24.highPrice, low: +t24.lowPrice, vol: +t24.quoteVolume}};
}
const last = a => a[a.length-1];
const clamp = x => Math.max(-1, Math.min(1, x));
const avg = a => a.reduce((x,y)=>x+y,0)/a.length;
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
/* Wilder ADX: how strong the trend is (not its direction) */
function adx(k, p=14){
  const pdm=[], ndm=[], tr=[];
  for(let i=1;i<k.length;i++){
    const up=k[i].high-k[i-1].high, dn=k[i-1].low-k[i].low;
    pdm.push(up>dn && up>0 ? up : 0); ndm.push(dn>up && dn>0 ? dn : 0);
    tr.push(Math.max(k[i].high-k[i].low, Math.abs(k[i].high-k[i-1].close), Math.abs(k[i].low-k[i-1].close)));
  }
  const smooth = a => { let s=a.slice(0,p).reduce((x,y)=>x+y,0); const o=[s]; for(let i=p;i<a.length;i++){ s=s-s/p+a[i]; o.push(s); } return o; };
  const T=smooth(tr), P=smooth(pdm), N=smooth(ndm);
  const dx = T.map((t,i) => { const a=P[i]/t, b=N[i]/t; return a+b===0 ? 0 : 100*Math.abs(a-b)/(a+b); });
  let v = dx.slice(0,p).reduce((x,y)=>x+y,0)/p;
  for(let i=p;i<dx.length;i++) v=(v*(p-1)+dx[i])/p;
  return v;
}
/* Market structure from swing pivots on closed candles: 1 = HH+HL, -1 = LH+LL, 0 = mixed */
function structure(k, n=3, look=90){
  const a = k.slice(-look-1, -1), H=[], L=[];
  for(let i=n;i<a.length-n;i++){
    const w = a.slice(i-n, i+n+1);
    if(a[i].high === Math.max(...w.map(x=>x.high))) H.push(a[i].high);
    if(a[i].low === Math.min(...w.map(x=>x.low))) L.push(a[i].low);
  }
  if(H.length<2 || L.length<2) return 0;
  const hh = last(H) > H[H.length-2], hl = last(L) > L[L.length-2];
  return hh && hl ? 1 : !hh && !hl ? -1 : 0;
}
function technicalAnalyst(s){
  const R=[]; let sc=0;
  const c4=s.k4h.map(k=>k.close), c1=s.k1h.map(k=>k.close), p4=last(c4);
  // 1) direction on 4h
  const e50=last(ema(c4,50)), e200=last(ema(c4,200));
  const trend = p4>e50 && e50>e200 ? 1 : p4<e50 && e50<e200 ? -1 : 0;
  const a = adx(s.k4h), strong = a >= CFG.ADX_TREND, tw = strong ? 1 : 0.5;
  if(trend){ sc += 0.3*trend*tw; R.push(`① ترند 4h ${trend>0?"صاعد: السعر فوق EMA50 فوق EMA200":"هابط: السعر تحت EMA50 تحت EMA200"}`); }
  else R.push("① ترند 4h غير واضح (المتوسطات متداخلة)");
  R.push(`② قوة الترند ADX ${a.toFixed(1)} ${strong ? "— ترند حقيقي" : "— ضعيف، نخفّض وزن الترند للنص"}`);
  const st = structure(s.k4h); sc += 0.15*st*tw;
  R.push(`③ هيكل 4h: ${st>0 ? "قمم وقيعان صاعدة (HH/HL)" : st<0 ? "قمم وقيعان هابطة (LH/LL)" : "متذبذب بدون هيكل واضح"}`);
  const h = macdHist(c4); sc += h>0 ? 0.1 : -0.1; R.push(`④ MACD 4h ${h>0?"موجب":"سالب"}`);
  // 2) timing on 1h
  const m = last(ema(c1,9)) > last(ema(c1,21)) ? 1 : -1; sc += 0.15*m;
  R.push(`⑤ زخم 1h: EMA9 ${m>0?"فوق":"تحت"} EMA21`);
  const r1 = rsi(c1), pull = trend>0 ? r1>=40 && r1<=58 : trend<0 ? r1>=42 && r1<=60 : false;
  if(r1>72){ sc-=0.2; R.push(`⑥ RSI 1h ${r1.toFixed(0)} تشبع شرائي — لا تطارد`); }
  else if(r1<28){ sc+=0.2; R.push(`⑥ RSI 1h ${r1.toFixed(0)} تشبع بيعي — لا تبيع بالقاع`); }
  else if(pull){ sc += 0.1*trend; R.push(`⑥ RSI 1h ${r1.toFixed(0)} — تصحيح صحي داخل الترند (أفضل منطقة دخول)`); }
  else { sc += r1>50 ? 0.05 : -0.05; R.push(`⑥ RSI 1h ${r1.toFixed(0)}`); }
  const kc = s.k1h.slice(0,-1), lc = last(kc), vr = lc.volume / avg(kc.slice(-21,-1).map(k=>k.volume));
  if(vr >= 1.3){ const d = lc.close>=lc.open ? 1 : -1; sc += 0.1*d; R.push(`⑦ حجم آخر شمعة ${vr.toFixed(1)}× المتوسط — ضغط ${d>0?"شراء":"بيع"}`); }
  else R.push(`⑦ الحجم ${vr.toFixed(1)}× المتوسط (بدون تأكيد)`);
  // 3) market regime
  if(s.btc != null){
    if(s.btc && trend && s.btc !== trend){ sc -= 0.15*trend; R.push(`⑧ BTC ${s.btc>0?"صاعد":"هابط"} عكس ترند العملة — نخفّض الثقة`); }
    else R.push(`⑧ BTC ${s.btc>0?"صاعد":s.btc<0?"هابط":"محايد"}${s.btc && s.btc===trend ? " — يدعم الاتجاه" : ""}`);
  }
  return {role:"المحلل الفني", score:clamp(sc), reasons:R, trend, adx:a};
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
  const price=last(s.k1h).close, a=atr(s.k1h), atrPct=a/price, R=[]; let veto=false;
  // stop behind the last swing (closed 1h candles), never tighter than 1.2 ATR or wider than 3 ATR
  const sw = s.k1h.slice(-CFG.SWING_LOOKBACK-1, -1), lo = Math.min(...sw.map(x=>x.low)), hi = Math.max(...sw.map(x=>x.high));
  const fit = d => Math.max(CFG.STOP_MIN_ATR*a, Math.min(CFG.STOP_MAX_ATR*a, d)) / price;
  const stopL = fit(price - lo + CFG.STOP_BUFFER_ATR*a), stopS = fit(hi - price + CFG.STOP_BUFFER_ATR*a);
  if(atrPct>CFG.MAX_ATR_PCT){ veto=true; R.push(`التذبذب عالي جداً (ATR ${(atrPct*100).toFixed(2)}% بالساعة) — لا دخول`); }
  if(Math.abs(s.funding.funding_rate)>CFG.FUNDING_EXTREME*3){ veto=true; R.push("Funding متطرف — خطر تصفية جماعية"); }
  const wide = Math.max(stopL, stopS), lev = Math.trunc(Math.max(1, Math.min(CFG.MAX_LEVERAGE, 0.5/wide)));
  R.push(`ستوب الشراء: تحت قاع آخر ${CFG.SWING_LOOKBACK} ساعة (${(stopL*100).toFixed(2)}%)`);
  R.push(`ستوب البيع: فوق قمة آخر ${CFG.SWING_LOOKBACK} ساعة (${(stopS*100).toFixed(2)}%)`);
  R.push(`حجم الصفقة: ${(CFG.RISK_PER_TRADE/stopL*100).toFixed(0)}% (شراء) / ${(CFG.RISK_PER_TRADE/stopS*100).toFixed(0)}% (بيع) من رأس المال — مخاطرة ${(CFG.RISK_PER_TRADE*100).toFixed(0)}%`);
  R.push(`أقصى رافعة: ${lev}x`);
  return {veto, reasons:R, atr_pct:atrPct, stop_long:stopL, stop_short:stopS, stop_pct:wide, max_leverage:lev};
}
function ceoDecide(price, ops, risk){
  const total = ops.reduce((a,o)=>a+CFG.WEIGHTS[o.role]*o.score, 0);
  const signs = new Set(ops.map(o => o.score>0.1?1 : o.score<-0.1?-1 : 0));
  const conflict = signs.has(1) && signs.has(-1);
  let action = "NO TRADE", note = "";
  if(risk.veto) action="NO TRADE";
  else if(conflict && Math.abs(total)<CFG.CONFLICT_THRESHOLD) action="NO TRADE";
  else if(total>=CFG.ENTRY_THRESHOLD) action="LONG";
  else if(total<=-CFG.ENTRY_THRESHOLD) action="SHORT";
  const trend = ops[0].trend;          // golden rule: never against the 4h trend
  if(action==="LONG" && trend<0){ action="NO TRADE"; note="الإشارة شراء لكن ترند 4 ساعات هابط — ما نعاكس الترند."; }
  if(action==="SHORT" && trend>0){ action="NO TRADE"; note="الإشارة بيع لكن ترند 4 ساعات صاعد — ما نعاكس الترند."; }
  const side = {LONG:1, SHORT:-1}[action] || 0;
  if(!side) return {action, total, note, stop:null, targets:[], zone:null};
  const d = side>0 ? risk.stop_long : risk.stop_short;
  const edge = price*(1 - side*risk.atr_pct*CFG.ENTRY_ZONE_ATR);
  return {action, total, note, stop: price*(1-side*d), targets: CFG.TARGETS_R.map(r=>price*(1+side*d*r)),
          zone: [Math.min(price,edge), Math.max(price,edge)], size: CFG.RISK_PER_TRADE/d};
}
async function analyze(symbol){
  const s = await snapshot(symbol);
  const ops = [technicalAnalyst(s), derivativesAnalyst(s)];
  const risk = riskManager(s), price = last(s.k1h).close, d = ceoDecide(price, ops, risk), oi = s.oi;
  return {symbol, action:d.action, note:d.note, confidence:Math.round(Math.abs(d.total)*100)/100, score:Math.round(d.total*1000)/1000,
    price, stop:d.stop, targets:d.targets, entry_zone:d.zone, size:d.size ?? null, trend:ops[0].trend, adx:ops[0].adx,
    opinions: ops.map(o=>({role:o.role, score:Math.round(o.score*100)/100, reasons:o.reasons})), risk,
    desk:{funding:s.funding.funding_rate, mark:s.funding.mark_price, ls_ratio:s.ls_ratio, btc:s.btc,
      oi_change: oi.length>1 && oi[0] ? (last(oi)-oi[0])/oi[0] : null, candles_1h:s.k1h.length, candles_4h:s.k4h.length},
    t24:s.t24, candles:{"1h":s.k1h, "4h":s.k4h}};
}
const safeAnalyze = s => analyze(s).catch(e => ({symbol:s, error: e.message}));
