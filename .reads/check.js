const fs=require("fs");
const lexicon=new Set(fs.readFileSync("data/lexicon/fa-words.txt","utf8").split("\n").map(w=>w.trim()).filter(Boolean));
const norm=(w)=>String(w).replace(/[يى]/g,"ی").replace(/ك/g,"ک").replace(/\u200c/g,"‌").trim();
const lex=new Set([...lexicon].map(norm));
function dist(a,b,limit){ if(Math.abs(a.length-b.length)>limit) return limit+1; let p=Array.from({length:b.length+1},(_,i)=>i);
 for(let i=1;i<=a.length;i++){ const c=[i]; let min=i; for(let j=1;j<=b.length;j++){ const v=Math.min(p[j]+1,c[j-1]+1,p[j-1]+(a[i-1]===b[j-1]?0:1)); c.push(v); if(v<min)min=v;} if(min>limit) return limit+1; p=c;} return p[b.length]; }
const readings={
 "img1 (پاسخ‌نامهٔ نازی)":`پاسخنامه نازی آزمون فصل دوم
۱) خرد‌های خردسالانی خرد،دست،مره،دوری
به دانش‌آموزی،دردسو،مطلم چیز‌هایی بیاز، بیای درود
۲) دل‌مک ده‌گره‌هی از درت ملل، شایان است و بی نالد زهیر اسماعیل درت دروه‌یمن، خطبت دبیری،طرد
۳) الف) ناصر ضرر  ب) محمدعلی
۴) درآیینه، خا بیاری برن، دوتر، بیارد، مغز متر صدقین، رَ ت کرده، معروف به صلاح؟!`,
};
const verdict=[];
for(const [name,text] of Object.entries(readings)){
 for(const raw of text.split(/[^\p{L}\p{N}\u200c]+/u)){
   if(!raw || /^\d+$/.test(raw)) continue;
   const w=norm(raw); if(lex.has(w)) continue;
   let best=null;
   for(const cand of lex){ if(Math.abs(cand.length-w.length)>1) continue; const d=dist(w,cand,1); if(d<=1 && (!best||d<best.d)) best={cand,d}; if(best&&best.d===0)break; }
   verdict.push({reading:name,word:raw,suggestion:best?best.cand:null});
 }
}
const unknown=verdict;
console.log("واژه‌های خارج از واژگان:",unknown.length);
for(const v of unknown) console.log(`  «${v.word}»${v.suggestion?` ← پیشنهاد: «${v.suggestion}»`:" ← هیچ واژهٔ نزدیکی نیست"}`);
