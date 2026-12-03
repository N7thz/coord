# Instalar o coord (roteiro para um agente)

Este arquivo foi escrito para uma IA (Claude Code ou outro agente) seguir do começo ao fim. Uma pessoa também consegue.
Cada passo traz o comando, o que conta como sucesso e o que fazer se falhar. Não pule a verificação do fim.

Para pedir ao seu agente: "Instale o plugin coord seguindo https://github.com/N7thz/coord/blob/main/INSTALL.md".

## Regras para o agente

- Rode os comandos no shell da pessoa. Funcionam iguais no PowerShell, no cmd e no bash.
- Não edite `~/.claude/settings.json` à mão: o `claude plugin` cuida disso.
- Se um passo falhar e a correção abaixo não resolver, pare e mostre à pessoa o comando e a saída. Não invente outro
  caminho de instalação.
- Não reinicie sessões do Claude Code por conta própria: peça à pessoa (passo 5).

## 1. Conferir os requisitos

```
node --version
git --version
claude --version
```

| Saída esperada | Se falhar |
|---|---|
| `node` v18 ou mais nova | Peça à pessoa para instalar o Node.js LTS (https://nodejs.org ou `winget install OpenJS.NodeJS.LTS`) e abrir um terminal novo |
| `git` qualquer versão | Peça para instalar o Git (https://git-scm.com ou `winget install Git.Git`) |
| `claude` responde com a versão | Claude Code não instalado: https://code.claude.com/docs/pt/setup |

## 2. Ver se já está instalado

```
claude plugin list --json
```

Procure um item com `"id": "coord@coord"`.

- Não existe: siga para o passo 3.
- Existe com `"enabled": false`: rode `claude plugin enable coord@coord` e vá para o passo 5.
- Existe e está ligado: para atualizar, rode `claude plugin marketplace update coord` e
  `claude plugin update coord@coord`; depois vá para o passo 5.

## 3. Adicionar o marketplace

```
claude plugin marketplace add N7thz/coord
```

Sucesso: a saída confirma o marketplace `coord`. Já adicionado antes também serve.
Se falhar por rede ou GitHub: confira `git ls-remote https://github.com/N7thz/coord` e mostre o erro à pessoa.

## 4. Instalar o plugin

```
claude plugin install coord@coord --scope user
```

`--scope user` liga o coord em todos os projetos, que é o que ele precisa: as sessões só se enxergam se todas tiverem o
plugin. Sucesso: `claude plugin list --json` mostra `coord@coord` com `"enabled": true`.

Dentro de uma sessão interativa, os equivalentes são `/plugin marketplace add N7thz/coord` e
`/plugin install coord@coord`.

## 5. Reiniciar as sessões

Os hooks só valem em sessões abertas depois da instalação. Diga à pessoa:

> O coord está instalado. Feche e abra de novo as sessões do Claude Code que estiverem abertas (esta inclusive).

## 6. Verificar

Numa sessão nova, a primeira mensagem do sistema começa com `[coord] Esta sessão é <id>` e traz o comando completo.
Para conferir pelo shell, sem depender da sessão:

```
claude plugin list --json
```

Pegue o `installPath` de `coord@coord` e rode:

```
node "<installPath>/scripts/coord.js" status
```

Sucesso: lista as sessões ativas (ou diz que não há nenhuma), sem erro.

| Problema | Causa provável | Correção |
|---|---|---|
| Sessão nova sem a linha `[coord]` | sessão aberta antes da instalação, ou plugin desligado | reabra a sessão; `claude plugin enable coord@coord` |
| `node` não encontrado no hook | Node instalado depois do Claude Code abrir | feche todos os terminais e abra de novo |
| `Comando desconhecido` num comando do README | versão antiga | `claude plugin marketplace update coord` e `claude plugin update coord@coord` |
| Edição recusada com "reservado por outra sessão" | o coord funcionando | combine com a outra sessão ou espere ela liberar |

## Desinstalar

```
claude plugin uninstall coord@coord
claude plugin marketplace remove coord
```

O estado compartilhado fica em `~/.claude/coord` (ou em `COORD_DIR`). Apague a pasta só se a pessoa pedir.
