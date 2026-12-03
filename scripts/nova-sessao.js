#!/usr/bin/env node
// Abre uma sessão paralela do Claude Code num terminal novo, já com a tarefa.
// Onde abre: Termo (se instalado ou aberto, Windows) > Windows Terminal > janela de console (Windows);
//            tmux (se estiver dentro de um) > Terminal.app (macOS) > x-terminal-emulator/gnome-terminal/konsole/xterm.
// Uso:
//   node nova-sessao.js --dir <projeto> --nome <nome-curto> (--tarefa "<texto>" | --tarefa-arquivo <arquivo>)
//        [--origem <id da sessão>] [--modelo haiku|sonnet|opus|fable] [--agente <nome>] [--esforco low|medium|high|xhigh|max]
//   node nova-sessao.js --dir <projeto> --nome <nome> --retomar <id da sessão> [--tarefa "<pedido ao voltar>"]
// COORD_SIMULAR=1 mostra o que seria executado, sem abrir nada.
// Interno: node nova-sessao.js --executar <arquivo.json>  (roda dentro do terminal novo e inicia o claude)
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const FECHAR = path.join(__dirname, 'fechar-sessao.js').replace(/\\/g, '/');
const COORD = path.join(__dirname, 'coord.js').replace(/\\/g, '/');
const WIN = process.platform === 'win32';
const simular = !!(process.env.COORD_SIMULAR || process.env.NOVA_SESSAO_SIMULAR);

function erro(msg) {
  console.error(msg);
  process.exit(1);
}

function lerArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const m = argv[i].match(/^--?([\w-]+)$/);
    if (!m) erro(`Argumento inesperado: ${argv[i]}`);
    // Aceita também os nomes do antigo nova-sessao.ps1 (-Dir, -TarefaArquivo...).
    const k = m[1].toLowerCase().replace(/-/g, '');
    o[k] = argv[i + 1] !== undefined && !/^--?[a-zA-Z]/.test(argv[i + 1]) ? argv[++i] : true;
  }
  return o;
}

const tem = (bin) =>
  WIN
    ? spawnSync('where', [bin], { stdio: 'ignore', windowsHide: true }).status === 0
    : spawnSync('sh', ['-c', `command -v "${bin}"`], { stdio: 'ignore' }).status === 0;

// Lê model/effort do frontmatter do agente (.claude/agents do projeto ou do usuário).
function definicaoAgente(dir, agente) {
  const arq = [path.join(dir, '.claude', 'agents', `${agente}.md`), path.join(os.homedir(), '.claude', 'agents', `${agente}.md`)].find((f) =>
    fs.existsSync(f)
  );
  if (!arq) erro(`Agente '${agente}' não existe em ${dir}/.claude/agents nem em ~/.claude/agents`);
  const topo = fs.readFileSync(arq, 'utf8').split(/\r?\n/).slice(0, 20).join('\n');
  return {
    modelo: (topo.match(/^model:\s*(haiku|sonnet|opus|fable)\s*$/m) || [])[1],
    esforco: (topo.match(/^effort:\s*(low|medium|high|xhigh|max)\s*$/m) || [])[1],
  };
}

// Termo (terminal com abas para o Claude Code, Windows): o aberto agora ou um instalado.
function acharTermo() {
  if (process.env.TERMO_EXE && fs.existsSync(process.env.TERMO_EXE)) return process.env.TERMO_EXE;
  if (!WIN) return null;
  const r = spawnSync(
    'powershell',
    ['-NoProfile', '-Command', "Get-Process termo -ErrorAction SilentlyContinue | Where-Object { $_.Path -and $_.Path -notlike '*\\bin\\termo.exe' } | Select-Object -First 1 -ExpandProperty Path"],
    { encoding: 'utf8', windowsHide: true }
  );
  const aberto = (r.stdout || '').trim();
  if (aberto) return aberto;
  const local = process.env.LOCALAPPDATA || '';
  return [path.join(process.env.ProgramFiles || '', 'Termo', 'termo.exe'), path.join(local, 'Termo', 'termo.exe'), path.join(local, 'Programs', 'Termo', 'termo.exe')].find(
    (f) => fs.existsSync(f)
  );
}

function executar(arquivo) {
  // Dentro do terminal novo: inicia o claude e sai junto com ele. O PID deste processo é o que o
  // fechar-sessao.js encerra quando a sessão termina.
  const cfg = JSON.parse(fs.readFileSync(arquivo, 'utf8'));
  const args = [...cfg.claudeArgs];
  if (cfg.promptFile) args.push(`A tarefa desta sessão está no arquivo ${cfg.promptFile} - leia o arquivo inteiro e siga as instruções dele.`);
  const env = { ...process.env, COORD_JANELA_PID: String(process.pid) };
  // No Windows o claude pode ser .exe ou .cmd: vai pelo shell, com cada argumento entre aspas.
  const filho = WIN
    ? spawn(['claude', ...args.map((a) => `"${String(a).replace(/"/g, "'")}"`)].join(' '), { cwd: cfg.dir, stdio: 'inherit', shell: true, env })
    : spawn('claude', args, { cwd: cfg.dir, stdio: 'inherit', env });
  const parar = () => filho.kill();
  process.on('SIGTERM', parar);
  process.on('SIGHUP', parar);
  filho.on('exit', (code) => process.exit(code ?? 0));
  filho.on('error', (e) => erro(`Não consegui iniciar o claude: ${e.message}`));
}

function abrir(o) {
  if (!o.dir || !o.nome) erro('Uso: nova-sessao.js --dir <projeto> --nome <nome> (--tarefa "<texto>" | --tarefa-arquivo <arquivo>) [--origem <id>] [--modelo ...] [--agente ...] [--esforco ...] [--retomar <id>]');
  if (!fs.existsSync(o.dir)) erro(`Diretório não existe: ${o.dir}`);
  const dir = path.resolve(o.dir).replace(/[\\/]+$/, '') || path.resolve(o.dir);
  const nome = String(o.nome).replace(/[^\w.-]/g, '_').slice(0, 40);
  let modelo = o.modelo || '';
  let esforco = o.esforco || '';
  const agente = o.agente || '';
  if (modelo && !/^(haiku|sonnet|opus|fable)$/.test(modelo)) erro(`Modelo inválido: ${modelo}`);
  if (esforco && !/^(low|medium|high|xhigh|max)$/.test(esforco)) erro(`Esforço inválido: ${esforco}`);
  if (agente) {
    if (!/^[\w-]+$/.test(agente)) erro(`Nome de agente inválido: ${agente}`);
    const def = definicaoAgente(dir, agente);
    modelo ||= def.modelo || '';
    esforco ||= def.esforco || '';
  }
  // As sessões filhas fazem trabalho delimitado; o modelo maior fica com a sessão principal.
  modelo ||= 'sonnet';
  const retomar = o.retomar || '';
  if (retomar && !/^[0-9a-fA-F-]{8,36}$/.test(retomar)) erro(`Id de sessão inválido: ${retomar}`);
  let tarefa = o.tarefaarquivo ? fs.readFileSync(o.tarefaarquivo, 'utf8') : o.tarefa;
  if (typeof tarefa !== 'string') tarefa = '';
  if (!tarefa && !retomar) erro('Informe --tarefa ou --tarefa-arquivo');

  const origem = o.origem || 'outra sessão';
  const cabecalho =
    `[Sessão aberta automaticamente pela sessão ${origem}. Não abra outras sessões a partir desta. ` +
    `Registre o plano e marque cada etapa com o coord (node "${COORD}" plano/passo). No início, reserve os arquivos e pastas ` +
    `que a tarefa diz serem seus (coord.js reservar); ao terminar, libere-os (coord.js liberar). Ao terminar, avise a sessão ` +
    `de origem com SendMessage e, como última ação, feche este terminal com: node "${FECHAR}"]`;

  const pasta = path.join(os.tmpdir(), 'claude-novas-sessoes');
  fs.mkdirSync(pasta, { recursive: true });
  const carimbo = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  let promptFile = null;
  if (tarefa) {
    promptFile = path.join(pasta, `${carimbo}-${nome}.txt`);
    fs.writeFileSync(promptFile, retomar ? tarefa : `${cabecalho}\n\n${tarefa}`);
  }
  const claudeArgs = retomar ? ['--resume', retomar] : ['--model', modelo, '-n', nome];
  if (agente) claudeArgs.push('--agent', agente);
  if (esforco) claudeArgs.push('--effort', esforco);

  const quem = agente ? `agente ${agente}, ` : '';
  const oQue = retomar ? `retomando ${retomar}` : `modelo ${modelo}${esforco ? `, esforço ${esforco}` : ''}`;
  const resumo = (onde) => `Sessão '${nome}' aberta ${onde} em ${dir} (${quem}${oQue}${promptFile ? `; tarefa em ${promptFile}` : ''})`;
  const lancar = (bin, args, opts = {}) => {
    if (simular) {
      console.log([bin, ...args].map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' '));
      process.exit(0);
    }
    spawn(bin, args, { detached: true, stdio: 'ignore', windowsHide: false, ...opts }).unref();
  };

  // 1) Termo: abre como aba, com o pedido em arquivo e fechando a aba quando o claude termina.
  const termo = acharTermo();
  if (termo) {
    const args = ['--claude', '--cwd', dir, '--title', nome, '--close-on-exit'];
    if (promptFile) args.push('--prompt-file', promptFile);
    if (process.env.TERMO_PTY) args.push('--parent-pty', process.env.TERMO_PTY);
    lancar(termo, [...args, '--', ...claudeArgs]);
    return console.log(resumo('como aba no Termo'));
  }

  // Demais terminais rodam este script com --executar, que inicia o claude com os argumentos certos.
  const cfg = path.join(pasta, `${carimbo}-${nome}.json`);
  fs.writeFileSync(cfg, JSON.stringify({ dir, claudeArgs, promptFile }));
  const node = process.execPath;
  const eu = __filename;
  const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`; // aspas para sh

  if (WIN) {
    if (tem('wt')) {
      lancar('wt', ['-w', '0', 'nt', '-d', dir, '--title', nome, node, eu, '--executar', cfg]);
      return console.log(resumo('no Windows Terminal'));
    }
    const sq = (s) => `"${String(s).replace(/"/g, '')}"`;
    lancar('cmd.exe', ['/d', '/s', '/c', `start ${sq(nome)} /D ${sq(dir)} ${sq(node)} ${sq(eu)} --executar ${sq(cfg)}`], { windowsVerbatimArguments: true });
    return console.log(resumo('numa janela nova'));
  }
  const linha = `cd ${q(dir)} && ${q(node)} ${q(eu)} --executar ${q(cfg)}`;
  if (process.env.TMUX && tem('tmux')) {
    lancar('tmux', ['new-window', '-n', nome, '-c', dir, node, eu, '--executar', cfg]);
    return console.log(resumo('numa janela do tmux'));
  }
  if (process.platform === 'darwin') {
    const as = linha.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    lancar('osascript', ['-e', `tell application "Terminal" to do script "${as}"`, '-e', 'tell application "Terminal" to activate']);
    return console.log(resumo('no Terminal'));
  }
  const terminais = [
    ['x-terminal-emulator', ['-e', 'sh', '-c', linha]],
    ['gnome-terminal', ['--', 'sh', '-c', linha]],
    ['konsole', ['-e', 'sh', '-c', linha]],
    ['xterm', ['-T', nome, '-e', 'sh', '-c', linha]],
  ];
  const t = terminais.find(([bin]) => tem(bin));
  if (t) {
    lancar(t[0], t[1]);
    return console.log(resumo(`no ${t[0]}`));
  }
  erro(`Não achei um terminal para abrir a sessão. Rode você mesmo, num terminal novo:\n  ${linha}`);
}

const o = lerArgs(process.argv.slice(2));
if (o.executar) executar(o.executar);
else abrir(o);
