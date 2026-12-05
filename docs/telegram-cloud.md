# Nuvem Telegram (`/rhea/cloud`)

Página independente da RHEA em que o Telegram é apenas o armazenamento. Não usa o Google Drive nem a biblioteca de animes. Há duas abas: **Baixar** (navegar, buscar, filtrar e baixar) e **Enviar** (soltar arquivos, fila com pausa/retomada).

## Como os arquivos são guardados

- Um grupo privado do Telegram com **Tópicos** ativos (supergrupo fórum), exclusivo para a nuvem.
- Cada tópico é uma **pasta**; cada arquivo é um documento enviado dentro do tópico. O tópico "Geral" não aparece. Não há pastas aninhadas.
- O nome, a legenda e o tamanho vêm do próprio Telegram. Nada é guardado fora dele.

## Configuração

1. Crie o grupo privado, ative Tópicos e adicione a conta MTProto já conectada da RHEA (a mesma da biblioteca) como **dona** ou administradora com os direitos de gerenciar tópicos, enviar mensagens e apagar mensagens.
2. No conector (Railway), defina `RHEA_TELEGRAM_CLOUD_ID` (id do supergrupo, `-100…`) e `RHEA_TELEGRAM_CLOUD_INVITE` (hash do convite privado). Os dois **devem ser diferentes** de qualquer outro canal, fórum ou convite configurado; do contrário o conector recusa iniciar com "Invalid MTProto cloud configuration."
3. Reimplante o conector. Nenhuma variável nova é necessária no Pages: a função `/api/rhea/telegram-cloud` usa as mesmas de `telegram-mtproto`.

Sem a configuração, a página mostra um cartão de preparo em vez de erro.

## Limites

| Item | Valor |
| --- | --- |
| Tamanho máximo por arquivo | 2000 MB |
| Parte de envio | 512 KB, até 4 por requisição |
| Bloco de download | 2 MiB |
| Itens por página | 40 |
| Envios abertos ao mesmo tempo | 3 (expiram em 1 h) |
| Download em memória (sem escolher arquivo) | até 1 GiB |

Arquivos vazios são recusados. Navegadores com a API de acesso a arquivos baixam direto para o disco; os demais montam o arquivo em memória.

## Segurança

- A rota exige Cloudflare Access (assunto verificado) e, nos POST, mesma origem e `application/json`.
- Entradas e respostas são revalidadas campo a campo em `src/rhea/cloud/contract.mjs`; nomes perdem separadores, controles e caracteres bidi.
- O conector confere o dono, o convite privado e que o grupo é fórum, e usa o mesmo portão de fluxo único e o controle de flood-wait das outras operações. Quando o Telegram pede espera, a fila mostra a contagem regressiva e retoma sozinha.
- A página não usa estilos nem eventos inline e insere nomes só como texto.

## Fora do escopo desta versão

Renomear, mover, miniaturas, pastas aninhadas e pré-visualização. A cópia no Private precisa de um manipulador próprio de `/api/relay`, porque as funções não são espelhadas.

## Testes

`node --test tests/*.test.mjs` (contrato, conector com fórum falso, função, fila de transferências, página/CSP/contraste) e, em `telegram-mtproto/`, `node --test cloud-control.test.mjs`.
