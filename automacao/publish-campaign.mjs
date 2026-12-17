#!/usr/bin/env node
// Publica a campanha KRATEUS pela API oficial da Meta (Instagram Graph API).
// Uso:
//   node scripts/publish-campaign.mjs --list
//   node scripts/publish-campaign.mjs --dry-run --item=carrossel-01-18-12 --check-urls
//   node scripts/publish-campaign.mjs --auto            (publica o que estiver agendado para hoje no fuso da campanha)
//   node scripts/publish-campaign.mjs --date=2026-12-18
//   node scripts/publish-campaign.mjs --item=reel-02-20-12
//   node scripts/publish-campaign.mjs --auto --dry-run
//   Opções: --force (ignora estado), --state=<caminho>, --dry-run, --check-urls, --list
// Configuração: .secrets/campaign-config.json (ou variáveis IG_USER_ID, IG_ACCESS_TOKEN, IG_GRAPH_BASE, IG_GRAPH_VERSION).
// O state.json evita publicação duplicada (é atualizado após cada publish bem-sucedido).

import {readFileSync, writeFileSync, existsSync, appendFileSync, mkdirSync} from 'node:fs';
import {dirname, join, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const LOCAL_DATA = join(ROOT, 'campanha-17-26-dez');
const DATA = existsSync(join(HERE, 'agenda-publicacao.json')) ? HERE : LOCAL_DATA;
const AGENDA_PATH = join(DATA, 'agenda-publicacao.json');
const LEGENDAS_PATH = existsSync(join(DATA, 'legendas.json')) ? join(DATA, 'legendas.json') : join(LOCAL_DATA, 'legendas.json');

const argv = process.argv.slice(2);
const arg = (name) => {
  const hit = argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return undefined;
  return hit.includes('=') ? hit.slice(hit.indexOf('=') + 1) : true;
};
const flag = (name) => argv.includes(`--${name}`);

const DRY = flag('dry-run');
const FORCE = flag('force');
const CHECK_URLS = flag('check-urls') || DRY;
const STATE_ARG = arg('state');
const STATE_PATH = STATE_ARG && typeof STATE_ARG === 'string' ? resolve(STATE_ARG) : join(DATA, 'state.json');
const LOG_PATH = join(DATA, 'publicacao-log.txt');

const agenda = JSON.parse(readFileSync(AGENDA_PATH, 'utf8'));
const legendas = JSON.parse(readFileSync(LEGENDAS_PATH, 'utf8'));

function log(line) {
  const text = `[${new Date().toISOString()}] ${line}`;
  console.log(text);
  try { appendFileSync(LOG_PATH, text + '\n'); } catch {}
}

function loadState() {
  if (!existsSync(STATE_PATH)) return {publicados: {}};
  try {
    const s = JSON.parse(readFileSync(STATE_PATH, 'utf8'));
    if (!s.publicados) s.publicados = {};
    return s;
  } catch {
    return {publicados: {}};
  }
}
function saveState(state) {
  mkdirSync(dirname(STATE_PATH), {recursive: true});
  writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
}

function loadConfig() {
  const cfgPath = join(ROOT, '.secrets', 'campaign-config.json');
  let file = {};
  if (existsSync(cfgPath)) {
    try { file = JSON.parse(readFileSync(cfgPath, 'utf8').replace(/^\uFEFF/, '')); } catch { file = {}; }
  }
  const pick = (...vals) => vals.find((v) => v !== undefined && v !== null && v !== ''); 
  return {
    igUserId: pick(process.env.IG_USER_ID, file.igUserId, ''),
    accessToken: pick(process.env.IG_ACCESS_TOKEN, file.accessToken, ''),
    graphBase: pick(process.env.IG_GRAPH_BASE, file.graphBase, 'https://graph.instagram.com'),
    graphVersion: pick(process.env.IG_GRAPH_VERSION, file.graphVersion, 'v21.0'),
  };
}

function todayInTz(tz) {
  return new Intl.DateTimeFormat('en-CA', {timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit'}).format(new Date());
}

function itemUrls(item) {
  if (item.tipo === 'reel') return [item.video, ...(item.capa ? [item.capa] : [])];
  return item.urls || [];
}

async function checkUrls(item) {
  let ok = true;
  for (const url of itemUrls(item)) {
    try {
      const res = await fetch(url, {method: 'HEAD', redirect: 'follow'});
      const type = res.headers.get('content-type') || '';
      const len = res.headers.get('content-length') || '?';
      const pass = res.ok && (url.match(/\.(jpg|jpeg|png)$/i) ? /image\//.test(type) : /video\/|octet-stream/.test(type));
      log(`  URL ${pass ? 'OK ' : 'ERRO'} ${res.status} ${type} ${len} ${url}`);
      if (!pass) ok = false;
    } catch (e) {
      log(`  URL ERRO ${url} -> ${e.message}`);
      ok = false;
    }
  }
  return ok;
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function api(cfg, method, path, params = {}) {
  const url = `${cfg.graphBase.replace(/\/$/, '')}/${cfg.graphVersion}/${String(path).replace(/^\//, '')}`;
  let attempt = 0;
  for (;;) {
    attempt++;
    let res;
    try {
      if (method === 'GET') {
        const qs = new URLSearchParams({...params, access_token: cfg.accessToken});
        res = await fetch(`${url}?${qs}`);
      } else {
        res = await fetch(url, {method: 'POST', body: new URLSearchParams({...params, access_token: cfg.accessToken})});
      }
    } catch (e) {
      if (attempt < 4) { await sleep(2000 * 2 ** (attempt - 1)); continue; }
      throw new Error(`Falha de rede em ${method} ${path}: ${e.message}`);
    }
    const json = await res.json().catch(() => ({}));
    if (res.ok && !json.error) return json;
    const err = json.error || {message: `HTTP ${res.status}`};
    const code = Number(err.code);
    const transient = res.status >= 500 || [1, 2, 4, 17, 32, 613, 80001, 80002].includes(code);
    if (transient && attempt < 4) {
      const wait = 3000 * 2 ** (attempt - 1);
      log(`  retry ${attempt} em ${wait}ms (code=${err.code ?? res.status} ${err.message ?? ''})`);
      await sleep(wait);
      continue;
    }
    const e = new Error(`Graph API ${res.status} code=${err.code ?? '?'} ${err.message ?? ''}`);
    e.graph = err;
    throw e;
  }
}

async function waitContainer(cfg, creationId, {tries = 20, waitMs = 3000} = {}) {
  for (let i = 0; i < tries; i++) {
    const st = await api(cfg, 'GET', creationId, {fields: 'status_code,status'});
    const code = st.status_code;
    if (!code || code === 'FINISHED' || code === 'PUBLISHED') return creationId;
    if (code === 'ERROR' || code === 'EXPIRED') throw new Error(`container ${creationId} status ${code}: ${JSON.stringify(st.status ?? '')}`);
    log(`  container ${creationId}: ${code} (${i + 1}/${tries})`);
    await sleep(waitMs);
  }
  throw new Error(`container ${creationId} não ficou FINISHED a tempo`);
}

async function resolveIgUser(cfg) {
  if (cfg.igUserId && !/COLOQUE|AQUI/i.test(cfg.igUserId)) return cfg.igUserId;
  const me = await api(cfg, 'GET', 'me', {fields: 'user_id,id,username'});
  const id = me.user_id || me.id;
  if (!id) throw new Error(`não foi possível resolver o IG user id (resposta: ${JSON.stringify(me)})`);
  log(`IG user resolvido automaticamente: ${id} (@${me.username ?? '?'})`);
  cfg.igUserId = String(id);
  return String(id);
}

async function createReelContainer(cfg, ig, item, caption) {
  const base = {media_type: 'REELS', video_url: item.video, caption, share_to_feed: 'true'};
  if (item.capa) {
    try {
      return await api(cfg, 'POST', `${ig}/media`, {...base, cover_url: item.capa});
    } catch (e) {
      if (/cover_url|param|unknown|inválido|invalid/i.test(String(e.message))) {
        log(`  cover_url não aceito (${e.message}); tentando sem capa`);
        return api(cfg, 'POST', `${ig}/media`, base);
      }
      throw e;
    }
  }
  return api(cfg, 'POST', `${ig}/media`, base);
}

async function publishItem(cfg, item, state) {
  const caption = item.legenda ? legendas[item.legenda] ?? '' : '';
  if (item.tipo !== 'story' && !caption) throw new Error(`legenda ausente: ${item.legenda}`);
  const ig = await resolveIgUser(cfg);
  log(`Publicando ${item.id} (${item.tipo})`);
  let creationId;
  if (item.tipo === 'image') {
    const c = await api(cfg, 'POST', `${ig}/media`, {image_url: item.urls[0], caption});
    creationId = await waitContainer(cfg, c.id, {tries: 10, waitMs: 2500});
  } else if (item.tipo === 'story') {
    const c = await api(cfg, 'POST', `${ig}/media`, {media_type: 'STORIES', image_url: item.urls[0]});
    creationId = await waitContainer(cfg, c.id, {tries: 10, waitMs: 2500});
  } else if (item.tipo === 'carrossel') {
    const children = [];
    for (const url of item.urls) {
      const c = await api(cfg, 'POST', `${ig}/media`, {image_url: url, is_carousel_item: 'true'});
      children.push(await waitContainer(cfg, c.id, {tries: 10, waitMs: 2500}));
    }
    log(`  ${children.length} itens do carrossel prontos`);
    const parent = await api(cfg, 'POST', `${ig}/media`, {media_type: 'CAROUSEL', children: children.join(','), caption});
    creationId = await waitContainer(cfg, parent.id, {tries: 12, waitMs: 2500});
  } else if (item.tipo === 'reel') {
    const c = await createReelContainer(cfg, ig, item, caption);
    creationId = await waitContainer(cfg, c.id, {tries: 30, waitMs: 10000});
  } else {
    throw new Error(`tipo desconhecido: ${item.tipo}`);
  }
  const published = await api(cfg, 'POST', `${ig}/media_publish`, {creation_id: creationId});
  let permalink = null;
  try {
    const info = await api(cfg, 'GET', published.id, {fields: 'permalink,media_type,media_product_type'});
    permalink = info.permalink ?? null;
  } catch {}
  const entry = {media_id: published.id, creation_id: creationId, tipo: item.tipo, at: new Date().toISOString(), permalink};
  state.publicados[item.id] = entry;
  saveState(state);
  log(`PUBLICADO ${item.id} media_id=${published.id}${permalink ? ' ' + permalink : ''}`);
  return entry;
}

function selectItems(state) {
  const items = agenda.itens || [];
  const out = [];
  const push = (it) => { if (it && !out.includes(it)) out.push(it); };
  if (typeof arg('item') === 'string') {
    const it = items.find((i) => i.id === arg('item'));
    if (!it) { log(`ERRO: item não encontrado: ${arg('item')}`); process.exitCode = 2; return []; }
    push(it);
  }
  if (typeof arg('date') === 'string') {
    for (const it of items.filter((i) => i.data === arg('date'))) push(it);
    if (!out.length) { log(`Nenhum item na data ${arg('date')}`); }
  }
  if (flag('auto')) {
    const tz = agenda.fuso || 'America/Fortaleza';
    const today = todayInTz(tz);
    let found = false;
    for (const it of items.filter((i) => i.data === today)) {
      found = true;
      if (state.publicados[it.id] && !FORCE) { log(`Hoje (${today}): ${it.id} já publicado — pulando.`); continue; }
      push(it);
    }
    if (!found) log(`Hoje (${today}) não há item da campanha agendado. Nada a fazer.`);
  }
  return out;
}

async function main() {
  if (flag('list') || argv.length === 0) {
    console.log(`Campanha: ${agenda.campanha} | fuso: ${agenda.fuso} | arquivo: ${AGENDA_PATH}`);
    for (const it of agenda.itens) console.log(`${it.data} ${it.hora} | ${String(it.tipo).padEnd(9)} | ${it.id} | ${itemUrls(it).length} mídia(s)`);
    return 0;
  }
  const state = loadState();
  const items = selectItems(state);
  if (!items.length) { log('Nada a publicar.'); return 0; }

  if (DRY) {
    log(`[dry-run] ${items.length} item(ns) selecionado(s); nenhum publish será feito.`);
    for (const it of items) {
      log(`  [dry-run] ${it.data} ${it.hora} ${it.id} (${it.tipo}) já publicados: ${state.publicados[it.id] ? 'SIM' : 'não'}`);
      if (CHECK_URLS) await checkUrls(it);
    }
    return 0;
  }

  const cfg = loadConfig();
  if (!cfg.accessToken || /COLOQUE|AQUI/i.test(cfg.accessToken)) {
    log('ERRO: token ausente. Configure .secrets/campaign-config.json (accessToken) ou as variáveis IG_ACCESS_TOKEN / IG_USER_ID. Nada foi publicado.');
    return 2;
  }
  log(`API: ${cfg.graphBase}/${cfg.graphVersion} | itens: ${items.map((i) => i.id).join(', ')}`);
  for (const it of items) {
    if (state.publicados[it.id] && !FORCE) { log(`${it.id} já consta como publicado — pulando (use --force para repetir).`); continue; }
    try {
      await publishItem(cfg, it, state);
    } catch (e) {
      log(`ERRO ao publicar ${it.id}: ${e.message}`);
      return 1;
    }
  }
  log('Concluído.');
  return 0;
}

main().then((code) => process.exit(code)).catch((e) => { log('FALHA: ' + e.message); process.exit(1); });
