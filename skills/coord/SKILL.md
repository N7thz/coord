---
name: coord
description: Comandos do coord (plano com progresso, reserva de arquivos entre sessões, painel, abrir sessão paralela). Use ao registrar o plano de uma tarefa de 3+ etapas, ao reservar/liberar/ceder arquivos, quando uma reserva ou edição vier RECUSADA pelo coord, ou antes de abrir uma sessão filha.
---

# coord

`C` = o comando que o aviso `[coord]` do início da sessão mostra (`node "<plugin>/scripts/coord.js"`). O `<id>` curto da sessão vem no mesmo aviso. Sem o aviso à mão, `C status` lista as sessões ativas.

## Progresso (tarefas com 3+ etapas)

- Antes de começar: `C plano <id> --min <N> --titulo "<tarefa>" "etapa 1" "etapa 2" ...` com estimativa honesta em minutos.
- Ao concluir cada etapa: `C passo <id>`. Nunca em lote no fim; a previsão depende do ritmo real.
- Plano mudou: rode `plano` de novo; etapas concluídas com o mesmo nome são mantidas.
- Em notícias de progresso, inclua a linha que o comando imprime (ex.: `2/5 etapas · termina em ~12 min`).
- No Termo, `plano` e `passo` já atualizam o nome e a nota da aba; não precisa repetir com `termo title`/`termo nota`.
- Se o `plano` disser que o histórico mostra o tempo real acima da estimativa, ajuste o `--min`. `C historico [dias]` mostra as sessões encerradas.

## Reservas (quem reserva primeiro tem prioridade)

- Depois de ler o código e antes da primeira edição: `C reservar <id> <arquivo-ou-pasta> ...` (prefira pastas quando a tarefa ocupa uma área inteira). Reserve mais se a tarefa crescer.
- `RECUSADA` (reserva, edição ou comando): o caminho é de outra sessão. O coord registra o pedido e avisa a dona. Combine com ela (ListAgents/SendMessage) para ela fazer a mudança, liberar ou ceder; siga com outra parte; ou espere com `C aguardar <id> <caminho> [--reservar]` (padrão 1,5 min, cabe no timeout do Bash; para mais, `--max <min>` com timeout maior ou em segundo plano). Quando a dona liberar ou ceder, você é avisado.
- Aviso `[coord] Outras sessões estão esperando caminhos que esta sessão reservou`: responda logo. Terminou com o caminho? Libere ou ceda. Ainda precisa? Diga à outra sessão via SendMessage até quando. `C pedidos` lista os pedidos em aberto.
- O hook recusa Edit/MultiEdit/Write/NotebookEdit, `git commit`, escrita pelo shell (`>`, `sed -i`, `rm`, `mv`, `cp`, `tee`, cmdlets) e git que descarta mudanças (`checkout --`, `restore`, `reset --hard`, `stash`, `clean -f`) em caminho reservado por outra sessão. Com reservas alheias no repo, nada de `git add -A`/`git add .`/`commit -a`: commite só o que é seu.
- Scripts e programas que gravam arquivos não são vistos: não os use para mexer em arquivo reservado por outra sessão.
- Liberar/ceder: `C liberar <id> [caminho...]` (sem caminho libera tudo), `C ceder <id> <caminho> <outro-id>`. Libere ao terminar (depois do commit). Se o turno acabar com reservas paradas sem commit há 20 min, ou com o plano concluído e reservas abertas, o coord lembra.
- Reservas somem com a sessão: ao encerrar, após 30 min parada, ou 4 h se ela estiver esperando resposta do usuário. Se expirarem, o coord avisa na próxima mensagem: confira o que mudou e reserve de novo.
- Arquivo sem reserva é livre; só combine se o `[coord]` mostrar outra sessão editando. Ver: `C reservas`, `C status`.

## Modo gerente

Sessão que só distribui tarefas e não edita arquivos: `C gerente <id>` (ou `COORD_GERENTE=1` ao abrir; `C gerente <id> off` desfaz). Ela não reserva nem registra plano; vê as outras com `C status`, `C reservas`, `C pedidos`. Uma sessão listada como "gerente" não está fazendo o trabalho que distribuiu.

## Painel

`C painel` sobe (se preciso) e abre http://127.0.0.1:4747: sessões, turno (trabalhando/esperando), reservas, arquivos em edição, progresso e agentes.

## Abrir sessão paralela (sem pedir confirmação)

Quando: parte **independente e demorada** (implementação, refatoração de área, migração, bateria de testes), em **arquivos diferentes**. Não para coisas curtas, pesquisa ou leitura (use subagente). Máximo **2** sessões abertas por você. Sessão filha não abre outras.

1. Escreva a tarefa completa num arquivo temporário: objetivo, caminhos que são dela (não os reserve para você; ela reserva no início), o que NÃO tocar, como validar (ex.: `npm test`) e o ID desta sessão. Ela começa sem o seu contexto.
2. `node "<plugin>/scripts/nova-sessao.js" --dir "<projeto>" --nome "<nome-curto>" --tarefa-arquivo "<arquivo>" --origem "<id>"` (o caminho está no aviso `[coord]`). Opcionais: `--modelo haiku|sonnet|opus`, `--agente <nome>`, `--esforco low|medium|high`, `--retomar <id da sessão>`. Abre no Termo, Windows Terminal, tmux, Terminal.app ou no terminal do Linux, o que houver.
3. Diga ao usuário em uma linha qual sessão abriu e para quê; continue sua parte.
4. Quando a filha avisar que terminou, confira o resultado. O terminal dela fecha logo depois do aviso (`fechar-sessao.js`): o que precisar dela, peça antes ou na mensagem.
