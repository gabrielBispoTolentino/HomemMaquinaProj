// Builds a report of the usability study's answers as one self-contained HTML page, from both study tables:
// - estudo_respostas: the session questionnaire (src/assets/questionario.html), one row per session, with the
//   tester's name;
// - study_responses: the in-app ESM and SAM (src/lib/study.ts, StudyDialogs.tsx), filed under codes like P-7K3Q.
// For each: totals, every question's distribution, SAM (before × after for the in-app one), cross-tabs, one row
// per participant and the free-text answers.
//
//   bun run relatorio                          reads both tables in Supabase (needs the secret key, below)
//   bun run relatorio -- --csv arquivo.csv     reads CSVs exported from the dashboard instead (no key needed);
//                                              repeat --csv for both tables; each file's table is told by its columns
//   options: --nomes          show questionnaire testers' names (default: P01, P02… in order of their first answer)
//            --desde AAAA-MM-DD / --ate AAAA-MM-DD   only answers from that period
//            --saida arquivo.html                     where to write (default: relatorios/estudo-AAAA-MM-DD.html)
//            --abrir          open the report when it's done
//
// Both tables only accept inserts through the public key, so reading them takes the project's secret key
// (Dashboard → Project Settings → API Keys → secret key, or the legacy service_role). Put it in .env.relatorio:
//   SUPABASE_SECRET_KEY=sb_secret_…
// and never in .env, which goes inside the desktop installer. .env.relatorio and relatorios/ are gitignored:
// the questionnaire's rows carry testers' names (personal data under the LGPD), so keep reports private.
//
// Question labels come from questionario.html and StudyDialogs.tsx, so the report follows the forms.
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const root = path.join(__dirname, '..');
const FORM_TABLE = 'estudo_respostas';
const APP_TABLE = 'study_responses';
const ARR = ['recursos', 'problemas'];
const INT = ['facilidade', 'foco', 'sam_valencia', 'sam_alerta', 'sam_dominancia', 'duracao_s'];

function fail(message) {
  console.error(message);
  process.exit(1);
}

// ---------- arguments and environment ----------

function parseArgs(argv) {
  const o = { nomes: false, abrir: false, csv: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i] ?? fail(`Falta o valor de ${a}.`);
    if (a === '--nomes') o.nomes = true;
    else if (a === '--abrir') o.abrir = true;
    else if (a === '--csv') o.csv.push(next());
    else if (a === '--saida') o.saida = next();
    else if (a === '--desde') o.desde = day(next(), a);
    else if (a === '--ate') o.ate = day(next(), a, true);
    else if (a === '--ajuda' || a === '-h') {
      console.log(fs.readFileSync(__filename, 'utf8').split('\nconst ')[0].replace(/^\/\/ ?/gm, ''));
      process.exit(0);
    } else fail(`Opção desconhecida: ${a} (use --ajuda).`);
  }
  return o;
}

function day(s, flag, endOfDay) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) fail(`${flag} espera uma data AAAA-MM-DD.`);
  const d = new Date(`${s}T${endOfDay ? '23:59:59.999' : '00:00:00'}`);
  if (isNaN(d)) fail(`${flag}: data inválida.`);
  return d;
}

function loadEnv() {
  const dotenv = require('dotenv');
  dotenv.config({ path: path.join(root, '.env.relatorio'), quiet: true });
  dotenv.config({ path: path.join(root, '.env'), quiet: true }); // only for the project URL
  const url = (process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '').replace(/\/+$/, '');
  const key = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || '';
  if (!url) fail('Não achei a URL do Supabase: defina SUPABASE_URL em .env.relatorio (ou VITE_SUPABASE_URL no .env).');
  if (!key && process.env.VITE_SUPABASE_SECRET_KEY) {
    fail(
      'Em .env.relatorio, a chave está como VITE_SUPABASE_SECRET_KEY: renomeie para SUPABASE_SECRET_KEY.\n' +
        '(VITE_ marca o que vai para dentro do app; a chave secreta nunca pode ir.)',
    );
  }
  if (!key) {
    fail(
      'Falta a chave secreta do Supabase para ler as respostas.\n' +
        'Crie o arquivo .env.relatorio na raiz do projeto com:\n' +
        '  SUPABASE_SECRET_KEY=sb_secret_…\n' +
        '(Dashboard → Project Settings → API Keys). Ou exporte as tabelas em CSV no Table Editor e rode:\n' +
        `  bun run relatorio -- --csv ${FORM_TABLE}_rows.csv --csv ${APP_TABLE}_rows.csv`,
    );
  }
  if (key.startsWith('sb_publishable_') || key === process.env.VITE_SUPABASE_ANON_KEY) {
    fail('Essa é a chave pública: ela só deixa enviar respostas, não lê-las. Use a chave secreta (sb_secret_… ou service_role).');
  }
  return { url, key };
}

// ---------- reading the answers ----------

// All rows of a table, a page at a time. Returns null when the table doesn't exist (its SQL wasn't run).
async function fetchTable({ url, key }, table, select, order) {
  const rows = [];
  const page = 1000;
  for (let from = 0; ; from += page) {
    const headers = { apikey: key, Range: `${from}-${from + page - 1}`, 'Range-Unit': 'items' };
    if (key.startsWith('eyJ')) headers.Authorization = `Bearer ${key}`; // legacy service_role JWT
    let r;
    try {
      r = await fetch(`${url}/rest/v1/${table}?select=${select}&order=${order}.asc`, { headers });
    } catch (e) {
      fail(`Não foi possível falar com o Supabase (${e.cause?.code || e.message}). Verifique a conexão.`);
    }
    if (!r.ok) {
      const body = await r.text();
      if (r.status === 401) fail('O Supabase recusou a chave (401). Confira SUPABASE_SECRET_KEY em .env.relatorio.');
      if (/42P01|does not exist|PGRST205/.test(body)) return null;
      if (r.status === 403 || /42501/.test(body)) fail(`Sem permissão para ler ${table}: use a chave secreta, não a pública.`);
      fail(`O Supabase respondeu ${r.status} ao ler ${table}: ${body.slice(0, 300)}`);
    }
    const chunk = await r.json();
    rows.push(...chunk);
    if (chunk.length < page) break;
  }
  return rows;
}

function parseCsv(text) {
  text = text.replace(/^﻿/, '');
  const rows = [];
  let row = [];
  let f = '';
  let q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') {
        if (text[i + 1] === '"') { f += '"'; i++; } else q = false;
      } else f += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(f); f = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(f); f = ''; rows.push(row); row = [];
    } else f += c;
  }
  if (f !== '' || row.length) { row.push(f); rows.push(row); }
  const head = (rows.shift() || []).map((k) => k.trim());
  const body = rows
    .filter((r) => r.length > 1 || r[0] !== '')
    .map((r) => Object.fromEntries(head.map((k, i) => [k, r[i] ?? ''])));
  return { head, rows: body };
}

// Which study table a CSV export came from, by its columns.
function csvTable(head, file) {
  if (head.includes('candidato') && head.includes('objetivo')) return FORM_TABLE;
  if (head.includes('method') && head.includes('answers')) return APP_TABLE;
  fail(
    `${path.basename(file)}: não parece um CSV de nenhuma das tabelas do estudo (colunas: ${head.slice(0, 8).join(', ') || 'nenhuma'}).\n` +
      `Exporte a tabela ${FORM_TABLE} ou ${APP_TABLE} no Table Editor do Supabase (Export → CSV).`,
  );
}

// Dates come as ISO from the API and as "2026-11-25 13:47:14.618+00" from a CSV export.
function toDate(v) {
  if (v instanceof Date) return v;
  const s = String(v ?? '').trim().replace(' ', 'T').replace(/([+-]\d{2})$/, '$1:00');
  return new Date(s);
}

// Arrays come as JSON from the API and as {a,b} or ["a","b"] from a CSV export.
function toArray(v) {
  if (Array.isArray(v)) return v;
  if (v == null || v === '') return [];
  const s = String(v).trim();
  if (s.startsWith('[')) { try { return JSON.parse(s); } catch {} }
  const inner = s.startsWith('{') && s.endsWith('}') ? s.slice(1, -1) : s;
  return inner.split(',').map((x) => x.trim().replace(/^"|"$/g, '')).filter(Boolean);
}

const toObject = (v) => {
  if (v && typeof v === 'object') return v;
  try { return JSON.parse(v || '{}') || {}; } catch { return {}; }
};

function normalizeForm(r) {
  const o = {};
  for (const [k, v] of Object.entries(r)) o[k] = v === '' ? null : v;
  for (const k of INT) o[k] = o[k] == null ? null : Number(o[k]);
  for (const k of ARR) o[k] = toArray(o[k]);
  o.at = toDate(o.recebido_em);
  o.candidato = String(o.candidato || '').trim().replace(/\s+/g, ' ');
  o.ok = !isNaN(o.at) && !!o.candidato;
  return o;
}

function normalizeApp(r) {
  const a = toObject(r.answers);
  const c = toObject(r.context);
  const at = toDate(r.created_at || r.received_at);
  const participant = String(r.participant || '').trim();
  const method = r.method === 'esm' || r.method === 'sam' ? r.method : null;
  return {
    participant, method, moment: r.moment || null, a, at,
    skipped: !!a.skipped,
    version: c.version || null, platform: c.platform || null, kind: c.volumeKind ?? null, view: c.view || null,
    ok: !isNaN(at) && !!participant && !!method,
  };
}

// ---------- the questions and their labels ----------

function loadFormQuestions() {
  try {
    const src = fs.readFileSync(path.join(root, 'src/assets/questionario.html'), 'utf8');
    const a = src.indexOf('const ID=[');
    const b = src.indexOf('const $=');
    if (a < 0 || b < a) throw new Error('marcadores não encontrados');
    return new Function(`${src.slice(a, b)};return {ID,ESM,SAM}`)();
  } catch (e) {
    console.warn(`Aviso: não consegui ler as perguntas de questionario.html (${e.message}); o relatório mostra os valores crus.`);
    return { ID: [], ESM: [], SAM: [] };
  }
}

// The in-app questions live in a React component, so their labels are picked out of the source by pattern,
// falling back to these copies if the source changes shape.
function loadAppLabels() {
  const L = {
    done: [['sim', 'Sim'], ['parcial', 'Parcial'], ['nao', 'Não']],
    obstacle: [['nada', 'Nada'], ['nao_achei', 'Não achei'], ['nao_entendi', 'Não entendi'], ['erro_lentidao', 'Erro ou lentidão'], ['outro', 'Outro']],
    sam: {
      valence: { t: 'Valência', q: 'Quão agradável é o que você sente?', lo: 'Desprazer', hi: 'Prazer' },
      arousal: { t: 'Alerta', q: 'Quão agitado ou calmo está seu corpo?', lo: 'Calma, sonolência', hi: 'Agitação, alerta' },
      dominance: { t: 'Dominância', q: 'Quanto controle você sente ter?', lo: 'Pouco controle', hi: 'Muito controle' },
    },
  };
  try {
    const src = fs.readFileSync(path.join(root, 'src/pages/StudyDialogs.tsx'), 'utf8');
    const block = (name) => {
      const a = src.indexOf(`const ${name}`);
      return a < 0 ? '' : src.slice(a, src.indexOf('];', a));
    };
    const pairs = (t) => [...t.matchAll(/id:\s*"([^"]+)",\s*label:\s*"([^"]+)"/g)].map((m) => [m[1], m[2]]);
    const done = pairs(block('DONE_OPTIONS'));
    const obstacle = pairs(block('OBSTACLES'));
    if (done.length) L.done = done;
    if (obstacle.length) L.obstacle = obstacle;
    for (const m of block('SAM_SCALES').matchAll(/id:\s*"(\w+)",\s*question:\s*"([^"]+)",\s*low:\s*"([^"]+)",\s*high:\s*"([^"]+)"/g)) {
      if (L.sam[m[1]]) Object.assign(L.sam[m[1]], { q: m[2], lo: m[3], hi: m[4] });
    }
  } catch {}
  return L;
}

const FORM = loadFormQuestions();
const Q = Object.fromEntries([...FORM.ID, ...FORM.ESM].map((q) => [q.k, q]));
const FORM_SAM = Object.fromEntries(FORM.SAM.map((d) => [d.k, d]));
const APP = loadAppLabels();
const APP_OPTS = {
  kind: [['livro', 'Livro'], ['mundo', 'Worldbuilding'], ['academico', 'Acadêmico'], ['rpg', 'Campanha de RPG'], ['branco', 'Em branco'], [null, 'Fora de um volume']],
  view: [['volumes', 'Lista de volumes'], ['volume', 'Volume (sem verbete aberto)'], ['note', 'Verbete aberto']],
  platform: [['android', 'Android'], ['ios', 'iPhone ou iPad'], ['desktop', 'Computador (app)'], ['windows', 'Windows'], ['web', 'Navegador']],
};

const formOpts = (k) => Q[k]?.opts || [];
const formTitle = (k, fallback) => Q[k]?.t ?? fallback;

// ---------- statistics ----------

const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : null);
const median = (a) => {
  if (!a.length) return null;
  const s = [...a].sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const sd = (a) => {
  if (a.length < 2) return null;
  const m = mean(a);
  return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - 1));
};
const finite = (a) => a.map((x) => (x == null || x === '' ? NaN : Number(x))).filter(Number.isFinite);
const fmt = (x, d = 1) => (x == null ? '—' : x.toLocaleString('pt-BR', { minimumFractionDigits: d, maximumFractionDigits: d }));
const signed = (x) => (x == null ? '—' : `${x > 0 ? '+' : x < 0 ? '−' : ''}${fmt(Math.abs(x))}`);
const pct = (n, t) => (t ? `${fmt((100 * n) / t, 0)}%` : '—');
const dateFmt = (d) => d.toLocaleDateString('pt-BR');
const timeFmt = (d) => d.toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

// Groups rows by the values get(row) returns (an array: one row can sit in several groups), in the options'
// order, then any value the options don't list. With all, options nobody picked show too, with no rows.
function groupBy(rows, get, opts = [], { all = false } = {}) {
  const m = new Map();
  if (all) for (const [v] of opts) m.set(v, []);
  for (const r of rows) {
    for (const v of get(r)) {
      if (v === undefined) continue;
      if (!m.has(v)) m.set(v, []);
      m.get(v).push(r);
    }
  }
  const order = opts.map((o) => o[0]);
  const rank = (v) => (order.includes(v) ? order.indexOf(v) : order.length);
  const nameOf = (v) => opts.find((o) => o[0] === v)?.[1] ?? (v == null ? 'Sem informação' : String(v));
  return [...m.entries()]
    .sort((a, b) => rank(a[0]) - rank(b[0]) || String(a[0]).localeCompare(String(b[0]), 'pt-BR', { numeric: true }))
    .map(([v, rs]) => ({ v, name: nameOf(v), rows: rs }));
}

// ---------- HTML pieces ----------

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function bars(rows, get, opts) {
  const total = rows.length;
  return `<div class="bars" role="list">${groupBy(rows, get, opts, { all: true })
    .map(({ name, rows: rs }) => {
      const n = rs.length;
      return `<div class="bar" role="listitem" title="${esc(`${name}: ${n} de ${total} (${pct(n, total)})`)}"><span class="bl">${esc(name)}</span><span class="bt"><i style="width:${total ? ((100 * n) / total).toFixed(1) : 0}%"></i></span><span class="bv">${n}<small>${pct(n, total)}</small></span></div>`;
    })
    .join('')}</div>`;
}

function columns(vals, n, lo, hi) {
  const c = Array.from({ length: n }, (_, i) => vals.filter((x) => x === i + 1).length);
  const max = Math.max(1, ...c);
  return `<div class="cols" style="--n:${n}">${c
    .map((x, i) => `<div class="col" title="${i + 1}: ${plural(x, 'resposta', 'respostas')} (${pct(x, vals.length)})"><div class="cw"><span class="cv">${x || ''}</span><i style="height:${((100 * x) / max).toFixed(1)}%"></i></div><span class="cl">${i + 1}</span></div>`)
    .join('')}</div><div class="ends"><span>${esc(lo)}</span><span>${esc(hi)}</span></div>
  <p class="stat">Média <b>${fmt(mean(vals))}</b> · mediana ${fmt(median(vals))} · desvio-padrão ${fmt(sd(vals))} · ${plural(vals.length, 'resposta', 'respostas')}</p>`;
}

function card(heading, hint, body, wide) {
  return `<section class="card${wide ? ' wide' : ''}"><h4>${esc(heading)}</h4>${hint ? `<p class="hint">${esc(hint)}</p>` : ''}${body}</section>`;
}

// metrics: [header, sub-header, (rows) => cell text]
function crossTable(rows, get, opts, caption, metrics) {
  const groups = groupBy(rows, get, opts).filter((g) => g.rows.length);
  if (!groups.length) return '';
  return `<div class="tw"><table><caption>${esc(caption)}</caption><thead><tr><th scope="col"></th>${metrics
    .map(([h, sub]) => `<th scope="col" class="n">${esc(h)}${sub ? `<small>${esc(sub)}</small>` : ''}</th>`)
    .join('')}</tr></thead><tbody>${groups
    .map((g) => `<tr><th scope="row">${esc(g.name)}</th>${metrics.map(([, , f]) => `<td class="n">${f(g.rows)}</td>`).join('')}</tr>`)
    .join('')}</tbody></table></div>`;
}

function table(caption, headers, body) {
  return `<div class="tw"><table><caption>${esc(caption)}</caption><thead><tr>${headers
    .map(([h, num]) => `<th scope="col"${num ? ' class="n"' : ''}>${esc(h)}</th>`)
    .join('')}</tr></thead><tbody>${body}</tbody></table></div>`;
}

function quotes(items, empty) {
  if (!items.length) return `<p class="hint">${esc(empty)}</p>`;
  return `<ul class="quotes">${items
    .map(({ text, lead, meta }) => `<li>${lead ? `<p class="qlead">${esc(lead)}</p>` : ''}<blockquote>${esc(text)}</blockquote><p class="meta">${meta.filter(Boolean).map(esc).join(' · ')}</p></li>`)
    .join('')}</ul>`;
}

const tile = (value, name, sub) => `<div class="tile"><span class="tv">${value}</span><span class="tn">${esc(name)}</span>${sub ? `<span class="ts">${esc(sub)}</span>` : ''}</div>`;

const period = (rows) => (rows.length ? `${dateFmt(rows[0].at)} a ${dateFmt(rows[rows.length - 1].at)}` : '—');

// ---------- part 1: the session questionnaire ----------

function formPart(rows, opts, source) {
  const intro = `<h2 class="part" id="questionario">Questionário da sessão</h2><p class="hint">Tabela ${FORM_TABLE}, ${esc(source)}.</p>`;
  if (rows == null) return `${intro}<p class="empty">A tabela ainda não existe no Supabase: rode supabase/${FORM_TABLE}.sql no SQL Editor.</p>`;
  if (!rows.length) return `${intro}<p class="empty">Nenhuma resposta${opts.desde || opts.ate ? ' no período escolhido' : ''}.</p>`;

  const people = [];
  const byKey = new Map();
  const keyOf = (r) => r.candidato.toLocaleLowerCase('pt-BR');
  for (const r of rows) {
    if (!byKey.has(keyOf(r))) {
      const p = { name: r.candidato, rows: [] };
      byKey.set(keyOf(r), p);
      people.push(p);
    }
    byKey.get(keyOf(r)).rows.push(r);
  }
  const width = Math.max(2, String(people.length).length);
  people.forEach((p, i) => (p.alias = opts.nomes ? p.name : `P${String(i + 1).padStart(width, '0')}`));
  const aliasOf = (r) => byKey.get(keyOf(r)).alias;

  const n = rows.length;
  const c = (x) => rows.filter((r) => r.conclusao === x).length;
  const scale = (k) => Q[k] || {};
  const sam = (k) => FORM_SAM[k] || { t: k, q: '', lo: '1', hi: '9' };
  const versions = [...new Set(rows.map((r) => r.versao_app).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'pt-BR', { numeric: true }));
  const forms = [...new Set(rows.map((r) => r.versao_form).filter(Boolean))].sort();
  const durations = finite(rows.map((r) => r.duracao_s));
  const one = (k) => (r) => [r[k]];
  const many = (k) => (r) => r[k];
  const versionOpts = [...versions.map((v) => [v, v]), [null, 'Fora do app']];
  const nums = (rs, k) => finite(rs.map((r) => r[k]));

  const names = opts.nomes
    ? '<p class="warn" role="note">Esta parte mostra os nomes dos participantes (dados pessoais, LGPD). Não compartilhe o relatório; apague-o ao fim do estudo.</p>'
    : '<p class="hint">Participantes aparecem como P01, P02… na ordem da primeira resposta. Use <code>--nomes</code> para ver os nomes.</p>';

  const tiles = `<div class="tiles">
    ${tile(String(n), 'Respostas', `${fmt(n / people.length)} por participante`)}
    ${tile(String(people.length), 'Participantes', `${people.filter((p) => p.rows.length > 1).length} com mais de uma sessão`)}
    ${tile(pct(c('sim'), n), 'Concluíram a tarefa', `${pct(c('parcial'), n)} em parte · ${pct(c('nao'), n)} não`)}
    ${tile(fmt(mean(nums(rows, 'facilidade'))), 'Facilidade média', 'de 1 (muito difícil) a 7 (muito fácil)')}
    ${tile(fmt(mean(nums(rows, 'foco'))), 'Foco médio', 'de 1 (atrapalhou) a 5 (ajudou)')}
    ${['valencia', 'alerta', 'dominancia'].map((k) => tile(fmt(mean(nums(rows, `sam_${k}`))), `SAM: ${sam(k).t.toLowerCase()}`, `de 1 (${sam(k).lo.toLowerCase()}) a 9 (${sam(k).hi.toLowerCase()})`)).join('')}
  </div>
  <p class="meta-line">${plural(n, 'resposta', 'respostas')} de ${period(rows)} · versões do app: ${versions.length ? versions.map(esc).join(', ') : '—'}${rows.some((r) => !r.versao_app) ? ' (e respostas fora do app)' : ''} · versões do formulário: ${forms.map(esc).join(', ') || '—'}${durations.length ? ` · tempo mediano no formulário: ${fmt(median(durations) / 60)} min` : ''}</p>`;

  const multi = 'Várias respostas por sessão: as porcentagens não somam 100%.';
  const session = `<h3>A sessão</h3><div class="grid">
    ${card(formTitle('objetivo', 'Objetivo'), '', bars(rows, one('objetivo'), formOpts('objetivo')))}
    ${card(formTitle('tipo_volume', 'Tipo de volume'), '', bars(rows, one('tipo_volume'), formOpts('tipo_volume')))}
    ${card(formTitle('recursos', 'Recursos usados'), multi, bars(rows, many('recursos'), formOpts('recursos')))}
    ${card(formTitle('dispositivo', 'Aparelho'), '', bars(rows, one('dispositivo'), formOpts('dispositivo')))}
  </div>`;

  const outcome = `<h3>Resultado e esforço</h3><div class="grid">
    ${card(formTitle('conclusao', 'Conclusão'), '', bars(rows, one('conclusao'), formOpts('conclusao')))}
    ${card(formTitle('facilidade', 'Facilidade'), 'Estilo SEQ (Single Ease Question).', columns(nums(rows, 'facilidade'), scale('facilidade').n || 7, scale('facilidade').lo || 'Muito difícil', scale('facilidade').hi || 'Muito fácil'))}
    ${card(formTitle('foco', 'Foco'), '', columns(nums(rows, 'foco'), scale('foco').n || 5, scale('foco').lo || '', scale('foco').hi || ''))}
    ${card(formTitle('problemas', 'Problemas'), multi, bars(rows, many('problemas'), formOpts('problemas')))}
  </div>`;

  const samSection = `<h3>Como se sentiram (SAM)</h3><div class="grid three">
    ${['valencia', 'alerta', 'dominancia'].map((k) => card(sam(k).t, sam(k).q, columns(nums(rows, `sam_${k}`), 9, sam(k).lo, sam(k).hi))).join('')}
  </div>`;

  const metrics = [
    ['Sessões', '', (rs) => rs.length],
    ['Concluiu', '', (rs) => pct(rs.filter((r) => r.conclusao === 'sim').length, rs.length)],
    ['Em parte', '', (rs) => pct(rs.filter((r) => r.conclusao === 'parcial').length, rs.length)],
    ['Facilidade', '1–7', (rs) => fmt(mean(nums(rs, 'facilidade')))],
    ['Foco', '1–5', (rs) => fmt(mean(nums(rs, 'foco')))],
    ['Valência', '1–9', (rs) => fmt(mean(nums(rs, 'sam_valencia')))],
    ['Alerta', '1–9', (rs) => fmt(mean(nums(rs, 'sam_alerta')))],
    ['Dominância', '1–9', (rs) => fmt(mean(nums(rs, 'sam_dominancia')))],
  ];
  const cross = `<h3>Cruzamentos</h3><p class="hint">Médias de cada grupo. Grupos com poucas sessões variam muito: leia junto com a coluna “Sessões”.</p>
    ${crossTable(rows, one('objetivo'), formOpts('objetivo'), 'Por objetivo da sessão', metrics)}
    ${crossTable(rows, one('tipo_volume'), formOpts('tipo_volume'), 'Por tipo de volume', metrics)}
    ${crossTable(rows, one('dispositivo'), formOpts('dispositivo'), 'Por aparelho', metrics)}
    ${crossTable(rows, one('versao_app'), versionOpts, 'Por versão do app', metrics)}
    ${crossTable(rows, many('problemas'), formOpts('problemas'), 'Por problema relatado (uma sessão entra em cada problema que marcou)', metrics)}`;

  const arrow = (a, b) => (a == null || b == null ? '—' : `${fmt(a, 0)} → ${fmt(b, 0)}`);
  const label = (k, v) => formOpts(k).find((o) => o[0] === v)?.[1] ?? v;
  const ppl = `<h3>Participantes</h3>${table(
    'Uma linha por participante, na ordem da primeira resposta. “1ª → última” compara a primeira e a última sessão.',
    [['Participante'], ['Sessões', 1], ['Período'], ['Aparelhos'], ['Concluiu', 1], ['Facilidade média', 1], ['Facilidade 1ª → última', 1], ['Valência 1ª → última', 1], ['Dominância média', 1]],
    people
      .map((p) => {
        const rs = p.rows;
        const [first, last] = [rs[0], rs[rs.length - 1]];
        const several = rs.length > 1;
        return `<tr><th scope="row">${esc(p.alias)}</th><td class="n">${rs.length}</td><td>${dateFmt(first.at)}${several ? ` – ${dateFmt(last.at)}` : ''}</td><td>${esc([...new Set(rs.map((r) => label('dispositivo', r.dispositivo)))].join(', '))}</td><td class="n">${pct(rs.filter((r) => r.conclusao === 'sim').length, rs.length)}</td><td class="n">${fmt(mean(nums(rs, 'facilidade')))}</td><td class="n">${several ? arrow(first.facilidade, last.facilidade) : '—'}</td><td class="n">${several ? arrow(first.sam_valencia, last.sam_valencia) : '—'}</td><td class="n">${fmt(mean(nums(rs, 'sam_dominancia')))}</td></tr>`;
      })
      .join(''),
  )}`;

  const ctx = (r) => [aliasOf(r), timeFmt(r.at), label('objetivo', r.objetivo), label('dispositivo', r.dispositivo)];
  const problems = rows.filter((r) => r.problema_texto);
  const comments = rows.filter((r) => r.comentario);
  const texts = `<h3>Relatos</h3><div class="grid">
    ${card(`O que atrapalhou (${problems.length})`, formTitle('problema_texto', ''), quotes(problems.map((r) => ({ text: r.problema_texto, meta: [...ctx(r), r.problemas.filter((v) => v !== 'nenhum').map((v) => label('problemas', v)).join(', ')] })), 'Nenhum relato escrito.'), true)}
    ${card(`Comentários (${comments.length})`, 'Comentário livre ao fim do formulário.', quotes(comments.map((r) => ({ text: r.comentario, meta: ctx(r) })), 'Nenhum comentário.'), true)}
  </div>`;

  return intro + names + tiles + session + outcome + samSection + cross + ppl + texts;
}

// ---------- part 2: the in-app ESM and SAM ----------

function appPart(rows, opts, source) {
  const intro = `<h2 class="part" id="app">Respostas no app (ESM e SAM)</h2><p class="hint">Tabela ${APP_TABLE}, ${esc(source)}. Participantes aparecem pelo código que o app gerou (como P-7K3Q).</p>`;
  if (rows == null) return `${intro}<p class="empty">A tabela ainda não existe no Supabase: rode supabase/${APP_TABLE}.sql no SQL Editor.</p>`;
  if (!rows.length) return `${intro}<p class="empty">Nenhuma resposta${opts.desde || opts.ate ? ' no período escolhido' : ''}.</p>`;

  const esm = rows.filter((r) => r.method === 'esm');
  const answered = esm.filter((r) => !r.skipped);
  const skipped = esm.filter((r) => r.skipped);
  const auto = esm.filter((r) => r.moment === 'auto');
  const sam = rows.filter((r) => r.method === 'sam');
  const before = sam.filter((r) => r.moment === 'antes');
  const after = sam.filter((r) => r.moment === 'depois');
  const people = [...new Set(rows.map((r) => r.participant))];
  const ease = (rs) => finite(rs.map((r) => r.a.ease));
  const dim = (rs, k) => finite(rs.map((r) => r.a[k]));
  const doneN = (rs, v) => rs.filter((r) => r.a.done === v).length;

  // Each participant's first "antes" against their last "depois".
  const pairs = people
    .map((p) => ({ p, b: before.find((r) => r.participant === p), a: after.filter((r) => r.participant === p).pop() }))
    .filter((x) => x.b && x.a);
  const delta = (k) => mean(finite(pairs.map((x) => Number(x.a.a[k]) - Number(x.b.a[k]))));

  const versions = [...new Set(rows.map((r) => r.version).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'pt-BR', { numeric: true }));
  const tiles = `<div class="tiles">
    ${tile(String(people.length), 'Participantes', `${pairs.length} com SAM antes e depois`)}
    ${tile(String(answered.length), 'ESM respondidos', `${skipped.length} “Agora não”${auto.length ? ` · ${pct(auto.filter((r) => r.skipped).length, auto.length)} das ofertas automáticas` : ''}`)}
    ${tile(pct(doneN(answered, 'sim'), answered.length), 'Concluíram (ESM)', `${pct(doneN(answered, 'parcial'), answered.length)} em parte · ${pct(doneN(answered, 'nao'), answered.length)} não`)}
    ${tile(fmt(mean(ease(answered))), 'Facilidade média (ESM)', 'de 1 (muito difícil) a 7 (muito fácil)')}
    ${tile(String(before.length), 'SAM antes', plural(new Set(before.map((r) => r.participant)).size, 'participante', 'participantes'))}
    ${tile(String(after.length), 'SAM depois', plural(new Set(after.map((r) => r.participant)).size, 'participante', 'participantes'))}
  </div>
  <p class="meta-line">${plural(rows.length, 'resposta', 'respostas')} de ${period(rows)} · versões do app: ${versions.map(esc).join(', ') || '—'}</p>`;

  const triggers = [['auto-ok', 'Oferecido pelo app, respondido'], ['auto-skip', 'Oferecido pelo app, “Agora não”'], ['manual-ok', 'Aberto em “◔ Como foi?”, respondido'], ['manual-skip', 'Aberto em “◔ Como foi?”, “Agora não”']];
  const esmSection = esm.length
    ? `<h3>ESM: durante o uso</h3><p class="hint">“Agora não” conta como oferta recusada e fica fora das médias.</p><div class="grid">
    ${card('Você conseguiu fazer o que queria?', plural(answered.length, 'resposta', 'respostas'), bars(answered, (r) => [r.a.done], APP.done))}
    ${card('Quão fácil foi?', 'Estilo SEQ (Single Ease Question).', columns(ease(answered), 7, 'Muito difícil', 'Muito fácil'))}
    ${card('O que atrapalhou?', '', bars(answered, (r) => [r.a.obstacle], APP.obstacle))}
    ${card('Como o ESM foi aberto', 'Todas as ofertas, respondidas ou não.', bars(esm, (r) => [`${r.moment}-${r.skipped ? 'skip' : 'ok'}`], triggers))}
  </div>`
    : '<h3>ESM: durante o uso</h3><p class="empty">Nenhum ESM ainda.</p>';

  const samCard = (k) => {
    const s = APP.sam[k];
    const d = delta(k);
    const change = pairs.length ? `<p class="stat">Mudança média (depois − antes): <b>${signed(d)}</b> em ${plural(pairs.length, 'participante', 'participantes')} com as duas medidas.</p>` : '';
    return card(s.t, s.q, `<p class="sub">Antes · ${before.length}</p>${columns(dim(before, k), 9, s.lo, s.hi)}<p class="sub">Depois · ${after.length}</p>${columns(dim(after, k), 9, s.lo, s.hi)}${change}`);
  };
  const samSection = sam.length
    ? `<h3>SAM: antes e depois</h3><p class="hint">Escalas de 1 a 9. “Antes” vem logo depois do consentimento ou do painel do estudo; “depois”, do painel.</p><div class="grid three">${['valence', 'arousal', 'dominance'].map(samCard).join('')}</div>`
    : '<h3>SAM: antes e depois</h3><p class="empty">Nenhum SAM ainda.</p>';

  const versionOpts = versions.map((v) => [v, v]);
  const context = `<h3>Onde estavam</h3><p class="hint">Todas as respostas, ESM e SAM.</p><div class="grid">
    ${card('Tela', '', bars(rows, (r) => [r.view], APP_OPTS.view))}
    ${card('Modelo do volume', '', bars(rows, (r) => [r.kind], APP_OPTS.kind))}
    ${card('Plataforma', '', bars(rows, (r) => [r.platform], APP_OPTS.platform))}
    ${card('Versão do app', '', bars(rows, (r) => [r.version], versionOpts))}
  </div>`;

  const metrics = [
    ['ESM', '', (rs) => rs.length],
    ['Concluiu', '', (rs) => pct(doneN(rs, 'sim'), rs.length)],
    ['Em parte', '', (rs) => pct(doneN(rs, 'parcial'), rs.length)],
    ['Facilidade', '1–7', (rs) => fmt(mean(ease(rs)))],
  ];
  const cross = answered.length
    ? `<h3>Cruzamentos (ESM respondidos)</h3><p class="hint">Grupos com poucas respostas variam muito: leia junto com a coluna “ESM”.</p>
    ${crossTable(answered, (r) => [r.a.obstacle], APP.obstacle, 'Por o que atrapalhou', metrics)}
    ${crossTable(answered, (r) => [r.platform], APP_OPTS.platform, 'Por plataforma', metrics)}
    ${crossTable(answered, (r) => [r.kind], APP_OPTS.kind, 'Por modelo do volume', metrics)}
    ${crossTable(answered, (r) => [r.version], versionOpts, 'Por versão do app', metrics)}`
    : '';

  const vad = (r) => (r ? ['valence', 'arousal', 'dominance'].map((k) => fmt(Number(r.a[k]), 0)).join(' · ') : '—');
  const ppl = `<h3>Participantes</h3>${table(
    'Uma linha por código, na ordem da primeira resposta. SAM em valência · alerta · dominância (primeiro “antes”, último “depois”).',
    [['Código'], ['Período'], ['Plataformas'], ['ESM respondidos', 1], ['“Agora não”', 1], ['Facilidade média', 1], ['SAM antes', 1], ['SAM depois', 1]],
    people
      .map((p) => {
        const rs = rows.filter((r) => r.participant === p);
        const e = rs.filter((r) => r.method === 'esm');
        const ok = e.filter((r) => !r.skipped);
        const plats = [...new Set(rs.map((r) => APP_OPTS.platform.find((o) => o[0] === r.platform)?.[1] ?? r.platform ?? '—'))];
        return `<tr><th scope="row">${esc(p)}</th><td>${dateFmt(rs[0].at)}${rs.length > 1 && dateFmt(rs[0].at) !== dateFmt(rs[rs.length - 1].at) ? ` – ${dateFmt(rs[rs.length - 1].at)}` : ''}</td><td>${esc(plats.join(', '))}</td><td class="n">${ok.length}</td><td class="n">${e.length - ok.length}</td><td class="n">${fmt(mean(ease(ok)))}</td><td class="n">${vad(before.find((r) => r.participant === p))}</td><td class="n">${vad(after.filter((r) => r.participant === p).pop())}</td></tr>`;
      })
      .join(''),
  )}`;

  const label = (list, v) => list.find((o) => o[0] === v)?.[1] ?? v;
  const said = answered.filter((r) => r.a.activity || r.a.comment);
  const texts = `<h3>Relatos</h3><div class="grid">${card(
    `O que estavam fazendo e comentários (${said.length})`,
    'Resposta livre do ESM: a atividade e, quando houver, o comentário.',
    quotes(
      said.map((r) => ({
        lead: r.a.activity ? `Fazendo: ${r.a.activity}` : '',
        text: r.a.comment || '',
        meta: [r.participant, timeFmt(r.at), `concluiu: ${String(label(APP.done, r.a.done) ?? '—').toLowerCase()}`, `facilidade ${r.a.ease ?? '—'}`, `atrapalhou: ${String(label(APP.obstacle, r.a.obstacle) ?? '—').toLowerCase()}`, label(APP_OPTS.platform, r.platform)],
      })),
      'Nenhuma resposta escrita.',
    ),
    true,
  )}</div>`;

  return intro + tiles + esmSection + samSection + context + cross + ppl + texts;
}

// ---------- the page ----------

function page(parts, generated, opts) {
  const filter = [opts.desde && `desde ${dateFmt(opts.desde)}`, opts.ate && `até ${dateFmt(opts.ate)}`].filter(Boolean).join(', ');
  const nav = parts.length > 1 ? `<nav class="toc">${parts.map((p) => `<a href="#${p.id}">${esc(p.title)}</a>`).join('')}</nav>` : '';
  return `<!doctype html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<link href="https://fonts.googleapis.com/css2?family=Instrument+Serif&family=Inter:wght@400;500;600&display=swap" rel="stylesheet">
<title>Relatório do estudo</title>
<style>
:root{color-scheme:light;--bg:#f6f4ef;--surface:#ffffff;--line:#e4e0d6;--grid:#ece9e1;--ink:#191919;--mut:#666666;--series:#257de0;--warn-bg:#fff3e0;--warn:#8a4b00}
@media (prefers-color-scheme:dark){:root:not([data-theme="light"]){color-scheme:dark;--bg:#111417;--surface:#191919;--line:#2e3236;--grid:#25292c;--ink:#efefef;--mut:#9c9c9c;--series:#338ced;--warn-bg:#3a2a12;--warn:#ffcf8a}}
:root[data-theme="dark"]{color-scheme:dark;--bg:#111417;--surface:#191919;--line:#2e3236;--grid:#25292c;--ink:#efefef;--mut:#9c9c9c;--series:#338ced;--warn-bg:#3a2a12;--warn:#ffcf8a}
*{box-sizing:border-box}
html{scroll-padding-top:16px}
body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.5 Inter,system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:1100px;margin:0 auto;padding:32px 16px 64px}
h1{font:400 40px/1.1 "Instrument Serif",Georgia,serif;margin:4px 0 8px}
h2.part{font:400 34px/1.15 "Instrument Serif",Georgia,serif;margin:56px 0 4px;padding-top:24px;border-top:2px solid var(--ink)}
h3{font:400 26px/1.2 "Instrument Serif",Georgia,serif;margin:36px 0 12px;padding-top:12px;border-top:1px solid var(--line)}
h4{font-size:15px;font-weight:600;margin:0 0 4px}
.kicker{margin:0;color:var(--mut);font-size:13px;letter-spacing:.06em;text-transform:uppercase}
.lead{margin:0 0 8px;font-size:16px}.hint,.meta-line{color:var(--mut);font-size:13px;margin:0 0 12px}
.toc{display:flex;flex-wrap:wrap;gap:8px;margin:12px 0 0}.toc a{color:var(--ink);background:var(--surface);border:1px solid var(--line);border-radius:999px;padding:8px 16px;text-decoration:none;font-weight:500;min-height:44px;display:inline-flex;align-items:center}
.warn{background:var(--warn-bg);color:var(--warn);padding:10px 14px;border-radius:10px;font-weight:500}
code{font-size:12px;background:var(--grid);padding:1px 5px;border-radius:4px}
.tiles{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:12px;margin:20px 0 12px}
.tile{background:var(--surface);border:1px solid var(--line);border-radius:14px;padding:16px;display:flex;flex-direction:column;gap:2px}
.tv{font-size:28px;font-weight:600;font-variant-numeric:tabular-nums;line-height:1.15}.tn{font-weight:500}.ts{color:var(--mut);font-size:12px}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,420px),1fr));gap:16px}
.grid.three{grid-template-columns:repeat(auto-fit,minmax(min(100%,300px),1fr))}
.card{background:var(--surface);border:1px solid var(--line);border-radius:14px;padding:18px;min-width:0}
.card.wide{grid-column:1/-1}
.sub{font-size:13px;font-weight:600;margin:16px 0 0}
.bars{display:flex;flex-direction:column;gap:6px;margin-top:8px}
.bar{display:grid;grid-template-columns:minmax(0,1.3fr) minmax(60px,1fr) 64px;gap:10px;align-items:center;min-height:24px}
.bl{font-size:13px;overflow-wrap:anywhere}
.bt{height:16px;border-left:1px solid var(--line)}.bt i{display:block;height:100%;background:var(--series);border-radius:0 4px 4px 0;min-width:0}
.bar:hover .bt i,.col:hover i{filter:brightness(1.15)}
.bv{text-align:right;font-variant-numeric:tabular-nums;font-weight:600;font-size:13px}.bv small{display:inline-block;width:3.2em;color:var(--mut);font-weight:400;margin-left:4px}
.cols{display:grid;grid-template-columns:repeat(var(--n),1fr);gap:2px;margin-top:12px;border-bottom:1px solid var(--line)}
.col{display:flex;flex-direction:column;align-items:center;min-width:0}
.cw{height:120px;width:100%;display:flex;flex-direction:column;justify-content:flex-end;align-items:center}
.cw i{display:block;width:min(24px,80%);background:var(--series);border-radius:4px 4px 0 0}
.cv{font-size:12px;font-weight:600;font-variant-numeric:tabular-nums;margin-bottom:2px}
.cl{font-size:12px;color:var(--mut);padding:4px 0 2px;margin-top:2px}
.cols+.ends{display:flex;justify-content:space-between;gap:8px;color:var(--mut);font-size:12px;margin-top:4px}
.stat{font-size:13px;margin:10px 0 0;font-variant-numeric:tabular-nums}
.tw{overflow-x:auto;background:var(--surface);border:1px solid var(--line);border-radius:14px;margin:0 0 16px}
table{border-collapse:collapse;width:100%;font-size:13px;font-variant-numeric:tabular-nums}
caption{text-align:left;padding:12px 14px 4px;font-weight:600}
th,td{padding:8px 14px;border-top:1px solid var(--grid);text-align:left;white-space:nowrap;vertical-align:top}
thead th{border-top:0;color:var(--mut);font-weight:500}thead small{display:block;font-size:11px}
tbody th{font-weight:500}.n{text-align:right}
.quotes{list-style:none;margin:8px 0 0;padding:0;display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,320px),1fr));gap:12px}
.quotes li{border-left:3px solid var(--line);padding:4px 0 4px 12px}
.qlead{margin:0 0 4px;font-size:13px;font-weight:600;overflow-wrap:anywhere}
blockquote{margin:0;font-size:14px;white-space:pre-wrap;overflow-wrap:anywhere}blockquote:empty{display:none}
.meta{color:var(--mut);font-size:12px;margin:4px 0 0}
.empty{background:var(--surface);border:1px dashed var(--line);border-radius:14px;padding:24px;color:var(--mut)}
@media print{body{background:#fff}.card,.tile,.tw{break-inside:avoid}h2,h3{break-after:avoid}.toc{display:none}}
</style>
</head>
<body><main>
<header><p class="kicker">Archivist · estudo de usabilidade</p><h1>Relatório do estudo</h1>
<p class="lead">${parts.map((p) => esc(p.summary)).join(' · ')}${filter ? ` (filtro: ${esc(filter)})` : ''}.</p>
<p class="hint">Gerado em ${timeFmt(generated)}.</p>${nav}</header>
${parts.map((p) => p.html).join('\n')}
</main></body></html>
`;
}

// ---------- run ----------

function open(file) {
  const cmd = process.platform === 'win32' ? 'cmd' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', file] : [file];
  spawn(cmd, args, { detached: true, stdio: 'ignore' }).on('error', () => {}).unref();
}

// Keeps valid rows in the chosen period, oldest first, and says how many were left out and why.
// undefined: the table wasn't read (no CSV for it); null: it doesn't exist in Supabase.
function prepare(raw, normalize, opts, what) {
  if (raw == null) return raw;
  const all = raw.map(normalize);
  const bad = all.filter((r) => !r.ok).length;
  if (bad) console.warn(`Aviso: ${bad} de ${all.length} linha(s) de ${what} ignorada(s) (sem data ou sem ${what === FORM_TABLE ? 'nome' : 'código ou método'}).`);
  return all
    .filter((r) => r.ok && (!opts.desde || r.at >= opts.desde) && (!opts.ate || r.at <= opts.ate))
    .sort((a, b) => a.at - b.at);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const raw = { [FORM_TABLE]: undefined, [APP_TABLE]: undefined };
  const source = {};
  if (opts.csv.length) {
    for (const f of opts.csv) {
      const file = path.resolve(f);
      if (!fs.existsSync(file)) fail(`Arquivo não encontrado: ${file}`);
      const { head, rows } = parseCsv(fs.readFileSync(file, 'utf8'));
      const t = csvTable(head, file);
      raw[t] = (raw[t] || []).concat(rows);
      source[t] = source[t] ? `${source[t]} e ${path.basename(file)}` : `arquivo ${path.basename(file)}`;
    }
  } else {
    const env = loadEnv();
    raw[FORM_TABLE] = await fetchTable(env, FORM_TABLE, '*', 'recebido_em');
    // auth_id isn't needed for the report, so it isn't read.
    raw[APP_TABLE] = await fetchTable(env, APP_TABLE, 'id,participant,method,moment,answers,context,created_at,received_at', 'created_at');
    if (raw[FORM_TABLE] == null && raw[APP_TABLE] == null) fail(`Nenhuma das tabelas do estudo existe no Supabase (${FORM_TABLE}, ${APP_TABLE}).`);
    source[FORM_TABLE] = source[APP_TABLE] = 'lida do Supabase';
  }

  const form = prepare(raw[FORM_TABLE], normalizeForm, opts, FORM_TABLE);
  const app = prepare(raw[APP_TABLE], normalizeApp, opts, APP_TABLE);
  const parts = [];
  if (form !== undefined) {
    const people = form ? new Set(form.map((r) => r.candidato.toLocaleLowerCase('pt-BR'))).size : 0;
    parts.push({ id: 'questionario', title: 'Questionário da sessão', html: formPart(form, opts, source[FORM_TABLE]), summary: form ? `Questionário: ${plural(form.length, 'resposta', 'respostas')} de ${plural(people, 'participante', 'participantes')}` : 'Questionário: tabela ainda não criada', n: form?.length || 0 });
  }
  if (app !== undefined) {
    const people = app ? new Set(app.map((r) => r.participant)).size : 0;
    parts.push({ id: 'app', title: 'Respostas no app (ESM e SAM)', html: appPart(app, opts, source[APP_TABLE]), summary: app ? `No app: ${plural(app.length, 'resposta', 'respostas')} de ${plural(people, 'participante', 'participantes')}` : 'No app: tabela ainda não criada', n: app?.length || 0 });
  }

  const today = new Date().toLocaleDateString('sv-SE'); // AAAA-MM-DD in local time
  const out = path.resolve(opts.saida || path.join(root, 'relatorios', `estudo-${today}.html`));
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, page(parts, new Date(), opts));

  for (const p of parts) console.log(`${p.summary}.`);
  if (parts.every((p) => !p.n)) console.warn('Aviso: o relatório saiu sem respostas.');
  console.log(`Relatório: ${out}`);
  if (opts.nomes && form?.length) console.log('Atenção: o relatório traz nomes (LGPD). Não o compartilhe.');
  if (opts.abrir) open(out);
}

main().catch((e) => fail(`Erro ao gerar o relatório: ${e.stack || e.message}`));
