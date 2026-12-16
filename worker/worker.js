// Cloudflare Worker voor beleidschecker.nl
//  1. POST /               feedback -> issue in PRIVE GitHub-repo (zoals sinds 11 nov)
//  2. POST /inschrijven    inschrijven op de weekmail: onderwerpen, beleidsdoelen en/of regelingen (Brevo, met bevestigingsmail = double opt-in)
//  3. cron vrijdag 15:00 UTC: weekmail, per abonnee een eigen mail met alleen zijn/haar regelingen, doelen en onderwerpen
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
    if (pad === '/mail-voorbeeld' || pad === '/mail-instellen' || pad === '/mail-telling') { // beheer, in de browser met ?sleutel=<ADMIN>
      if (!env.ADMIN || u.searchParams.get('sleutel') !== env.ADMIN) return tekst('nee', 403);
      if (pad === '/mail-instellen') return tekst(await instellen(env));
      if (pad === '/mail-telling') return tekst(await telling(env));
      const voork = { ONDERWERPEN: u.searchParams.get('onderwerpen') || '', DOELEN: u.searchParams.get('doelen') || '', REGELINGEN: u.searchParams.get('regelingen') || '' };
      return tekst(await weekmail(env, voork));
    }
    if (req.method !== 'POST' || !ORIGINS.includes(o)) return new Response('nee', { status: 403, headers: cors });
    let p; try { p = await req.json(); } catch { return new Response('ongeldig', { status: 400, headers: cors }); }
    if (pad === '/inschrijven') return inschrijven(p, env, cors);
    return feedback(p, env, cors);
  },
  async scheduled(ev, env, ctx) { ctx.waitUntil(ev.cron.includes('FRI') ? weekmail(env, null) : telling(env)); }
};

async function inschrijven(p, env, cors) {
  if (p.website) return Response.json({ ok: true }, { headers: cors }); // honeypot: bots vullen dit verborgen veld
  const email = String(p.email || '').trim().toLowerCase().slice(0, 200);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return Response.json({ fout: 'Vul een geldig e-mailadres in.' }, { status: 400, headers: cors });
  const schoon = (a, rx, n) => (Array.isArray(a) ? a : []).map(String).filter(x => rx.test(x)).slice(0, n).join(',');
  const attributes = { ONDERWERPEN: schoon(p.onderwerpen, /^[a-z]{2,15}$/, 7).split(',').filter(x => OND[x]).join(','),
    DOELEN: schoon(p.doelen, /^[a-z0-9:_-]{2,80}$/, 30), REGELINGEN: schoon(p.regelingen, /^i:[a-z0-9-]{2,80}$/, 40), THEMAS: schoon(p.themas, /^[a-z0-9-]{2,60}(\/[a-z0-9-]{2,60}){0,3}$/, 25) };
  await brevo(env, '/contacts/attributes/normal/THEMAS', { type: 'text' }); // bestaat het veld al, dan geeft Brevo een fout die we negeren
  const r = await brevo(env, '/contacts/doubleOptinConfirmation', {
    email, attributes, includeListIds: [+env.BREVO_LIST], templateId: +env.BREVO_DOI, redirectionUrl: SITE + '/#/weekanalyse?ingeschreven=1' });
  if (r.ok) return Response.json({ ok: true }, { headers: cors });
  let m = ''; try { m = (await r.json()).message || ''; } catch {}
  return Response.json({ fout: `Inschrijven lukte niet (${r.status}). ${m}`.slice(0, 160) }, { status: 502, headers: cors });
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

async function instellen(env) {
  const uit = [];
  for (const a of ['ONDERWERPEN', 'DOELEN', 'REGELINGEN', 'THEMAS']) { const r = await brevo(env, `/contacts/attributes/normal/${a}`, { type: 'text' }); uit.push(`veld ${a}: ${r.status}`); }
  const f = await (await brevo(env, '/contacts/folders', { name: 'Beleidschecker' })).json();
  const l = await (await brevo(env, '/contacts/lists', { name: 'Weekanalyse', folderId: f.id })).json();
  const html = `<div style="font:15px/1.5 Arial,sans-serif;max-width:560px"><h2 style="color:${G}">Bevestig je inschrijving</h2><p>Je hebt je op beleidschecker.nl ingeschreven voor de wekelijkse weekanalyse energie- en klimaatbeleid. Klik op de knop om dat te bevestigen. Deed je dit niet? Dan hoef je niets te doen.</p><p><a href="{{ doubleoptin }}" style="background:${G};color:#fff;padding:12px 20px;text-decoration:none;font-weight:bold;border-bottom:3px solid ${GEEL}">Ja, stuur mij de weekanalyse</a></p><p style="color:#666;font-size:12px">We bewaren alleen je e-mailadres en je gekozen onderwerpen, doelen en regelingen, bij Brevo (EU). Uitschrijven kan onderaan elke mail.</p></div>`;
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
  const ab = await abonnees(env), tel = { abonnees: ab.length, onderwerpen: {}, themas: {}, doelen: {}, regelingen: {} };
  for (const c of ab) for (const [k, a] of [['onderwerpen', 'ONDERWERPEN'], ['themas', 'THEMAS'], ['doelen', 'DOELEN'], ['regelingen', 'REGELINGEN']])
    for (const x of lijst(c.attributes?.[a])) tel[k][x] = (tel[k][x] || 0) + 1;
  const gh = (pad, body, method = 'GET') => fetch(`https://api.github.com/repos/${env.GH_REPO}${pad}`, { method,
    headers: { Authorization: `Bearer ${env.GH_TOKEN}`, 'User-Agent': 'beleidschecker-feedback', Accept: 'application/vnd.github+json' }, body: body ? JSON.stringify(body) : undefined });
  const body = 'Automatisch bijgewerkt door de worker. Alleen aantallen, geen adressen. De dagronde schrijft alleen voor deze regelingen en doelen een duiding.\n\n```json\n' + JSON.stringify(tel, null, 1) + '\n```';
  const open = await (await gh('/issues?labels=abonnees&state=open')).json();
  const r = Array.isArray(open) && open.length ? await gh(`/issues/${open[0].number}`, { body }, 'PATCH') : await gh('/issues', { title: 'Abonnees weekmail per regeling (automatisch)', body, labels: ['abonnees'] }, 'POST');
  return `telling ${r.status}: ${ab.length} abonnees, ${Object.keys(tel.regelingen).length} regelingen, ${Object.keys(tel.doelen).length} doelen`;
}

async function weekmail(env, test) { // test = voorkeuren voor de testmail, null = echte verzending
  const d = await (await fetch(SITE + '/week/data.json', { cf: { cacheTtl: 0 } })).json();
  const w = Object.keys(d.weken).sort().filter(k => k <= isoWeek(new Date())).pop(), wk = d.weken[w];
  if (!wk || (!wk.items.length && !wk.nieuws.length)) return 'geen inhoud, niets verstuurd';
  const ontv = test ? [{ email: lijst(env.TEST_TO)[0], attributes: test }] : await abonnees(env);
  const versies = [];
  for (const c of ontv) versies.push({ to: [{ email: c.email }], htmlContent: mailHtml(w, wk, d.namen || {}, c.attributes || {}, test ? '#' : `${WORKER}/uitschrijven?e=${encodeURIComponent(c.email)}&t=${await hmac(env, c.email)}`) });
  let ok = 0, fout = '';
  for (let i = 0; i < versies.length; i += 50) {
    const r = await brevo(env, '/smtp/email', { sender: { name: 'Beleidschecker', email: env.MAIL_FROM }, subject: `Weekanalyse energie- en klimaatbeleid, week ${weeknr(w)}${test ? ' (test)' : ''}`,
      htmlContent: '<p>Weekanalyse</p>', tags: ['weekmail'], messageVersions: versies.slice(i, i + 50) });
    if (r.ok) ok += Math.min(50, versies.length - i); else fout = r.status + ' ' + (await r.text()).slice(0, 200);
  }
  return `${ok} van ${versies.length} mails verstuurd (week ${w})${fout ? ', fout: ' + fout : ''}`;
}

function isoWeek(dt) {
  const t = new Date(Date.UTC(dt.getUTCFullYear(), dt.getUTCMonth(), dt.getUTCDate()));
  const dag = t.getUTCDay() || 7; t.setUTCDate(t.getUTCDate() + 4 - dag);
  const j = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
  return `${t.getUTCFullYear()}-W${String(Math.ceil(((t - j) / 864e5 + 1) / 7)).padStart(2, '0')}`;
}

function mailHtml(w, wk, namen, a, uitlink) {
  const li = (t, u, extra, kl = G) => `<li style="margin:0 0 8px">${u ? `<a href="${esc(u)}" style="color:${kl}">${esc(t)}</a>` : esc(t)}${extra ? `<br><span style="color:#555;font-size:13px">${extra}</span>` : ''}</li>`;
  const kop = (t, sub) => `<h2 style="font:bold 18px Georgia,serif;color:${G};border-bottom:3px solid ${GEEL};padding-bottom:4px;margin:28px 0 10px">${esc(t)}${sub ? ` <span style="font:12px Arial;color:#777">${sub}</span>` : ''}</h2>`;
  const lab = (t, kl) => `<p style="margin:0 0 6px;color:${kl};font-weight:bold;font-size:13px">${t}</p>`;
  const media = med => med.length ? lab('IN HET NIEUWS', BLAUW) + `<ul style="padding-left:18px;margin:0 0 12px">${med.map(x => li(x.titel, x.url, esc(x.bron) + (x.duiding ? ' · ' + esc(x.duiding) : ''))).join('')}</ul>` : '';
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
  const leegr = t => `<p style="margin:0 0 12px;color:#888;font-size:13px">${t}</p>`;
  const gezien = new Map(); // sleutel -> naam van het blok waar het al staat
  const sl = x => 'u:' + (x.url || x.titel || '');
  const ontdubbel = (lijstje, waar) => { const uit = [], al = new Set(); for (const x of lijstje) { const k = sl(x); if (gezien.has(k)) al.add(gezien.get(k)); else uit.push(x); } return [uit, [...al]]; };
  const blok = (soort, naam, m, med0, p0, sp0, q, verderTekst) => {
    const [med, al1] = ontdubbel(med0, naam), [p, al2] = ontdubbel(p0, naam), [sp, al3] = ontdubbel(sp0.map(x => ({ ...x, url: 's:' + x.titel })), naam);
    for (const x of [...med, ...p, ...sp]) gezien.set(sl(x), naam);
    const al = [...new Set([...al1, ...al2, ...al3])];
    const tegel = (n, t, kl, bg) => `<td width="33%" style="padding:0 4px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td style="background:${bg};border-top:4px solid ${kl};padding:8px 6px;text-align:center"><span style="font:bold 24px Georgia,serif;color:${kl}">${n}</span><br><span style="font-size:11px;color:#444">${t}</span></td></tr></table></td>`;
    const kopjeF = () => `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:30px 0 0"><tr><td style="background:${KL[soort]};background-image:linear-gradient(120deg,${KL[soort]},${KL2[soort]});padding:14px 16px;border-bottom:4px solid ${GEEL};border-radius:6px 6px 0 0"><span style="color:${GEEL};font:bold 11px Arial;letter-spacing:.1em">${soort.toUpperCase()}</span><br><span style="color:#fff;font:bold 20px Georgia,serif">${esc(naam)}</span></td></tr></table>`
      + `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:10px 0 10px"><tr>${tegel(nMed, nMed === 1 ? 'mediabericht' : 'mediaberichten', BLAUW, '#eef4fb')}${tegel(p.length, p.length === 1 ? 'politiek stuk' : 'politieke stukken', G, '#eef5ef')}${tegel(sp.length, sp.length === 1 ? 'spanning' : 'spanningen', '#b35c00', '#fdf4ea')}</tr></table>`;
    const nr = (i, t, kl) => `<p style="margin:14px 0 6px;color:${kl};font-weight:bold;font-size:13px">${i}. ${t}</p>`;
    const vak = (kl, licht, inhoud) => `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 6px"><tr><td style="background:${licht};border-left:5px solid ${kl};padding:4px 12px 6px">${inhoud}</td></tr></table>`;
    const stapel = (delen, kleuren) => { const tot = delen.reduce((a, [, n]) => a + n, 0) || 1; return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-radius:4px"><tr>${delen.filter(([, n]) => n).map(([, n], i) => `<td style="background:${kleuren[i % kleuren.length]};height:14px;width:${Math.round(100 * n / tot)}%;border-right:2px solid #fff"></td>`).join('')}</tr></table><p style="margin:3px 0 0;font-size:11px;color:#555">${delen.filter(([, n]) => n).map(([t, n], i) => `<span style="color:${kleuren[i % kleuren.length]}">&#9632;</span> ${esc(t)} ${n}`).join(' &nbsp; ')}</p>`; };
    const nMed = Math.max(m.media || 0, med.length), nPol = p.length, mx = Math.max(nMed, nPol, 1);
    const balk = (t, n, kl) => `<tr><td style="width:26%;font-size:12px;color:${kl};font-weight:bold;padding:2px 6px 2px 0">${t}</td><td style="padding:2px 0"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td style="background:#eef0ec;height:12px"><div style="width:${Math.max(n ? 4 : 0, Math.round(100 * n / mx))}%;height:12px;background:${kl}"></div></td></tr></table></td><td style="width:12%;text-align:right;font-size:12px;padding:2px 0 2px 6px">${n}</td></tr>`;
    const tel = (l, f) => Object.entries(l.reduce((o, x) => { const k = f(x); if (k) o[k] = (o[k] || 0) + 1; return o; }, {})).sort((x, y) => y[1] - x[1]);
    const TYP = { landelijk: 'landelijk', regionaal: 'regionaal', opinie: 'opinie', vakmedia: 'vakmedia' };
    const grafiek = (nMed || nPol) ? '' +
      (med.some(x => x.type) ? `<p style="margin:4px 0 3px;font-size:11px;color:${BLAUW};font-weight:bold;letter-spacing:.05em">WIE BERICHTTE ER</p>` + stapel(tel(med, x => TYP[x.type] || (x.type ? 'organisaties' : '')), [BLAUW, '#6fa3dc', '#a9c8ec', '#1d4f86', '#c9d9ee']) : '') +
      (p.length ? `<p style="margin:10px 0 3px;font-size:11px;color:${G};font-weight:bold;letter-spacing:.05em">WAT GEBEURDE ER IN DE POLITIEK</p>` + stapel(tel(p, x => SOORT[x.soort] || x.soort), [G, '#4f8a5f', '#8fbf8f', '#c9a400', '#cfe3cf']) : '') : '';
    const duidT = m.duiding ? duid(m.duiding) : leegr(med.length || p.length ? 'Nog geen geschreven duiding deze week; zie de berichten hieronder.' : al.length ? 'Het nieuws hierover staat al hierboven.' : 'Deze week geen nieuws of politiek hierover.');
    const medT = med.length ? `<ul style="padding-left:18px;margin:0 0 4px">${med.map(x => li(x.titel, x.url,  esc(x.bron) + (x.duiding ? ' · ' + esc(x.duiding) : ''), BLAUW)).join('')}</ul>` : leegr('Geen andere mediaberichten deze week.');
    const polT = p.length ? `<ul style="padding-left:18px;margin:0 0 4px">${p.map(x => li(x.titel, x.url, esc(SOORT[x.soort] || x.soort) + (x.uitleg ? ' · ' + esc(x.uitleg) : ''))).join('')}</ul>` : leegr('Geen andere Kamerstukken, moties of besluiten deze week.');
    const spT = sp.length ? `<ul style="padding-left:18px;margin:0 0 4px">${sp.map(x => li(x.titel, null, esc(x.waarom))).join('')}</ul>` : leegr('Geen andere spanningen met andere doelen in het nieuws.');
    const alT = al.length ? `<p style="margin:8px 0 6px;color:#666;font-size:12px;font-style:italic">Ook relevant voor dit ${soort}: wat al hierboven staat bij ${al.map(esc).join(', ')}.</p>` : '';
    delen[soort].push(kopjeF() + (grafiek ? vak('#888', '#fafaf7', grafiek) : '') + nr(1, 'Duiding', '#333') + duidT + vak(BLAUW, '#eef4fb', nr(2, 'In het nieuws (media)', BLAUW) + medT) + vak(G, '#eef5ef', nr(3, 'In de politiek', G) + polT) + vak('#b35c00', '#fdf4ea', nr(4, 'Spanningen', '#b35c00') + spT) + alT + verder(q, verderTekst));
  };
  const SPAN = (wk.dashboard || {}).spanningen || [];
  for (const id of R) {
    const m = (wk.regelingen || {})[id] || {}, p = wk.items.filter(x => (x.regelingen || []).includes(id)).slice(0, 6), n = (namen.regelingen || {})[id] || id;
    blok('regeling', n, m, m.berichten || [], p, SPAN.filter(x => (x.inst || []).includes(id)).slice(0, 3), 'regeling=' + encodeURIComponent(id), 'Alles over ' + n + ' op de site');
  }
  for (const id of D) {
    const m = (wk.doelen || {})[id] || {}, p = wk.items.filter(x => (x.doelen || []).includes(id)).slice(0, 6), n = (namen.doelen || {})[id] || id;
    const nw = wk.nieuws.filter(x => (x.goals || []).includes(id)), med = nw.length ? nw.slice(0, 5) : (m.berichten || []);
    blok('beleidsdoel', n, m, med, p, SPAN.filter(x => (x.goals || []).includes(id)).slice(0, 3), 'doel=' + encodeURIComponent(id), 'Alles over dit doel op de site');
  }
  for (const t of T) { // onderwerpen uit de kiesboom van de site (elk niveau)
    const b = namen.boom[t], gs = new Set(b.doelen), raak = g => (g || []).some(x => gs.has(x));
    const p = wk.items.filter(x => raak(x.doelen)).slice(0, 8);
    const med = [...wk.nieuws.filter(x => raak(x.goals)), ...b.doelen.flatMap(g => ((wk.doelen || {})[g] || {}).berichten || [])].slice(0, 8);
    blok('onderwerp', b.naam, {}, med, p, SPAN.filter(x => raak(x.goals)).slice(0, 3), 'onderwerp=' + encodeURIComponent(t.split('/')[0]), 'Alles over ' + b.naam.toLowerCase() + ' op de site');
  }
  for (const o of O) {
    const p = wk.items.filter(x => (x.onderwerpen || []).includes(o)).slice(0, 8), med = wk.nieuws.filter(x => (x.onderwerpen || []).includes(o)).slice(0, 6);
    const sp = SPAN.filter(x => (x.goals || []).some(g => ((namen.doelOnderwerp || {})[g]) === o)).slice(0, 3);
    if (!p.length && !med.length && niets) { leeg.push(OND[o]); continue; }
    blok('onderwerp', OND[o], {}, med, p, sp, 'onderwerp=' + o, 'Alles over ' + OND[o].toLowerCase() + ' op de site');
  }
  const volg = [...R.map(id => ['regeling', (namen.regelingen || {})[id] || id]), ...D.map(id => ['beleidsdoel', (namen.doelen || {})[id] || id]),
    ...T.map(t => ['onderwerp', namen.boom[t].naam]), ...O0.map(o => ['onderwerp', OND[o]])];
  const chips = volg.length ? `<p style="margin:0 0 4px;color:#555;font-size:13px">Jij volgt:</p><p style="margin:0 0 14px;line-height:2.1">${volg.map(([s, n]) => `<span style="background:${KL[s]};color:#fff;border-radius:10px;padding:3px 10px;margin-right:4px;font-size:12px;white-space:nowrap">${esc(n)}</span>`).join(' ')}</p>`
    : `<p style="margin:0 0 14px;color:#555;font-size:13px">Je volgt nog niets specifieks, dus je krijgt alle onderwerpen. Kies regelingen, doelen of onderwerpen via de knop Mail op de site.</p>`;
  const deelKop = (n, t, sub) => `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:30px 0 4px"><tr><td style="border-top:4px solid ${G};padding-top:10px"><span style="color:${G};font:bold 12px Arial;letter-spacing:.08em">DEEL ${n}</span><br><span style="color:${G};font:bold 22px Georgia,serif">${t}</span><br><span style="color:#666;font-size:13px">${sub}</span></td></tr></table>`;
  const sub = (t, n) => n ? `<p style="margin:22px 0 0;color:#555;font:bold 13px Arial;letter-spacing:.06em">${t.toUpperCase()} (${n})</p>` : '';
  // Dashboard: zelfde cijfers als de Weekanalyse, gefilterd op wat de abonnee volgt
  const alles = true; // algemene analyse: altijd alles (persoonlijke delen staan in 'Wat jij volgt')
  const GS = new Set([...D, ...R.flatMap(r => (namen.regelingDoelen || {})[r] || [])]);
  const S = new Set([...O, ...[...GS].map(g => (namen.doelOnderwerp || {})[g]).filter(Boolean)]);
  const raakt = (goals, inst) => alles || (goals || []).some(g => GS.has(g) || S.has((namen.doelOnderwerp || {})[g])) || (inst || []).some(i => R.includes(i));
  const db = wk.dashboard || {}, dl = [];
  const th = (db.thema || []).filter(t => alles || (THEMA_OND[t.thema] || ['klimaat']).some(o => S.has(o))).slice(0, alles ? 10 : 6);
  if (th.length) {
    const max = Math.max(...(db.thema || []).map(t => t.score), 1);
    const pil = l => { const k = { zwaar: [G, GEEL], middel: [GEEL, '#222'], licht: ['#e4e4e4', '#444'] }[l] || ['#e4e4e4', '#444']; return l ? `<span style="background:${k[0]};color:${k[1]};border-radius:9px;padding:1px 8px;font-size:11px;font-weight:bold">${esc(l)}</span>` : ''; };
    const trend = t => t.vorige == null ? '<span style="color:#777;font-size:11px">nieuw</span>' : t.score > t.vorige * 1.2 ? '<span style="color:#1a7f37">&#9650;</span>' : t.score < t.vorige * 0.8 ? '<span style="color:#b3261e">&#9660;</span>' : '<span style="color:#999">&#9654;</span>';
    dl.push(kop('Waar ging het nieuws over', 'alle onderwerpen') + `<p style="margin:0 0 8px;color:#666;font-size:12px">Balk = aandacht (hoe vaak en hoe breed, alleen media). Label = zwaarte (duur, politiek, gevolgen, verdieping). Pijl = t.o.v. vorige week.</p><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="font-size:13px">` +
      th.map(t => `<tr class="rij"><td style="padding:6px 8px 0 0;width:34%;vertical-align:top"><b>${esc(t.thema)}</b></td><td class="bar" style="padding:8px 6px 0 0;width:42%;vertical-align:top"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td style="background:#e8ede4;height:10px"><div style="width:${Math.max(4, Math.round(100 * t.score / max))}%;height:10px;background:linear-gradient(90deg,${G},${GEEL});background-color:${G}"></div></td></tr></table></td><td style="padding:6px 0 0;white-space:nowrap;vertical-align:top;text-align:right">${t.score} ${trend(t)} ${pil(t.zwaarteLabel)}</td></tr>
<tr><td colspan="3" style="padding:2px 0 6px;color:#666;font-size:12px;border-bottom:1px solid #eee">${t.berichten} berichten in ${t.media} media${t.afzenders ? ` (+${t.afzenders} van organisaties)` : ''} · toon: ${esc(t.toon || 'neutraal')}${(t.stemmen || []).length ? ' · aan het woord: ' + esc(t.stemmen.join(', ')) : ''}${t.verhaal ? `<br>Belangrijkste verhaal: <a href="${esc(t.verhaal.url)}" style="color:${G}">${esc(t.verhaal.titel)}</a> (${esc(t.verhaal.bron)})` : ''}</td></tr>`).join('') + '</table>');
    const radar = th.filter(t => t.onderDeRadar);
    if (radar.length) dl.push(`<p style="margin:12px 0 0;background:#fff8dc;padding:8px 12px;font-size:13px"><b>Onder de radar:</b> ${radar.map(t => esc(t.thema)).join(', ')}. Veel aandacht in vakmedia en bij organisaties, nog weinig in landelijke media.</p>`);
  }
  const pm = (db.politiekMedia || []).filter(x => alles || S.has(x.onderwerp));
  if (pm.length) {
    const bar = (v, kl) => `<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td style="background:#eef0ec;height:8px"><div style="width:${Math.max(2, v)}%;height:8px;background:${kl}"></div></td></tr></table>`;
    dl.push(kop('Politiek vs. media', 'aandeel deze week') + `<p style="margin:0 0 8px;color:#666;font-size:12px"><span style="color:${G}">&#9632;</span> aandeel van de politieke stukken &nbsp; <span style="color:${BLAUW}">&#9632;</span> aandeel van de media-aandacht</p><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="font-size:13px">` +
      pm.map(x => `<tr class="rij"><td style="padding:6px 8px 6px 0;width:34%;vertical-align:top;border-bottom:1px solid #eee"><b>${esc(OND[x.onderwerp] || x.onderwerp)}</b><br><span style="font-size:11px;color:${x.label === 'in balans' ? '#777' : '#b35c00'}">${esc(x.label)}</span></td><td style="padding:6px 0;vertical-align:top;border-bottom:1px solid #eee">${bar(x.politiek, G)}<div style="height:4px"></div>${bar(x.media, BLAUW)}</td><td style="padding:6px 0 6px 8px;width:16%;vertical-align:top;font-size:12px;color:#555;white-space:nowrap;border-bottom:1px solid #eee">${x.politiek}% / ${x.media}%</td></tr>`).join('') + '</table>');
  }
  const kp = (db.koppels || []).filter(k => raakt(k.goals));
  if (kp.length) dl.push(kop('Hoe reageerde het nieuws op de politiek') + kp.map(k => `<p style="margin:0 0 4px"><span style="font-size:11px;color:#777">${esc(k.richting || '')}</span><br>${k.url ? `<a href="${esc(k.url)}" style="color:${G};font-weight:bold">${esc(k.wat)}</a>` : `<b>${esc(k.wat)}</b>`}</p><ul style="padding-left:18px;margin:0 0 4px">${(k.media || []).map(m => li(m.titel, m.url, esc(m.bron) + (m.invalshoek ? ' · invalshoek: ' + esc(m.invalshoek) : ''))).join('')}</ul>${k.nietInKoppen ? `<p style="margin:0 0 14px;color:#666;font-size:12px"><b>Niet in de koppen:</b> ${esc(k.nietInKoppen)}</p>` : ''}`).join(''));
  const spAl = (db.spanningen || []).filter(x => gezien.has('u:s:' + x.titel)).length, sp = (db.spanningen || []).filter(x => raakt(x.goals, x.inst) && !gezien.has('u:s:' + x.titel));
  if (sp.length) dl.push(kop('Spanningen in het nieuws', 'botsende doelen') + `<ul style="padding-left:18px;margin:0">${sp.slice(0, 6).map(x => li(x.titel, (x.goals[0] ? `${SITE}/doel/${encodeURIComponent(x.goals[0])}/` : `${SITE}/#/weekanalyse?week=${w}`), esc(x.waarom))).join('')}</ul>${spAl ? `<p style="margin:4px 0 0;color:#666;font-size:12px;font-style:italic">Nog ${spAl} ${spAl === 1 ? 'spanning staat' : 'spanningen staan'} in deel 2 bij wat jij volgt.</p>` : ''}`);
  if ((db.woorden || []).length) dl.push(kop('Woorden in de koppen') + `<p style="margin:0;line-height:2">${db.woorden.map(x => `<span style="background:#eef3ea;border-radius:10px;padding:3px 9px;margin-right:4px;font-size:13px">${esc(x)}</span>`).join(' ')}</p>`);
  const cijf = db.telling ? `<p style="margin:0 0 12px;font-size:13px;color:#444">Deze week ${db.telling.gescand} berichten gescand, waarvan ${db.telling.energie} over energie en klimaat, plus ${wk.items.length} politieke stukken.</p>` : '';
  const kern = (wk.kernpunten || []).length ? `<ul style="padding-left:18px">${wk.kernpunten.map(k => `<li style="margin:0 0 6px">${esc(typeof k === 'string' ? k : k.tekst || k.titel)}</li>`).join('')}</ul>`
    : (wk.analyse ? `<p>${esc(String(wk.analyse).split('\n')[0])}</p>` : '');
  return `<!doctype html><html lang="nl"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light only"><meta name="supported-color-schemes" content="light">
<style>
.wrap{max-width:680px!important}
@media (max-width:620px){
 .buiten{padding:0!important}
 .wrap{width:100%!important}
 .in{padding:16px 14px!important}
 .kop{padding:16px 14px!important}
 .titel{font-size:19px!important}
 .rij td{display:block!important;width:100%!important;text-align:left!important;padding:2px 0!important}
 .rij td.bar{padding:4px 0 2px!important}
 h2{font-size:17px!important}
 body,table{font-size:15px!important}
 .knop{display:block!important;text-align:center!important}
}
</style></head><body style="margin:0;background:#f3f1ea"><table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" class="buiten" style="padding:16px">
<table role="presentation" width="680" class="wrap" cellpadding="0" cellspacing="0" style="max-width:680px;width:100%;background:#fff;font:15px/1.5 Arial,sans-serif;color:#222">
<tr><td class="kop" style="background:${G};padding:18px 24px"><span style="color:${GEEL};font:bold 13px Arial;letter-spacing:.08em">BELEIDSCHECKER · WEEKANALYSE</span><br><span class="titel" style="color:#fff;font:bold 22px Georgia,serif">Week ${weeknr(w)}: energie- en klimaatbeleid</span></td></tr>
<tr><td class="in" style="padding:20px 24px">
${chips}
${deelKop(1, 'De week in het algemeen', 'Het totaalbeeld van media en politiek, voor iedereen gelijk')}
${kern ? `<h2 style="font:bold 18px Georgia,serif;color:${G};margin:12px 0 8px">In het kort</h2>${kern}` : ''}
${cijf}${dl.join('\n')}
${deelKop(2, 'Wat jij volgt', 'Eerst je regelingen, dan je beleidsdoelen, dan je onderwerpen. Elk bericht staat er maar één keer in.')}
${sub('Jouw regelingen', delen.regeling.length)}${delen.regeling.join('\n')}
${sub('Jouw beleidsdoelen', delen.beleidsdoel.length)}${delen.beleidsdoel.join('\n')}
${sub('Jouw onderwerpen', delen.onderwerp.length)}${delen.onderwerp.join('\n')}
${leeg.length ? `<p style="margin:20px 0 0;color:#666;font-size:13px">Deze week geen nieuws of politiek over: ${leeg.map(esc).join(', ')}.</p>` : ''}
<p style="margin:28px 0 0;text-align:center"><a href="${SITE}/#/weekanalyse?week=${w}" class="knop" style="background:${G};color:#fff;padding:12px 20px;text-decoration:none;font-weight:bold;border-bottom:3px solid ${GEEL}">Bekijk de hele weekanalyse</a></p>
</td></tr>
<tr><td class="in" style="padding:16px 24px;background:#f3f1ea;color:#666;font-size:12px">Je krijgt deze mail omdat je je hebt ingeschreven op beleidschecker.nl. Beleidschecker is een hobbyproject, gemaakt met hulp van AI: controleer bronnen altijd zelf.<br>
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
