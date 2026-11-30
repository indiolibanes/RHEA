# RHEA Drive explorer

Open **Rhea → Arquivos do Drive**. The explorer exposes direct-child navigation, breadcrumbs, list and grid views, name prefix search, filters, pagination, selection across loaded pages and metadata. Name and date are ordered by Drive. Size and MIME order apply within a loaded page. The web interface can create, rename, move, stream downloads and move confirmed selections to the reversible Google Drive trash.

Every target is resolved against the authorized Google account. The current root must be an accessible, unique, app-marked folder named RHEA directly under that account's My Drive. The server checks actual Drive metadata and follows each file's real parents to that root. It rejects outside IDs, shortcuts, ambiguous or inaccessible parents, cycles, paths deeper than 32 nodes and trashed nodes. Move checks both source and destination. The root is immutable through these endpoints. Google Drive does not expose an atomic cross-resource ancestry transaction, so edits performed directly on Drive by another client can race the metadata checks. The service rereads changed metadata before treating an operation as confirmed.

The existing `drive.file` scope imposes a per-file visibility boundary even inside the root. Creating and uploading through Rhea establishes app visibility. Google Picker may grant explicit access to additional files in a future increment. A known Drive ID is insufficient.

Text and Markdown are limited to a 64 KiB preview. Markdown shows safe headings and paragraphs through text nodes. It does not load links, HTML or embeds. Eligible JPEG, PNG, WebP, GIF, MP4 and WebM are loaded on request up to 12 MiB, with native media controls. PDF, ZIP and GLB/GLTF currently have metadata and external opening or attachment download. Embedded rendering of those formats requires a separate sandbox and resource-budget pass. There are no automatic model loads.

For acceptance, create two folders in a test account, send a synthetic file into one of them and use the in-app UI to rename it and move it. Open its receipt and compare the location in Drive. Try an authorized Drive ID located outside the root and expect the scoped endpoint to refuse it. Use a synthetic file for trash and verify that Drive can restore it.

The browser test in `apps/web/tests/rhea-mobile-smoke.py` uses Playwright Chromium in a 390×844 touch viewport. It checks ten automatic queue entries, one isolated failure, exact request bytes, IndexedDB recovery across reload, basic explorer actions and layout overflow with a simulated API.

## Piloto do catálogo de imagens

Em **Arquivos do Drive → Catálogo de imagens**, navegue nas subpastas e carregue as páginas da pasta que quiser revisar. A grade destaca duplicatas exatas pelo checksum e imagens cujo lado menor tem menos de 720 pixels. As marcações de revisão duram enquanto a pasta estiver aberta.

Para buscar por imagem, escolha até três referências locais e clique em **Comparar imagens**. O navegador ordena as ilustrações já carregadas por semelhança com qualquer uma das referências, em lotes de até 72. O MobileNet V3 roda no navegador e a busca usa os pixels, independentemente dos nomes de arquivo. A pontuação mede semelhança visual geral. Valide manualmente as personagens nos resultados, especialmente quando o desenho muda muito entre artistas. O navegador baixa os pesos públicos com digest fixo do Google e processa as prévias e referências na mesma aba. A RHEA oferece a grade e a triagem em modo de leitura.

Em **Analisar personagens e conteúdo**, selecione localmente um WD Tagger ONNX com entrada BGR `float32` de 448 × 448 e o `selected_tags.csv` da mesma versão. O modelo é opcional. Um exemplo de par é o [WD ConvNext Tagger v3 quantizado com entrada original](https://huggingface.co/Smashinfries/wd-convnext-tagger-v3-onnx-mobile/blob/main/wd-convnext-tagger-v3-quint8.onnx), com o [CSV do WD ConvNext Tagger v3](https://huggingface.co/SmilingWolf/wd-convnext-tagger-v3/blob/d39e46d/selected_tags.csv). O navegador processa até 12 imagens carregadas por vez e mantém os resultados na sessão da pasta. O filtro de personagens usa as sugestões do modelo e aceita nomes alternativos separados por `|`. A primeira análise pode demorar, especialmente no celular.

**Ver sequência** agrupa nomes com o mesmo prefixo e sufixos numéricos, como `serie_p0.jpg` e `serie_p1.jpg`, em ordem de quadro. Cada imagem recebe sua própria estimativa de conteúdo a partir dos pixels. **Possível conteúdo explícito** mostra as estimativas limítrofes ou provavelmente explícitas. **Conteúdo sinalizado para revisão** inclui também as estimativas sensíveis e incertas. Abra a sequência a partir do resultado para comparar os quadros e marque individualmente os que requerem revisão.

### Ativação em uma instância

1. Em um projeto Google Cloud com a API do Drive habilitada, crie uma conta de serviço dedicada ao catálogo, sem delegação de domínio. Compartilhe a pasta do catálogo com o e-mail da conta de serviço como **Leitor**.
2. Configure os valores abaixo fora do Git, no ambiente privado das Pages Functions protegido pelo Cloudflare Access. Guarde a credencial no campo **Secret**. Use apenas imagens sintéticas nos testes versionados.

| Configuração | Valor |
| --- | --- |
| `RHEA_IMAGE_CATALOG_FOLDER_ID` | ID da pasta do catálogo, obtido no link da pasta do Drive. |
| `RHEA_IMAGE_CATALOG_OWNER_SUB` | Identificador `sub` do proprietário no aplicativo Cloudflare Access da instância. |
| `RHEA_IMAGE_CATALOG_SERVICE_ACCOUNT` | JSON da chave da conta de serviço. A função lê `client_email` e `private_key`. |

O catálogo usa a conta de serviço apenas para leitura. A API verifica o usuário do Cloudflare Access e a ancestralidade no Drive antes de apresentar os itens e suas prévias. A conexão existente do Drive e as permissões dos assistentes continuam configuradas separadamente. Para desligar o piloto, remova as variáveis; para revogar o acesso no Google, retire o compartilhamento da pasta e revogue a chave da conta de serviço.

Antes de apontar para o acervo, compartilhe uma pasta de teste com um bundle sintético e imagens em subpastas. Confira os filtros, compare uma referência com uma imagem cujo nome não identifica o conteúdo e verifique que outra identidade do Access e um ID de pasta externa recebem uma recusa.

[Contas de serviço do Google](https://developers.google.com/identity/protocols/oauth2/service-account?hl=pt-br) · [MobileNet V3 para semelhança de imagens](https://developers.google.com/edge/mediapipe/solutions/vision/image_embedder) · [Licença do MediaPipe](../apps/web/public/rhea-ui/licenses/mediapipe-apache-2.0.txt)
