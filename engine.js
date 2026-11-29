/* ===== Team engine (browser port of firm/agents.py — keep both in sync) =====
   Strategy: Order Flow + Volume Profile.
   4h order flow (break of structure, protected swing) decides the direction, 1h order flow confirms it,
   15m/5m order flow times the entry (no trade until 15m breaks the same way),
   and the 1h volume profile (POC / VAH / VAL of the last 5 days) decides where to enter: buy at a
   discount inside value in an up-flow, sell at a premium in a down-flow. BTC is a regime filter and the
   CEO never trades against the 4h flow. Stops sit behind the value-area edge; targets are the next
   profile/structure levels. */
const CFG = {
  WEIGHTS: {"المحلل الفني": 0.6, "محلل العقود": 0.4},
  ENTRY_THRESHOLD: 0.35, CONFLICT_THRESHOLD: 0.5,
  RISK_PER_TRADE: 0.01, ENTRY_ZONE_ATR: 0.5, TARGETS_R: [1, 2, 3],
  STOP_BUFFER_ATR: 0.3, STOP_MIN_ATR: 1.2, STOP_MAX_ATR: 3.0, SWING_LOOKBACK: 24,
  MAX_LEVERAGE: 10, MAX_ATR_PCT: 0.03, FUNDING_EXTREME: 0.0005, LS_EXTREME: 2.0,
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
  const [k1h, k4h, k15, k5, prem, oiH, ls, t24, btc] = await Promise.all([
    kl("1h"), kl("4h"), kl("15m"), kl("5m"),
    getJSON("/fapi/v1/premiumIndex", {symbol}),
    getJSON("/futures/data/openInterestHist", {symbol, period: "1h", limit: 25}),
    getJSON("/futures/data/globalLongShortAccountRatio", {symbol, period: "1h", limit: 1}),
    getJSON("/fapi/v1/ticker/24hr", {symbol}),
    symbol === "BTCUSDT" ? null : btcTrend(),
  ]);
  return {symbol, k1h, k4h, k15, k5, btc,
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
function atr(k, p=14){
  const tr=[];
  for(let i=1;i<k.length;i++){ const c=k[i], pc=k[i-1].close; tr.push(Math.max(c.high-c.low, Math.abs(c.high-pc), Math.abs(c.low-pc))); }
  let a = tr.slice(0,p).reduce((x,y)=>x+y,0)/p;
  for(let i=p;i<tr.length;i++) a=(a*(p-1)+tr[i])/p;
  return a;
}
/* ===== Order Flow: swing pivots + Break of Structure (BOS) on closed candles =====
   Walks the candles keeping the last confirmed swing high/low. A close beyond the swing high = bullish BOS,
   beyond the swing low = bearish BOS. The swing that launched the last BOS is the "protected" level
   (effective order flow); losing it means the flow failed. */
function orderFlow(k, n=3, look=200){
  const a = k.slice(-look-1, -1);
  let sh=null, sl=null, bias=0, bos=null, prot=null, bosIdx=-1, lastLowBeforeBos=null, lastHighBeforeBos=null;
  for(let i=n;i<a.length;i++){
    const j = i-n;                                    // pivot candidate confirmed n candles later
    if(j>=n){
      const w = a.slice(j-n, j+n+1);
      if(a[j].high === Math.max(...w.map(x=>x.high))) sh = {p:a[j].high, i:j};
      if(a[j].low === Math.min(...w.map(x=>x.low))) sl = {p:a[j].low, i:j};
    }
    const c = a[i].close;
    if(sh && c > sh.p && (bias<=0 || sh.p > (bos?.p ?? -Infinity))){ bias=1; bos={p:sh.p, i}; bosIdx=i; prot = sl ? sl.p : Math.min(...a.slice(Math.max(0,i-20), i+1).map(x=>x.low)); sh=null; }
    else if(sl && c < sl.p && (bias>=0 || sl.p < (bos?.p ?? Infinity))){ bias=-1; bos={p:sl.p, i}; bosIdx=i; prot = sh ? sh.p : Math.max(...a.slice(Math.max(0,i-20), i+1).map(x=>x.high)); sl=null; }
  }
  const lc = last(a).close;
  const broken = prot!=null && (bias>0 ? lc < prot : bias<0 ? lc > prot : false);   // flow failed
  const bc = bosIdx>=0 ? a[bosIdx] : null;
  const vAvg = bosIdx>=20 ? avg(a.slice(bosIdx-20, bosIdx).map(x=>x.volume)) : null;
  const bosVol = bc && vAvg ? bc.volume / vAvg : null;
  return {bias: broken ? 0 : bias, rawBias: bias, bos: bos?.p ?? null, prot, broken, bosVol, ago: bosIdx>=0 ? a.length-1-bosIdx : null};
}
/* ===== Volume Profile: volume distributed by price over the last `look` 1h candles =====
   POC = price with the most volume; Value Area = the 70% of volume around it (VAL..VAH). */
function volumeProfile(k, look=120, bins=48){
  const a = k.slice(-look);
  const lo = Math.min(...a.map(x=>x.low)), hi = Math.max(...a.map(x=>x.high)), step = (hi-lo)/bins || 1e-9;
  const v = new Array(bins).fill(0);
  for(const c of a){
    const b0 = Math.max(0, Math.floor((c.low-lo)/step)), b1 = Math.min(bins-1, Math.floor((c.high-lo)/step));
    const share = c.volume / (b1-b0+1);
    for(let b=b0;b<=b1;b++) v[b] += share;
  }
  const total = v.reduce((x,y)=>x+y,0);
  let poc = v.indexOf(Math.max(...v)), L = poc, H = poc, acc = v[poc];
  while(acc < total*0.7 && (L>0 || H<bins-1)){
    const dn = L>0 ? v[L-1] : -1, up = H<bins-1 ? v[H+1] : -1;
    if(up >= dn){ H++; acc += v[H]; } else { L--; acc += v[L]; }
  }
  const mid = b => lo + (b+0.5)*step;
  return {poc: mid(poc), vah: lo + (H+1)*step, val: lo + L*step, lo, hi};
}
function technicalAnalyst(s){
  const R=[]; let sc=0;
  const price = last(s.k1h).close, a1 = atr(s.k1h);
  // 1) Order Flow on 4h = the direction
  const f4 = orderFlow(s.k4h), trend = f4.bias;
  if(f4.broken) R.push(`① تدفق أوامر 4h فشل: السعر كسر المستوى المحمي ${fmtN(f4.prot)} — ننتظر BOS جديد`);
  else if(trend){ sc += 0.35*trend; R.push(`① تدفق أوامر 4h ${trend>0?"صاعد":"هابط"}: آخر BOS عند ${fmtN(f4.bos)}، المستوى المحمي ${fmtN(f4.prot)}`); }
  else R.push("① تدفق أوامر 4h غير واضح (ما فيه كسر هيكل)");
  if(f4.bosVol!=null && trend){
    if(f4.bosVol >= 1.3){ sc += 0.1*trend; R.push(`② كسر 4h فعّال: حجم شمعة الكسر ${f4.bosVol.toFixed(1)}× المتوسط`); }
    else R.push(`② كسر 4h بحجم ضعيف (${f4.bosVol.toFixed(1)}×) — تدفق أقل فعالية`);
  }
  // 2) Order Flow on 1h = timing confirmation
  const f1 = orderFlow(s.k1h);
  if(f1.bias && f1.bias === trend){ sc += 0.15*trend; R.push(`③ تدفق 1h يوافق: BOS ${f1.bias>0?"صاعد":"هابط"} قبل ${f1.ago} ساعة`); }
  else if(f1.bias && trend){ sc += 0.05*f1.bias; R.push(`③ تدفق 1h عكس الاتجاه (تصحيح) — ننتظر BOS 1h بنفس اتجاه 4h`); }
  else { sc += 0.1*f1.bias; R.push(`③ تدفق 1h ${f1.bias>0?"صاعد":f1.bias<0?"هابط":"بدون كسر واضح"}`); }
  // 3) Entry timing on 15m + 5m: the short-term flow has to turn back in the 4h direction
  const f15 = orderFlow(s.k15), f5 = orderFlow(s.k5), dir = trend || f1.bias;
  const tl = (f, m) => f.bias ? `${f.bias>0?"صاعد":"هابط"} (BOS قبل ${f.ago*m} دقيقة)` : "بدون كسر واضح";
  if(dir){
    sc += 0.1*f15.bias + 0.1*f5.bias;
    const ok15 = f15.bias === dir, ok5 = f5.bias === dir;
    R.push(`④ توقيت الدخول: 15m ${tl(f15,15)} · 5m ${tl(f5,5)} — ${ok15 && ok5 ? "الفريمات الصغيرة تأكد، الدخول الحين" : ok15 ? "15m يأكد، وننتظر BOS على 5m للتأكيد النهائي" : "ننتظر BOS على 15m بنفس الاتجاه قبل الدخول"}`);
  } else R.push(`④ توقيت الدخول: 15m ${tl(f15,15)} · 5m ${tl(f5,5)}`);
  // 4) Volume Profile (last 5 days of 1h) = where to enter
  const vp = volumeProfile(s.k1h), accepted = (lvl, dir) => s.k1h.slice(-3,-1).every(x => dir>0 ? x.close>lvl : x.close<lvl);
  R.push(`⑤ بروفايل الحجم (5 أيام): POC ${fmtN(vp.poc)} · VAH ${fmtN(vp.vah)} · VAL ${fmtN(vp.val)}`);
  const side = trend || f1.bias;
  if(side > 0){
    if(price <= vp.poc && price >= vp.val - 0.5*a1){ sc += 0.3; R.push("⑥ السعر بمنطقة الخصم (بين VAL و POC) مع تدفق صاعد — أفضل منطقة شراء"); }
    else if(price > vp.vah && accepted(vp.vah, 1)){ sc += price - vp.vah > 1.5*a1 ? 0.05 : 0.2; R.push(`⑥ قبول فوق VAH — اختراق للقيمة${price - vp.vah > 1.5*a1 ? " لكن السعر بعيد، لا تطارد" : ""}`); }
    else if(price > vp.vah){ sc -= 0.1; R.push("⑥ السعر فوق VAH بدون قبول — منطقة غالية، ننتظر رجوع"); }
    else if(price < vp.val){ sc -= 0.15; R.push("⑥ السعر تحت VAL — خارج القيمة لتحت، الشراء خطر"); }
    else { sc += 0.1; R.push("⑥ السعر بين POC و VAH — مقبول، والأفضل الدخول قرب POC"); }
  } else if(side < 0){
    if(price >= vp.poc && price <= vp.vah + 0.5*a1){ sc -= 0.3; R.push("⑥ السعر بمنطقة الغلاء (بين POC و VAH) مع تدفق هابط — أفضل منطقة بيع"); }
    else if(price < vp.val && accepted(vp.val, -1)){ sc -= vp.val - price > 1.5*a1 ? 0.05 : 0.2; R.push(`⑥ قبول تحت VAL — كسر للقيمة لتحت${vp.val - price > 1.5*a1 ? " لكن السعر بعيد، لا تطارد" : ""}`); }
    else if(price < vp.val){ sc += 0.1; R.push("⑥ السعر تحت VAL بدون قبول — رخيص، ننتظر ارتداد"); }
    else if(price > vp.vah){ sc += 0.15; R.push("⑥ السعر فوق VAH — خارج القيمة لفوق، البيع خطر"); }
    else { sc -= 0.1; R.push("⑥ السعر بين VAL و POC — مقبول، والأفضل البيع قرب POC"); }
  } else R.push("⑥ ما فيه اتجاه للتدفق — البروفايل وحده ما يكفي");
  // 4) market regime
  if(s.btc != null){
    if(s.btc && trend && s.btc !== trend){ sc -= 0.15*trend; R.push(`⑦ BTC ${s.btc>0?"صاعد":"هابط"} عكس تدفق العملة — نخفّض الثقة`); }
    else R.push(`⑦ BTC ${s.btc>0?"صاعد":s.btc<0?"هابط":"محايد"}${s.btc && s.btc===trend ? " — يدعم الاتجاه" : ""}`);
  }
  return {role:"المحلل الفني", score:clamp(sc), reasons:R, trend, vp, flow4:f4, flow1:f1, flow15:f15, flow5:f5};
}
const fmtN = p => p==null ? "—" : (+p).toLocaleString("en-US", {maximumSignificantDigits:6, useGrouping:false});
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
function riskManager(s, tech){
  const price=last(s.k1h).close, a=atr(s.k1h), atrPct=a/price, R=[]; let veto=false, vp = tech.vp;
  // stop behind the value area edge (VAL for buys / VAH for sells) when price is inside value,
  // otherwise behind the last 24h swing; never tighter than 1.2 ATR or wider than 3 ATR
  const sw = s.k1h.slice(-CFG.SWING_LOOKBACK-1, -1), lo = Math.min(...sw.map(x=>x.low)), hi = Math.max(...sw.map(x=>x.high));
  const baseL = price > vp.val ? vp.val : lo, baseS = price < vp.vah ? vp.vah : hi;
  const fit = d => Math.max(CFG.STOP_MIN_ATR*a, Math.min(CFG.STOP_MAX_ATR*a, d)) / price;
  const stopL = fit(price - baseL + CFG.STOP_BUFFER_ATR*a), stopS = fit(baseS - price + CFG.STOP_BUFFER_ATR*a);
  if(atrPct>CFG.MAX_ATR_PCT){ veto=true; R.push(`التذبذب عالي جداً (ATR ${(atrPct*100).toFixed(2)}% بالساعة) — لا دخول`); }
  if(Math.abs(s.funding.funding_rate)>CFG.FUNDING_EXTREME*3){ veto=true; R.push("Funding متطرف — خطر تصفية جماعية"); }
  const wide = Math.max(stopL, stopS), lev = Math.trunc(Math.max(1, Math.min(CFG.MAX_LEVERAGE, 0.5/wide)));
  R.push(`ستوب الشراء: تحت ${price > vp.val ? "VAL" : `قاع آخر ${CFG.SWING_LOOKBACK} ساعة`} (${(stopL*100).toFixed(2)}%)`);
  R.push(`ستوب البيع: فوق ${price < vp.vah ? "VAH" : `قمة آخر ${CFG.SWING_LOOKBACK} ساعة`} (${(stopS*100).toFixed(2)}%)`);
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
  const t = ops[0], trend = t.trend;   // golden rule: never against the 4h order flow
  if(action==="LONG" && trend<0){ action="NO TRADE"; note="الإشارة شراء لكن تدفق الأوامر على 4 ساعات هابط — ما نعاكس التدفق."; }
  if(action==="SHORT" && trend>0){ action="NO TRADE"; note="الإشارة بيع لكن تدفق الأوامر على 4 ساعات صاعد — ما نعاكس التدفق."; }
  if(action!=="NO TRADE" && !trend){ action="NO TRADE"; note="ما فيه كسر هيكل (BOS) واضح على 4 ساعات — ننتظر تدفق أوامر مؤكد."; }
  // timing gate: the 15m flow must already point the same way as the trade (no entries into a 15m counter-move)
  if(action!=="NO TRADE" && t.flow15.bias !== trend){ action="NO TRADE"; note=`الاتجاه ${trend>0?"شراء":"بيع"} لكن فريم 15 دقيقة لسه ما كسر بنفس الاتجاه — ننتظر BOS على 15m للدخول.`; }
  const side = {LONG:1, SHORT:-1}[action] || 0;
  if(!side) return {action, total, note, stop:null, targets:[], zone:null};
  const d = side>0 ? risk.stop_long : risk.stop_short, Rp = price*d;
  // targets: the next volume-profile / structure levels in the trade's direction (at least 1R away, 0.5R apart),
  // topped up with R multiples when the profile has no more levels
  const lv = [t.vp.poc, t.vp.vah, t.vp.val, t.vp.hi, t.vp.lo, t.flow4.bos].filter(x => x!=null && side*(x-price) >= Rp)
    .sort((x,y) => side*(x-y)), targets = [];
  for(const x of lv) if(targets.length<3 && (!targets.length || side*(x-last(targets)) >= 0.5*Rp)) targets.push(x);
  if(!targets.length) targets.push(price + side*Rp);
  while(targets.length<3) targets.push(last(targets) + side*Rp);
  const edge = price*(1 - side*risk.atr_pct*CFG.ENTRY_ZONE_ATR);
  return {action, total, note, stop: price*(1-side*d), targets,
          zone: [Math.min(price,edge), Math.max(price,edge)], size: CFG.RISK_PER_TRADE/d};
}
async function analyze(symbol){
  const s = await snapshot(symbol);
  const ops = [technicalAnalyst(s), derivativesAnalyst(s)];
  const risk = riskManager(s, ops[0]), price = last(s.k1h).close, d = ceoDecide(price, ops, risk), oi = s.oi;
  return {symbol, action:d.action, note:d.note, confidence:Math.round(Math.abs(d.total)*100)/100, score:Math.round(d.total*1000)/1000,
    price, stop:d.stop, targets:d.targets, entry_zone:d.zone, size:d.size ?? null, trend:ops[0].trend, vp:ops[0].vp,
    opinions: ops.map(o=>({role:o.role, score:Math.round(o.score*100)/100, reasons:o.reasons})), risk,
    desk:{funding:s.funding.funding_rate, mark:s.funding.mark_price, ls_ratio:s.ls_ratio, btc:s.btc,
      oi_change: oi.length>1 && oi[0] ? (last(oi)-oi[0])/oi[0] : null, candles_1h:s.k1h.length, candles_4h:s.k4h.length},
    t24:s.t24, candles:{"1h":s.k1h, "4h":s.k4h, "15m":s.k15, "5m":s.k5}};
}
const safeAnalyze = s => analyze(s).catch(e => ({symbol:s, error: e.message}));
