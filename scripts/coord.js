#!/usr/bin/env node
// Coordenação entre sessões do Claude Code: registra quem editou cada arquivo por último e avisa
// as sessões para conversarem entre si (SendMessage). Arquivo sem reserva nunca é bloqueado.
// Reservas: no levantamento inicial a sessão reserva os arquivos/pastas da tarefa; quem reservou primeiro
// tem prioridade. Outra sessão não edita nem commita o que está reservado (o hook recusa) até o dono
// liberar ou ceder. A reserva some quando a sessão encerra ou fica inativa (TTL).
// Uso pelos hooks:  node coord.js <session-start|prompt|pre-edit|pre-bash|stop|session-end|waiting>  (JSON no stdin)
// Turno: prompt = trabalhando, stop = terminou, waiting (pedido de permissão ou pergunta) = esperando você.
// Fica em sessions[id].turn ('working' | 'done' | 'waiting') e turnAt; o painel usa quando a sessão está ociosa.
// Reservas:         node coord.js reservar <id> <caminho...>      (arquivos ou pastas; primeiro a reservar ganha)
//                   node coord.js liberar <id> [caminho...]       (sem caminho: libera todas as da sessão)
//                   node coord.js ceder <id> <caminho> <outro-id> (passa a reserva para outra sessão)
//                   node coord.js reservas                        (lista as reservas ativas)
// Uso manual:       node coord.js status
//                   node coord.js release <arquivo>      (esquece o registro de um arquivo)
//                   node coord.js release --all          (esquece todos)
//                   node coord.js serve [porta]          (painel ao vivo no navegador, padrão 4747)
//                   node coord.js painel [porta]         (sobe o painel se preciso e abre no navegador)
// Progresso:        node coord.js plano <id> [--min N] [--titulo "..."] "etapa 1" "etapa 2" ...
//                   node coord.js passo <id> [n]         (conclui a etapa n, ou a próxima pendente)
//                   node coord.js progresso [id]         (etapas e previsão de término)
// Ambiente:         COORD_DIR (estado, padrão ~/.claude/coord), COORD_TTL_MIN (30), COORD_TTL_WAIT_MIN (240),
//                   COORD_EDIT_MIN (15), COORD_REGRAS=0 (não injeta as regras no início da sessão)
const fs = require('fs');
const path = require('path');
const os = require('os');

// Estado compartilhado entre as sessões (o script pode estar no plugin; o estado fica sempre aqui).
const DIR = process.env.COORD_DIR || path.join(os.homedir(), '.claude', 'coord');
const STATE = path.join(DIR, 'state.json');
const MUTEX = path.join(DIR, '.mutex');
const SCRIPT = __filename.replace(/\\/g, '/');
const CMD = `node "${SCRIPT}"`;
const NOVA = `node "${path.join(__dirname, 'nova-sessao.js').replace(/\\/g, '/')}"`;
const minEnv = (nome, padrao) => {
  const v = Number(process.env[nome]);
  return (Number.isFinite(v) && v > 0 ? v : padrao) * 60 * 1000;
};
// Sessão sem atividade por mais que isso é considerada encerrada e sai dos registros.
const TTL_MS = minEnv('COORD_TTL_MIN', 30);
// Sessão parada esperando o usuário (pergunta, permissão) não perde as reservas tão cedo.
const TTL_WAIT_MS = minEnv('COORD_TTL_WAIT_MIN', 240);
// Arquivo editado há mais que isso sai do resumo "editando" mostrado às outras sessões.
const EDIT_RECENT_MS = minEnv('COORD_EDIT_MIN', 15);

// Windows e macOS (padrão) não diferenciam maiúsculas em caminhos.
const CASE_INSENSITIVE = process.platform === 'win32' || process.platform === 'darwin';
const norm = (p) => {
  const r = path.resolve(p).replace(/\\/g, '/');
  return CASE_INSENSITIVE ? r.toLowerCase() : r;
};
const short = (id) => String(id || '?').slice(0, 8);
const ago = (t) => {
  const m = Math.round((Date.now() - t) / 60000);
  return m < 1 ? 'agora' : `há ${m} min`;
};

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function withState(fn) {
  fs.mkdirSync(DIR, { recursive: true });
  const deadline = Date.now() + 10000;
  let meu = false; // só quem criou o .mutex o remove
  for (;;) {
    try {
      fs.mkdirSync(MUTEX);
      meu = true;
      break;
    } catch {
      try {
        // .mutex largado por um processo que morreu: depois de 30 s ninguém mais o segura.
        if (Date.now() - fs.statSync(MUTEX).mtimeMs > 30000) fs.rmdirSync(MUTEX);
      } catch {}
      if (Date.now() > deadline) break; // segue só lendo (sem gravar) em vez de travar a sessão
      sleep(25);
    }
  }
  try {
    let st = { sessions: {}, locks: {} };
    try {
      st = JSON.parse(fs.readFileSync(STATE, 'utf8'));
    } catch {}
    st.sessions ||= {};
    st.locks ||= {};
    st.claims ||= {};
    st.history ||= [];
    st.expired ||= {};
    prune(st);
    const out = fn(st);
    if (!meu) return out; // sem o mutex, gravar poderia apagar o que outra sessão acabou de gravar
    const tmp = STATE + '.' + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(st, null, 2));
    try {
      fs.renameSync(tmp, STATE);
    } catch {
      // Windows: o destino pode estar aberto por um instante (antivírus, leitura do painel); tenta de novo.
      sleep(50);
      fs.renameSync(tmp, STATE);
    }
    return out;
  } finally {
    if (meu) {
      try {
        fs.rmdirSync(MUTEX);
      } catch {}
    }
  }
}

function prune(st) {
  const now = Date.now();
  for (const [id, s] of Object.entries(st.sessions)) {
    const ttl = s.turn === 'waiting' ? TTL_WAIT_MS : TTL_MS;
    if (now - s.last <= ttl) continue;
    // Guarda as reservas que expiraram para avisar a sessão, se ela voltar.
    const perdidas = Object.values(st.claims).filter((c) => c.session === id).map((c) => c.display + (c.dir ? '/' : ''));
    if (perdidas.length) st.expired[id] = { paths: perdidas, at: now };
    delete st.sessions[id];
  }
  for (const [id, e] of Object.entries(st.expired)) {
    if (now - e.at > 24 * 3600000) delete st.expired[id];
  }
  for (const [f, l] of Object.entries(st.locks)) {
    if (!st.sessions[l.session]) delete st.locks[f];
  }
  for (const [f, c] of Object.entries(st.claims)) {
    if (!st.sessions[c.session]) delete st.claims[f];
  }
  st.history = st.history.filter((h) => now - h.ended < 24 * 3600000).slice(-10);
}

// Previsão: tempo por etapa × etapas restantes. O tempo por etapa mistura a estimativa inicial (--min)
// com o ritmo observado, pesando o ritmo pela fração já concluída. etaMs null = sem base para prever.
function progress(p, now = Date.now()) {
  const total = p.steps.length;
  const doneT = p.steps.filter((s) => s.done).map((s) => s.done);
  const done = doneT.length;
  const last = done ? Math.max(...doneT) : p.started;
  const est = p.estMin ? (p.estMin * 60000) / total : null;
  const obs = done ? (last - p.started) / done : null;
  const f = done / total;
  const perStep = est == null ? obs : obs == null ? est : (1 - f) * est + f * obs;
  const etaMs = done === total ? 0 : perStep == null ? null : Math.max(0, (total - done) * perStep - (now - last));
  const atual = p.steps.find((s) => !s.done);
  return {
    done, total, etaMs,
    pct: total ? Math.round((done / total) * 100) : 0,
    atual: atual ? atual.t : null,
    elapsed: (done === total ? last : now) - p.started,
  };
}

function fmtProgress(p, now = Date.now()) {
  const g = progress(p, now);
  const min = (ms) => `${Math.max(1, Math.round(ms / 60000))} min`;
  const hora = (ms) => new Date(now + ms).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
  let eta;
  if (g.done === g.total) eta = `concluída em ${min(g.elapsed)}`;
  else if (g.etaMs == null) eta = 'previsão após a 1ª etapa';
  else if (g.etaMs === 0) eta = 'passou da previsão';
  else eta = `termina em ~${min(g.etaMs)} (~${hora(g.etaMs)})`;
  return `${g.done}/${g.total} etapas (${g.pct}%) · ${eta}${g.atual ? ` · agora: ${g.atual}` : ''}`;
}

function findSession(st, id) {
  const ids = Object.keys(st.sessions).filter((k) => id && k.startsWith(id));
  return ids.length === 1 ? ids[0] : null;
}

// Reserva que cobre `key`: a do próprio arquivo ou a de uma pasta acima dele.
function claimCovering(st, key) {
  for (const [c, r] of Object.entries(st.claims)) {
    if (key === c || key.startsWith(c + '/')) return { key: c, ...r };
  }
  return null;
}

// Reserva de outra sessão que conflita com `key`: cobre o caminho ou fica dentro dele (pasta pedida).
function claimConflict(st, key, me) {
  for (const [c, r] of Object.entries(st.claims)) {
    if (r.session === me) continue;
    if (key === c || key.startsWith(c + '/') || c.startsWith(key + '/')) return { key: c, ...r };
  }
  return null;
}

function claimLine(st, c) {
  const s = st.sessions[c.session] || {};
  const t = s.plan?.titulo || s.task;
  return `${c.display}${c.dir ? '/' : ''} — sessão ${short(c.session)}${t ? ` ("${t}")` : ''}, desde ${ago(c.since)}`;
}

function touch(st, h) {
  const s = (st.sessions[h.session_id] ||= { started: Date.now(), task: '' });
  s.last = Date.now();
  if (h.cwd) s.cwd = h.cwd;
  return s;
}

function setTurn(s, turn) {
  s.turn = turn;
  s.turnAt = Date.now();
  return s;
}

// Outras sessões ativas: o texto para o contexto e uma chave sem horários, que só muda quando
// muda algo relevante (tarefa, reservas, arquivos em edição recente).
function others(st, me, { soComArquivos = false } = {}) {
  const now = Date.now();
  const lines = [];
  const chave = [];
  for (const [id, s] of Object.entries(st.sessions)) {
    if (id === me) continue;
    const files = Object.values(st.locks)
      .filter((l) => l.session === id && now - (l.last || l.since) < EDIT_RECENT_MS)
      .map((l) => l.display);
    const reservas = Object.values(st.claims)
      .filter((c) => c.session === id)
      .map((c) => c.display + (c.dir ? '/' : ''));
    if (soComArquivos && !files.length && !reservas.length) continue;
    chave.push([id, s.plan?.titulo || s.task || '', reservas.sort(), files.sort()]);
    lines.push(
      `- sessão ${short(id)} (ativa ${ago(s.last)}${s.cwd ? `, em ${s.cwd}` : ''})` +
        (s.plan?.titulo || s.task ? ` — tarefa: "${s.plan?.titulo || s.task}"` : '') +
        (reservas.length ? `\n  reservou (prioridade dela; não edite nem commite sem combinar): ${reservas.join(', ')}` : '') +
        (files.length ? `\n  editando: ${files.join(', ')}` : '')
    );
  }
  return { lines, chave: JSON.stringify(chave) };
}

// Aviso de reservas perdidas por inatividade; sai do estado depois de mostrado.
function avisoExpiradas(st, id) {
  const e = st.expired[id];
  if (!e) return null;
  delete st.expired[id];
  return (
    `[coord] As reservas desta sessão expiraram por inatividade e foram liberadas: ${e.paths.join(', ')}. ` +
    `Outra sessão pode ter mexido nelas: confira (git status/diff) e reserve de novo o que ainda for seu: ` +
    `${CMD} reservar ${short(id)} <caminho> ...`
  );
}

function regras(id) {
  if (process.env.COORD_REGRAS === '0') return '';
  return (
    `\nRegras do coord:` +
    `\n- Tarefa com 3+ etapas: registre o plano antes de começar (${CMD} plano ${id} --min <N> --titulo "<tarefa>" "etapa 1" ...) ` +
    `e marque cada etapa ao concluí-la (${CMD} passo ${id}), nunca em lote no fim.` +
    `\n- Tarefa que altera arquivos: reserve os caminhos antes da primeira edição, respeite reservas alheias ` +
    `(commite só o que é seu; sem git add -A/., nem commit -a quando houver reservas de outras sessões) e libere ao terminar.` +
    `\n- Parte independente e demorada em arquivos diferentes: pode abrir uma sessão paralela (máx. 2): ` +
    `${NOVA} --dir <projeto> --nome <nome> --tarefa-arquivo <arquivo> --origem ${id}. Detalhes na skill coord.`
  );
}

function emit(obj) {
  process.stdout.write(JSON.stringify(obj));
}

function readStdin() {
  try {
    return JSON.parse(fs.readFileSync(0, 'utf8') || '{}');
  } catch {
    return {};
  }
}

// Divide uma linha de comando em palavras, respeitando aspas simples e duplas.
function palavras(txt) {
  const out = [];
  for (const m of txt.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g)) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

// Caminho digitado pelo usuário/modelo -> absoluto. Entende ~ e, no Windows, o estilo Git Bash (/d/pasta).
function caminho(p, base = process.cwd()) {
  let s = String(p).replace(/^~(?=$|[\\/])/, os.homedir());
  if (process.platform === 'win32') {
    const m = s.match(/^\/([a-zA-Z])(\/.*)?$/);
    if (m) s = `${m[1].toUpperCase()}:${m[2] || '/'}`;
  }
  return path.resolve(base, s);
}

// Alvo de escrita usável? Pula variáveis, saídas nulas e descritores (&1).
const alvoValido = (a) => a && !/[$`]/.test(a) && !/^(\/dev\/|nul$|\$null$|&)/i.test(a);
// Parte fixa de um alvo com curinga (src/*.js -> src).
const semCuringa = (a) => {
  const i = a.search(/[*?[]/);
  return i < 0 ? a : path.dirname(a.slice(0, i) + 'x');
};

// Parâmetros de cmdlets do PowerShell que não recebem valor.
const PS_SWITCHES = new Set(['force', 'recurse', 'nonewline', 'append', 'whatif', 'confirm', 'passthru', 'noclobber', 'container']);
const PS_ESCRITA = /^(set-content|add-content|out-file|remove-item|move-item|copy-item|new-item|clear-content|rename-item|ri|rni|mi|cpi|ni|del|erase|rd|rmdir)$/;

// Lê o comando do Bash/PowerShell e devolve o que ele pode mudar em disco, seguindo `cd`/`Set-Location`/
// `pushd` e `git -C`: os `git add` e o `git commit` (com a pasta de cada um), os caminhos escritos por
// redirecionamento e comandos comuns (sed -i, rm, mv, cp, tee, touch, cmdlets) e os git que descartam
// mudanças (checkout/restore de caminhos, reset --hard, stash, clean). Heurística: não vê scripts.
function analisarComando(comando, cwd) {
  let dir = cwd;
  const adds = [];
  let commit = null;
  const escritas = []; // caminhos absolutos
  const gitDescarta = []; // { dir, modo: 'rastreados' | 'novos', paths: [] }
  for (const trecho of comando.split(/&&|\|\||[;\n|]/)) {
    const t = trecho.trim();
    if (!t) continue;
    // Redirecionamentos: > arq, >> arq, 2> arq.
    for (const m of t.matchAll(/(?:^|[^>&\d])\d?>>?\s*("[^"]+"|'[^']+'|[^\s;&|<>]+)/g)) {
      const a = m[1].replace(/^["']|["']$/g, '');
      if (alvoValido(a)) escritas.push(caminho(semCuringa(a), dir));
    }
    const p = palavras(t.replace(/\d?>>?\s*("[^"]+"|'[^']+'|[^\s;&|<>]+)/g, ' '));
    if (!p.length) continue;
    const c0 = p[0].toLowerCase().replace(/\.exe$/, '');
    const args = p.slice(1);
    const posicionais = args.filter((x) => !x.startsWith('-'));
    const add = (lista) => lista.filter(alvoValido).forEach((a) => escritas.push(caminho(semCuringa(a), dir)));
    if (c0 === 'cd' || c0 === 'set-location' || c0 === 'pushd' || c0 === 'sl' || c0 === 'chdir') {
      if (posicionais[0]) dir = caminho(posicionais[0], dir);
      continue;
    }
    if (c0 === 'sed' || c0 === 'perl') {
      if (args.some((x) => /^-[a-zA-Z]*i/.test(x) || x.startsWith('--in-place'))) {
        // sed -i 's/a/b/' arq...: o primeiro posicional é o script (ou o valor do -e).
        add(posicionais.slice(1));
      }
      continue;
    }
    if (['rm', 'unlink', 'touch', 'truncate', 'tee', 'mkdir', 'rmdir', 'shred', 'chmod'].includes(c0)) {
      add(c0 === 'chmod' ? posicionais.slice(1) : posicionais);
      continue;
    }
    if (c0 === 'mv' || c0 === 'move' || c0 === 'ren' || c0 === 'rename') {
      add(posicionais);
      continue;
    }
    if (c0 === 'cp' || c0 === 'copy' || c0 === 'install' || c0 === 'rsync') {
      add(posicionais.slice(-1));
      continue;
    }
    if (c0 === 'dd') {
      add(args.filter((x) => x.startsWith('of=')).map((x) => x.slice(3)));
      continue;
    }
    if (PS_ESCRITA.test(c0)) {
      const alvos = [];
      const soltos = [];
      for (let i = 0; i < args.length; i++) {
        const m = args[i].match(/^-(\w+)(?::(.*))?$/);
        if (!m) {
          soltos.push(args[i]);
          continue;
        }
        const nome = m[1].toLowerCase();
        if (PS_SWITCHES.has(nome)) continue;
        const valor = m[2] ?? args[++i];
        if (/^(path|literalpath|filepath|destination|lp|pspath)$/.test(nome) && valor) alvos.push(valor);
      }
      // Sem -Path: o 1º posicional é o caminho; em Move/Copy-Item o 2º é o destino.
      if (!alvos.length && soltos[0]) alvos.push(soltos[0]);
      if (/^(move-item|mi|copy-item|cpi|rename-item|rni)$/.test(c0) && soltos[1]) alvos.push(soltos[1]);
      if (/^(copy-item|cpi)$/.test(c0) && alvos.length > 1) alvos.shift(); // a origem da cópia não muda
      add(alvos.flatMap((a) => a.split(',')));
      continue;
    }
    const gi = p.findIndex((x) => /^git(\.exe)?$/i.test(x) || /[\\/]git(\.exe)?$/i.test(x));
    if (gi < 0) continue;
    let i = gi + 1;
    let gdir = dir;
    // Opções globais do git antes do subcomando (-C <dir>, -c chave=valor, --git-dir=...).
    while (i < p.length && p[i].startsWith('-')) {
      if (p[i] === '-C' && p[i + 1]) gdir = caminho(p[++i], gdir);
      else if (p[i] === '-c') i++;
      i++;
    }
    const sub = p[i];
    const resto = p.slice(i + 1);
    const sep = resto.indexOf('--');
    const depoisSep = sep >= 0 ? resto.slice(sep + 1) : [];
    const pathsGit = (lista) => lista.filter(alvoValido).map((a) => caminho(semCuringa(a), gdir));
    if (sub === 'add') adds.push({ dir: gdir, args: resto });
    else if (sub === 'commit') commit = { dir: gdir, args: resto };
    else if (sub === 'checkout' && sep >= 0) gitDescarta.push({ dir: gdir, paths: pathsGit(depoisSep) });
    else if (sub === 'checkout' && resto.some((x) => x === '-f' || x === '--force')) gitDescarta.push({ dir: gdir, modo: 'rastreados', paths: [] });
    else if (sub === 'restore') {
      const alvos = (sep >= 0 ? depoisSep : resto.filter((x) => !x.startsWith('-'))).filter((x) => x !== '.');
      // `restore --staged` sozinho só tira do stage: não perde trabalho.
      const soStage = resto.includes('--staged') && !resto.includes('--worktree') && !resto.includes('-W');
      if (!soStage) gitDescarta.push(alvos.length ? { dir: gdir, paths: pathsGit(alvos) } : { dir: gdir, modo: 'rastreados', paths: [] });
    } else if (sub === 'reset' && resto.includes('--hard')) gitDescarta.push({ dir: gdir, modo: 'rastreados', paths: [] });
    else if (sub === 'stash' && !['list', 'show', 'apply', 'pop', 'branch', 'drop', 'clear'].includes(resto[0])) {
      gitDescarta.push(depoisSep.length ? { dir: gdir, paths: pathsGit(depoisSep) } : { dir: gdir, modo: 'rastreados', paths: [] });
    } else if (sub === 'clean' && resto.some((x) => /^-[a-zA-Z]*f/.test(x) || x === '--force')) {
      const alvos = resto.filter((x) => !x.startsWith('-'));
      gitDescarta.push(alvos.length ? { dir: gdir, paths: pathsGit(alvos) } : { dir: gdir, modo: 'novos', paths: [] });
    }
  }
  return { adds, commit, escritas, gitDescarta };
}

// Importado (testes): só expõe as funções, sem rodar comando. __COORD_CLI: chamado por um atalho (ex.: ~/.claude/coord/coord.js).
const cmd = require.main === module || global.__COORD_CLI ? process.argv[2] : undefined;

if (cmd === 'status') {
  withState((st) => {
    const ids = Object.keys(st.sessions);
    if (!ids.length) return console.log('Nenhuma sessão ativa.');
    for (const id of ids) {
      const s = st.sessions[id];
      console.log(`sessão ${short(id)}  ativa ${ago(s.last)}  ${s.cwd || ''}${s.task ? `\n  tarefa: ${s.task}` : ''}`);
      if (s.plan) console.log(`  progresso: ${fmtProgress(s.plan)}`);
      for (const c of Object.values(st.claims).filter((c) => c.session === id)) {
        console.log(`  reservou ${c.display}${c.dir ? '/' : ''}  (desde ${ago(c.since)})`);
      }
      for (const l of Object.values(st.locks).filter((l) => l.session === id)) {
        console.log(`  editou ${l.display}  (${ago(l.last || l.since)})`);
      }
    }
  });
} else if (cmd === 'serve' || cmd === 'painel') {
  const port = Number(process.argv[3]) || 4747;
  const url = `http://127.0.0.1:${port}`;
  const abrir = () => {
    const { spawn } = require('child_process');
    const [bin, args] =
      process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
    spawn(bin, args, { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  };
  if (cmd === 'painel') {
    // Já está no ar? Só abre o navegador. Senão sobe o servidor em segundo plano e abre.
    const http = require('http');
    const req = http.get(`${url}/state`, (res) => {
      res.resume();
      abrir();
      console.log(`Painel de sessões: ${url}`);
    });
    req.on('error', () => {
      const { spawn } = require('child_process');
      spawn(process.execPath, [__filename, 'serve', String(port)], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
      setTimeout(() => {
        abrir();
        console.log(`Painel de sessões: ${url}`);
      }, 600);
    });
    req.setTimeout(1500, () => req.destroy(new Error('timeout')));
  } else {
    serve(port);
  }
} else if (cmd === 'plano' || cmd === 'passo' || cmd === 'progresso') {
  const args = process.argv.slice(3);
  const out = withState((st) => {
    if (cmd === 'progresso' && !args[0]) {
      const ls = Object.entries(st.sessions).filter(([, s]) => s.plan);
      if (!ls.length) return 'Nenhuma sessão com plano.';
      return ls.map(([id, s]) => `${short(id)}  ${s.plan.titulo || s.task || ''}\n  ${fmtProgress(s.plan)}`).join('\n');
    }
    const id = findSession(st, args[0]);
    if (!id) return `Sessão não encontrada (ou ambígua): ${args[0] || '(vazio)'}`;
    const s = st.sessions[id];
    s.last = Date.now();
    if (cmd === 'plano') {
      let estMin = null;
      let titulo = null;
      const steps = [];
      for (let i = 1; i < args.length; i++) {
        if (args[i] === '--min') estMin = Number(args[++i]) || null;
        else if (args[i] === '--titulo') titulo = args[++i];
        else steps.push(args[i]);
      }
      if (!steps.length) return 'Uso: plano <id> [--min N] [--titulo "..."] "etapa 1" "etapa 2" ...';
      // Replanejar a mesma tarefa mantém o início e as etapas já concluídas com o mesmo nome.
      // Título diferente ou nenhuma etapa em comum é tarefa nova: o relógio recomeça e nada vem marcado.
      const outroTitulo = titulo != null && s.plan?.titulo != null && titulo !== s.plan.titulo;
      const antes = new Map(outroTitulo ? [] : (s.plan?.steps || []).map((x) => [x.t, x.done]));
      const mesma = steps.some((t) => antes.has(t));
      s.plan = {
        started: (mesma && s.plan?.started) || Date.now(),
        estMin: estMin ?? (mesma ? s.plan?.estMin : null) ?? null,
        titulo: titulo ?? s.plan?.titulo ?? null,
        steps: steps.map((t) => ({ t, done: antes.get(t) || null })),
      };
    } else if (cmd === 'passo') {
      if (!s.plan) return 'Esta sessão ainda não tem plano. Use: plano <id> "etapa" ...';
      const n = Number(args[1]);
      const step = n ? s.plan.steps[n - 1] : s.plan.steps.find((x) => !x.done);
      if (!step) return 'Nenhuma etapa pendente.';
      step.done = Date.now();
    }
    if (!s.plan) return 'Esta sessão ainda não tem plano.';
    return s.plan.steps.map((x, i) => `  ${x.done ? '[x]' : '[ ]'} ${i + 1}. ${x.t}`).join('\n') + `\n${fmtProgress(s.plan)}`;
  });
  console.log(out);
} else if (cmd === 'tarefa') {
  const [idArg, ...txt] = process.argv.slice(3);
  console.log(
    withState((st) => {
      const id = findSession(st, idArg);
      if (!id || !txt.length) return 'Uso: tarefa <id> "<descrição curta da tarefa>"';
      Object.assign(st.sessions[id], { task: txt.join(' ').slice(0, 100), taskManual: true, last: Date.now() });
      return `Tarefa da sessão ${short(id)}: ${st.sessions[id].task}`;
    })
  );
} else if (cmd === 'reservar' || cmd === 'liberar' || cmd === 'ceder' || cmd === 'reservas') {
  const args = process.argv.slice(3);
  const out = withState((st) => {
    if (cmd === 'reservas') {
      const cs = Object.values(st.claims);
      return cs.length ? cs.map((c) => `- ${claimLine(st, c)}`).join('\n') : 'Nenhuma reserva ativa.';
    }
    const id = findSession(st, args[0]);
    if (!id) return `Sessão não encontrada (ou ambígua): ${args[0] || '(vazio)'}`;
    st.sessions[id].last = Date.now();
    delete st.expired[id];
    const caminhos = args.slice(1);

    if (cmd === 'reservar') {
      if (!caminhos.length) return 'Uso: reservar <id> <arquivo-ou-pasta> ...';
      const linhas = [];
      for (const c of caminhos) {
        const abs = caminho(c).replace(/[\\/]+$/, '');
        const key = norm(abs);
        const conflito = claimConflict(st, key, id);
        if (conflito) {
          linhas.push(
            `RECUSADA ${abs}: já reservado — ${claimLine(st, conflito)}. ` +
              `Combine com essa sessão (SendMessage) ou peça que ela libere ou ceda.`
          );
          continue;
        }
        let dir;
        try {
          dir = fs.statSync(abs).isDirectory();
        } catch {
          dir = /[\\/]$/.test(c); // caminho que ainda não existe: pasta só se terminar em barra
        }
        st.claims[key] ||= { session: id, since: Date.now(), display: abs, dir };
        linhas.push(`ok ${abs}${dir ? ' (pasta)' : ''}`);
      }
      return linhas.join('\n');
    }
    if (cmd === 'liberar') {
      const alvo = caminhos.length
        ? caminhos.map((c) => norm(caminho(c).replace(/[\\/]+$/, '')))
        : Object.keys(st.claims).filter((k) => st.claims[k].session === id);
      let n = 0;
      const avisos = [];
      for (const k of alvo) {
        if (st.claims[k]?.session === id) {
          delete st.claims[k];
          n++;
          continue;
        }
        const pai = claimCovering(st, k);
        if (pai && pai.session === id) {
          avisos.push(
            `${k} está dentro da pasta reservada ${pai.display}/: não dá para liberar só uma parte. ` +
              `Libere a pasta e reserve de novo o que quer manter, ou ceda a pasta.`
          );
        } else if (caminhos.length) avisos.push(`Esta sessão não tem reserva em ${k}.`);
      }
      return [`${n} reserva(s) liberada(s).`, ...avisos].join('\n');
    }
    // ceder <id> <caminho> <outro-id>
    const [c, outroArg] = caminhos;
    const outro = findSession(st, outroArg);
    if (!c || !outro) return 'Uso: ceder <id> <caminho> <outro-id> (a outra sessão precisa estar ativa)';
    const key = norm(caminho(c).replace(/[\\/]+$/, ''));
    if (st.claims[key]?.session !== id) return `Esta sessão não reservou ${c}.`;
    st.claims[key] = { ...st.claims[key], session: outro, since: Date.now() };
    return `Reserva de ${c} passada para a sessão ${short(outro)}.`;
  });
  console.log(out);
} else if (cmd === 'release') {
  const arg = process.argv[3];
  withState((st) => {
    if (arg === '--all') {
      const n = Object.keys(st.locks).length;
      st.locks = {};
      console.log(`${n} registro(s) removido(s).`);
    } else if (arg) {
      const k = norm(arg);
      console.log(st.locks[k] ? (delete st.locks[k], `Removido: ${arg}`) : `Sem registro: ${arg}`);
    } else {
      console.log('Uso: release <arquivo> | release --all');
    }
  });
} else if (cmd && !['session-start', 'prompt', 'pre-edit', 'pre-bash', 'stop', 'waiting', 'session-end'].includes(cmd)) {
  console.log(`Comando desconhecido: ${cmd}. Veja o topo de ${SCRIPT}.`);
  process.exitCode = 1;
} else if (cmd) {
  hook(cmd, readStdin());
}

function hook(cmd, h) {
  if (!h.session_id) return;
  const me = h.session_id;

  if (cmd === 'session-start') {
    const { ctx } = withState((st) => {
      const s = touch(st, h);
      const o = others(st, me);
      s.ctxKey = others(st, me, { soComArquivos: true }).chave; // o prompt seguinte só repete se mudar
      const aviso = avisoExpiradas(st, me);
      let ctx =
        `[coord] Esta sessão é ${short(me)}. Comando do coord: ${CMD} (abaixo, "coord.js"). No levantamento inicial ` +
        `de cada tarefa, reserve os arquivos e pastas que ela vai mexer: ${CMD} reservar ${short(me)} <caminho> ... ` +
        `Quem reservou primeiro tem prioridade: outra sessão não edita nem commita o que está reservado (o hook recusa) ` +
        `até a dona liberar ou ceder. Arquivo sem reserva não é bloqueado: antes de editar um que outra sessão está ` +
        `editando, encontre-a com ListAgents e combine com SendMessage; ao receber uma mensagem de outra sessão, ` +
        `responda. Releia o arquivo antes de editar. Ao terminar a tarefa, libere as reservas ` +
        `(coord.js liberar ${short(me)}). Ver estado: coord.js status` +
        regras(short(me));
      if (aviso) ctx += `\n${aviso}`;
      if (o.lines.length) ctx += `\nOutras sessões ativas agora:\n${o.lines.join('\n')}`;
      return { ctx };
    });
    emit({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: ctx } });
  } else if (cmd === 'prompt') {
    const partes = withState((st) => {
      const s = touch(st, h);
      setTurn(s, 'working');
      const p = String(h.prompt || '').replace(/\s+/g, ' ').trim();
      // Avisos automáticos (<task-notification>, <cross-session-message>...) não são a tarefa da sessão.
      // Respostas curtas ("sim", "ok, pode") não viram a tarefa; `coord.js tarefa` define à mão.
      if (p && !p.startsWith('/') && !p.startsWith('<') && !s.taskManual && (!s.task || p.length >= 25)) s.task = p.slice(0, 100);
      const out = [];
      const aviso = avisoExpiradas(st, me);
      if (aviso) out.push(aviso);
      // Só reenvia o resumo das outras sessões quando ele mudou desde o último enviado a esta sessão.
      const o = others(st, me, { soComArquivos: true });
      if (o.chave !== s.ctxKey) {
        s.ctxKey = o.chave;
        if (o.lines.length) {
          out.push(
            `[coord] Reservas e arquivos de outras sessões (o reservado tem prioridade da dona; se precisar dele, combine via SendMessage):\n` +
              o.lines.join('\n')
          );
        } else if (o.chave !== '[]' || s.ctxAviso) {
          out.push('[coord] Nenhuma outra sessão tem reservas ou edições recentes agora.');
        }
        s.ctxAviso = o.lines.length > 0;
      }
      return out;
    });
    if (partes.length) {
      emit({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: partes.join('\n') } });
    }
  } else if (cmd === 'pre-edit') {
    const ti = h.tool_input || {};
    const file = ti.file_path || ti.notebook_path;
    if (!file) return;
    const key = norm(file);
    // Reservado por outra sessão: recusa, porque quem reservou primeiro tem prioridade.
    // Sem reserva, não bloqueia: só passa o registro para esta sessão e avisa se outra estava editando.
    const r = withState((st) => {
      touch(st, h);
      const c = claimCovering(st, key);
      if (c && c.session !== me) return { reservado: claimLine(st, c) };
      const l = st.locks[key];
      const prev = l && l.session !== me ? l : null;
      const agora = Date.now();
      st.locks[key] = { session: me, since: l && !prev ? l.since : agora, last: agora, display: file };
      if (!prev) return {};
      const s = st.sessions[prev.session] || {};
      return { outra: { id: prev.session, when: prev.last || prev.since, task: s.task, last: s.last, cwd: s.cwd } };
    });
    if (r.reservado) {
      emit({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason:
            `[coord] ${file} está reservado por outra sessão, que tem prioridade nele: ${r.reservado}. ` +
            `Encontre-a com ListAgents e combine com SendMessage: peça que ela faça a mudança, libere ` +
            `(coord.js liberar) ou ceda a reserva (coord.js ceder). Enquanto isso, siga com outra parte da tarefa.`,
        },
      });
    } else if (r.outra) {
      const o = r.outra;
      emit({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          additionalContext:
            `[coord] A sessão ${short(o.id)}${o.cwd ? ` (em ${o.cwd})` : ''} editou ${file} ${ago(o.when)}` +
            `${o.task ? `, tarefa: "${o.task}"` : ''}; última atividade ${ago(o.last)}. A edição não foi bloqueada. ` +
            `Se ainda não combinou com ela, encontre-a com ListAgents e mande um SendMessage dizendo o que vai mudar ` +
            `neste arquivo, e releia o arquivo antes de editar de novo.`,
        },
      });
    }
  } else if (cmd === 'pre-bash') {
    // Comando do Bash/PowerShell que muda arquivo reservado por outra sessão: recusa. Cobre commit (o dono
    // da reserva commita o que é dele), escrita pelo shell (>, sed -i, rm, mv, cmdlets...) e git que
    // descarta mudanças (checkout/restore de caminhos, reset --hard, stash, clean).
    const comando = String((h.tool_input || {}).command || '');
    const { adds, commit, escritas, gitDescarta } = analisarComando(comando, h.cwd || process.cwd());
    if (!commit && !escritas.length && !gitDescarta.length) return;
    const { execFileSync } = require('child_process');
    const git = (dir, ...a) => {
      try {
        return execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      } catch {
        return '';
      }
    };
    const linhas = (txt) => txt.split('\n').map((l) => l.trimEnd()).filter(Boolean);
    const raizDe = (dir) => git(dir, 'rev-parse', '--show-toplevel').trim();
    // status --porcelain: "XY caminho" ou "XY antigo -> novo"; "??" = não rastreado.
    const status = (raiz, filtro) =>
      linhas(git(raiz, 'status', '--porcelain'))
        .filter(filtro)
        .map((l) => path.join(raiz, l.slice(3).replace(/^.* -> /, '').replace(/^"|"$/g, '')));
    const rastreados = (raiz) => status(raiz, (l) => !l.startsWith('??'));
    const novos = (raiz) => status(raiz, (l) => l.startsWith('??'));

    const noCommit = new Set();
    if (commit) {
      const raiz = raizDe(commit.dir);
      if (raiz) {
        linhas(git(raiz, 'diff', '--cached', '--name-only')).forEach((f) => noCommit.add(path.join(raiz, f)));
        // O mesmo comando pode adicionar arquivos antes do commit (git add ... && git commit, commit -a).
        for (const a of adds) {
          const ops = a.args.filter((x) => x.startsWith('-'));
          const alvos = a.args.filter((x) => !x.startsWith('-'));
          if (ops.some((x) => x === '-A' || x === '--all') || alvos.includes('.') || alvos.includes(':/')) {
            [...rastreados(raiz), ...novos(raiz)].forEach((f) => noCommit.add(f));
          } else if (ops.some((x) => x === '-u' || x === '--update')) rastreados(raiz).forEach((f) => noCommit.add(f));
          for (const alvo of alvos) noCommit.add(caminho(alvo, a.dir));
        }
        if (commit.args.some((x) => x === '--all' || /^-[a-zA-Z]*a[a-zA-Z]*$/.test(x))) rastreados(raiz).forEach((f) => noCommit.add(f));
        // Caminhos passados ao próprio commit (git commit arq -m x, git commit -m x -- arq) também entram.
        const comValor = new Set(['-m', '-F', '-C', '-c', '-t', '--message', '--file', '--author', '--date', '--template', '--cleanup', '--fixup', '--squash', '--reuse-message', '--reedit-message', '--trailer']);
        for (let i = 0; i < commit.args.length; i++) {
          const x = commit.args[i];
          if (x === '--') {
            commit.args.slice(i + 1).forEach((y) => noCommit.add(caminho(y, commit.dir)));
            break;
          }
          if (comValor.has(x)) i++;
          else if (!x.startsWith('-')) noCommit.add(caminho(x, commit.dir));
        }
      }
    }
    const descartados = new Set();
    for (const g of gitDescarta) {
      g.paths.forEach((p) => descartados.add(p));
      if (g.modo) {
        const raiz = raizDe(g.dir);
        if (raiz) (g.modo === 'novos' ? novos(raiz) : rastreados(raiz)).forEach((f) => descartados.add(f));
      }
    }

    const bloqueios = withState((st) => {
      touch(st, h);
      const ver = (lista) => {
        const out = [];
        for (const f of lista) {
          const c = claimConflict(st, norm(f), me);
          if (c) out.push(c.key === norm(f) ? claimLine(st, c) : `${f}, ligado a ${claimLine(st, c)}`);
        }
        return [...new Set(out)];
      };
      return { commit: ver(noCommit), escrita: ver(escritas), descarte: ver(descartados) };
    });
    const partes = [];
    if (bloqueios.commit.length) {
      partes.push(
        `O commit inclui arquivos reservados por outra sessão, que tem prioridade no commit deles:\n` +
          bloqueios.commit.map((b) => `- ${b}`).join('\n') +
          `\nTire-os do commit (git restore --staged <arquivo>; não use git add -A nem commit -a) e commite só o que é seu.`
      );
    }
    if (bloqueios.escrita.length) {
      partes.push(`O comando escreve, move ou apaga caminhos reservados por outra sessão:\n` + bloqueios.escrita.map((b) => `- ${b}`).join('\n'));
    }
    if (bloqueios.descarte.length) {
      partes.push(
        `O comando git descarta mudanças em caminhos reservados por outra sessão (o trabalho dela se perderia):\n` +
          bloqueios.descarte.map((b) => `- ${b}`).join('\n') +
          `\nLimite o comando aos seus arquivos (git restore -- <arquivo>, git stash push -- <arquivo>).`
      );
    }
    if (partes.length) {
      emit({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'deny',
          permissionDecisionReason:
            `[coord] ${partes.join('\n')}\nSe precisar desses caminhos, combine com a sessão dona via SendMessage ` +
            `(ela faz a mudança, libera ou cede a reserva).`,
        },
      });
    }
  } else if (cmd === 'stop') {
    withState((st) => {
      const s = touch(st, h);
      // Terminou o turno; se a última mensagem termina numa pergunta, a sessão espera uma resposta
      const last = String(h.last_assistant_message || '').trim();
      setTurn(s, last.endsWith('?') ? 'waiting' : 'done');
    });
  } else if (cmd === 'waiting') {
    // Notification (permissão ou pergunta) ou PreToolUse do AskUserQuestion. O aviso de ociosidade
    // (idle_prompt) chega depois do Stop e não muda nada
    const tipo = h.notification_type || '';
    if (h.hook_event_name === 'Notification' && tipo !== 'permission_prompt' && tipo !== 'elicitation_dialog') return;
    withState((st) => void setTurn(touch(st, h), 'waiting'));
  } else if (cmd === 'session-end') {
    withState((st) => {
      const s = st.sessions[me];
      if (s && s.plan) st.history.push({ id: me, task: s.task, cwd: s.cwd, plan: s.plan, ended: Date.now() });
      delete st.sessions[me];
      delete st.expired[me];
      for (const [f, l] of Object.entries(st.locks)) if (l.session === me) delete st.locks[f];
      for (const [f, c] of Object.entries(st.claims)) if (c.session === me) delete st.claims[f];
    });
  }
}

// Painel ao vivo em http://127.0.0.1:<porta> (padrão 4747)
function serve(port) {
  const http = require('http');
  const html = path.join(__dirname, 'painel.html');
  const snapshot = () =>
    withState((orig) => {
      const st = structuredClone(orig); // a previsão vai só na resposta, não no state.json
      const now = Date.now();
      for (const s of Object.values(st.sessions)) if (s.plan) s.progress = progress(s.plan, now);
      for (const h of st.history) h.progress = progress(h.plan, now);
      return { now, ttlMs: TTL_MS, sessions: st.sessions, locks: st.locks, claims: st.claims, history: st.history };
    });
  // Aba Agentes: sessões do Agent View (`claude agents --json --all`), completadas com o arquivo de
  // estado de cada sessão em segundo plano (~/.claude/jobs/<id>/state.json: agente, resumo, tokens) e
  // com a definição do agente em .claude/agents/<nome>.md (modelo, esforço). O formato do jobs/ não é
  // público e pode mudar: tudo o que vem dele é opcional e o painel funciona sem.
  const { execFile } = require('child_process');
  const lerJson = (f) => {
    try {
      return JSON.parse(fs.readFileSync(f, 'utf8'));
    } catch {
      return null;
    }
  };
  const lerAgente = (arq) => {
    let txt;
    try {
      txt = fs.readFileSync(arq, 'utf8');
    } catch {
      return null;
    }
    const m = txt.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!m) return null;
    const def = {};
    for (const linha of m[1].split(/\r?\n/)) {
      const kv = linha.match(/^(\w+):\s*(.*)$/);
      if (kv) def[kv[1]] = kv[2].trim();
    }
    return def.name ? { nome: def.name, modelo: def.model || 'inherit', esforco: def.effort || null, descricao: def.description || '', cor: def.color || null } : null;
  };
  const elencoDe = (cwd) => {
    const out = {};
    const doUsuario = path.join(os.homedir(), '.claude', 'agents');
    for (const dir of [doUsuario, cwd && path.join(cwd, '.claude', 'agents')]) {
      if (!dir) continue;
      let arqs = [];
      try {
        arqs = fs.readdirSync(dir).filter((f) => f.endsWith('.md'));
      } catch {}
      for (const f of arqs) {
        const a = lerAgente(path.join(dir, f));
        if (a) out[a.nome] = { ...a, origem: dir === doUsuario ? 'usuário' : 'projeto' };
      }
    }
    return out;
  };
  const flag = (flags, nome) => {
    const i = (flags || []).indexOf(nome);
    return i >= 0 ? flags[i + 1] : null;
  };
  let agCache = { at: 0, data: null, pend: null };
  const listarAgentes = () => {
    if (agCache.data && Date.now() - agCache.at < 2500) return Promise.resolve(agCache.data);
    if (agCache.pend) return agCache.pend;
    agCache.pend = new Promise((resolve) => {
      execFile('claude', ['agents', '--json', '--all'], { timeout: 15000, windowsHide: true, shell: process.platform === 'win32' }, (err, stdout) => {
        let lista = null;
        let erro = null;
        try {
          lista = JSON.parse(stdout);
        } catch {
          erro = err ? String(err.message || err).split('\n')[0] : 'saída inesperada de claude agents --json';
        }
        const coord = snapshot();
        const elencos = {};
        const sessoes = (lista || []).map((s) => {
          const job = s.id ? lerJson(path.join(os.homedir(), '.claude', 'jobs', s.id, 'state.json')) : null;
          const cwd = s.cwd || job?.cwd || '';
          if (!elencos[cwd]) elencos[cwd] = elencoDe(cwd);
          const agente = job?.template || flag(job?.respawnFlags, '--agent') || null;
          const def = agente ? elencos[cwd][agente] : null;
          const c = coord.sessions[s.sessionId];
          const out = job?.output;
          return {
            id: s.id || short(s.sessionId),
            sessionId: s.sessionId,
            nome: s.name || job?.name || '',
            tipo: s.kind,
            estado: s.state || job?.state || s.status || 'desconhecido',
            status: s.status,
            turno: c?.turn || null,
            cwd,
            inicio: s.startedAt || (job?.createdAt ? Date.parse(job.createdAt) : null),
            atualizado: job?.updatedAt ? Date.parse(job.updatedAt) : null,
            agente,
            modelo: flag(job?.respawnFlags, '--model') || def?.modelo || null,
            esforco: flag(job?.respawnFlags, '--effort') || def?.esforco || null,
            detalhe: job?.detail || c?.plan?.titulo || c?.task || '',
            pedido: job?.intent || '',
            resultado: typeof out === 'string' ? out : out?.result || null,
            tokens: typeof job?.tokens === 'number' ? job.tokens : null,
            plano: c?.plan ? { titulo: c.plan.titulo, ...c.progress } : null,
            reservas: Object.values(coord.claims || {}).filter((r) => r.session === s.sessionId).map((r) => r.display),
          };
        });
        agCache = { at: Date.now(), data: { now: Date.now(), erro, sessoes, elencos }, pend: null };
        resolve(agCache.data);
      });
    });
    return agCache.pend;
  };
  // Só atende quem fala com 127.0.0.1/localhost nesta porta (barra DNS rebinding) e só aceita POST
  // vindo do próprio painel (barra outro site apagando reservas pelo navegador).
  const hostsOk = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  const origemOk = (o) => !o || o === `http://127.0.0.1:${port}` || o === `http://localhost:${port}`;
  http
    .createServer((req, res) => {
      const url = new URL(req.url, 'http://x');
      const json = (code, body) => {
        res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(JSON.stringify(body));
      };
      if (!hostsOk.has(String(req.headers.host || '').toLowerCase())) return json(403, { erro: 'host não permitido' });
      if (req.method !== 'GET' && (!origemOk(req.headers.origin) || req.headers['sec-fetch-site'] === 'cross-site')) {
        return json(403, { erro: 'origem não permitida' });
      }
      if (url.pathname === '/state') return json(200, snapshot());
      if (url.pathname === '/agents') {
        listarAgentes().then((d) => json(200, d), (e) => json(500, { erro: String(e) }));
        return;
      }
      if (url.pathname === '/release-claim' && req.method === 'POST') {
        const file = url.searchParams.get('file');
        withState((st) => {
          if (file) delete st.claims[norm(file)];
        });
        return json(200, snapshot());
      }
      if (url.pathname === '/release' && req.method === 'POST') {
        const file = url.searchParams.get('file');
        const all = url.searchParams.get('all') === '1';
        withState((st) => {
          if (all) st.locks = {};
          else if (file) delete st.locks[norm(file)];
        });
        return json(200, snapshot());
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'x-frame-options': 'DENY' });
      fs.createReadStream(html).pipe(res);
    })
    .listen(port, '127.0.0.1', () => console.log(`Painel de sessões: http://127.0.0.1:${port}`));
}

module.exports = { analisarComando, caminho, palavras, claimConflict, claimCovering, progress, norm };
