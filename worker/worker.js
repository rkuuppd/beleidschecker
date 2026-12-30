// Cloudflare Worker voor beleidschecker.nl
//  1. POST /               feedback -> issue in PRIVE GitHub-repo (zoals sinds 11 nov)
//  2. POST /inschrijven    inschrijven op de weekmail: onderwerpen, beleidsdoelen en/of regelingen (Brevo, met bevestigingsmail = double opt-in)
//  3. cron elke dag 06:00 UTC: weekmail voor wie die dag koos (Brevo-veld DAG, standaard vr), terugblik op de 7 dagen ervoor, per abonnee een eigen mail met alleen zijn/haar regelingen, doelen en onderwerpen
//     cron dagelijks 02:00 UTC: telt abonnees per regeling/doel/onderwerp (alleen aantallen, geen adressen) in een issue in de
//     feedback-repo, zodat de dagronde alleen voor gevolgde regelingen een geschreven duiding maakt (spaart tokens)
//  4. GET /mail-instellen?sleutel=ADMIN  eenmalig: maakt in Brevo de velden, de lijst en de bevestigingsmail aan en toont de id's
//  5. GET /mail-voorbeeld?sleutel=ADMIN[&regelingen=i:sde,i:owe&doelen=..&onderwerpen=gas]  testmail naar TEST_TO
//  6. GET/POST /uitschrijven?e=..&t=..   uitschrijflink uit elke mail (verwijdert het contact helemaal)
// Instellen in Cloudflare (Settings > Variables and Secrets):
//   secrets: GH_TOKEN, BREVO_KEY (Brevo API-sleutel), ADMIN (zelfgekozen wachtwoord, ook sleutel voor uitschrijflinks)
//   vars:    GH_REPO, BREVO_LIST (lijst-id), BREVO_DOI (id bevestigingsmail), MAIL_FROM (weekanalyse@beleidschecker.nl), TEST_TO (eigen adres)
// Cron triggers (Settings > Trigger events): 0 15 * * FRI   en   0 2 * * *
const ORIGINS = ['https://beleidschecker.nl', 'https://www.beleidschecker.nl', 'https://rkuuppd.github.io'];
const SITE = 'https://beleidschecker.nl', WORKER = 'https://beleidschecker-feedback.beleidschecker.workers.dev';
const OND = { klimaat: 'Overkoepelend klimaatkader', elektriciteit: 'Elektriciteit en netten', gebouwen: 'Gebouwde omgeving en warmte',
  gas: 'Gas, waterstof en beprijzing', industrie: 'Industrie, bedrijven en mkb', mobiliteit: 'Mobiliteit', landbouw: 'Landbouw en glastuinbouw' };
const SOORT = { agenda: 'Agenda', motie: 'Motie', kamervraag: 'Kamervragen', toezegging: 'Toezegging', brief: 'Kamerbrief', besluit: 'Besluit' };
const ICO = n => `<img src="${SITE}/mail/ico-${n}.png" width="__W__" height="__W__" alt="" style="display:block;border:0">`;
const ico = (n, w) => ICO(n).replace(/__W__/g, w);
const kortNaam = n => { n = String(n || ''); if (n.length <= 30) return n; const v = n.split(/[:(–-]/)[0].trim(); if (v.length >= 4 && v.length <= 30) return v; const w = n.slice(0, 30).replace(/\s\S*$/, ''); return w.replace(/[\s,;:]+$/, ''); };
const G = '#0f4d34', GEEL = '#f5c518', BLAUW = '#2f74c0';
const THEMA_OND = { 'Waterstof': ['gas'], 'Kernenergie': ['elektriciteit'], 'Stroomnet en netcongestie': ['elektriciteit'], 'Energieprijzen en energierekening': ['gas', 'elektriciteit', 'gebouwen'],
  'Groen gas en aardgas': ['gas'], 'Zon en wind': ['elektriciteit'], 'Thuisbatterij, opslag en saldering': ['elektriciteit', 'gebouwen'], 'Warmte en isolatie': ['gebouwen'],
  'Laden en elektrisch vervoer': ['mobiliteit'], 'Kolen, olie en uitstoot': ['klimaat', 'industrie'], 'Klimaatbeleid en begroting': ['klimaat'], 'Klimaat en weer': ['klimaat'],
  'Landbouw en glastuinbouw': ['landbouw'], 'Industrie en CO2-heffing': ['industrie'], 'Mobiliteit en vervoer': ['mobiliteit'] };

const brevo = (env, pad, body, method = 'POST') => fetch('https://api.brevo.com/v3' + pad, {
  method, headers: { 'api-key': env.BREVO_KEY, 'content-type': 'application/json', accept: 'application/json' },
  body: body ? JSON.stringify(body) : undefined });
const esc = s => String(s || '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const weeknr = w => +w.slice(-2);
const lijst = v => String(v || '').split(',').map(x => x.trim()).filter(Boolean);
const tekst = (t, status = 200) => new Response(t, { status, headers: { 'content-type': 'text/plain; charset=utf-8' } });
const pagina = (body, status = 200) => new Response(`<!doctype html><html lang="nl"><meta name="viewport" content="width=device-width"><meta name="robots" content="noindex"><body style="font:16px/1.5 Arial,sans-serif;max-width:520px;margin:40px auto;padding:0 16px;color:#222"><p style="color:${G};font-weight:bold">BELEIDSCHECKER</p>${body}</body></html>`, { status, headers: { 'content-type': 'text/html; charset=utf-8' } });

// soort Kamerstuk in gewone taal, voor "klik hier voor de samenvatting van deze ..."
function stSoort(s) { s = String(s || ''); return /^Brief/.test(s) ? 'Kamerbrief' : /^Antwoord/.test(s) ? 'beantwoording' : /vragen/i.test(s) ? 'Kamervragen' : /^Verslag/.test(s) ? 'verslag' : /^Amendement/.test(s) ? 'amendement' : /wet|toelichting|wijziging/i.test(s) ? 'wetsvoorstel' : 'Kamerstuk'; }
async function hmac(env, s) {
  const k = await crypto.subtle.importKey('raw', new TextEncoder().encode(env.ADMIN), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return [...new Uint8Array(await crypto.subtle.sign('HMAC', k, new TextEncoder().encode(s.toLowerCase())))].slice(0, 16).map(b => b.toString(16).padStart(2, '0')).join('');
}

export default {
  async fetch(req, env) {
    const o = req.headers.get('Origin') || '', u = new URL(req.url), pad = u.pathname;
    const cors = { 'Access-Control-Allow-Origin': ORIGINS.includes(o) ? o : ORIGINS[0], 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type' };
    if (req.method === 'OPTIONS') return new Response(null, { headers: cors });
    if (pad === '/uitschrijven') return uitschrijven(req, u, env);
    if (pad === '/duim') return duim(u, env);
    if (pad === '/mail-voorbeeld' || pad === '/mail-instellen' || pad === '/mail-telling' || pad === '/mail-bevestiging') { // beheer, in de browser met ?sleutel=<ADMIN>
      if (!env.ADMIN || u.searchParams.get('sleutel') !== env.ADMIN) return tekst('nee', 403);
      if (pad === '/mail-instellen') return tekst(await instellen(env));
      if (pad === '/mail-telling') return tekst(await telling(env));
      if (pad === '/mail-bevestiging') return tekst('bevestigingsmail bijgewerkt: ' + await bevestigZetten(env));
      const voork = { ONDERWERPEN: u.searchParams.get('onderwerpen') || '', DOELEN: u.searchParams.get('doelen') || '', REGELINGEN: u.searchParams.get('regelingen') || '', THEMAS: u.searchParams.get('themas') || '', ALGEMEEN: u.searchParams.get('algemeen') === 'nee' ? 'nee' : 'ja', PLEKKEN: u.searchParams.get('plekken') || '' };
      return tekst(await weekmail(env, voork, DAGEN.includes(u.searchParams.get('dag')) ? u.searchParams.get('dag') : null));
    }
    if (req.method !== 'POST' || !ORIGINS.includes(o)) return new Response('nee', { status: 403, headers: cors });
    let p; try { p = await req.json(); } catch { return new Response('ongeldig', { status: 400, headers: cors }); }
    if (pad === '/inschrijven') return inschrijven(p, env, cors);
    return feedback(p, env, cors);
  },
  async scheduled(ev, env, ctx) { ctx.waitUntil(ev.cron.startsWith('0 6') ? weekmail(env, null) : telling(env)); }
};

async function inschrijven(p, env, cors) {
  if (p.website) return Response.json({ ok: true }, { headers: cors }); // honeypot: bots vullen dit verborgen veld
  const email = String(p.email || '').trim().toLowerCase().slice(0, 200);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return Response.json({ fout: 'Vul een geldig e-mailadres in.' }, { status: 400, headers: cors });
  const schoon = (a, rx, n) => (Array.isArray(a) ? a : []).map(String).filter(x => rx.test(x)).slice(0, n).join(',');
  const attributes = { ONDERWERPEN: schoon(p.onderwerpen, /^[a-z]{2,15}$/, 7).split(',').filter(x => OND[x]).join(','),
    DOELEN: schoon(p.doelen, /^[a-z0-9:_-]{2,80}$/, 30), REGELINGEN: schoon(p.regelingen, /^i:[a-z0-9-]{2,80}$/, 40), THEMAS: schoon(p.themas, /^[a-z0-9-]{2,60}(\/[a-z0-9-]{2,60}){0,3}$/, 25), ALGEMEEN: p.algemeen === false || p.algemeen === 'nee' ? 'nee' : 'ja', DAG: DAGEN.includes(p.dag) ? p.dag : 'vr',
    PLEKKEN: (Array.isArray(p.plekken) ? p.plekken : []).map(x => [String((x || {}).c || ''), String((x || {}).n || '').replace(/[,|]/g, ' ').trim()]).filter(([c, n]) => /^[0-9]{1,4}$/.test(c) && /^[\p{L} '().-]{2,40}$/u.test(n)).slice(0, 5).map(([c, n]) => c + '|' + n).join(',') };
  for (const v of ['THEMAS', 'ALGEMEEN', 'DAG', 'PLEKKEN']) await brevo(env, '/contacts/attributes/normal/' + v, { type: 'text' }); // bestaat het veld al, dan geeft Brevo een fout die we negeren
  if (!bevestigBijgewerkt) { try { await bevestigZetten(env); } catch {} }
  const r = await brevo(env, '/contacts/doubleOptinConfirmation', {
    email, attributes, includeListIds: [+env.BREVO_LIST], templateId: +env.BREVO_DOI, redirectionUrl: SITE + '/bevestigd/' });
  if (r.ok) return Response.json({ ok: true }, { headers: cors });
  let m = ''; try { m = (await r.json()).message || ''; } catch {}
  return Response.json({ fout: `Inschrijven lukte niet (${r.status}). ${m}`.slice(0, 160) }, { status: 502, headers: cors });
}

async function duim(u, env) { // 'Nuttig?' per blok in de weekmail: alleen tellingen, anoniem, in een issue in de prive feedback-repo
  const w = (u.searchParams.get('w') || '').slice(0, 8), b = (u.searchParams.get('b') || '').replace(/[^a-z0-9-]/g, '').slice(0, 60), v = u.searchParams.get('v') === '1' ? 'ja' : 'nee';
  const dank = pagina(`<h2>Dank je!</h2><p>Je antwoord helpt om de weekanalyse beter te maken.</p><p><a href="${SITE}/#/weekanalyse">Naar de weekanalyse</a></p>`);
  if (!/^\d{4}-W\d{2}$/.test(w) || !b) return dank;
  try {
    const gh = (pad, body, method = 'GET') => fetch(`https://api.github.com/repos/${env.GH_REPO}${pad}`, { method,
      headers: { Authorization: `Bearer ${env.GH_TOKEN}`, 'User-Agent': 'beleidschecker-feedback', Accept: 'application/vnd.github+json' }, body: body ? JSON.stringify(body) : undefined });
    const open = await (await gh('/issues?labels=mailfeedback&state=open')).json();
    let tel = {}; if (Array.isArray(open) && open.length) { try { tel = JSON.parse(open[0].body.slice(open[0].body.indexOf('{'), open[0].body.lastIndexOf('}') + 1)); } catch {} }
    const k = w + ' ' + b; tel[k] = tel[k] || { ja: 0, nee: 0 }; tel[k][v]++;
    const body = 'Automatisch bijgewerkt door de worker: Nuttig? per blok in de weekmail (anoniem, alleen aantallen).\n\n```json\n' + JSON.stringify(tel, null, 1) + '\n```';
    if (Array.isArray(open) && open.length) await gh(`/issues/${open[0].number}`, { body }, 'PATCH'); else await gh('/issues', { title: 'Weekmail: nuttig per blok (automatisch)', body, labels: ['mailfeedback'] }, 'POST');
  } catch {}
  return dank;
}

async function uitschrijven(req, u, env) {
  const e = (u.searchParams.get('e') || '').toLowerCase(), t = u.searchParams.get('t') || '';
  if (!e || t !== await hmac(env, e)) return pagina('<h2>Deze link klopt niet</h2><p>Gebruik de uitschrijflink onderaan de laatste mail.</p>', 400);
  if (req.method !== 'POST') // eerst bevestigen, zodat virusscanners die links openen niemand uitschrijven
    return pagina(`<h2>Uitschrijven</h2><p>Wil je geen weekanalyse meer ontvangen op ${esc(e)}?</p><form method="post"><button style="background:${G};color:#fff;border:0;border-bottom:3px solid ${GEEL};padding:12px 20px;font-weight:bold;font-size:16px">Ja, schrijf mij uit</button></form>`);
  const r = await brevo(env, '/contacts/' + encodeURIComponent(e), null, 'DELETE');
  return r.ok || r.status === 404 ? pagina('<h2>Je bent uitgeschreven</h2><p>Je adres en je keuzes zijn verwijderd. Je kunt je altijd opnieuw inschrijven op <a href="' + SITE + '/#/weekanalyse">beleidschecker.nl</a>.</p>')
    : pagina('<h2>Dat lukte niet</h2><p>Probeer het later nog eens of gebruik de feedbackknop op de site.</p>', 502);
}

const bevestigHtml = () => `<!doctype html><html lang="nl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0;padding:0;background:#eef2ec">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="#eef2ec"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="620" cellpadding="0" cellspacing="0" style="width:100%;max-width:620px;background:#ffffff;border-radius:10px;overflow:hidden;font-family:Arial,Helvetica,sans-serif;color:#1d2b22">
<tr><td><img src="${SITE}/mail/banner.jpg" width="620" alt="Beleidschecker weekanalyse" style="display:block;width:100%;height:auto;border:0"></td></tr>
<tr><td style="padding:32px 36px 8px">
<p style="margin:0 0 6px;font:bold 12px Arial;letter-spacing:.12em;color:#5b6b62">NOG ÉÉN STAP</p>
<h1 style="margin:0 0 14px;font:bold 28px/1.25 Georgia,serif;color:${G}">Bevestig je inschrijving</h1>
<p style="margin:0 0 22px;font-size:17px;line-height:1.6">Je hebt je op beleidschecker.nl aangemeld voor de wekelijkse <b>weekanalyse energie- en klimaatbeleid</b>. Klik op de knop om je inschrijving te bevestigen.</p>
<table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 26px"><tr><td bgcolor="${GEEL}" style="background:${GEEL};border-radius:8px;border:1px solid #e0b000">
<a href="{{ doubleoptin }}" target="_blank" style="display:inline-block;padding:16px 30px;font:bold 18px Arial,Helvetica,sans-serif;color:#14281d;text-decoration:none;border-radius:8px"><span style="color:#14281d">Ja, stuur mij de weekanalyse &rsaquo;</span></a></td></tr></table>
</td></tr>
<tr><td style="padding:0 36px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f6f8f3;border-left:4px solid ${G};border-radius:4px"><tr><td style="padding:16px 20px;font-size:15px;line-height:1.6">
<p style="margin:0 0 8px;font:bold 17px Georgia,serif;color:${G}">Wat je elke week krijgt, op de dag die je koos</p>
<p style="margin:0 0 6px"><span style="color:${G}">&#9632;</span> <b>Wat jij volgt:</b> per onderwerp en regeling wat er in de politiek gebeurde en wat de media schreven</p>
<p style="margin:0 0 6px"><span style="color:${BLAUW}">&#9632;</span> <b>De week in het algemeen:</b> waar het energienieuws over ging, met cijfers en grafieken</p>
<p style="margin:0"><span style="color:#b8860b">&#9632;</span> <b>Wat eraan komt:</b> debatten, besluiten en openstaande toezeggingen</p>
</td></tr></table></td></tr>
<tr><td style="padding:22px 36px 30px;font-size:13px;line-height:1.6;color:#666">Deed je dit niet zelf? Dan hoef je niets te doen; zonder bevestiging krijg je geen mail.<br>We bewaren alleen je e-mailadres en je keuzes, bij Brevo in de EU. Uitschrijven kan onderaan elke mail.</td></tr>
<tr><td style="background:${G};padding:14px 36px;font-size:13px;color:#cfe3d6">Beleidschecker &middot; <a href="${SITE}" style="color:#ffffff;text-decoration:none">beleidschecker.nl</a></td></tr>
</table></td></tr></table></body></html>`;
let bevestigBijgewerkt = false;
async function bevestigZetten(env) { // houdt de Brevo-bevestigingsmail gelijk aan bevestigHtml(); een keer per worker-start
  const r = await brevo(env, '/smtp/templates/' + env.BREVO_DOI, { subject: 'Bevestig je inschrijving voor de weekanalyse', htmlContent: bevestigHtml(), sender: { name: 'Beleidschecker', email: env.MAIL_FROM }, isActive: true }, 'PUT');
  bevestigBijgewerkt = r.ok; return r.status;
}

async function instellen(env) {
  const uit = [];
  for (const a of ['ONDERWERPEN', 'DOELEN', 'REGELINGEN', 'THEMAS', 'ALGEMEEN', 'DAG', 'PLEKKEN']) { const r = await brevo(env, `/contacts/attributes/normal/${a}`, { type: 'text' }); uit.push(`veld ${a}: ${r.status}`); }
  const f = await (await brevo(env, '/contacts/folders', { name: 'Beleidschecker' })).json();
  const l = await (await brevo(env, '/contacts/lists', { name: 'Weekanalyse', folderId: f.id })).json();
  const html = bevestigHtml(), _oud = `<div style="font:15px/1.5 Arial,sans-serif;max-width:560px"><h2 style="color:${G}">Bevestig je inschrijving</h2><p>Je hebt je op beleidschecker.nl ingeschreven voor de wekelijkse weekanalyse energie- en klimaatbeleid. Klik op de knop om dat te bevestigen. Deed je dit niet? Dan hoef je niets te doen.</p><p><a href="{{ doubleoptin }}" style="background:${G};color:#fff;padding:12px 20px;text-decoration:none;font-weight:bold;border-bottom:3px solid ${GEEL}">Ja, stuur mij de weekanalyse</a></p><p style="color:#666;font-size:12px">We bewaren alleen je e-mailadres en je gekozen onderwerpen, doelen en regelingen, bij Brevo (EU). Uitschrijven kan onderaan elke mail.</p></div>`;
  const t = await (await brevo(env, '/smtp/templates', { templateName: 'Bevestiging weekanalyse', subject: 'Bevestig je inschrijving voor de weekanalyse',
    sender: { name: 'Beleidschecker', email: env.MAIL_FROM }, htmlContent: html, isActive: true, tag: 'optin' })).json();
  uit.push(`\nBREVO_LIST = ${l.id ?? JSON.stringify(l)}`, `BREVO_DOI = ${t.id ?? JSON.stringify(t)}`, '\nZet deze twee als variabelen (Text) in Cloudflare.');
  return uit.join('\n');
}

async function abonnees(env) {
  const alle = [];
  for (let off = 0; off < 5000; off += 500) {
    const r = await brevo(env, `/contacts/lists/${env.BREVO_LIST}/contacts?limit=500&offset=${off}`, null, 'GET');
    if (!r.ok) break; const j = await r.json(); alle.push(...(j.contacts || []).filter(c => !c.emailBlacklisted));
    if ((j.contacts || []).length < 500) break;
  }
  return alle;
}

async function telling(env) { // alleen aantallen naar de (prive) feedback-repo, nooit adressen
  const ab = await abonnees(env), tel = { abonnees: ab.length, alleenEigen: ab.filter(c => c.attributes?.ALGEMEEN === 'nee').length, onderwerpen: {}, themas: {}, doelen: {}, regelingen: {} };
  for (const c of ab) for (const [k, a] of [['onderwerpen', 'ONDERWERPEN'], ['themas', 'THEMAS'], ['doelen', 'DOELEN'], ['regelingen', 'REGELINGEN']])
    for (const x of lijst(c.attributes?.[a])) tel[k][x] = (tel[k][x] || 0) + 1;
  const gh = (pad, body, method = 'GET') => fetch(`https://api.github.com/repos/${env.GH_REPO}${pad}`, { method,
    headers: { Authorization: `Bearer ${env.GH_TOKEN}`, 'User-Agent': 'beleidschecker-feedback', Accept: 'application/vnd.github+json' }, body: body ? JSON.stringify(body) : undefined });
  const body = 'Automatisch bijgewerkt door de worker. Alleen aantallen, geen adressen. De dagronde schrijft alleen voor deze regelingen en doelen een duiding.\n\n```json\n' + JSON.stringify(tel, null, 1) + '\n```';
  const open = await (await gh('/issues?labels=abonnees&state=open')).json();
  const r = Array.isArray(open) && open.length ? await gh(`/issues/${open[0].number}`, { body }, 'PATCH') : await gh('/issues', { title: 'Abonnees weekmail per regeling (automatisch)', body, labels: ['abonnees'] }, 'POST');
  return `telling ${r.status}: ${ab.length} abonnees, ${Object.keys(tel.regelingen).length} regelingen, ${Object.keys(tel.doelen).length} doelen`;
}

const DAGEN = ['zo', 'ma', 'di', 'wo', 'do', 'vr', 'za'];
const iso = t => t.toISOString().slice(0, 10);
// Mail kijkt altijd 7 dagen terug vanaf de bezorgdag: de 7 volle dagen tot en met gisteren, samengesteld uit de (hoogstens twee) weken die erin vallen.
function venster(d, vandaag) {
  const eind = new Date(vandaag); eind.setUTCDate(eind.getUTCDate() - 1); const start = new Date(vandaag); start.setUTCDate(start.getUTCDate() - 7);
  const van = iso(start), tot = iso(eind), binnen = x => !!x && x.slice(0, 10) >= van && x.slice(0, 10) <= tot;
  const ws = [...new Set([isoWeek(start), isoWeek(eind)])].filter(k => d.weken[k]), L = d.weken[ws[ws.length - 1]] || {};
  if (!ws.length) return null;
  const uniek = (a, k) => { const z = new Set(); return a.filter(x => { const v = x[k] || x.titel; if (z.has(v)) return false; z.add(v); return true; }); };
  const som = pd => Object.entries(pd || {}).filter(([k]) => binnen(k)).reduce((t, [, v]) => t + v, 0);
  const wk = { ...L, periode: { van, tot }, nieuws: uniek(ws.flatMap(k => d.weken[k].nieuws || []).filter(x => binnen(x.datum)), 'url'), items: uniek(ws.flatMap(k => d.weken[k].items || []).filter(x => binnen(x.dag)), 'url'),
    knelpunten: uniek(ws.flatMap(k => d.weken[k].knelpunten || []), 'u') };
  for (const sl of ['regelingen', 'doelen']) {
    wk[sl] = {};
    for (const id of new Set(ws.flatMap(k => Object.keys(d.weken[k][sl] || {})))) {
      const xs = ws.map(k => (d.weken[k][sl] || {})[id]).filter(Boolean), last = (L[sl] || {})[id] || xs[xs.length - 1];
      const heeftPD = xs.every(x => x.perDag && Object.keys(x.perDag).length || !x.media);
      wk[sl][id] = { ...last, media: heeftPD ? xs.reduce((t, x) => t + som(x.perDag), 0) : (last.media || 0), berichten: uniek(xs.flatMap(x => x.berichten || []).filter(b => binnen(b.datum)), 'url'), perDag: Object.assign({}, ...xs.map(x => x.perDag || {})) };
    }
  }
  const db = { ...(L.dashboard || {}) }, pd = Object.assign({}, ...ws.map(k => (d.weken[k].dashboard || {}).perDag || {}));
  db.perDag = Object.fromEntries(Object.entries(pd).filter(([k]) => binnen(k)));
  db.telling = { energie: som(pd) };
  const tpd = {}; for (const k of ws) for (const [t, x] of Object.entries((d.weken[k].dashboard || {}).themaPerDag || {})) tpd[t] = Object.assign(tpd[t] || {}, x);
  if (Object.keys(tpd).length) db.thema = (db.thema || []).map(t => ({ ...t, berichten: som(tpd[t.thema]) })).filter(t => t.berichten).sort((x, y) => y.berichten - x.berichten);
  wk.dashboard = db;
  return { w: isoWeek(eind), wk };
}

async function weekmail(env, test, dagNu) { // test = voorkeuren voor de testmail, null = echte verzending; dagNu = 'ma'..'zo' (standaard vandaag)
  const d = await (await fetch(SITE + '/week/data.json', { cf: { cacheTtl: 0 } })).json();
  const nu = new Date(), dag = dagNu || DAGEN[nu.getUTCDay()], v = venster(d, new Date(Date.UTC(nu.getUTCFullYear(), nu.getUTCMonth(), nu.getUTCDate())));
  if (!v || (!v.wk.items.length && !v.wk.nieuws.length)) return 'geen inhoud, niets verstuurd';
  const { w, wk } = v;
  const ontv = test ? [{ email: lijst(env.TEST_TO)[0], attributes: test }] : (await abonnees(env)).filter(c => (DAGEN.includes(c.attributes?.DAG) ? c.attributes.DAG : 'vr') === dag);
  if (!ontv.length) return `geen abonnees voor ${dag}`;
  const versies = [];
  for (const c of ontv) versies.push({ to: [{ email: c.email }], htmlContent: mailHtml(w, wk, d.namen || {}, c.attributes || {}, test ? '#' : `${WORKER}/uitschrijven?e=${encodeURIComponent(c.email)}&t=${await hmac(env, c.email)}`, d) });
  let ok = 0, fout = '';
  for (let i = 0; i < versies.length; i += 50) {
    const r = await brevo(env, '/smtp/email', { sender: { name: 'Beleidschecker', email: env.MAIL_FROM }, subject: `Weekanalyse energie- en klimaatbeleid, ${periodeTekst(wk.periode)}${test ? ' (test)' : ''}`,
      htmlContent: '<p>Weekanalyse</p>', tags: ['weekmail'], messageVersions: versies.slice(i, i + 50) });
    if (r.ok) ok += Math.min(50, versies.length - i); else fout = r.status + ' ' + (await r.text()).slice(0, 200);
  }
  return `${ok} van ${versies.length} mails verstuurd (${dag}, ${wk.periode.van} t/m ${wk.periode.tot})${fout ? ', fout: ' + fout : ''}`;
}
const MND = ['januari', 'februari', 'maart', 'april', 'mei', 'juni', 'juli', 'augustus', 'september', 'oktober', 'november', 'december'];
const periodeTekst = p => { if (!p) return ''; const [, m1, d1] = p.van.split('-').map(Number), [, m2, d2] = p.tot.split('-').map(Number); return m1 === m2 ? `${d1} t/m ${d2} ${MND[m2 - 1]}` : `${d1} ${MND[m1 - 1]} t/m ${d2} ${MND[m2 - 1]}`; };

function isoWeek(dt) {
  const t = new Date(Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth(), dt.getUTCDate()));
  const dag = t.getUTCDay() || 7; t.setUTCDate(t.getUTCDate() + 4 - dag);
  const j = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
  return `${t.getUTCFullYear()}-W${String(Math.ceil(((t - j) / 864e5 + 1) / 7)).padStart(2, '0')}`;
}

function mailHtml(w, wk, namen, a, uitlink, alle) {
  alle = alle || {}; const WERK = alle.werk || {}, WEKEN = Object.keys(alle.weken || {}).sort().filter(k => k <= w).slice(-6);
  let MT = { goals: new Set(), inst: new Set(), tr: [] }; const stil = [];
  // gevolgde gemeenten van de Landkaart (Brevo-veld PLEKKEN = "code|naam,..."): stroomnetnieuws dat die gemeente noemt + link naar haar dashboard
  const PL = lijst(a.PLEKKEN).map(x => x.split('|')).filter(([c, n]) => /^[0-9]{1,4}$/.test(c) && n).slice(0, 5);
  const jouwPlek = PL.length ? `<h2 style="font:bold 18px Georgia,serif;color:${G};border-bottom:3px solid ${GEEL};padding-bottom:4px;margin:28px 0 10px">Jouw plekken op de kaart <span style="font:12px Arial;color:#777">stroomnetnieuws dat de gemeente noemt; een bericht kan ook elders in deze mail staan</span></h2>` + PL.map(([c, n]) => { const pad = '/#/landkaart?m=' + c, hier = (wk.nieuws || []).filter(x => x.kaart && (x.kaart.pad === pad || (x.kaart.gem || []).includes(c))).slice(0, 3);
    return `<p style="margin:10px 0 4px;font-weight:bold">${esc(n)}</p>` + (hier.length ? `<ul style="padding-left:18px;margin:0 0 6px">${hier.map(x => `<li style="margin:0 0 8px"><a href="${esc(x.url)}" style="color:${BLAUW}">${esc(x.titel)}</a><br><span style="color:#555;font-size:15px">${esc(x.bron || '')}</span></li>`).join('')}</ul>` : `<p style="margin:0 0 6px;color:#888;font-size:15px">Geen stroomnetnieuws over ${esc(n)} gevonden in deze periode. Bij korte of dubbelzinnige namen zoeken we alleen op &ldquo;gemeente ${esc(n)}&rdquo;.</p>`) + `<p style="margin:0 0 8px;font-size:14px"><a href="${esc(SITE + pad)}" style="color:${G};font-weight:bold;text-decoration:none">Net, Kamer en media voor ${esc(n)} op de kaart &rsaquo;</a></p>`; }).join('') : '';
  const li = (t, u, extra, kl = G) => `<li style="margin:0 0 8px">${u ? `<a href="${esc(u)}" style="color:${kl}">${esc(t)}</a>` : esc(t)}${extra ? `<br><span style="color:#555;font-size:15px">${extra}</span>` : ''}</li>`;
  const wkU = (x = '') => `${SITE}/#/weekanalyse?week=${w}${x}`, thU = t => wkU((THEMA_OND[t] || [])[0] ? '&amp;onderwerp=' + THEMA_OND[t][0] : '');
  const aLink = (u, t, st = '') => `<a href="${u}" style="color:inherit;text-decoration:none;${st}">${t}</a>`, meer = (u, t) => `<p style="margin:8px 0 0;font-size:14px"><a href="${u}" style="color:${G};font-weight:bold;text-decoration:none">${t} &rsaquo;</a></p>`;
  const kop = (t, sub) => `<h2 style="font:bold 18px Georgia,serif;color:${G};border-bottom:3px solid ${GEEL};padding-bottom:4px;margin:28px 0 10px">${esc(t)}${sub ? ` <span style="font:12px Arial;color:#777">${sub}</span>` : ''}</h2>`;
  const lab = (t, kl) => `<p style="margin:0 0 6px;color:${kl};font-weight:bold;font-size:15px">${t}</p>`;
  const media = med => med.length ? lab('IN HET NIEUWS', BLAUW) + `<ul style="padding-left:18px;margin:0 0 12px">${med.map(x => li(x.titel, x.url, esc(x.bron) + (x.duiding ? ' · ' + esc(x.duiding) : '') + (x.kaart && x.kaart.pad ? ` · <a href="${esc(SITE + x.kaart.pad)}" style="color:${G}">Op de kaart: ${esc(x.kaart.label)}</a>` : ''))).join('')}</ul>` : '';
  const pol = items => items.length ? lab('IN DE POLITIEK', G) + `<ul style="padding-left:18px;margin:0 0 12px">${items.map(x => li(x.titel, x.url, esc(SOORT[x.soort] || x.soort) + (x.uitleg ? ' · ' + esc(x.uitleg) : ''))).join('')}</ul>` : '';
  const duid = t => t ? `<p style="margin:0 0 10px;background:#f6f8f3;border-left:4px solid ${GEEL};padding:8px 12px">${esc(t)}</p>` : '';
  const verder = (q, t) => `<p style="margin:0"><a href="${SITE}/#/weekanalyse?week=${w}&amp;${q}" style="color:${G};font-weight:bold">${esc(t)} &rsaquo;</a></p>`;
  const R = lijst(a.REGELINGEN), D = lijst(a.DOELEN), T = lijst(a.THEMAS).filter(t => (namen.boom || {})[t]), O0 = lijst(a.ONDERWERPEN).filter(o => OND[o]);
  const niets = !R.length && !D.length && !T.length && !O0.length;
  const O = niets ? Object.keys(OND) : O0;
  const leeg = [], delen = { regeling: [], beleidsdoel: [], onderwerp: [] };
  // Vaste opbouw per blok: kop (soort, naam, cijfers), 1 Duiding, 2 In het nieuws, 3 In de politiek, 4 Spanningen, verder lezen.
  // Volgorde: regelingen, dan beleidsdoelen, dan onderwerpen. Een bericht, stuk of spanning staat maar 1 keer in de mail:
  // wat al bij een eerder blok stond, wordt verderop weggelaten met een verwijzing.
  const KL = { regeling: '#7a3fb0', beleidsdoel: '#8a2a5c', onderwerp: '#1f6f78' }, KL2 = { regeling: '#4b2170', beleidsdoel: '#55163a', onderwerp: '#0f4249' };
  const leegr = t => `<p style="margin:0 0 12px;color:#888;font-size:15px">${t}</p>`;
  const gezien = new Map(); // sleutel -> naam van het blok waar het al staat
  const sl = x => 'u:' + (x.url || x.titel || '');
  const ontdubbel = (lijstje, waar) => { const uit = [], al = new Set(); for (const x of lijstje) { const k = sl(x); if (gezien.has(k)) al.add(gezien.get(k)); else uit.push(x); } return [uit, [...al]]; };
  const anker = n => 'b-' + String(n).normalize('NFKD').replace(/[^\w]+/g, '-').toLowerCase().slice(0, 50);
  // sectorsymbolen zoals op de site (mail/sec-*.png)
  const SECRX = [['gebouwen', /^(Gebouwde omgeving|Warmte en gebouwen|Gebouwen)/i], ['elektriciteit', /^(Elektriciteit|Elektrificatie)/i], ['industrie', /^Industrie/i], ['mobiliteit', /^Mobiliteit/i], ['landbouw', /^(Landbouw|Glastuinbouw)/i], ['gas', /^(Gas|Moleculen|Duurzame moleculen|Waterstof)/i], ['klimaat', /^(Overkoepelend|Sectoroverstijgend|Overig|Kader)/i]];
  const secNaam = n => (SECRX.find(([, r]) => r.test(n || '')) || ['klimaat'])[0];
  const secPad = t => { const top = t.startsWith('sector/') ? t.split('/').slice(0, 2).join('/') : t.split('/')[0]; return secNaam(((namen.boom || {})[top] || {}).naam); };
  const secDoel = g => { const o = (namen.doelOnderwerp || {})[g]; return OND[o] ? o : 'klimaat'; };
  const SECN = {};
  const stat = [];
  const TYPN = { landelijk: 'landelijke media', regionaal: 'regionale media', vakmedia: 'vakmedia', opinie: 'opiniestukken' };
  const autoAnalyse = (naam, nMed, m, med, p, sp) => { // lijst van [kop, tekst, extraHtml]
    if (!nMed && !p.length) return [];
    const z = [], tot = ((wk.dashboard || {}).telling || {}).energie;
    if (nMed) {
      z.push(['Hoeveel aandacht', `Deze week verschenen ${nMed} ${nMed === 1 ? 'mediabericht' : 'mediaberichten'}${m.bronnen ? ` in ${m.bronnen} verschillende media` : ''}${tot ? `. Dat is ${Math.max(1, Math.round(100 * nMed / tot))}% van al het energie- en klimaatnieuws` : ''}.`]);
      const pt = Object.entries(m.perType && Object.keys(m.perType).length ? m.perType : med.reduce((o, x) => (x.type && (o[x.type] = (o[x.type] || 0) + 1), o), {})).filter(([k]) => TYPN[k]).sort((a, b) => b[1] - a[1]);
      const bronTel = Object.entries(med.reduce((o, x) => (x.bron && (o[x.bron] = (o[x.bron] || 0) + 1), o), {})).sort((a, b) => b[1] - a[1]);
      if (pt.length) {
        const som = pt.reduce((t, x) => t + x[1], 0), kl = [BLAUW, '#6fa3dc', '#a9c8ec', '#1d4f86'];
        const bar = `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:6px 0 2px"><tr>${pt.map(([, n], i) => `<td style="background:${kl[i % 4]};height:10px;width:${Math.round(100 * n / som)}%;border-right:2px solid #fff"></td>`).join('')}</tr></table><p style="margin:0;font-size:13px;color:#555">${pt.map(([k, n], i) => `<span style="color:${kl[i % 4]}">&#9632;</span> ${TYPN[k]} ${n}`).join(' &nbsp; ')}</p>`;
        z.push(['Wie berichtte erover', `Vooral ${TYPN[pt[0][0]]} (${pt[0][1]})${pt[1] ? `, daarna ${TYPN[pt[1][0]]} (${pt[1][1]})` : ''}.${bronTel[0] && bronTel[0][1] > 1 ? ` ${bronTel[0][0]} schreef er het vaakst over.` : ''}${(m.afzenders || 0) ? ` Daarnaast ${m.afzenders} ${m.afzenders === 1 ? 'bericht' : 'berichten'} van organisaties zelf (overheid, belangenclubs, bedrijven), die niet meetellen.` : ''}`, bar]);
      }
    } else z.push(['Hoeveel aandacht', 'Geen mediaberichten deze week.']);
    const so = [...new Set(p.map(x => (SOORT[x.soort] || x.soort || '').toLowerCase()).filter(Boolean))];
    z.push(['In de politiek', p.length ? `${p.length} ${p.length === 1 ? 'politiek stuk' : 'politieke stukken'}: ${so.join(', ')}.` : 'Geen politiek nieuws deze week: geen Kamerbrieven, moties, Kamervragen of besluiten.']);
    z.push(['Media en politiek', nMed && !p.length ? 'Het onderwerp leeft in de media, maar (nog) niet in Den Haag.' : !nMed && p.length ? 'De politiek was ermee bezig, maar de media pakten het niet op.' : 'Media en politiek waren er allebei mee bezig.']);
    return z;
  };
  const duidHtml = t => String(t).split('\n').map(x => x.trim()).filter(Boolean).map(x => x.startsWith('## ') ? `<p style="margin:10px 0 2px;font:bold 17px Georgia,serif;color:${G}">${esc(x.slice(3))}</p>` : `<p style="margin:0 0 6px;font-size:16px;line-height:1.6">${esc(x)}</p>`).join('');
  const blok = (soort, naam, m, med0, p0, sp0, q, verderTekst, psId) => {
    const [med1, al1] = ontdubbel(med0, naam), [p1, al2] = ontdubbel(p0, naam), [sp1, al3] = ontdubbel(sp0.map(x => ({ ...x, url: 's:' + x.titel })), naam);
    const med = med1.slice(0, 3), p = p1.slice(0, 3), sp = sp1.slice(0, 1);
    for (const x of [...med, ...p, ...sp]) gezien.set(sl(x), naam);
    const al = [...new Set([...al1, ...al2, ...al3])];
    const nMed = Math.max(m.media || 0, med1.length), nPol = p1.length, tot = nMed + nPol || 1;
    const balk = nMed + nPol ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:6px 0 0"><tr>${nMed ? `<td style="background:${BLAUW};height:6px;width:${Math.round(100 * nMed / tot)}%"></td>` : ''}${nPol ? `<td style="background:${G};height:6px"></td>` : ''}</tr></table>` : '';
    const sectie = (t, kl, inh, ic) => `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:14px 0 4px"><tr>${ic ? `<td style="padding-right:6px">${ico(ic, 18)}</td>` : ''}<td style="color:${kl};font:bold 12px Arial;letter-spacing:.08em">${t}</td></tr></table>${inh}`;
    const ul = (l, kl, f) => `<ul style="padding-left:16px;margin:0">${l.map(x => `<li style="margin:0 0 4px;font-size:16px">${x.url ? `<a href="${esc(x.url)}" style="color:${kl}">${esc(x.titel)}</a>` : esc(x.titel)} <span style="color:#888;font-size:14px">${f(x)}</span></li>`).join('')}</ul>`;
    const kort = t => { t = String(t || ''); return t.length > 140 ? t.slice(0, 137).replace(/\s\S*$/, '') + '…' : t; };
    let h = `<a name="${anker(naam)}" id="${anker(naam)}"></a><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:18px 0 0;border:1px solid #dfe5e0;border-top:4px solid ${G}"><tr><td style="padding:14px 16px 12px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td width="44" style="vertical-align:top;padding-right:12px">${soort === 'onderwerp' && SECN[naam] ? `<img src="${SITE}/mail/sec-${SECN[naam]}.png" width="40" height="40" alt="" style="display:block;border:0">` : ico(soort === 'beleidsdoel' ? 'doel' : soort, 40)}</td><td style="vertical-align:top"><span style="color:#777;font:bold 11px Arial;letter-spacing:.1em">${soort.toUpperCase()}</span><br><span style="color:${G};font:bold 20px Georgia,serif">${esc(naam)}</span><br><span style="font-size:14px;color:#555"><span style="color:${BLAUW}">&#9632;</span> ${nMed} in de media &nbsp; <span style="color:${G}">&#9632;</span> ${nPol} in de politiek${sp1.length ? ` &nbsp; &#9888; ${sp1.length} bekende ${sp1.length === 1 ? 'spanning' : 'spanningen'} in het nieuws (zie onder)` : ''}</span>${balk}${nMed + nPol ? `<div style="font-size:12px;color:#777;margin:3px 0 0">Verhouding deze week: ${Math.round(100 * nMed / tot)}% media, ${100 - Math.round(100 * nMed / tot)}% politiek (Kamerstukken, debatten, Kamervragen).</div>` : ''}${MT.tr.length > 1 ? (() => { const wl = WEKEN.slice(-MT.tr.length), wdg = k => Object.keys((((alle.weken || {})[k] || {}).dashboard || {}).perDag || {}).filter(d => { const z = new Date(d + 'T12:00:00Z').getUTCDay(); return z > 0 && z < 6; }).length, nu = wdg(wl[wl.length - 1]), a = MT.tr[MT.tr.length - 2], b = MT.tr[MT.tr.length - 1];
      const st = Math.max(0, wl.findIndex(k => wdg(k) > 0)), TR = MT.tr.slice(st), WL = wl.slice(st);
      const tr = a + b < 5 ? 'te weinig berichten om een trend te zien' : nu && nu < 5 ? (b / nu > a / 5 * 1.25 ? `per werkdag al drukker dan vorige week (deze week ${nu} van 5 werkdagen gemeten)` : b / nu < a / 5 * 0.75 ? `per werkdag rustiger dan vorige week (deze week ${nu} van 5 werkdagen gemeten)` : `per werkdag ongeveer even druk als vorige week (deze week ${nu} van 5 werkdagen gemeten)`) : a < b ? 'meer dan vorige week' : a > b ? 'minder dan vorige week' : 'gelijk aan vorige week';
      return `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:8px 0 0"><tr><td style="font-size:12px;color:#777;padding-right:8px;vertical-align:bottom">Mediaberichten<br>per week</td>${TR.map((v, i) => `<td style="vertical-align:bottom;padding-right:4px;text-align:center"><span style="font-size:11px;color:#555">${v}</span><div style="width:18px;height:${Math.max(2, Math.round(26 * v / Math.max(...TR, 1)))}px;background:${i === TR.length - 1 ? BLAUW : '#a9c8ec'}"></div><span style="font-size:10px;color:#999">w${String(WL[i] || '').slice(-2)}</span></td>`).join('')}<td style="font-size:12px;color:#555;padding-left:8px;vertical-align:middle">${tr}</td></tr></table>`; })() : ''}</td></tr></table>`;
    const an = m.duiding ? duidHtml(m.duiding) : autoAnalyse(naam, nMed, m, med1, p1, sp1).map(([k, t, x]) => `<p style="margin:10px 0 2px;font:bold 17px Georgia,serif;color:${G}">${k}</p><p style="margin:0 0 4px;font-size:16px;line-height:1.6">${esc(t)}</p>${x || ''}`).join('');
    if (an) h += sectie(m.duiding ? 'MEDIA-ANALYSE' : 'MEDIA-ANALYSE IN CIJFERS', '#333', `<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td style="background:#f6f8f3;border-left:4px solid ${GEEL};padding:4px 16px 12px">${an}</td></tr></table>`, 'week');
    const eerste = m.duiding ? (String(m.duiding).split('\n').map(x => x.trim()).find(x => x && !x.startsWith('## ')) || '').split(/(?<=[.!?])\s/)[0] : '';
    stat.push({ naam, soort, nMed, nPol, kern: eerste || (nMed || nPol ? `${nMed} ${nMed === 1 ? 'mediabericht' : 'mediaberichten'}, ${nPol ? nPol + ' politieke ' + (nPol === 1 ? 'stuk' : 'stukken') : 'geen politiek nieuws'}.` : 'geen nieuws of politiek deze week.'), sp: sp0.map(x => x.titel) });
    h += sectie('IN DE MEDIA', BLAUW, med.length ? ul(med, BLAUW, x => esc(x.bron)) : `<p style="margin:0;color:#777;font-size:15px">${med1.length ? 'De berichten hierover staan al hierboven.' : 'Geen mediaberichten deze week.'}</p>`, 'media');
    h += sectie('IN DE POLITIEK', G, p.length ? ul(p, G, x => esc(SOORT[x.soort] || x.soort)) : `<p style="margin:0;color:#777;font-size:15px">${p1.length ? 'De politieke stukken hierover staan al hierboven.' : 'Geen politiek nieuws deze week: geen Kamerbrieven, moties, Kamervragen of besluiten.'}</p>`, 'politiek');
    if (psId && (nMed || nPol)) h += `<p style="margin:8px 0 0;font-size:15px">Meer weten? <a href="${SITE}/#/politiek?dos=${encodeURIComponent(psId)}&amp;ps=1" style="color:${G};font-weight:bold">Lees hoe het in de politiek zo gekomen is en wat nog openstaat &rsaquo;</a></p>`;
    if (sp.length) h += sectie('SPANNING', '#555', `<p style="margin:0;font-size:16px">${esc(sp[0].titel)}<br><span style="color:#666;font-size:14px">${esc(kort(sp[0].waarom))}</span></p>`);
    if (al.length) h += `<p style="margin:6px 0 0;color:#777;font-size:14px">Zie ook hierboven: ${al.map(esc).join(', ')}.</p>`;
    // werkinstrument: wat komt eraan, wat staat open, knelpunten in het nieuws
    const raakt = x => (x.goals || []).some(g => MT.goals.has(g)) || (x.inst || []).some(i => MT.inst.has(i));
    const dag = dt => { const [j, mn, dd] = String(dt || '').split('-'); return dd ? `${+dd} ${['jan', 'feb', 'mrt', 'apr', 'mei', 'jun', 'jul', 'aug', 'sep', 'okt', 'nov', 'dec'][+mn - 1]}` : (mn ? ['jan', 'feb', 'mrt', 'apr', 'mei', 'jun', 'jul', 'aug', 'sep', 'okt', 'nov', 'dec'][+mn - 1] + ' ' + j : ''); };
    const lnk = (t, u) => u ? `<a href="${esc(u)}" style="color:${G}">${esc(t)}</a>` : esc(t);
    const vooruit = (WERK.vooruit || []).filter(raakt).slice(0, 3);
    const open = [...(WERK.toezeggingen || []).filter(raakt).map(x => [`Toezegging${x.status === 'te laat' ? ', <b style="color:#b3261e">te laat</b>' : ''}${x.deadline ? ' · uiterlijk ' + dag(x.deadline) : ''}`, x.wat, x.url, x.status === 'te laat' ? 0 : 1]),
      ...(WERK.moties || []).filter(raakt).map(x => [`Aangenomen motie · ${dag(x.datum)}${x.indieners ? ' · ' + esc(x.indieners) : ''}`, x.wat, x.url, 2]),
      ...(WERK.kamervragen || []).filter(raakt).map(x => [`Kamervragen, nog geen antwoord · gesteld ${dag(x.datum)}`, x.wat, x.url, 3])].sort((a, b) => a[3] - b[3]).slice(0, 4);
    const kps = (wk.knelpunten || []).filter(raakt).slice(0, 2);
    if (vooruit.length) h += sectie('WAT KOMT ERAAN', G, `<ul style="padding-left:16px;margin:0">${vooruit.map(x => `<li style="margin:0 0 4px;font-size:16px"><b>${dag(x.datum)}</b> · ${lnk(x.wat, x.url)}</li>`).join('')}</ul>`, 'politiek');
    const ZK = { vast: ['vast', '#2e7d32'], verwacht: ['verwacht', '#b8860b'], onzeker: ['onzeker', '#b35c00'] };
    // Wetten die in de week van de mail veranderden (Staatsblad, dagronde) eerst, met wat er veranderde
    const pw = wk.periode || {}, inWk = d => !!d && !!pw.van && d >= pw.van && d <= pw.tot;
    const wNuL = x => (x.log || []).filter(l => inWk(l.datum)).sort((a, b) => String(a.datum).localeCompare(String(b.datum))), wNu = x => wNuL(x)[0];
    const wAlle = (WERK.wetten || []).filter(raakt), wVer = wAlle.filter(wNu).slice(0, 3);
    const wetten = [...wVer, ...wAlle.filter(x => !wNu(x)).sort((a, b) => String(a.datum || '9').localeCompare(String(b.datum || '9')))].slice(0, Math.max(2, wVer.length));
    const wOok = (WERK.vastgesteld || []).filter(x => raakt(x) && inWk(x.datum) && !wetten.some(w => (w.log || []).some(l => l.url === x.url))).slice(0, 2);
    if (wetten.length || wOok.length) h += sectie('WETTEN OP KOMST', G, `<ul style="padding-left:16px;margin:0">${wetten.map(x => `<li style="margin:0 0 6px;font-size:16px">${lnk(x.naam, x.url)}${wNu(x) ? `<br><span style="font-size:14px"><b style="color:${G}">Deze week:</b> ${wNuL(x).map(l => esc(l.wat || '')).join(' ')}</span>` : ''}<br><span style="color:#777;font-size:14px">${x.datum ? 'Ingang ' + (x.datum.length > 7 ? dag(x.datum) + ' ' + x.datum.slice(0, 4) : dag(x.datum + (x.datum.length === 4 ? '-' : '')) || x.datum) : 'Ingangsdatum nog niet bekend'} · <b style="color:${(ZK[x.zeker] || ['', '#777'])[1]}">${(ZK[x.zeker] || [x.zeker])[0]}</b> · ${esc(kort(x.fase || ''))}</span></li>`).join('')}</ul>${wOok.length ? `<p style="margin:6px 0 0;font-size:14px"><b>Ook vastgesteld deze week:</b> ${wOok.map(x => lnk(x.titel, x.url)).join(' · ')}</p>` : ''}<p style="margin:4px 0 0;font-size:14px"><a href="${SITE}/#/politiek?tab=wet" style="color:${G}">Alle wetten op komst</a></p>`, 'politiek');
    const per = wk.periode || {}, gest = ((WERK.kamer || {}).moties || []).filter(x => raakt(x) && (!per.van || (x.datum >= per.van && x.datum <= per.tot))).slice(0, 3);
    if (gest.length) h += sectie('GESTEMD', G, `<ul style="padding-left:16px;margin:0">${gest.map(x => `<li style="margin:0 0 6px;font-size:16px">${`<b style="color:${x.uitslag === 'aangenomen' ? '#2e7d32' : '#b3261e'}">${x.uitslag === 'aangenomen' ? 'Aangenomen' : 'Verworpen'}</b>`} · ${lnk(kort(String(x.wat || '').replace(/^(Gewijzigde )?[Mm]otie van (het lid|de leden) /, '')), x.url)}${(x.voor != null && x.tegen != null ? `${x.voor} voor, ${x.tegen} tegen${x.uitslag === 'aangenomen' && x.voor - x.tegen <= 10 ? ' (krap)' : ''}` : '') ? `<br><span style="color:#777;font-size:14px">${(x.voor != null && x.tegen != null ? `${x.voor} voor, ${x.tegen} tegen${x.uitslag === 'aangenomen' && x.voor - x.tegen <= 10 ? ' (krap)' : ''}` : '')}</span>` : ''}</li>`).join('')}</ul>`, 'politiek');
    // Kamerbrieven, antwoorden en verslagen met AI-samenvatting (18 dec 2026): kort in de mail, uitgebreid op de site
    const stk = ((WERK.kamer || {}).stukken || []).filter(x => raakt(x) && (!per.van || (x.datum >= per.van && x.datum <= per.tot))).slice(0, 3);
    if (stk.length) h += sectie('KAMERBRIEVEN SAMENGEVAT', G, `<ul style="padding-left:16px;margin:0">${stk.map(x => `<li style="margin:0 0 8px;font-size:16px">${lnk(x.wat, x.site)}<br><span style="color:#444;font-size:15px">${esc(x.kort)}</span><br><a href="${esc(x.site)}" style="color:${G};font-size:14px">Klik hier voor de hele samenvatting van deze ${esc(stSoort(x.soort))} &rsaquo;</a></li>`).join('')}</ul><p style="margin:2px 0 0;color:#777;font-size:13px">Samenvattingen door AI, gemaakt uit de tekst van het stuk.</p>`, 'politiek');
    if (open.length) h += sectie('STAAT NOG OPEN IN DEN HAAG', G, `<ul style="padding-left:16px;margin:0">${open.map(([l, t, u]) => `<li style="margin:0 0 6px;font-size:16px">${lnk(kort(t), u)}<br><span style="color:#777;font-size:14px">${l}</span></li>`).join('')}</ul>`, 'politiek');
    if (kps.length) h += sectie('KNELPUNTEN UIT DE UITVOERING IN HET NIEUWS', '#b35c00', `<ul style="padding-left:16px;margin:0">${kps.map(x => `<li style="margin:0 0 6px;font-size:16px"><a href="${SITE}/#/kaart?kp=${encodeURIComponent(x.id)}" style="color:#b35c00">${esc(x.titel)}</a>${x.waarom ? `<br><span style="color:#777;font-size:14px">${esc(kort(x.waarom))}</span>` : ''}</li>`).join('')}</ul>`);
    Object.assign(stat[stat.length - 1], { nOpen: open.length, vooruit, tr: MT.tr.slice() });
    if (!med1.length && !p1.length && !vooruit.length && !open.length && !kps.length && !wetten.length && !wOok.length && !stk.length && !m.duiding) { stil.push([soort, naam]); return; }
    const duim = v => `${WORKER}/duim?w=${w}&amp;b=${encodeURIComponent(anker(naam))}&amp;v=${v}`;
    h += `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:14px 0 0"><tr><td><a href="${SITE}/#/weekanalyse?week=${w}&amp;${q}" class="knop" style="display:inline-block;background:${GEEL};color:#1d2b22;padding:10px 18px;border-radius:6px;text-decoration:none;font-weight:bold;font-size:15px">Meer over ${esc(naam.length > 40 ? naam.slice(0, 38) + '…' : naam)} op de site &rsaquo;</a></td><td style="text-align:right;font-size:14px;color:#777;white-space:nowrap">Nuttig? <a href="${duim(1)}" style="text-decoration:none;font-size:18px">&#128077;</a> <a href="${duim(0)}" style="text-decoration:none;font-size:18px">&#128078;</a></td></tr></table>`;
    delen[soort].push(h + '</td></tr></table>');
  };

  const SPAN = (wk.dashboard || {}).spanningen || [];
  const PS = namen.polsam || {}; // regelingen en doelen met een politieke samenvatting op de site (weekoverzicht.py)
  const jobs = []; // eerst alles scoren, dan grootste eerst opbouwen (ontdubbelen volgt die volgorde)
  const telM = (gs, it) => wk.nieuws.filter(x => (x.goals || []).some(g => gs.has(g))).length + [...gs].reduce((t, g) => t + (((wk.doelen || {})[g] || {}).media || 0), 0) + it;
  for (const t of T) jobs.push([telM(new Set(namen.boom[t].doelen), wk.items.filter(x => (x.doelen || []).some(g => namen.boom[t].doelen.includes(g))).length), () => { // onderwerpen uit de kiesboom van de site (elk niveau)
    SECN[namen.boom[t].naam] = secPad(t);
    const b = namen.boom[t], gs = new Set(b.doelen), raak = g => (g || []).some(x => gs.has(x));
    const p = wk.items.filter(x => raak(x.doelen)).slice(0, 8);
    const med = [...wk.nieuws.filter(x => raak(x.goals)), ...b.doelen.flatMap(g => ((wk.doelen || {})[g] || {}).berichten || [])].slice(0, 8);
    MT = { goals: gs, inst: new Set(), tr: WEKEN.map(k => { const x = (alle.weken || {})[k] || {}; return (x.nieuws || []).filter(n => raak(n.goals)).length + b.doelen.reduce((t, g) => t + (((x.doelen || {})[g] || {}).media || 0), 0); }) };
    blok('onderwerp', b.naam, { duiding: (wk.duidingThema || {})[t] }, med, p, SPAN.filter(x => raak(x.goals)).slice(0, 3), (b.doelen[0] && (namen.doelOnderwerp || {})[b.doelen[0]] ? 'onderwerp=' + (namen.doelOnderwerp || {})[b.doelen[0]] : 'onderwerp=' + encodeURIComponent(t.split('/')[0])), 'Alles over ' + b.naam.toLowerCase() + ' op de site', b.doelen.length <= 2 ? b.doelen.find(g => PS[g]) : null); // alleen bij een smal onderwerp, anders gaat de link over iets anders dan het nieuws
  }]);
  for (const o of O) jobs.push([wk.nieuws.filter(x => (x.onderwerpen || []).includes(o)).length + wk.items.filter(x => (x.onderwerpen || []).includes(o)).length, () => {
    SECN[OND[o]] = o;
    const p = wk.items.filter(x => (x.onderwerpen || []).includes(o)).slice(0, 8), med = wk.nieuws.filter(x => (x.onderwerpen || []).includes(o)).slice(0, 6);
    const sp = SPAN.filter(x => (x.goals || []).some(g => ((namen.doelOnderwerp || {})[g]) === o)).slice(0, 3);
    if (!p.length && !med.length && niets) { leeg.push(OND[o]); return; }
    { const gs = new Set(Object.entries(namen.doelOnderwerp || {}).filter(([, v]) => v === o).map(([g]) => g)); MT = { goals: gs, inst: new Set(), tr: WEKEN.map(k => { const x = (alle.weken || {})[k] || {}; return (x.nieuws || []).filter(n => (n.onderwerpen || []).includes(o)).length; }) }; }
    blok('onderwerp', OND[o], {}, med, p, sp, 'onderwerp=' + o, 'Alles over ' + OND[o].toLowerCase() + ' op de site');
  }]);
  for (const id of D) jobs.push([(((wk.doelen || {})[id] || {}).media || wk.nieuws.filter(x => (x.goals || []).includes(id)).length) + wk.items.filter(x => (x.doelen || []).includes(id)).length, () => {
    SECN[(namen.doelen || {})[id] || id] = secDoel(id);
    const m = (wk.doelen || {})[id] || {}, p = wk.items.filter(x => (x.doelen || []).includes(id)).slice(0, 6), n = (namen.doelen || {})[id] || id;
    const nw = wk.nieuws.filter(x => (x.goals || []).includes(id)), med = nw.length ? nw.slice(0, 5) : (m.berichten || []);
    MT = { goals: new Set([id]), inst: new Set(), tr: WEKEN.map(k => { const x = (alle.weken || {})[k] || {}; return ((x.doelen || {})[id] || {}).media || 0; }) };
    blok('onderwerp', n, m, med, p, SPAN.filter(x => (x.goals || []).includes(id)).slice(0, 3), 'doel=' + encodeURIComponent(id), 'Alles over dit doel op de site', PS[id] ? id : null);
  }]);
  for (const id of R) jobs.push([(((wk.regelingen || {})[id] || {}).media || 0) + wk.items.filter(x => (x.regelingen || []).includes(id)).length, () => {
    const m = (wk.regelingen || {})[id] || {}, p = wk.items.filter(x => (x.regelingen || []).includes(id)).slice(0, 6), n = (namen.regelingen || {})[id] || id;
    MT = { goals: new Set(), inst: new Set([id]), tr: WEKEN.map(k => { const x = (alle.weken || {})[k] || {}; return ((x.regelingen || {})[id] || {}).media || 0; }) };
    blok('regeling', n, m, m.berichten || [], p, SPAN.filter(x => (x.inst || []).includes(id)).slice(0, 3), 'regeling=' + encodeURIComponent(id), 'Alles over ' + n + ' op de site', PS[id] ? id : null);
  }]);
  jobs.forEach((j, i) => j.push(i)); jobs.sort((x, y) => y[0] - x[0] || x[2] - y[2]).forEach(j => j[1]());
  const RANG = Object.fromEntries(stat.map((x, i) => [x.naam, i]));
  const volg = [...T.map(t => ['onderwerp', namen.boom[t].naam]), ...O0.map(o => ['onderwerp', OND[o]]), ...D.map(id => ['onderwerp', (namen.doelen || {})[id] || id]), ...R.map(id => ['regeling', (namen.regelingen || {})[id] || id])].sort((x, y) => (x[0] === 'regeling') - (y[0] === 'regeling') || (RANG[x[1]] ?? 999) - (RANG[y[1]] ?? 999));
  const chips = volg.length ? `<p style="margin:0 0 4px;color:#555;font-size:15px">Jij volgt:</p><p style="margin:0 0 14px;line-height:2.1">${volg.map(([s, n]) => `<a href="#${anker(n)}" style="border:1px solid #cfd8d2;color:${G};border-radius:4px;padding:3px 8px 3px 4px;margin-right:4px;font-size:14px;text-decoration:none;display:inline-block;margin-bottom:6px"><img src="${SITE}/mail/${s === 'onderwerp' && SECN[n] ? 'sec-' + SECN[n] : 'ico-' + (s === 'beleidsdoel' ? 'doel' : s)}.png" width="20" height="20" alt="" style="vertical-align:middle;border:0;margin-right:5px">${esc(n)} &darr;</a>`).join(' ')}</p>`
    : `<p style="margin:0 0 14px;color:#555;font-size:15px">Je volgt nog niets specifieks, dus je krijgt alle onderwerpen. Kies regelingen, doelen of onderwerpen via de knop Mail op de site.</p>`;

  const DAGN = ['zo', 'ma', 'di', 'wo', 'do', 'vr', 'za'];
  const dagLabel = k => { const t = new Date(k + 'T12:00:00Z'); return DAGN[t.getUTCDay()] + ' ' + t.getUTCDate(); };
  const tegels = l => `<table role="presentation" width="100%" cellpadding="0" cellspacing="8" style="margin:10px 0 4px;border-collapse:separate"><tr>${l.map(([lab, big, sub]) => `<td width="${Math.floor(100 / l.length)}%" style="border:1px solid #dfe5e0;border-top:3px solid ${G};border-radius:8px;padding:10px 12px;vertical-align:top;background:#fff"><span style="font:bold 11px Arial;letter-spacing:.08em;color:#5b6b62">${lab}</span><br><span style="font:bold 20px Georgia,serif;color:#1d2b22;line-height:1.3">${big}</span><br><span style="font-size:13px;color:#666;line-height:1.4">${sub}</span></td>`).join('')}</tr></table>`;
  const kolommen = (reeks, kl) => { const mx = Math.max(...reeks.map(x => x[1]), 1), gem = reeks.length ? Math.round(reeks.reduce((t, x) => t + x[1], 0) / reeks.length) : 0, pk = reeks.reduce((a, x) => x[1] > a[1] ? x : a, ['', -1]);
    return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:6px 0 0"><tr>${reeks.map(([k, v]) => `<td width="${Math.floor(100 / reeks.length)}%" style="vertical-align:bottom;text-align:center;padding:0 3px"><span style="font-size:12px;color:${k === pk[0] ? '#1d2b22' : '#888'};${k === pk[0] ? 'font-weight:bold' : ''}">${v}</span><div style="height:${Math.max(3, Math.round(90 * v / mx))}px;background:${k === pk[0] ? kl : '#a9c8ec'};border-radius:3px 3px 0 0"></div></td>`).join('')}</tr><tr>${reeks.map(([k]) => `<td style="text-align:center;font-size:12px;color:#777;padding-top:4px;border-top:1px solid #ccd">${dagLabel(k)}</td>`).join('')}</tr></table><p style="margin:4px 0 0;font-size:13px;color:#666">Gemiddeld ${gem} per werkdag, het drukst op ${pk[0] ? dagLabel(pk[0]) : '-'} (${pk[1]}).</p>`; };
  const spark = tr => { const mx = Math.max(...tr, 1); return `<table role="presentation" cellpadding="0" cellspacing="0"><tr>${tr.map((v, i) => `<td style="vertical-align:bottom;padding-right:2px"><div style="width:10px;height:${Math.max(2, Math.round(22 * v / mx))}px;background:${i === tr.length - 1 ? BLAUW : '#a9c8ec'}"></div></td>`).join('')}</tr></table>`; };
  const algemeen = a.ALGEMEEN !== 'nee' || niets;
  const jouwKort = (() => { // persoonlijke samenvatting, samengesteld uit de (herbruikbare) analyses per onderwerp en regeling
    if (!stat.length) return '';
    const sm = stat.reduce((t, x) => t + x.nMed, 0), sp2 = stat.reduce((t, x) => t + x.nPol, 0), tot = ((wk.dashboard || {}).telling || {}).energie;
    const actief = stat.filter(x => x.nMed || x.nPol).sort((x, y) => y.nMed + y.nPol - x.nMed - x.nPol), stil = stat.filter(x => !x.nMed && !x.nPol);
    const lijstN = l => l.map(x => esc(x.naam)).join(', ').replace(/, ([^,]*)$/, ' en $1');
    const kop2 = t => `<p style="margin:14px 0 2px;font:bold 17px Georgia,serif;color:${G}">${t}</p>`, al = t => `<p style="margin:0 0 6px;font-size:16px;line-height:1.6">${t}</p>`;
    const kort = `<ul style="padding-left:18px;margin:6px 0 0">${stat.slice(0, 10).map(x => `<li style="margin:0 0 6px;font-size:16px"><b>${esc(x.naam)}:</b> ${esc(x.kern)}</li>`).join('')}</ul>`;
    const z = [];
    if (actief.length) {
      const t1 = actief[0];
      z.push(kop2('Waar de aandacht naartoe ging') + al(`Opgeteld over wat jij volgt: ${sm} keer in de media en ${sp2} keer in de politiek (een bericht kan bij meer van je keuzes horen). De meeste aandacht ging naar ${esc(t1.naam)} (${t1.nMed} in de media, ${t1.nPol} in de politiek)${actief[1] ? `, gevolgd door ${esc(actief[1].naam)} (${actief[1].nMed} en ${actief[1].nPol})` : ''}.`));
      const alleenMed = actief.filter(x => x.nMed && !x.nPol), alleenPol = actief.filter(x => !x.nMed && x.nPol), beide = actief.filter(x => x.nMed && x.nPol);
      const mp = [];
      if (beide.length) mp.push(`Media en politiek waren allebei bezig met ${lijstN(beide)}.`);
      if (alleenMed.length) mp.push(`Alleen in de media: ${lijstN(alleenMed)}. Daar reageerde de politiek (nog) niet op.`);
      if (alleenPol.length) mp.push(`Alleen in de politiek: ${lijstN(alleenPol)}. Dat haalde het nieuws niet.`);
      if (mp.length) z.push(kop2('Media tegenover politiek') + al(mp.join(' ')));
    }
    const spTel = {}; for (const x of stat) for (const t of new Set(x.sp)) (spTel[t] = spTel[t] || []).push(x.naam);
    const spL = Object.entries(spTel).sort((a, b) => b[1].length - a[1].length).slice(0, 3);
    if (spL.length) z.push(kop2('Spanningen die jou raken') + al(spL.map(([t, n]) => `${esc(t)}${n.length > 1 ? ` (raakt ${n.length} van jouw keuzes: ${n.map(esc).join(', ')})` : ` (bij ${esc(n[0])})`}.`).join(' ')));
    if (stil.length) z.push(kop2('Stil gebleven') + al(`Geen nieuws en geen politiek deze week over ${lijstN(stil)}.`));
    return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:14px 0 0"><tr><td style="background:#f6f8f3;border-left:4px solid ${GEEL};padding:12px 18px">
<p style="margin:0;font:bold 19px Georgia,serif;color:${G}">Jouw week in het kort</p>${kort}
<p style="margin:16px 0 0;font:bold 19px Georgia,serif;color:${G};border-top:1px solid #dfe5e0;padding-top:12px">Jouw analyse</p>${z.join('')}
<p style="margin:10px 0 0;font-size:13px;color:#777">Samengesteld uit de analyses per onderwerp en regeling hieronder.</p></td></tr></table>`; })();
  const jouwTegels = (() => { if (!stat.length) return '';
    const act = [...stat].sort((x, y) => y.nMed + y.nPol - x.nMed - x.nPol), t1 = act[0], sm = stat.reduce((t, x) => t + x.nMed, 0), sp2 = stat.reduce((t, x) => t + x.nPol, 0), no = stat.reduce((t, x) => t + (x.nOpen || 0), 0);
    const vr = stat.flatMap(x => x.vooruit || []).sort((a, b) => a.datum < b.datum ? -1 : 1);
    return tegels([['JOUW MEDIABERICHTEN', sm, `over ${stat.length} ${stat.length === 1 ? 'keuze' : 'keuzes'}; een bericht kan bij meer keuzes horen`], ['GROOTSTE ONDERWERP', esc(kortNaam(t1.naam)), `${kortNaam(t1.naam) !== t1.naam ? esc(t1.naam.startsWith(kortNaam(t1.naam)) ? t1.naam.slice(kortNaam(t1.naam).length).replace(/^[\s:(–-]+/, '').replace(/\)$/, '') : t1.naam) + '. ' : ''}${t1.nMed} in de media, ${t1.nPol} in de politiek`], ['IN DEN HAAG', sp2, `politieke stukken deze week${no ? `, ${no} punten staan nog open` : ''}`], ['WAT KOMT ERAAN', vr.length ? dagLabel(vr[0].datum) : '–', vr.length ? esc((vr[0].wat || '').replace(/\s*\(.*$/, '').slice(0, 48)) + (vr.length > 1 ? ` (+${vr.length - 1})` : '') : 'niets gepland in de komende 3 weken']]); })();
  const wd = k => Object.keys((((alle.weken || {})[k] || {}).dashboard || {}).perDag || {}).filter(d => { const z = new Date(d + 'T12:00:00Z').getUTCDay(); return z > 0 && z < 6; }).length;
  const opsom = a => a.length < 2 ? a.join('') : a.slice(0, -1).join(', ') + ' en ' + a[a.length - 1];
  const wat = zinnen => zinnen.length ? `<div style="margin:10px 0 4px;padding:10px 14px;background:#f3f7fb;border-left:3px solid ${BLAUW};font-size:15px;line-height:1.6"><b style="color:${BLAUW}">Wat zie je hier?</b> ${zinnen.join(' ')}</div>` : '';
  const jouwOntw = (() => { const da = wd(WEKEN[WEKEN.length - 2]), db3 = wd(WEKEN[WEKEN.length - 1]);
    const r = stat.filter(x => (x.tr || []).length > 1).map(x => { const a = x.tr[x.tr.length - 2], b = x.tr[x.tr.length - 1]; return { ...x, a, b, ver: da >= 3 && db3 >= 3 && a >= 3 ? Math.round(100 * (b / db3 - a / da) / (a / da)) : null }; });
    if (!r.length) return '';
    const s0 = Math.max(0, WEKEN.findIndex(k => wd(k) > 0)), WL = WEKEN.slice(s0);
    const z = [], som = r.reduce((s, x) => s + x.b, 0), top = [...r].sort((p, q) => q.b - p.b), n = x => `<b>${esc(x.naam)}</b>`;
    if (top[0].b) { const t2 = top.filter(x => x.b >= top[0].b * 0.6 && x.b > 1); z.push(t2.length > 1 ? `De meeste berichten gingen over ${opsom(t2.map(n))} (samen ${t2.reduce((s, x) => s + x.b, 0)} van de ${som}).` : `De meeste berichten gingen over ${n(top[0])} (${top[0].b} van de ${som}).`); }
    const op = r.filter(x => x.ver != null && x.ver >= 25), af = r.filter(x => x.ver != null && x.ver <= -25), nw = r.filter(x => !x.a && x.b >= 2), st = r.filter(x => !x.b);
    if (op.length) z.push(`Meer aandacht dan vorige week: ${opsom(op.map(x => `${n(x)} (+${x.ver}%)`))}.`);
    if (af.length) z.push(`Minder aandacht: ${opsom(af.map(x => `${n(x)} (${x.ver}%)`))}.`);
    if (nw.length) z.push(`Nieuw in het nieuws, vorige week nog niet: ${opsom(nw.map(n))}.`);
    if (st.length) z.push(`Geen berichten deze week over ${opsom(st.map(n))}.`);
    if (!r.some(x => x.ver != null)) z.push(`Of iets groeit of zakt is nog niet betrouwbaar te zeggen: ${db3 < 3 ? `deze week zijn pas ${db3} werkdag${db3 === 1 ? '' : 'en'} gemeten` : 'er zijn nog te weinig berichten om te vergelijken'}. Vanaf volgende week zie je hier de trend per onderwerp.`);
    return `<p style="margin:18px 0 4px;font:bold 17px Georgia,serif;color:${G}">Ontwikkeling over de tijd</p><p style="margin:0 0 8px;font-size:14px;color:#555;line-height:1.5">Hoeveel mediaberichten er per week verschenen over elk onderwerp dat je volgt. De staafjes lopen van links (oudste week) naar rechts (deze week, donkerblauw). We meten sinds week ${String(WL[0] || '').slice(-2)}; met elke week komt er een staafje bij.</p><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="font-size:15px"><tr style="font:bold 11px Arial;letter-spacing:.06em;color:#5b6b62"><td style="padding:0 8px 4px 0;border-bottom:2px solid #dfe5e0">WAT JE VOLGT</td><td style="padding:0 8px 4px;border-bottom:2px solid #dfe5e0;width:110px">PER WEEK<br><span style="font-weight:normal;letter-spacing:0">${WL.map(k => 'w' + String(k).slice(-2)).join(' · ')}</span></td><td style="padding:0 0 4px;border-bottom:2px solid #dfe5e0;width:70px;text-align:right">DEZE WEEK</td><td style="padding:0 0 4px 8px;border-bottom:2px solid #dfe5e0;width:90px;text-align:right">PER WERKDAG<br><span style="font-weight:normal;letter-spacing:0">vs vorige week</span></td></tr>${r.map(x => `<tr><td style="padding:5px 8px 5px 0;border-bottom:1px solid #eee">${esc(x.naam)}</td><td style="padding:5px 8px;border-bottom:1px solid #eee;width:90px">${spark(x.tr.slice(s0))}<span style="font-size:12px;color:#777">${x.tr.slice(s0).join(' → ')}</span></td><td style="padding:5px 0;border-bottom:1px solid #eee;width:60px;text-align:right"><b>${x.b}</b></td><td style="padding:5px 0 5px 8px;border-bottom:1px solid #eee;width:90px;text-align:right;font-size:13px;color:${x.ver > 0 ? '#1a7f37' : x.ver < 0 ? '#b3261e' : '#777'}">${x.ver == null ? '<span title="nog te weinig gemeten">–</span>' : (x.ver > 0 ? '+' : '') + x.ver + '%'}</td></tr>`).join('')}</table>${wat(z)}`; })();
  const algTegels = (() => { const db2 = wk.dashboard || {}, tel = db2.telling || {}, t0 = (db2.thema || [])[0], tt = (db2.thema || []).reduce((o, t) => { for (const [k, v] of Object.entries(t.toonTelling || {})) if (k !== 'berichten') o[k] = (o[k] || 0) + v; return o; }, {}), ts = Object.values(tt).reduce((a, b) => a + b, 0) || 1, pc = k => Math.round(100 * (tt[k] || 0) / ts);
    const pd = Object.entries(db2.perDag || {}).sort((a, b) => b[1] - a[1])[0];
    return tegels([['ENERGIEBERICHTEN', aLink(wkU(), tel.energie ?? '–'), `${tel.gescand ? `uit ${tel.gescand} bekeken berichten` : 'over energie en klimaat'}${tel.bronnen ? ` van ${tel.bronnen.gevolgd} gevolgde bronnen (${tel.bronnen.media} media, ${tel.bronnen.afzenders} organisaties)` : db2.mediaBronnen ? ` van ${db2.mediaBronnen} media` : ''}, in ${(db2.thema || []).length} onderwerpen`], ['GROOTSTE ONDERWERP', t0 ? aLink(thU(t0.thema), esc(t0.thema)) : '–', t0 ? `${t0.berichten} berichten in ${t0.media} media` : ''], ['TOON', aLink(wkU(), `${pc('crisis') + pc('kritiek') + pc('zorg')}% negatief`), `${pc('crisis')}% crisis, ${pc('kritiek')}% kritiek, ${pc('zorg')}% zorg, ${pc('kans')}% kansen`], ['DRUKSTE DAG', pd ? aLink(wkU(), dagLabel(pd[0])) : '–', pd ? `${pd[1]} berichten` : '']]); })();
  const algOntw = (() => { const reeks = WEKEN.flatMap(k => Object.entries((((alle.weken || {})[k] || {}).dashboard || {}).perDag || {})).filter(([k]) => { const d = new Date(k + 'T12:00:00Z').getUTCDay(); return d > 0 && d < 6; }).slice(-10); if (reeks.length < 2) return '';
    const wkv = d => { const t = new Date(d + 'T12:00:00Z'); t.setUTCDate(t.getUTCDate() - ((t.getUTCDay() + 6) % 7)); return t.toISOString().slice(0, 10); }, gr = {}; for (const [d, v] of reeks) (gr[wkv(d)] = gr[wkv(d)] || []).push(v);
    const ws = Object.keys(gr).sort(), gem = a => Math.round(a.reduce((s, v) => s + v, 0) / a.length), z = [], mx = [...reeks].sort((p, q) => q[1] - p[1])[0], mn = [...reeks.slice(0, -1)].sort((p, q) => p[1] - q[1])[0];
    z.push(`De drukste dag was ${dagLabel(mx[0])} met ${mx[1]} energieberichten, de rustigste ${dagLabel(mn[0])} met ${mn[1]}.`);
    if (ws.length > 1) { const a = gr[ws[ws.length - 2]], b = gr[ws[ws.length - 1]], ga = gem(a), gb = gem(b), pc = ga ? Math.round(100 * (gb - ga) / ga) : 0;
      z.push(`Deze week gemiddeld ${gb} per werkdag, tegen ${ga} vorige week${Math.abs(pc) >= 10 ? ` (${pc > 0 ? '+' : ''}${pc}%)` : ' (ongeveer gelijk)'}${b.length < 3 ? `; deze week is nog maar ${b.length} werkdag${b.length === 1 ? '' : 'en'} gemeten, dus dit kan nog veranderen` : ''}.`); }
    z.push('Een piek valt meestal samen met een Kamerdebat, een kabinetsbesluit of een groot incident: zie de onderwerpen hierboven.');
    return kop('Ontwikkeling over de tijd', 'energieberichten per werkdag') + kolommen(reeks, BLAUW) + wat(z) + meer(wkU(), 'Bekijk het nieuws per dag op de site'); })();
  const deelKop = (n, t, sub) => `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:30px 0 4px"><tr><td style="border-top:4px solid ${G};padding-top:10px"><span style="color:${G};font:bold 13px Arial;letter-spacing:.08em">DEEL ${n}</span><br><span style="color:${G};font:bold 22px Georgia,serif">${t}</span><br><span style="color:#666;font-size:15px">${sub}</span></td></tr></table>`;
  const sub = (t, n, ic) => n ? `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:26px 0 0"><tr><td style="padding-right:8px">${ico(ic, 24)}</td><td style="color:${G};font:bold 14px Arial;letter-spacing:.06em">${t.toUpperCase()} (${n})</td><td style="padding-left:8px;color:#777;font-size:13px">${n > 1 ? 'meeste nieuws eerst' : ''}</td></tr></table>` : '';
  // Dashboard: zelfde cijfers als de Weekanalyse, gefilterd op wat de abonnee volgt
  const alles = true; // algemene analyse: altijd alles (persoonlijke delen staan in 'Wat jij volgt')
  const GS = new Set([...D, ...R.flatMap(r => (namen.regelingDoelen || {})[r] || [])]);
  const S = new Set([...O, ...[...GS].map(g => (namen.doelOnderwerp || {})[g]).filter(Boolean)]);
  const raakt = (goals, inst) => alles || (goals || []).some(g => GS.has(g) || S.has((namen.doelOnderwerp || {})[g])) || (inst || []).some(i => R.includes(i));
  const db = wk.dashboard || {}, dl = [];
  const th = (db.thema || []).filter(t => alles || (THEMA_OND[t.thema] || ['klimaat']).some(o => S.has(o))).slice(0, 6);
  if (th.length) {
    const max = Math.max(...(db.thema || []).map(t => t.score), 1);
    const pil = l => { const k = { zwaar: [G, '#fff'], middel: ['#dfe9e2', G], licht: ['#eee', '#555'] }[l] || ['#e4e4e4', '#444']; return l ? `<span style="background:${k[0]};color:${k[1]};border-radius:9px;padding:1px 8px;font-size:13px;font-weight:bold">${esc(l)}</span>` : ''; };
    const trend = t => t.vorige == null ? '<span style="color:#777;font-size:13px">nieuw</span>' : t.score > t.vorige * 1.2 ? '<span style="color:#1a7f37">&#9650;</span>' : t.score < t.vorige * 0.8 ? '<span style="color:#b3261e">&#9660;</span>' : '<span style="color:#999">&#9654;</span>';
    const hd = (t, w, al = 'left') => `<td style="padding:0 6px 6px 0;width:${w};font-size:13px;color:#777;font-weight:bold;letter-spacing:.04em;text-align:${al};border-bottom:2px solid ${G}">${t}</td>`;
    const pijlT = t => t.vorige == null ? 'nieuw' : t.score > t.vorige * 1.2 ? 'meer' : t.score < t.vorige * 0.8 ? 'minder' : 'gelijk';
    const TOONK = [['crisis', '#c0392b', 'crisis en urgentie'], ['kritiek', '#e8692c', 'kritiek en conflict'], ['zorg', '#efb036', 'zorg en onzekerheid'], ['kans', '#10b58a', 'kans en oplossing'], ['neutraal', '#e1e5ea', 'neutraal en feitelijk']];
    const mxB = Math.max(...th.map(t => t.berichten || 0), 1);
    const badge = t => { const f = pijlT(t); return f === 'nieuw' ? '' : `<span style="border:1px solid ${f === 'meer' ? '#9cc3ef' : '#d5d9de'};color:${f === 'meer' ? BLAUW : '#555'};border-radius:5px;padding:0 5px;font-size:12px;font-weight:bold;white-space:nowrap">${f === 'meer' ? '&#9650; groeit' : f === 'minder' ? '&#9660; zakt' : '&#8226; blijft'}</span>`; };
    const zw = l => l ? `<span style="font-size:14px;color:${l === 'licht' ? '#666' : BLAUW};${l === 'licht' ? '' : 'font-weight:bold'}">${l === 'licht' ? '&#9675;' : '&#9679;'} ${esc(l)}</span>` : '';
    const toonbar = t => { const tt = t.toonTelling || {}, som = TOONK.reduce((s, [k]) => s + (tt[k] || 0), 0); if (!som) return ''; return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>${TOONK.filter(([k]) => tt[k]).map(([k, kl]) => `<td style="background:${kl};height:6px;width:${Math.round(100 * tt[k] / som)}%;border-right:2px solid #fff"></td>`).join('')}</tr></table>`; };
    const hcel = (t, al = 'left') => `<td style="padding:0 8px 8px 0;font:bold 12px Arial;letter-spacing:.06em;color:#6b7a72;text-align:${al}">${t}</td>`;
    dl.push(kop('Aandacht, zwaarte en toon per onderwerp') + `<p style="margin:0 0 10px;color:#666;font-size:13px">Balk: berichten · Label: zwaarte · Dunne balk: toon &nbsp; ${TOONK.map(([, kl, n]) => `<span style="white-space:nowrap"><span style="color:${kl}">&#9632;</span> ${n}</span>`).join(' &nbsp; ')}</p>` +
      `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="font-size:16px"><tr>${hcel('ONDERWERP')}${hcel('BERICHTEN')}${hcel('ZWAARTE')}${hcel('TOON')}</tr>` +
      th.map(t => `<tr class="rij"><td style="padding:7px 10px 7px 0;width:38%;vertical-align:middle">${aLink(thU(t.thema), esc(t.thema), `color:${G};font-weight:bold`)} ${badge(t)}${t.afzenders ? `<br><span style="color:#777;font-size:13px">+${t.afzenders} van organisaties</span>` : ''}</td><td class="bar" style="padding:7px 10px 7px 0;width:32%;vertical-align:middle"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td style="width:${Math.max(4, Math.round(88 * (t.berichten || 0) / mxB))}%"><div style="height:8px;background:${BLAUW};border-radius:4px"></div></td><td style="padding-left:6px;font-size:14px;color:#333;white-space:nowrap">${t.berichten}</td></tr></table></td><td style="padding:7px 10px 7px 0;width:12%;vertical-align:middle;white-space:nowrap">${zw(t.zwaarteLabel)}</td><td style="padding:7px 0;width:18%;vertical-align:middle">${toonbar(t)}</td></tr>`).join('') + '</table>' +
      `<p style="margin:10px 0 0;color:#777;font-size:13px">Alleen media tellen mee; berichten van organisaties en overheden staan apart. Groeit, zakt of blijft: vergeleken met vorige week. Zwaarte: hoe groot de gevolgen zijn (licht, middel of zwaar). Klik op een onderwerp voor de berichten op de site.</p>` + meer(wkU(), 'Alle onderwerpen en berichten in de weekanalyse'));
    const radar = th.filter(t => t.onderDeRadar);
    if (radar.length) dl.push(`<p style="margin:12px 0 0;background:#fff8dc;padding:8px 12px;font-size:15px"><b>Onder de radar:</b> ${radar.map(t => aLink(thU(t.thema), esc(t.thema), `color:${G};text-decoration:underline`)).join(', ')}. Veel aandacht in vakmedia en bij organisaties, nog weinig in landelijke media.</p>`);
  }
  const pm = (db.politiekMedia || []).filter(x => alles || S.has(x.onderwerp));
  if (pm.length) {
    const bar = (v, kl) => `<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td style="background:#eef0ec;height:8px"><div style="width:${Math.max(2, v)}%;height:8px;background:${kl}"></div></td></tr></table>`;
    dl.push(kop('Politiek vs. media', 'aandeel deze week') + `<p style="margin:0 0 8px;color:#666;font-size:14px"><span style="color:${G}">&#9632;</span> aandeel van de politieke stukken &nbsp; <span style="color:${BLAUW}">&#9632;</span> aandeel van de media-aandacht</p><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="font-size:15px">` +
      pm.map(x => `<tr class="rij"><td style="padding:6px 8px 6px 0;width:34%;vertical-align:top;border-bottom:1px solid #eee">${aLink(wkU('&amp;onderwerp=' + encodeURIComponent(x.onderwerp)), `<b style="color:${G}">${esc(OND[x.onderwerp] || x.onderwerp)}</b>`)}<br><span style="font-size:13px;color:${x.label === 'in balans' ? '#777' : '#b35c00'}">${esc(x.label)}</span></td><td style="padding:6px 0;vertical-align:top;border-bottom:1px solid #eee">${bar(x.politiek, G)}<div style="height:4px"></div>${bar(x.media, BLAUW)}</td><td style="padding:6px 0 6px 8px;width:16%;vertical-align:top;font-size:14px;color:#555;white-space:nowrap;border-bottom:1px solid #eee">${x.politiek}% / ${x.media}%</td></tr>`).join('') + '</table>' + meer(wkU('&amp;deel=politiek'), 'Bekijk de politiek van deze week op de site'));
  }
  const kp = (db.koppels || []).filter(k => raakt(k.goals)).slice(0, 2);
  if (kp.length) dl.push(kop('Hoe reageerde het nieuws op de politiek') + kp.map(k => `<p style="margin:0 0 4px"><span style="font-size:13px;color:#777">${esc(k.richting || '')}</span><br>${k.url ? `<a href="${esc(k.url)}" style="color:${G};font-weight:bold">${esc(k.wat)}</a>` : `<b>${esc(k.wat)}</b>`}</p><ul style="padding-left:18px;margin:0 0 4px">${(k.media || []).slice(0, 2).map(m => li(m.titel, m.url, esc(m.bron) + (m.invalshoek ? ' · invalshoek: ' + esc(m.invalshoek) : ''))).join('')}</ul>${k.nietInKoppen ? `<p style="margin:0 0 14px;color:#666;font-size:14px"><b>Niet in de koppen:</b> ${esc(k.nietInKoppen)}</p>` : ''}`).join('') + meer(wkU(), 'Meer koppelingen tussen nieuws en politiek'));
  const pr2 = wk.periode || {}, gst = ((WERK.kamer || {}).moties || []).filter(x => !pr2.van || (x.datum >= pr2.van && x.datum <= pr2.tot));
  if (gst.length) dl.push(kop('Gestemd in de Kamer', gst.length + (gst.length === 1 ? ' motie' : ' moties')) + `<ul style="padding-left:18px;margin:0">${gst.slice(0, 5).map(x => `<li style="margin:0 0 8px">${`<b style="color:${x.uitslag === 'aangenomen' ? '#2e7d32' : '#b3261e'}">${x.uitslag === 'aangenomen' ? 'Aangenomen' : 'Verworpen'}</b>`} · <a href="${esc(x.url || '')}" style="color:${G}">${esc(String(x.wat || '').replace(/^(Gewijzigde )?[Mm]otie van (het lid|de leden) /, ''))}</a>${(x.voor != null && x.tegen != null ? `${x.voor} voor, ${x.tegen} tegen${x.uitslag === 'aangenomen' && x.voor - x.tegen <= 10 ? ' (krap)' : ''}` : '') ? `<br><span style="color:#555;font-size:15px">${(x.voor != null && x.tegen != null ? `${x.voor} voor, ${x.tegen} tegen${x.uitslag === 'aangenomen' && x.voor - x.tegen <= 10 ? ' (krap)' : ''}` : '')}</span>` : ''}</li>`).join('')}</ul>` + meer(wkU('&amp;deel=politiek'), gst.length > 5 ? `Alle ${gst.length} gestemde moties in de weekanalyse` : 'Alle politiek van deze week in de weekanalyse'));
  const spAl = (db.spanningen || []).filter(x => gezien.has('u:s:' + x.titel)).length, sp = (db.spanningen || []).filter(x => raakt(x.goals, x.inst) && !gezien.has('u:s:' + x.titel));
  if (sp.length) dl.push(kop('Spanningen in het nieuws', 'botsende doelen') + `<ul style="padding-left:18px;margin:0">${sp.slice(0, 3).map(x => li(x.titel, (x.goals[0] ? `${SITE}/doel/${encodeURIComponent(x.goals[0])}/` : `${SITE}/#/weekanalyse?week=${w}`), esc(x.waarom))).join('')}</ul>${spAl ? `<p style="margin:4px 0 0;color:#666;font-size:14px;font-style:italic">Nog ${spAl} ${spAl === 1 ? 'spanning staat' : 'spanningen staan'} hierboven bij wat jij volgt.</p>` : ''}${meer(SITE + '/#/kaart', 'Alle spanningen op de kaart')}`);
  const gstk = ((WERK.kamer || {}).stukken || []).filter(x => !pr2.van || (x.datum >= pr2.van && x.datum <= pr2.tot));
  if (gstk.length) dl.push(kop('Kamerbrieven samengevat', gstk.length + (gstk.length === 1 ? ' stuk' : ' stukken')) + `<ul style="padding-left:18px;margin:0">${gstk.slice(0, 5).map(x => `<li style="margin:0 0 10px"><a href="${esc(x.site)}" style="color:${G}">${esc(x.wat || '')}</a><br><span style="color:#444;font-size:15px">${esc(x.kort)}</span><br><a href="${esc(x.site)}" style="color:${G};font-size:14px">Klik hier voor de hele samenvatting van deze ${esc(stSoort(x.soort))} &rsaquo;</a></li>`).join('')}</ul><p style="margin:4px 0 0;color:#777;font-size:13px">Samenvattingen door AI, gemaakt uit de tekst van het stuk.</p>` + meer(wkU('&amp;deel=politiek'), gstk.length > 5 ? `Alle ${gstk.length} samengevatte stukken in de weekanalyse` : 'Alle politiek van deze week in de weekanalyse'));
  const cijf = db.telling ? `<p style="margin:0 0 12px;font-size:15px;color:#444">${db.telling.gescand ? `We lazen deze week ${db.telling.gescand} nieuwsberichten, waarvan ${db.telling.energie} over energie en klimaat.` : `In de afgelopen zeven dagen verschenen ${db.telling.energie} berichten over energie en klimaat.`} In de politiek verschenen ${(() => { const pd = (WERK.kamer || {}).perDag, pr = wk.periode; const n = pd && pr ? Object.entries(pd).filter(([k]) => k >= pr.van && k <= pr.tot).reduce((s, [, v]) => s + v, 0) : null; return n != null ? aLink(wkU('&amp;deel=politiek'), n + ' Kamerstukken', `color:${G};text-decoration:underline`) + ` (open data Tweede Kamer); ${wk.items.length} politieke punten lichten we uit met uitleg` : aLink(wkU('&amp;deel=politiek'), wk.items.length + ' Kamerstukken, moties en besluiten', `color:${G};text-decoration:underline`); })()}.</p>` : '';
  const kern = (wk.kernpunten || []).length ? `<ul style="padding-left:18px">${wk.kernpunten.slice(0, 3).map(k => `<li style="margin:0 0 6px">${esc(typeof k === 'string' ? k : k.tekst || k.titel)}</li>`).join('')}</ul>`
    : (wk.analyse ? `<p>${esc(String(wk.analyse).split('\n')[0])}</p>` : '');
  return `<!doctype html><html lang="nl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light only"><meta name="supported-color-schemes" content="light">
<style>
.wrap{max-width:900px!important}
@media (max-width:620px){
 .buiten{padding:0!important}
 .wrap{width:100%!important}
 .in{padding:16px 14px!important}
 .kop{padding:16px 14px!important}
 .titel{font-size:19px!important}
 .rij td{display:block!important;width:100%!important;text-align:left!important;padding:2px 0!important}
 .rij td.bar{padding:4px 0 2px!important}
 h2{font-size:17px!important}
 body,table{font-size:17px!important}
 .knop{display:block!important;text-align:center!important}
}
</style></head><body style="margin:0;background:#f3f1ea"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" class="buiten" style="padding:16px">
<table role="presentation" width="900" class="wrap" cellpadding="0" cellspacing="0" style="max-width:900px;width:100%;background:#fff;font:17px/1.55 Arial,sans-serif;color:#222">
<tr><td style="padding:0;background:#0f6b46"><a href="${SITE}/#/weekanalyse?week=${w}"><img src="${SITE}/mail/banner.jpg" width="900" alt="Beleidschecker Weekanalyse" style="display:block;width:100%;height:auto;border:0"></a></td></tr>
<tr><td class="kop" style="background:${G};padding:12px 24px;border-bottom:4px solid ${GEEL}"><span class="titel" style="color:#fff;font:bold 22px Georgia,serif">${wk.periode ? periodeTekst(wk.periode) : 'Week ' + weeknr(w)}</span><span style="color:#d9e8de;font-size:17px"> &nbsp;·&nbsp; energie- en klimaatbeleid in media en politiek</span></td></tr>
<tr><td class="in" style="padding:20px 24px">
${chips}
${deelKop(1, 'Wat jij volgt', 'Eerst je onderwerpen, dan je regelingen. Elk bericht staat er maar één keer in.')}
${jouwTegels}${jouwKort}${jouwOntw}${jouwPlek}
${sub('Jouw onderwerpen', delen.onderwerp.length, 'onderwerp')}${delen.onderwerp.join('\n')}
${sub('Jouw regelingen', delen.regeling.length, 'regeling')}${delen.regeling.join('\n')}
${stil.length ? `<p style="margin:18px 0 0;padding:10px 14px;background:#f6f8f3;color:#555;font-size:15px"><b>Stil deze week</b> (geen nieuws, politiek of open punten): ${stil.map(([, n]) => esc(n)).join(', ')}.</p>` : ''}
${algemeen ? `${deelKop(2, 'De week in het algemeen', 'Het totaalbeeld van alle media en politiek over energie en klimaat')}
${algTegels}
${kern ? `<h2 style="font:bold 18px Georgia,serif;color:${G};margin:12px 0 8px">In het kort</h2>${kern}` : ''}
${cijf}${dl.length ? dl[0] : ''}${algOntw}${dl.slice(1).join('\n')}` : ''}
${leeg.length ? `<p style="margin:20px 0 0;color:#666;font-size:15px">Deze week geen nieuws of politiek over: ${leeg.map(esc).join(', ')}.</p>` : ''}
<p style="margin:28px 0 0;text-align:center"><a href="${SITE}/#/weekanalyse?week=${w}" class="knop" style="background:${G};color:#fff;padding:12px 20px;text-decoration:none;font-weight:bold;border-bottom:3px solid ${GEEL}">Bekijk de hele weekanalyse</a></p>
</td></tr>
<tr><td class="in" style="padding:16px 24px;background:#f3f1ea;color:#666;font-size:14px">Je krijgt deze mail omdat je je hebt ingeschreven op beleidschecker.nl. Beleidschecker is een hobbyproject, gemaakt met hulp van AI: controleer bronnen altijd zelf.<br>
Andere keuzes? Schrijf je opnieuw in op de site. <a href="${uitlink}" style="color:#666">Uitschrijven</a></td></tr>
</table></td></tr></table></body></html>`;
}

async function feedback(p, env, cors) {
  const s = (x, n) => String(x || '').slice(0, n);
  const tekst = s(p.tekst, 3000).trim(); if (tekst.length < 3) return new Response('leeg', { status: 400, headers: cors });
  const waar = [s(p.tab, 60), s(p.regeling, 120), s(p.onderdeel, 120)].filter(Boolean).join(' > ');
  const body = `**Soort:** ${s(p.soort, 40)}\n**Waar:** ${waar || 'onbekend'}\n**Pagina:** ${s(p.url, 300)}\n**Versie:** ${s(p.versie, 20)}\n**Van:** ${s(p.wie, 120) || 'anoniem'}\n\n---\n\n${tekst}`;
  const r = await fetch(`https://api.github.com/repos/${env.GH_REPO}/issues`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.GH_TOKEN}`, 'User-Agent': 'beleidschecker-feedback', Accept: 'application/vnd.github+json' },
    body: JSON.stringify({ title: `${s(p.soort, 40)}: ${tekst.slice(0, 70)}`, body, labels: ['feedback'] })
  });
  if (r.ok) return new Response('ok', { status: 200, headers: cors });
  let m = ''; try { m = (await r.json()).message || ''; } catch {}
  return new Response(`GitHub ${r.status} ${m}`.slice(0, 160), { status: 502, headers: cors });
}
