#!/usr/bin/env node
// Fecha o terminal de uma sessão aberta pelo nova-sessao.js. A sessão filha roda isto como última ação:
// encerra o processo que iniciou o claude (COORD_JANELA_PID, ou CLAUDE_JANELA_PID quando a aba é do Termo)
// e tudo abaixo dele, menos outras sessões abertas a partir desta.
// Uso: node fechar-sessao.js
const { spawnSync } = require('child_process');

const alvo = Number(process.env.COORD_JANELA_PID || process.env.CLAUDE_JANELA_PID);
if (!alvo) {
  console.log('Esta sessão não foi aberta pelo nova-sessao.js; nada a fechar.');
  process.exit(0);
}

// Lista de processos: { pid, ppid, cmd }.
function processos() {
  if (process.platform === 'win32') {
    const r = spawnSync(
      'powershell',
      ['-NoProfile', '-Command', 'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress'],
      { encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 }
    );
    try {
      return [].concat(JSON.parse(r.stdout)).map((p) => ({ pid: p.ProcessId, ppid: p.ParentProcessId, cmd: p.CommandLine || '' }));
    } catch {
      return [];
    }
  }
  const r = spawnSync('ps', ['-A', '-o', 'pid=,ppid=,command='], { encoding: 'utf8' });
  return (r.stdout || '')
    .split('\n')
    .map((l) => l.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/))
    .filter(Boolean)
    .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), cmd: m[3] }));
}

const lista = processos();
if (!lista.some((p) => p.pid === alvo)) {
  console.log(`Processo ${alvo} não encontrado; nada a fechar.`);
  process.exit(0);
}
const filhos = new Map();
for (const p of lista) {
  if (!filhos.has(p.ppid)) filhos.set(p.ppid, []);
  filhos.get(p.ppid).push(p);
}
// Filhos antes do pai; pula a subárvore de outra sessão aberta por esta (outro --executar ou janela do Termo).
const matar = [];
const visitar = (pid) => {
  for (const f of filhos.get(pid) || []) {
    if (f.pid === pid || matar.includes(f.pid)) continue;
    if (/--executar|CLAUDE_JANELA_PID/.test(f.cmd)) continue;
    visitar(f.pid);
  }
  matar.push(pid);
};
visitar(alvo);

// Este próprio processo fica por último (ele também é descendente do alvo).
for (const pid of matar) {
  if (pid === process.pid) continue;
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(pid), '/F'], { stdio: 'ignore', windowsHide: true });
  else {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {}
  }
}
process.exit(0);
