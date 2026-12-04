# RHEA Drive explorer

Open **RHEA → Google Drive**. **Envios e fila** opens uploads and their queue. **Meu Drive** opens the separately authorized account browser. The explorer exposes direct-child navigation, breadcrumbs, list and grid views, name prefix search, filters, pagination, selection across loaded pages and metadata. Name and date are ordered by Drive. Size and MIME order apply within a loaded page. The web interface can create, rename, move, stream downloads and move confirmed selections to the reversible Google Drive trash.

Every target is resolved against the authorized Google account. The current root must be an accessible, unique, app-marked folder named RHEA directly under that account's My Drive. The server checks actual Drive metadata and follows each file's real parents to that root. It rejects outside IDs, shortcuts, ambiguous or inaccessible parents, cycles, paths deeper than 32 nodes and trashed nodes. Move checks both source and destination. The root is immutable through these endpoints. Google Drive does not expose an atomic cross-resource ancestry transaction, so edits performed directly on Drive by another client can race the metadata checks. The service rereads changed metadata before treating an operation as confirmed.

The existing `drive.file` scope imposes a per-file visibility boundary even inside the root. Creating and uploading through Rhea establishes app visibility. Google Picker may grant explicit access to additional files in a future increment. A known Drive ID is insufficient.

**Meu Drive** can browse, search, rename and move files that already exist in the connected account. Open the browser, choose **Autorizar acesso ao Drive completo**, and approve Google’s consent screen for the intended account. Search for **PIXIV**, open the folder, select a file, then open its destination and confirm the move. The file's original parent and revision are checked again before writing. The scoped RHEA workspace and MCP grants keep their existing root. Image recognition and duplicate review remain in **Catálogo do Drive**, using the configured PIXIV collection.

## Interface

Both explorers share one visual language, taken from Fluent 2 and Adobe Spectrum rather than Material: a command bar over a details list, a tinted file-type tile per row (`src/rhea/file-icons.mjs`), one tonal state layer for hover, press and selection, and a single gold primary per area. The styles live in `src/rhea/explorer.css` and use only the tone tokens, so Floresta, Terra and Marfim all apply.

- **Meu Drive** shows a consent card with the gold **Autorizar acesso ao Drive completo** action until the account is authorized. After that it shows a command bar (search, **Desconectar Meu Drive**), breadcrumbs, and rows with icon-only commands. Their accessible names keep the long wording (**Renomear …**, **Selecionar … para mover**, **Abrir …**). Renaming and moving ask for confirmation in an in-page dialog instead of the browser's `prompt` and `confirm`.
- **Pasta de trabalho da RHEA** keeps its toolbar ids. Rows have a checkbox, a file-type tile, the size and date, and one **Ações** menu (download, properties, rename, move, trash, open on Drive) that closes on Escape, outside click or choice. Grid view renders tiles.
- Loading shows skeleton rows and an empty folder or search shows an empty state. Motion uses the `--motion-*` tokens and is off under `prefers-reduced-motion`.

Text and Markdown are limited to a 64 KiB preview. Markdown shows safe headings and paragraphs through text nodes. It does not load links, HTML or embeds. Eligible JPEG, PNG, WebP, GIF, MP4 and WebM are loaded on request up to 12 MiB, with native media controls. PDF, ZIP and GLB/GLTF currently have metadata and external opening or attachment download. Embedded rendering of those formats requires a separate sandbox and resource-budget pass. There are no automatic model loads.

For acceptance, create two folders in a test account, send a synthetic file into one of them and use the in-app UI to rename it and move it. Open its receipt and compare the location in Drive. Try an authorized Drive ID located outside the root and expect the scoped endpoint to refuse it. Use a synthetic file for trash and verify that Drive can restore it.

The browser test in `apps/web/tests/rhea-mobile-smoke.py` uses Playwright Chromium in a 390×844 touch viewport. It checks ten automatic queue entries, one isolated failure, exact request bytes, IndexedDB recovery across reload, basic explorer actions and layout overflow with a simulated API.

## Catálogo do Drive

Em **Arquivos do Drive → Catálogo do Drive**, escolha uma coleção autorizada, navegue nas subpastas e carregue as páginas que quiser revisar. A grade destaca duplicatas exatas pelo checksum e imagens cujo lado menor tem menos de 720 pixels. Os demais arquivos aparecem com o tipo e um link para abrir no Drive. Google Docs nativos e formatos de texto compatíveis oferecem uma prévia local de até 64 KiB. As marcações duram enquanto a pasta estiver aberta.

Para buscar por imagem, escolha até três referências locais e clique em **Comparar imagens**. O navegador ordena as ilustrações já carregadas por semelhança com qualquer uma das referências, em lotes de até 72. O MobileNet V3 roda no navegador e a busca usa os pixels, independentemente dos nomes de arquivo. A pontuação mede semelhança visual geral. Valide manualmente as personagens nos resultados, especialmente quando o desenho muda muito entre artistas. O navegador baixa os pesos públicos com digest fixo do Google e processa as prévias e referências na mesma aba. A RHEA oferece a grade e a triagem em modo de leitura.

Em **Encontrar personagem online**, pesquise por nome no MyAnimeList (via Jikan) e nas wikis Fandom configuradas. O IMDb pode ser aberto para conferir elenco e créditos. A ficha informa a origem e os nomes alternativos disponíveis. Ao escolher **Usar como referência**, a RHEA compara a imagem pública com as ilustrações da pasta no navegador.

**Buscar personagem pelos traços** parte de uma imagem analisada. O modelo local procura sinais como cor do cabelo, olhos, orelhas, cicatrizes ou acessórios. Com pelo menos dois traços reconhecidos, a RHEA consulta wikis de fãs e compara até seis referências públicas com a imagem de origem no navegador. A busca funciona também quando o modelo local desconhece o nome do personagem. Traços ambíguos ou possivelmente pertencentes a pessoas diferentes podem ser omitidos. A lista mostra candidatos e suas fontes para conferência. A cobertura varia conforme as fontes, os traços visíveis e a disponibilidade de imagens de referência.

Os provedores recebem o nome ou os traços consultados. A imagem particular, seu nome de arquivo e seu ID ficam na sessão da RHEA.

Em **Analisar personagens e conteúdo**, selecione localmente um WD Tagger ONNX com entrada BGR `float32` de 448 × 448 e o `selected_tags.csv` da mesma versão. O modelo é opcional. Um exemplo de par é o [WD ConvNext Tagger v3 quantizado com entrada original](https://huggingface.co/Smashinfries/wd-convnext-tagger-v3-onnx-mobile/blob/main/wd-convnext-tagger-v3-quint8.onnx), com o [CSV do WD ConvNext Tagger v3](https://huggingface.co/SmilingWolf/wd-convnext-tagger-v3/blob/d39e46d/selected_tags.csv). O navegador processa até 12 imagens carregadas por vez e mantém os resultados na sessão da pasta. O filtro de personagens usa as sugestões do modelo e aceita nomes alternativos separados por `|`. A primeira análise pode demorar, especialmente no celular.

**Ver sequência** agrupa nomes com o mesmo prefixo e sufixos numéricos, como `serie_p0.jpg` e `serie_p1.jpg`, em ordem de quadro. Cada imagem recebe sua própria estimativa de conteúdo a partir dos pixels. **Possível conteúdo explícito** mostra as estimativas limítrofes ou provavelmente explícitas. **Conteúdo sinalizado para revisão** inclui também as estimativas sensíveis e incertas. Abra a sequência a partir do resultado para comparar os quadros e marque individualmente os que requerem revisão.

### Ativação em uma instância

1. Em um projeto Google Cloud com a API do Drive habilitada, crie uma conta de serviço dedicada ao catálogo, sem delegação de domínio. Compartilhe a pasta do catálogo com o e-mail da conta de serviço como **Leitor**.
2. Configure os valores abaixo fora do Git, no ambiente privado das Pages Functions protegido pelo Cloudflare Access. Guarde a credencial no campo **Secret**. Use apenas imagens sintéticas nos testes versionados.

| Configuração | Valor |
| --- | --- |
| `RHEA_IMAGE_CATALOG_FOLDER_ID` | ID da pasta para instalações com uma única coleção legada, em modo de leitura. |
| `RHEA_IMAGE_CATALOG_COLLECTIONS` | Lista JSON de até 20 coleções. Cada item tem `key`, `name`, `folderId` e modo `read` ou `rw`. A primeira é a seleção inicial. |
| `RHEA_IMAGE_CATALOG_OWNER_SUB` | Identificador `sub` do proprietário no aplicativo Cloudflare Access da instância. |
| `RHEA_IMAGE_CATALOG_SERVICE_ACCOUNT` | JSON da chave da conta de serviço. A função lê `client_email` e `private_key`. |
| `RHEA_IMAGE_CATALOG_WRITE_SERVICE_ACCOUNT` | Chave da conta de serviço de escrita. Usada para renomear mediante ação explícita em coleções `rw`. Compartilhe com ela somente as pastas nas quais precisa escrever. |
| `RHEA_CHARACTER_FANDOM_WIKIS` | Até quatro subdomínios de wikis Fandom separados por vírgula. Use os segmentos anteriores a `.fandom.com`. |
| `RHEA_CHARACTER_SEARCH_KEY` | Chave opcional do Brave Search API, configurada como Secret. Habilita descobrir páginas de wikis Fandom além das já configuradas. |

A busca online por traços fica disponível quando houver uma wiki Fandom configurada ou uma chave do Brave. O MyAnimeList e o link para o IMDb estão disponíveis na busca por nome.

O catálogo usa a credencial de leitura para listagem e prévias. A API verifica o usuário do Cloudflare Access e a ancestralidade no Drive. Uma raiz configurada dentro de outra coleção exige a seleção da coleção própria, inclusive para renomear. A ação de escrita confere o modo da coleção, a capacidade `canRename` da conta de escrita e o nome que o usuário viu. A política de cada coleção é configurada no ambiente privado. Alterações concorrentes no Drive podem ocorrer entre a verificação e a alteração porque são operações separadas. Para revogar o acesso no Google, retire o compartilhamento da pasta e revogue a chave da conta de serviço quando necessário.

Em **Arquivos do Drive**, use **Usar esta pasta nos próximos envios** para escolher uma subpasta do workspace de assets. A preferência vale para a conta e o navegador atuais. O envio valida a pasta novamente contra a raiz do workspace. O acesso ao Meu Drive inteiro exigiria um consentimento OAuth separado do usuário, pois a conta de serviço enxerga os itens compartilhados com ela.

Antes de apontar para o acervo, compartilhe uma pasta de teste com um bundle sintético e imagens em subpastas. Confira os filtros, compare uma referência com uma imagem cujo nome não identifica o conteúdo e verifique que outra identidade do Access e um ID de pasta externa recebem uma recusa.

[Contas de serviço do Google](https://developers.google.com/identity/protocols/oauth2/service-account?hl=pt-br) · [MobileNet V3 para semelhança de imagens](https://developers.google.com/edge/mediapipe/solutions/vision/image_embedder) · [Licença do MediaPipe](../apps/web/public/rhea-ui/licenses/mediapipe-apache-2.0.txt)

## Navegador do Meu Drive (`/rhea/gdrive`)

Página própria para o Meu Drive completo, nas três cores do logo do Drive (azul, verde e amarelo) sobre um fundo azul profundo, com tom claro equivalente. A RHEA verde continua nas outras páginas. Pastas aparecem primeiro, em blocos; os arquivos vêm depois, em lista ou grade com miniaturas.

### O que a página faz

- **Visões:** Meu Drive, compartilhados comigo, drives compartilhados, favoritos, recentes e lixeira.
- **Filtros e ordem:** busca por nome, tipo (imagens, vídeos, áudio, PDF), ordenação por nome, modificação, criação ou tamanho, com a direção invertível. Pastas sempre antes dos arquivos.
- **Alterações:** renomear, mover (seletor de pastas ou arrastar para uma pasta ou para o caminho), copiar, favoritar, baixar, criar pasta, enviar à lixeira e restaurar, em um item ou em seleção múltipla. Cada alteração mostra um aviso com **Desfazer**. A RHEA **não apaga de forma definitiva**: só usa a lixeira reversível do Drive.
- **Detalhes:** prévia da imagem, tipo, tamanho exato, dimensões, datas, proprietário, última edição e links do Pixiv.
- **Atalhos:** `/` busca, `Esc` fecha menu, seleção ou detalhes, `Delete` envia a seleção à lixeira.

### Reconhecimento de arquivos

Tudo roda no navegador, em cima dos módulos do catálogo de imagens. As imagens chegam pela sessão do Meu Drive (`mobile-drive-image`), nunca por um link do Google, e não saem da aba.

| Reconhecimento | Como funciona |
| --- | --- |
| **Pixiv** | O ID da obra vem do fim do nome (`12345678_p0`, `Título 12345678`). Nomes de câmera e capturas de tela são ignorados. Uma pasta `Nome (ID)` indica o artista. A página mostra links para a obra e para o artista. As regras são as mesmas do app Android e de `tools/shaft_migrate.py` (`apps/web/src/rhea/pixiv.mjs`). |
| **Personagens e obras** | Modelo WD Tagger local (ONNX e CSV da mesma versão). Fica guardado no IndexedDB deste navegador e pode ser esquecido na própria página. Mostra personagens, obras, traços e classificação de conteúdo, e propõe um nome que **preserva o ID do Pixiv**. |
| **Semelhança** | Referência pública de MyAnimeList/Fandom ou uma imagem sua, comparada com MobileNet (MediaPipe). Ordena as imagens por semelhança. |
| **Qualidade** | Baixa resolução, imagens quase todas escuras ou claras, cópias exatas (MD5) e imagens parecidas. |

O destaque (Pixiv, Personagem, Semelhantes, Duplicatas, Baixa resolução) filtra a lista sem alterar nada.

### Organizar por artista (Pixiv)

1. A RHEA lê as imagens da pasta e as pastas `Nome (ID)` que já existem ao lado delas. Uma obra que já está em uma pasta de artista reaproveita essa pasta.
2. Para as demais, consulta o Pixiv **uma obra por vez, com pelo menos um segundo entre pedidos**, e envia somente o ID da obra (`mobile-drive-pixiv`, do lado do servidor, sem cookies nem redirecionamentos, resposta de até 2 MiB). Em caso de pausa do Pixiv (429/503), a consulta para e a autoria já confirmada fica guardada no navegador para a próxima vez.
3. A prévia lista cada destino. Imagens sem ID, de obra indisponível, de autoria ambígua ou de pasta de artista duplicada ficam onde estão. Nada se move antes da confirmação.
4. Ao confirmar, a RHEA move até 20 imagens por pedido para `Nome (ID)`, com o nome original. **Não há desfazer automático.**

### Permissões e configuração

O escopo é o do acesso completo (`https://www.googleapis.com/auth/drive`), separado do Drive básico e dos grants do MCP (ver [android-full-drive.md](android-full-drive.md)). Não há escopo novo: as ações novas usam o mesmo token. O servidor precisa de `RHEA_FULL_DRIVE=true`, `RHEA_FULL_DRIVE_CLIENT_ID`, `RHEA_FULL_DRIVE_CLIENT_SECRET` e `RHEA_COOKIE_KEY`, além do URI de retorno `/api/rhea/mobile-drive-callback` no cliente OAuth. Sem isso, a página explica o que falta em vez de falhar em silêncio. O login volta para `/rhea/gdrive` (`mobile-drive-connect?from=gdrive`), inclusive quando a autorização é recusada.

| Ação (API) | Método | Observações |
| --- | --- | --- |
| `mobile-drive` | GET | `folder`, `view` (`shared`, `drives`, `starred`, `recent`, `trash`), `search`, `kind`, `order`, `direction`, `page`. Cada item traz `can` (renomear, mover, copiar, baixar, lixeira, restaurar). |
| `mobile-drive-trash` | POST | Lixeira reversível. Confere revisão e permissão. |
| `mobile-drive-folder` | POST | Cria pasta. Recusa nome repetido e pai sem permissão. |
| `mobile-drive-copy` | POST | Copia ao lado do original. Recusa pastas e nomes repetidos. |
| `mobile-drive-star` | POST | Favorita ou desfavorita. |
| `mobile-drive-move` | POST | Agora também move pastas, sem ciclos. |
| `mobile-drive-info` | GET | Proprietário, última edição, descrição. |
| `mobile-drive-image` | GET | Bytes da imagem (miniatura ou original dentro dos limites), com `Content-Disposition: attachment`. |
| `mobile-drive-characters`, `mobile-drive-reference` | GET | Referências públicas de personagens, sem a conta de serviço do catálogo. |
| `mobile-drive-pixiv` | GET | Autoria por ID de obra. |

As ações de escrita exigem que a conta enviada seja a da sessão atual; se a conta mudou, a página recarrega. O acesso ao Cloudflare Access continua obrigatório em todas as rotas.

### Espelho no Private

`scripts/mirror-ui.mjs` copia a página e os módulos de `src/rhea/`. O Private mantém as próprias Functions: acrescente as rotas novas ao seu `[action].js` (e a entrada `/rhea/gdrive` ao `_headers`) antes de publicar. `drive-files.mjs` e `image-catalog-drive.mjs` são do host; `mobile-drive.mjs` importa `serveRaster` deste último.
