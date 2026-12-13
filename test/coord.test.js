const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync, execFileSync } = require('child_process');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'coord.js');
const { analisarComando, caminho, palavras, tituloAba } = require(SCRIPT);

function ambiente(extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coord-test-'));
  const env = { ...process.env, COORD_DIR: dir, TERMO_PTY: '', ...extra };
  const run = (args, stdin) => {
    const r = spawnSync(process.execPath, [SCRIPT, ...args], { env, input: stdin ? JSON.stringify(stdin) : '', encoding: 'utf8' });
    return r.stdout;
  };
  const hook = (nome, h) => {
    const out = run([nome], h);
    return out ? JSON.parse(out) : null;
  };
  return { dir, env, run, hook };
}

const A = 'aaaaaaaa-1111-1111-1111-111111111111';
const B = 'bbbbbbbb-2222-2222-2222-222222222222';

test('palavras respeita aspas', () => {
  assert.deepStrictEqual(palavras(`git add "a b.txt" 'c d' e`), ['git', 'add', 'a b.txt', 'c d', 'e']);
});

test('analisarComando segue cd, git -C e add', () => {
  const base = path.resolve('/base');
  const r = analisarComando('cd sub && git add "x y.txt" && git -C ../outro commit -m "msg"', base);
  assert.strictEqual(r.adds[0].dir, path.resolve(base, 'sub'));
  assert.deepStrictEqual(r.adds[0].args, ['x y.txt']);
  assert.strictEqual(r.commit.dir, path.resolve(base, 'outro'));
  assert.strictEqual(analisarComando('git status', base).commit, null);
});

test('reserva: primeiro ganha, pasta conflita com arquivo dentro', () => {
  const { run, hook, dir } = ambiente();
  hook('session-start', { session_id: A, cwd: dir });
  hook('session-start', { session_id: B, cwd: dir });
  const pasta = path.join(dir, 'src');
  fs.mkdirSync(pasta);
  assert.match(run(['reservar', 'aaaaaaaa', pasta]), /^ok .*\(pasta\)/);
  assert.match(run(['reservar', 'bbbbbbbb', path.join(pasta, 'a.js')]), /RECUSADA/);
  assert.match(run(['reservar', 'bbbbbbbb', dir]), /RECUSADA/);
  assert.match(run(['liberar', 'aaaaaaaa']), /1 reserva/);
  assert.match(run(['reservar', 'bbbbbbbb', path.join(pasta, 'a.js')]), /^ok/);
});

test('pre-edit recusa arquivo reservado por outra sessão e avisa edição alheia', () => {
  const { run, hook, dir } = ambiente();
  hook('session-start', { session_id: A, cwd: dir });
  hook('session-start', { session_id: B, cwd: dir });
  const f = path.join(dir, 'x.txt');
  run(['reservar', 'aaaaaaaa', f]);
  const negado = hook('pre-edit', { session_id: B, tool_input: { file_path: f } });
  assert.strictEqual(negado.hookSpecificOutput.permissionDecision, 'deny');
  const dona = hook('pre-edit', { session_id: A, tool_input: { file_path: f } });
  assert.strictEqual(dona?.hookSpecificOutput.permissionDecision, undefined);
  assert.match(dona.hookSpecificOutput.additionalContext, /bbbbbbbb quer editar/);
  const g = path.join(dir, 'livre.txt');
  hook('pre-edit', { session_id: A, tool_input: { file_path: g } });
  const aviso = hook('pre-edit', { session_id: B, tool_input: { file_path: g } });
  assert.match(aviso.hookSpecificOutput.additionalContext, /editou/);
  assert.strictEqual(aviso.hookSpecificOutput.permissionDecision, undefined);
});

test('prompt só reenvia o resumo quando muda', () => {
  const { run, hook, dir } = ambiente();
  hook('session-start', { session_id: A, cwd: dir });
  hook('session-start', { session_id: B, cwd: dir });
  assert.strictEqual(hook('prompt', { session_id: B, prompt: 'oi' }), null);
  run(['reservar', 'aaaaaaaa', path.join(dir, 'a.txt')]);
  const p1 = hook('prompt', { session_id: B, prompt: 'de novo' });
  assert.match(p1.hookSpecificOutput.additionalContext, /reservou/);
  assert.strictEqual(hook('prompt', { session_id: B, prompt: 'mais uma' }), null);
  run(['liberar', 'aaaaaaaa']);
  const p2 = hook('prompt', { session_id: B, prompt: 'e agora' });
  assert.match(p2.hookSpecificOutput.additionalContext, /Nenhuma outra sessão/);
});

test('reservas expiradas são avisadas quando a sessão volta', () => {
  const { run, hook, dir, env } = ambiente();
  hook('session-start', { session_id: A, cwd: dir });
  run(['reservar', 'aaaaaaaa', path.join(dir, 'a.txt')]);
  // Envelhece a sessão no estado.
  const st = JSON.parse(fs.readFileSync(path.join(env.COORD_DIR, 'state.json'), 'utf8'));
  st.sessions[A].last -= 31 * 60000;
  fs.writeFileSync(path.join(env.COORD_DIR, 'state.json'), JSON.stringify(st));
  const p = hook('prompt', { session_id: A, prompt: 'voltei' });
  assert.match(p.hookSpecificOutput.additionalContext, /expiraram/);
  assert.strictEqual(hook('prompt', { session_id: A, prompt: 'de novo' }), null);
});

test('sessão esperando o usuário mantém as reservas além de 30 min', () => {
  const { run, hook, dir, env } = ambiente();
  hook('session-start', { session_id: A, cwd: dir });
  run(['reservar', 'aaaaaaaa', path.join(dir, 'a.txt')]);
  hook('waiting', { session_id: A, hook_event_name: 'PreToolUse' });
  const arq = path.join(env.COORD_DIR, 'state.json');
  const st = JSON.parse(fs.readFileSync(arq, 'utf8'));
  st.sessions[A].last -= 60 * 60000;
  fs.writeFileSync(arq, JSON.stringify(st));
  assert.match(run(['reservas']), /a\.txt/);
});

test('pre-bash recusa commit com arquivo reservado (cd, git -C, add -A, commit -a)', () => {
  const { run, hook, dir } = ambiente();
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo);
  const g = (...a) => execFileSync('git', ['-C', repo, ...a], { stdio: 'ignore' });
  g('init', '-q');
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  fs.writeFileSync(path.join(repo, 'dela.txt'), '1');
  fs.writeFileSync(path.join(repo, 'minha nota.txt'), '1');
  g('add', '-A');
  g('commit', '-qm', 'base');
  fs.writeFileSync(path.join(repo, 'dela.txt'), '2');
  fs.writeFileSync(path.join(repo, 'minha nota.txt'), '2');
  hook('session-start', { session_id: A, cwd: dir });
  hook('session-start', { session_id: B, cwd: dir });
  run(['reservar', 'aaaaaaaa', path.join(repo, 'dela.txt')]);
  const tenta = (command) => hook('pre-bash', { session_id: B, cwd: dir, tool_input: { command } });
  assert.strictEqual(tenta('cd repo && git add -A && git commit -m x').hookSpecificOutput.permissionDecision, 'deny');
  assert.strictEqual(tenta('git -C repo commit -am x').hookSpecificOutput.permissionDecision, 'deny');
  assert.strictEqual(tenta('cd repo; git add -u; git commit -m x').hookSpecificOutput.permissionDecision, 'deny');
  assert.strictEqual(tenta('cd repo && git add "minha nota.txt" && git commit -m "a b"'), null);
  assert.strictEqual(tenta('git status'), null);
});

test('analisarComando vê escrita pelo shell e git que descarta', () => {
  const base = path.resolve('/base');
  const r = (c) => analisarComando(c, base);
  const abs = (p) => path.resolve(base, p);
  assert.deepStrictEqual(r('echo oi > a.txt').escritas, [abs('a.txt')]);
  assert.deepStrictEqual(r('ls 2>/dev/null').escritas, []);
  assert.deepStrictEqual(r("sed -i 's/a/b/' x.js y.js").escritas, [abs('x.js'), abs('y.js')]);
  assert.deepStrictEqual(r('cp origem.txt destino.txt').escritas, [abs('destino.txt')]);
  assert.deepStrictEqual(r('rm -rf src/*.js').escritas, [abs('src')]);
  assert.deepStrictEqual(r("Set-Content -Path a.txt -Value 'oi'").escritas, [abs('a.txt')]);
  assert.deepStrictEqual(r('Remove-Item -Recurse -Force pasta').escritas, [abs('pasta')]);
  assert.deepStrictEqual(r('cat a.txt | grep x').escritas, []);
  assert.deepStrictEqual(r('git checkout -- a.txt').gitDescarta[0].paths, [abs('a.txt')]);
  assert.strictEqual(r('git reset --hard').gitDescarta[0].modo, 'rastreados');
  assert.strictEqual(r('git stash').gitDescarta[0].modo, 'rastreados');
  assert.strictEqual(r('git clean -fd').gitDescarta[0].modo, 'novos');
  assert.strictEqual(r('git restore --staged a.txt').gitDescarta.length, 0);
  assert.strictEqual(r('git checkout main').gitDescarta.length, 0);
  assert.strictEqual(r('git stash list').gitDescarta.length, 0);
});

test('caminho entende ~ e Git Bash', () => {
  assert.strictEqual(caminho('~/x'), path.join(os.homedir(), 'x'));
  if (process.platform === 'win32') assert.strictEqual(caminho('/d/estudos/x'), path.resolve('D:/estudos/x'));
});

test('pre-bash recusa escrita pelo shell, git destrutivo e commit com pathspec', () => {
  const { run, hook, dir } = ambiente();
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo);
  const g = (...a) => execFileSync('git', ['-C', repo, ...a], { stdio: 'ignore' });
  g('init', '-q');
  g('config', 'user.email', 't@t');
  g('config', 'user.name', 't');
  fs.writeFileSync(path.join(repo, 'dela.txt'), '1');
  fs.writeFileSync(path.join(repo, 'minha.txt'), '1');
  g('add', '-A');
  g('commit', '-qm', 'base');
  fs.writeFileSync(path.join(repo, 'dela.txt'), '2');
  hook('session-start', { session_id: A, cwd: repo });
  hook('session-start', { session_id: B, cwd: repo });
  run(['reservar', 'aaaaaaaa', path.join(repo, 'dela.txt')]);
  const tenta = (command) => hook('pre-bash', { session_id: B, cwd: repo, tool_input: { command } });
  const negado = (c) => assert.strictEqual(tenta(c)?.hookSpecificOutput.permissionDecision, 'deny', c);
  negado('echo x > dela.txt');
  negado("sed -i 's/1/2/' dela.txt");
  negado('rm dela.txt');
  negado('git reset --hard');
  negado('git stash');
  negado('git checkout -- dela.txt');
  negado('git commit dela.txt -m "x"');
  assert.strictEqual(tenta('echo x > minha.txt'), null);
  assert.strictEqual(tenta('git checkout -- minha.txt'), null);
  assert.strictEqual(tenta('cat dela.txt'), null);
  // A dona pode tudo no que é dela; o hook só entrega o pedido que a outra sessão deixou.
  const dona = hook('pre-bash', { session_id: A, cwd: repo, tool_input: { command: 'git reset --hard' } });
  assert.strictEqual(dona?.hookSpecificOutput.permissionDecision, undefined);
  assert.match(dona.hookSpecificOutput.additionalContext, /bbbbbbbb quer/);
});

test('liberar parte de pasta reservada avisa; tarefa curta não sobrescreve', () => {
  const { run, hook, dir } = ambiente();
  hook('session-start', { session_id: A, cwd: dir });
  fs.mkdirSync(path.join(dir, 'src'));
  run(['reservar', 'aaaaaaaa', path.join(dir, 'src')]);
  assert.match(run(['liberar', 'aaaaaaaa', path.join(dir, 'src', 'a.js')]), /dentro da pasta reservada/);
  hook('prompt', { session_id: A, prompt: 'refatorar o módulo de autenticação do backend' });
  hook('prompt', { session_id: A, prompt: 'sim' });
  assert.match(run(['status']), /refatorar o módulo/);
  run(['tarefa', 'aaaaaaaa', 'migração', 'do', 'banco']);
  hook('prompt', { session_id: A, prompt: 'outra mensagem comprida o bastante para virar tarefa' });
  assert.match(run(['status']), /migração do banco/);
});

test('o .mutex de outro processo não é apagado', () => {
  const { run, dir } = ambiente();
  fs.mkdirSync(path.join(dir, '.mutex'));
  run(['reservas']); // espera ~10 s e segue sem o lock (só lendo)
  assert.ok(fs.existsSync(path.join(dir, '.mutex')));
});

test('painel recusa Host e Origin de fora', async () => {
  const { env } = ambiente();
  const port = 40000 + Math.floor(Math.random() * 20000);
  const srv = spawn(process.execPath, [SCRIPT, 'serve', String(port)], { env, stdio: ['ignore', 'pipe', 'ignore'] });
  await new Promise((r) => srv.stdout.once('data', r));
  const http = require('http');
  const pedir = (opts) =>
    new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, ...opts }, (res) => {
        res.resume();
        resolve(res.statusCode);
      });
      req.on('error', reject);
      req.end();
    });
  try {
    assert.strictEqual(await pedir({ path: '/state' }), 200);
    assert.strictEqual(await pedir({ path: '/state', headers: { host: `evil.com:${port}` } }), 403);
    assert.strictEqual(await pedir({ path: '/release?all=1', method: 'POST', headers: { origin: 'https://evil.com' } }), 403);
    assert.strictEqual(await pedir({ path: '/release?all=1', method: 'POST', headers: { origin: `http://127.0.0.1:${port}` } }), 200);
  } finally {
    srv.kill();
  }
});

test('fila de pedidos: a dona é avisada uma vez e quem pediu sabe quando libera', () => {
  const { run, hook, dir } = ambiente();
  hook('session-start', { session_id: A, cwd: dir });
  hook('session-start', { session_id: B, cwd: dir });
  const f = path.join(dir, 'x.txt');
  run(['reservar', 'aaaaaaaa', f]);
  assert.strictEqual(hook('pre-edit', { session_id: B, tool_input: { file_path: f } }).hookSpecificOutput.permissionDecision, 'deny');
  assert.match(run(['pedidos']), /bbbbbbbb quer editar/);
  const ctx = (id, prompt = 'continuar a tarefa') => hook('prompt', { session_id: id, prompt })?.hookSpecificOutput.additionalContext || '';
  assert.match(ctx(A), /bbbbbbbb.*quer editar/);
  assert.doesNotMatch(ctx(A), /quer editar/); // entregue uma vez só
  run(['liberar', 'aaaaaaaa', f]);
  assert.match(ctx(B), /aaaaaaaa liberou .*x\.txt/);
  assert.match(run(['pedidos']), /Nenhum pedido/);
});

test('ceder para quem pediu avisa que a reserva agora é dela', () => {
  const { run, hook, dir } = ambiente();
  hook('session-start', { session_id: A, cwd: dir });
  hook('session-start', { session_id: B, cwd: dir });
  const f = path.join(dir, 'y.txt');
  run(['reservar', 'aaaaaaaa', f]);
  assert.match(run(['reservar', 'bbbbbbbb', f]), /RECUSADA.*avisada/);
  run(['ceder', 'aaaaaaaa', f, 'bbbbbbbb']);
  const c = hook('prompt', { session_id: B, prompt: 'continuar a tarefa' }).hookSpecificOutput.additionalContext;
  assert.match(c, /cedeu a você a reserva/);
  assert.strictEqual((c.match(/cedeu a você/g) || []).length, 1);
});

test('aguardar: esgota o tempo e termina quando a reserva sai', async () => {
  const { run, hook, dir, env } = ambiente();
  hook('session-start', { session_id: A, cwd: dir });
  hook('session-start', { session_id: B, cwd: dir });
  const f = path.join(dir, 'z.txt');
  run(['reservar', 'aaaaaaaa', f]);
  const r = spawnSync(process.execPath, [SCRIPT, 'aguardar', 'bbbbbbbb', f, '--max', '0.01'], { env, encoding: 'utf8' });
  assert.strictEqual(r.status, 2);
  assert.match(r.stdout, /Tempo esgotado/);
  const p = spawn(process.execPath, [SCRIPT, 'aguardar', 'bbbbbbbb', f, '--max', '1', '--reservar'], { env });
  let out = '';
  p.stdout.on('data', (d) => (out += d));
  await new Promise((ok) => setTimeout(ok, 800));
  run(['liberar', 'aaaaaaaa']);
  const code = await new Promise((ok) => p.on('close', ok));
  assert.strictEqual(code, 0);
  assert.match(out, /Livre/);
  assert.match(run(['reservas']), /z\.txt — sessão bbbbbbbb/);
});

test('stop lembra de commitar e liberar reservas paradas, sem repetir', () => {
  const { run, hook, dir } = ambiente({ COORD_LEMBRETE_MIN: '1' });
  const repo = path.join(dir, 'repo');
  fs.mkdirSync(repo);
  const g = (...a) => execFileSync('git', ['-C', repo, ...a], { stdio: 'ignore' });
  g('init', '-q');
  const f = path.join(repo, 'a.txt');
  fs.writeFileSync(f, '1');
  hook('session-start', { session_id: A, cwd: repo });
  run(['reservar', 'aaaaaaaa', f]);
  assert.strictEqual(hook('stop', { session_id: A, last_assistant_message: 'feito.' }), null); // mudança recente
  const velho = new Date(Date.now() - 5 * 60000);
  fs.utimesSync(f, velho, velho);
  assert.match(hook('stop', { session_id: A, last_assistant_message: 'feito.' }).systemMessage, /Lembrete.*a\.txt/);
  assert.strictEqual(hook('stop', { session_id: A, last_assistant_message: 'feito.' }), null);
  assert.match(hook('prompt', { session_id: A, prompt: 'ok' }).hookSpecificOutput.additionalContext, /Lembrete/);
  run(['plano', 'aaaaaaaa', 'única etapa']);
  run(['passo', 'aaaaaaaa']);
  assert.match(hook('stop', { session_id: A, last_assistant_message: 'feito.' }).systemMessage, /plano desta sessão foi concluído/);
});

test('historico guarda sessões encerradas, arquivos e tempo estimado', () => {
  const { run, hook, dir } = ambiente();
  hook('session-start', { session_id: A, cwd: dir });
  hook('prompt', { session_id: A, prompt: 'migrar o banco para a versão nova' });
  hook('pre-edit', { session_id: A, tool_input: { file_path: path.join(dir, 'db.sql') } });
  run(['plano', 'aaaaaaaa', '--min', '10', '--titulo', 'migração', 'etapa']);
  run(['passo', 'aaaaaaaa']);
  hook('session-end', { session_id: A });
  const h = run(['historico']);
  assert.match(h, /aaaaaaaa .*migração/);
  assert.match(h, /estimado 10/);
  assert.match(h, /db\.sql/);
  assert.match(h, /plano\(s\) concluído\(s\)/);
});

test('nome da aba do Termo cabe em 40 caracteres e mostra o progresso', () => {
  const plan = { started: Date.now(), steps: [{ t: 'a', done: Date.now() }, { t: 'b', done: null }], titulo: 'x'.repeat(60) };
  const t = tituloAba({ plan });
  assert.ok(t.length <= 40, t);
  assert.match(t, /1\/2$/);
  plan.steps[1].done = Date.now();
  assert.match(tituloAba({ plan: { ...plan, titulo: 'curto' } }), /^curto ✓$/);
});

test('modo gerente: prompt não vira tarefa, sem regras nem lembrete, as outras a veem como gerente', () => {
  const { run, hook, dir, env } = ambiente();
  hook('session-start', { session_id: B, cwd: dir });
  hook('prompt', { session_id: A, prompt: 'pedido comprido que viraria a tarefa desta sessão' });
  assert.match(run(['gerente', 'aaaaaaaa']), /gerente/);
  hook('prompt', { session_id: A, prompt: 'distribua a refatoração do backend para outra aba' });
  const status = run(['status']);
  assert.match(status, /papel: gerente/);
  assert.doesNotMatch(status, /pedido comprido|refatoração/);
  assert.match(hook('session-start', { session_id: A, cwd: dir }).hookSpecificOutput.additionalContext, /modo gerente/);
  const ctxB = hook('session-start', { session_id: B, cwd: dir }).hookSpecificOutput.additionalContext;
  assert.match(ctxB, /aaaaaaaa \(gerente, não edita arquivos/);
  assert.match(ctxB, /Regras do coord/);
  run(['gerente', 'aaaaaaaa', 'off']);
  assert.doesNotMatch(run(['status']), /papel: gerente/);
  // Variável de ambiente e o jeito antigo (tarefa "GERENTE ...") também marcam.
  const C = 'cccccccc-3333-3333-3333-333333333333';
  const r = spawnSync(process.execPath, [SCRIPT, 'session-start'], { env: { ...env, COORD_GERENTE: '1' }, input: JSON.stringify({ session_id: C, cwd: dir }), encoding: 'utf8' });
  assert.doesNotMatch(JSON.parse(r.stdout).hookSpecificOutput.additionalContext, /Regras do coord/);
  run(['tarefa', 'bbbbbbbb', 'GERENTE (aba Sessões)']);
  assert.match(run(['status']), /bbbbbbbb.*\n  papel: gerente/);
});
