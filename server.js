import express from 'express';
import fetch from 'node-fetch';
import { chromium } from 'playwright';
import PQueue from 'p-queue';
import cors from 'cors';

const app = express();
app.use(express.json());
app.use(cors());

const alerts = [];
let finds = [];
let pushTokens = new Set();

app.get('/alerts', (req,res)=> res.json(alerts.filter(a=>a.isActive)));
app.post('/alerts', (req,res)=>{ const a = { id: String(Date.now()), isActive:true, ...req.body }; alerts.push(a); res.json(a); });
app.patch('/alerts/:id', (req,res)=>{ const a = alerts.find(x=>x.id===req.params.id); if(!a) return res.status(404).end(); Object.assign(a, req.body); res.json(a); });
app.delete('/alerts/:id', (req,res)=>{ const i = alerts.findIndex(x=>x.id===req.params.id); if(i<0) return res.status(404).end(); alerts.splice(i,1); res.json({ok:true}); });
app.get('/finds', (req,res)=> res.json(finds.slice(-200).reverse()));
app.post('/registerPush', (req,res)=>{ if(req.body?.token) pushTokens.add(req.body.token); res.json({ok:true}); });

const STATE_ORDER = { 'comme neuf':0, 'très bon':1, 'tres bon':1, 'bon':2, 'acceptable':3, 'etat correct':3 };
function okState(state, min){ const r=STATE_ORDER[(state||'').toLowerCase()]??3, m=STATE_ORDER[min]??3; return r<=m; }
function priceOf(t){ const m=String(t||'').match(/([0-9]+(?:[.,][0-9]{2})?)/); return m? parseFloat(m[1].replace(',','.')):0; }
function abs(base, href){ try{ return new URL(href, base).toString(); }catch{ return base; } }
function mapState(s){ s=(s||'').toLowerCase(); if(s.includes('comme neuf')||s.includes('like new')) return 'Comme neuf'; if(s.includes('très bon')||s.includes('tres bon')||s.includes('very good')) return 'Très bon'; if(s.includes('bon')||s.includes('good')) return 'Bon'; if(s.includes('acceptable')||s.includes('etat correct')) return 'Acceptable'; return ''; }

async function searchPage(page, url, selectors){
  await page.goto(url, { waitUntil:'domcontentloaded' });
  await page.waitForTimeout(1000);
  const items = await page.$$(selectors.items);
  const out = [];
  for (const el of items){
    const href = await el.$eval('a', a=>a.getAttribute('href')).catch(()=>null);
    const priceText = await el.$eval(selectors.price, n=>n.textContent).catch(()=>null);
    const stateText = selectors.state ? await el.$eval(selectors.state, n=>n.textContent).catch(()=>null) : '';
    const price = priceOf(priceText);
    if (!price) continue;
    out.push({ price, state: mapState(stateText||''), url: abs(url, href) });
  }
  if (!out.length){
    const html = await page.content();
    const m = html.match(/([0-9]+(?:[.,][0-9]{2})?)\s?€/);
    if (m) out.push({ price: parseFloat(m[1].replace(',','.')), state:'', url });
  }
  return out;
}

async function scrapeSitesForIsbn(browser, isbn){
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const result = [];

  result.push(...(await searchPage(page, `https://www.momoxshop.com/search?q=${encodeURIComponent(isbn)}`, { items:'article, [data-test="offer-card"], .product-card', price:'.price, .Price, .product-price, .price-information', state:'.condition, .product-state, .badge, .tag' })).map(x=>({ site:'MOMOX', isbn, ...x })));
  result.push(...(await searchPage(page, `https://www.recyclivre.com/search?q=${encodeURIComponent(isbn)}`, { items:'a.product, .product, article', price:'.price, .amount, .product-price', state:'.badge, .tag, .condition' })).map(x=>({ site:'RECYCLIVRE', isbn, ...x })));
  result.push(...(await searchPage(page, `https://www.gibert.com/recherche?keyword=${encodeURIComponent(isbn)}&etat=occasion`, { items:'article, .product, .product-card', price:'.price, .product-price, .amount', state:'.state, .badge, .condition, .label' })).map(x=>({ site:'GIBERT', isbn, ...x })));
  result.push(...(await searchPage(page, `https://www.labourseauxlivres.fr/search?q=${encodeURIComponent(isbn)}`, { items:'article, .product, .card', price:'.price, .amount, .product-price', state:'.badge, .tag, .condition' })).map(x=>({ site:'BAL', isbn, ...x })));
  result.push(...(await searchPage(page, `https://www.fnac.com/SearchResult/ResultList.aspx?Search=${encodeURIComponent(isbn)}&ItemPerPage=20`, { items:'article, .f-productList-Item, .ProductItem', price:'.userPrice, .price, .current-price, .f-price', state:'.badge, .condition, .label' })).map(x=>({ site:'FNAC', isbn, ...x })));

  await ctx.close();
  return result;
}

async function tick(){
  if (!alerts.length) return;
  const browser = await chromium.launch({ headless: true });
  const queue = new PQueue({ concurrency: 3 });
  try {
    for (const a of alerts.filter(x=>x.isActive)){
      await queue.add(async ()=>{
        const offers = (await scrapeSitesForIsbn(browser, a.isbn))
          .filter(o => a.maxPrice===0 || o.price <= a.maxPrice)
          .filter(o => okState(o.state, a.minState))
          .sort((x,y)=>x.price-y.price)
          .slice(0,3);
        for (const o of offers){
          const f = { id:String(Date.now())+Math.random(), isbn:a.isbn, title:a.title, site:o.site, price:o.price, state:o.state, url:o.url, foundAt:new Date().toISOString() };
          finds.push(f);
          for (const t of pushTokens) {
            await sendExpoPush(t, `📚 ${a.title||a.isbn}`, `${o.site}: ${o.price.toFixed(2)} €${o.state?` — ${o.state}`:''}`, o.url||'');
          }
        }
      });
    }
  } finally {
    await queue.onIdle();
    await browser.close();
  }
}

async function sendExpoPush(token, title, body, url){
  try {
    await fetch('https://exp.host/--/api/v2/push/send', { method:'POST', headers:{ 'Content-Type':'application/json' }, body: JSON.stringify({ to: token, title, body, data:{ url } }) }); 
  } catch {}
}

setInterval(tick, 10*60*1000);
app.get('/', (req,res)=> res.send('OK'));

const PORT = process.env.PORT || 8080;
app.listen(PORT, ()=> console.log('Server listening on', PORT));
