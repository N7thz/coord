const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync, execFileSync } = require('child_process');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'coord.js');
const { analisarComando, caminho, palavras } = require(SCRIPT);

function ambiente(extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coord-test-'));
  const env = { ...process.env, COORD_DIR: dir, ...extra };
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
  assert.strictEqual(hook('pre-edit', { session_id: A, tool_input: { file_path: f } }), null);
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
  // A dona pode tudo no que é dela.
  assert.strictEqual(hook('pre-bash', { session_id: A, cwd: repo, tool_input: { command: 'git reset --hard' } }), null);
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
