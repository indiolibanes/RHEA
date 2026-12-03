# Drive completo e biblioteca nativa no Android

A opção **Organizar biblioteca** oferece dois fluxos. **Neste aparelho · Shaft**
organiza arquivos no armazenamento do Android. **Google Drive · Arquivos do Pixiv**
abre o seletor de pastas do Drive, consulta os IDs das obras no Pixiv e prepara
uma prévia por artista antes de mover. Os destinos são pastas filhas da pasta
selecionada. O nome de cada arquivo é preservado. Revisões divergentes e
destinos ocupados são registrados como pendências.

A RHEA continua a operação quando o app é minimizado e oferece **Pausar**
na notificação. Ao retomar uma prévia, os arquivos que o Drive já confirmou
no destino são considerados concluídos. Se o processo for encerrado, gere
uma nova prévia. A autoria conhecida fica no cache local. Android 15 e
posteriores podem impor um limite de tempo ao serviço de transferência.

## Preparar a implantação

1. Atualize as Pages Functions que servem o domínio do workspace.
2. Aplique `apps/web/mcp-gateway/0006_full_drive_links.sql` no D1 vinculado como
   `RHEA_MCP_DB`. A conexão ampla usa sua própria tabela de credenciais e
   mantém o vínculo existente de `drive.file` disponível para o workspace
   e o MCP.
3. Configure um cliente OAuth web do Google separado do cliente da pasta de
   trabalho. Cadastre exatamente `https://SEU-WORKSPACE/api/rhea/mobile-drive-callback`
   como URI de retorno. Use os segredos `RHEA_FULL_DRIVE_CLIENT_ID` e
   `RHEA_FULL_DRIVE_CLIENT_SECRET` nas Pages Functions e habilite a opção
   `RHEA_FULL_DRIVE=true` no ambiente protegido. O escopo
   `https://www.googleapis.com/auth/drive` é restrito no Google e exige
   consentimento separado. Confira os requisitos aplicáveis ao público
   da implantação antes de disponibilizá-la.
4. No aplicativo Cloudflare Access que protege o workspace, habilite
   [Managed OAuth](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/)
   e autorize registro dinâmico de cliente público com a URI de retorno exata
   `org.rhea.workspace:/oauth/callback`. O app Android usa Authorization Code
   com PKCE e envia somente o token do Cloudflare Access ao workspace. A API
   continua validando a asserção, a audiência, o host e a branch. A sessão
   Google permanece no backend, vinculada ao sujeito do Access.
5. No app, abra **Google Drive**, autentique no workspace e toque em
   **Autorizar Drive completo**. Depois de retornar ao Android, confira qual
   conta foi conectada. Teste o organizador numa pasta com algumas imagens
   copiadas antes de aplicá-lo à biblioteca inteira.

A tela nativa permite navegar em Meu Drive, arquivos compartilhados e drives
compartilhados, buscar nomes, enviar arquivos e salvar cópias de arquivos
baixáveis. O Google continua determinando a permissão efetiva sobre cada
recurso. O cliente do MCP continua limitado ao escopo e à pasta de trabalho
já autorizados.

Os módulos Telegram, Íris, Catálogo do Drive e Conexões MCP têm telas nativas de
consulta. Tarefas avançadas desses módulos continuam acessíveis em **Área de
trabalho web**. O explorador nativo do MEGA decifra nomes no aparelho e usa o
aplicativo ou site do MEGA somente ao abrir um arquivo explicitamente.
