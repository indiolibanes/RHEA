# Nuvem Telegram (`/rhea/cloud`)

Página independente da RHEA em que o Telegram é apenas o armazenamento. Não usa o Google Drive nem a biblioteca de animes. Há duas abas: **Baixar** (navegar, buscar, filtrar e baixar) e **Enviar** (soltar arquivos, fila com pausa/retomada).

## Como os arquivos são guardados

- Um grupo privado do Telegram com **Tópicos** ativos (supergrupo fórum), exclusivo para a nuvem.
- Cada tópico é uma **pasta**; cada arquivo é um documento enviado dentro do tópico. O tópico "Geral" não aparece. Não há pastas aninhadas.
- Na Nuvem, as pastas aparecem em ordem alfabética. Os envios usam o formato de documento, inclusive para fotos e vídeos, para preservar os bytes do arquivo original.
- O nome, a legenda e o tamanho vêm do próprio Telegram. Nada é guardado fora dele.

## Configuração

Sem um grupo dedicado, a Nuvem abre o fórum já configurado para o acervo em modo somente leitura. Nesse modo, ela expõe apenas os tópicos `[NEW]` e permite baixar arquivos de publicações sem proteção contra cópia.

1. Para habilitar envios, crie um supergrupo privado separado, ative Tópicos e dê à conta MTProto da RHEA os direitos necessários para cada operação.
2. No serviço do leitor no Railway, defina `RHEA_TELEGRAM_CLOUD_ID` com o ID do supergrupo e `RHEA_TELEGRAM_CLOUD_INVITE` com seu convite privado. O ID pode ter o prefixo `-100` e o convite pode ser informado como link ou hash. Use um grupo diferente de todas as origens e destinos já configurados.
3. Reimplante o leitor. A função do Pages usa as mesmas variáveis de `telegram-mtproto`.

Uma configuração dedicada incompleta ou inválida desabilita as escritas da Nuvem. O leitor continua funcionando e pode apresentar o acervo em modo somente leitura.

Para usar a interface só para consulta, defina `RHEA_TELEGRAM_CLOUD_VIEW_ONLY=true` no leitor. A Nuvem lista tópicos e metadados de arquivos, mas rejeita downloads, envios, exclusões e criação de tópicos pela API. Use o Telegram para criar tópicos e transferir arquivos. A Biblioteca e as reconstruções continuam com suas próprias permissões.

Nesse modo, a página consulta o fórum do acervo, o backup e o grupo dedicado, quando configurados. Requests, tópicos originais e tópicos organizados mantêm suas próprias localizações. Os links de publicação são destinados à conta autenticada no Private. O catálogo não publica convites e só aceita origens identificadas na configuração e verificadas pelo leitor. Itens protegidos e tópicos ocultos ficam fora da consulta. O canal de teste e os escopos de espelho usados apenas por operações especializadas permanecem nas rotas que já os autorizam.

Cada pesquisa trabalha com páginas de metadados do Telegram. O conector informa quando uma origem está indisponível, protegida ou parcial. O resultado não é um inventário integral. A mesma mídia pode aparecer em várias publicações, com links individuais. Versões diferentes permanecem visíveis, e ausência de um resultado de busca não comprova que uma cópia falhou. Use a auditoria de episódios na Biblioteca para conferir calendário e fansub e a auditoria inversa para conferir cópias previstas pelo processo de reconstrução.

Para uma eventual cópia seletiva, `telegram-mtproto/cloud-transfer-plan.mjs` prepara uma amostra com tópicos mapeados, preserva álbuns completos e exige confirmação no destino. O adaptador de encaminhamento fica fora da API e só usa referências já verificadas. A execução real exige autorização e uma conferência de inventário e permissões. Os originais continuam nas origens.

### Cópia automática das reconstruções

O leitor pode enviar uma terceira cópia ao grupo privado de hospedagem depois de confirmar o tópico organizado e o backup. A operação usa a mesma aprovação da reconstrução e trabalha em segundo plano, sem nova seleção a cada lote. A fila inclui apenas reconstruções aprovadas depois da ativação e com os dois destinos. Inventários antigos, reconstruções locais e reparos isolados ficam de fora.

Para habilitar, use `RHEA_TELEGRAM_CLOUD_MIRROR_MODE=after-rebuild` no leitor, com a reconstrução e os grupos de backup e de hospedagem configurados. O grupo dedicado precisa ser um fórum privado onde o leitor pode gerenciar tópicos e publicar. A opção fica desativada por padrão e é independente de `RHEA_TELEGRAM_CLOUD_VIEW_ONLY`, que continua protegendo a interface da Nuvem.

A fila cria ou reutiliza o tópico da letra na hospedagem, por exemplo `Letter G` ou `Numbers 0-9`. Preserva o formato das publicações, álbuns e vínculos de resposta, reutiliza as referências da mídia no Telegram e verifica os recibos. Registra o andamento no volume do leitor e reconcilia envios interrompidos antes de avançar. Uma cópia equivalente no tópico pode ser reaproveitada. Se houver divergência ou um envio sem confirmação, o leitor bloqueia aquela cópia e registra o motivo, preservando a reconstrução concluída. Publicações que já existiam na hospedagem conservam suas posições.

## Limites

| Item | Valor |
| --- | --- |
| Tamanho máximo por arquivo | 2000 MiB em conta padrão e 4000 MiB na conta Telegram Premium conectada ao leitor |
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
