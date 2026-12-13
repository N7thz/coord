# coord

Plugin do [Claude Code](https://claude.com/claude-code) para quem roda **várias sessões ao mesmo tempo na mesma máquina**. As sessões passam a se enxergar: cada uma reserva os arquivos da sua tarefa, a que reservou primeiro tem prioridade e o coord recusa a edição ou o commit de quem tentar mexer no que é de outra.

## O que ele faz

- **Reservas de arquivos e pastas.** No início da tarefa, a sessão reserva o que vai mexer (`coord.js reservar <id> <caminho>`). Outra sessão não consegue:
  - editar esses caminhos (Edit, MultiEdit, Write, NotebookEdit);
  - commitá-los: o coord segue `cd`, `git -C`, `git add -A/-u/.`, `commit -a` e os caminhos passados ao commit;
  - escrever neles pelo shell, nos casos comuns: `>`, `sed -i`, `rm`, `mv`, `cp`, `tee`, `Set-Content`, `Remove-Item`...;
  - descartar o trabalho dela com `git checkout -- arq`, `git restore`, `reset --hard`, `stash` ou `clean -f`.
- **Avisos.** Cada sessão recebe a lista das outras sessões ativas, com a tarefa, as reservas e os arquivos editados recentemente. A lista só é reenviada quando muda, para não gastar tokens à toa.
- **Conversa entre sessões.** Quando há conflito, o coord manda a sessão combinar com a outra via `ListAgents`/`SendMessage`.
- **Fila de pedidos.** Reserva recusada, edição ou comando negado viram um pedido: a dona da reserva é avisada na próxima mensagem ou ferramenta (mesmo ocupada), e quem pediu é avisado quando ela liberar ou ceder. `coord.js aguardar` espera a liberação e pode já reservar.
- **Lembrete no fim do turno.** Reservas com mudanças sem commit paradas há 20 min, ou plano concluído com reservas abertas: o coord lembra de commitar e liberar (uma vez, sem repetir a cada turno).
- **Histórico.** `coord.js historico` mostra as sessões encerradas nos últimos 7 dias, os arquivos que mudaram e o tempo real comparado ao estimado. O `plano` avisa quando as estimativas costumam errar.
- **Plano e progresso.** `coord.js plano` registra as etapas e uma estimativa em minutos; `coord.js passo` marca cada etapa. A previsão de término mistura a estimativa com o ritmo real. Dentro do [Termo](https://github.com/N7thz/termo), o nome e a nota da aba acompanham o plano.
- **Modo gerente.** Uma sessão que só distribui tarefas para as outras (`coord.js gerente <id>`, ou `COORD_GERENTE=1` ao abrir a aba): os pedidos dela não viram "tarefa", as outras a veem como "gerente, não edita arquivos", e ela não recebe as regras de reserva e plano nem o lembrete de commit. Continua vendo o status e as reservas das outras.
- **Painel ao vivo.** `coord.js painel` abre http://127.0.0.1:4747 com as sessões, quem está trabalhando ou esperando você, as reservas, o progresso e os agentes.
- **Sessões paralelas.** `nova-sessao.js` abre outra sessão do Claude Code já com a tarefa. Ela abre no [Termo](https://github.com/N7thz/termo), no Windows Terminal, numa janela de console, no tmux, no Terminal.app ou no terminal do Linux, o que houver. Ao terminar, a sessão filha avisa a de origem e fecha a própria janela.

## Instalação

Requer **Node.js 18+** e **git** no PATH.

```
/plugin marketplace add N7thz/coord
/plugin install coord@coord
```

Para um agente instalar por você: peça a ele para seguir o [INSTALL.md](INSTALL.md).

Reinicie as sessões abertas. A partir daí, cada sessão nova começa com um aviso `[coord]` que traz o id dela e o comando completo.

## Uso no dia a dia

Normalmente você não digita nada: o Claude segue as regras que o coord injeta no começo da sessão e a skill `coord`. Os comandos, para referência (`C` = `node "<plugin>/scripts/coord.js"`):

| Comando | Para quê |
|---|---|
| `C reservar <id> <caminho...>` | reserva arquivos ou pastas (o primeiro a reservar ganha) |
| `C liberar <id> [caminho...]` | libera; sem caminho, libera todas |
| `C ceder <id> <caminho> <outro-id>` | passa uma reserva para outra sessão |
| `C aguardar <id> <caminho...> [--max <min>] [--reservar]` | espera a reserva de outra sessão sair (padrão 1,5 min; sai com 2 se esgotar) |
| `C pedidos` | pedidos em aberto por caminhos reservados |
| `C reservas` / `C status` | reservas ativas / sessões, tarefas e progresso |
| `C plano <id> --min N --titulo "..." "etapa 1" ...` | registra o plano |
| `C passo <id> [n]` | conclui a próxima etapa (ou a n) |
| `C progresso [id]` | etapas e previsão de término |
| `C tarefa <id> "..."` | define a descrição da tarefa que as outras sessões veem |
| `C gerente <id> [off]` | marca (ou desmarca) a sessão como gerente |
| `C historico [dias]` | sessões encerradas, arquivos e tempo real × estimado |
| `C painel [porta]` | abre o painel no navegador |
| `C help` | resumo dos comandos |

## Configuração (variáveis de ambiente)

| Variável | Padrão | O que faz |
|---|---|---|
| `COORD_DIR` | `~/.claude/coord` | onde fica o estado compartilhado (`state.json`) |
| `COORD_TTL_MIN` | `30` | minutos sem atividade até a sessão ser dada como encerrada (e as reservas dela, liberadas) |
| `COORD_TTL_WAIT_MIN` | `240` | o mesmo, para a sessão parada esperando resposta sua |
| `COORD_EDIT_MIN` | `15` | por quanto tempo um arquivo editado aparece como "editando" para as outras sessões |
| `COORD_REGRAS` | `1` | `0` não injeta as regras (plano, reservas, sessões paralelas) no início da sessão |
| `COORD_LEMBRETE_MIN` | `20` | minutos de mudança parada sem commit até o lembrete; `COORD_LEMBRETE=0` desliga |
| `COORD_GERENTE` | — | `1` abre a sessão em modo gerente |
| `COORD_TERMO` | `1` | `0` não mexe no nome e na nota da aba do Termo |
| `TERMO_EXE` | — | caminho do Termo, se ele não for achado sozinho |

Quando uma reserva expira por inatividade, a sessão é avisada na próxima mensagem para conferir o que mudou e reservar de novo.

## Limites

- Só coordena sessões **na mesma máquina e no mesmo usuário**, porque o estado é um arquivo local.
- Escrita feita por scripts ou programas (um `npm run` que gera arquivos, por exemplo) não é vista. A detecção pelo shell cobre os comandos comuns, não todos.
- As reservas valem entre sessões do Claude Code. Você, no seu editor, continua livre.

## Desenvolvimento

```
npm test
claude --plugin-dir .
```

## Licença

MIT
