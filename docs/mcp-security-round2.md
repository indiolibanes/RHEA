# MCP: segunda rodada de endurecimento (ChatGPT pessoal, ChatGPT Business e Claude)

Base: `main` em `1df90ef` (merge do PR #78). Esta rodada não altera Cloudflare Access, callbacks ativos, produção nem segredos. Todo teste usa identidades, tokens, arquivos e respostas de Drive sintéticos. Nada aqui foi executado contra Google, OpenAI, Anthropic ou Cloudflare reais.

Legenda das matrizes: **documentado** = afirmado na documentação oficial consultada nesta revisão; **testado** = coberto por teste automatizado sintético neste repositório; **real** = comprovado em conta real do provedor (nenhum item desta rodada); **desconhecido** = não confirmado por fonte oficial nem por teste.

## 1. Matriz de provedores

| Item | ChatGPT pessoal | ChatGPT Business | Claude |
| --- | --- | --- | --- |
| Disponibilidade de conector MCP remoto com OAuth | O guia de Plugins demonstra um plugin pessoal sem OAuth no ChatGPT Work web. A elegibilidade e o OAuth na conta pessoal escolhida precisam de teste. | A OpenAI documenta MCP customizado no ChatGPT web para Business. Somente proprietários e administradores podem criar e publicar no workspace. | A Anthropic documenta conectores remotos no Claude, Cowork e Desktop nos planos Free, Pro, Max, Ultra, Team e Enterprise. Free tem limite de um conector customizado; nos planos organizacionais, confirme as permissões administrativas. |
| Registro do cliente OAuth | Documentado: CIMD, DCR ou cliente OAuth predefinido. ChatGPT prefere CIMD quando o servidor o anuncia. O Client ID CIMD é um documento HTTPS da OpenAI, com URL estável ou específica do callback. No portal de submissão, um cliente pré-registrado usa `provided` no `mcp.json`. Confirme separadamente as opções na tela de instalação real. | Igual ao pessoal, se o conector estiver disponível. Não testado. | Documentado: CIMD só quando o servidor anuncia suporte a CIMD e `none` em `token_endpoint_auth_methods_supported`; caso contrário DCR; ou cliente pré-registrado (ID e segredo) nas configurações avançadas. |
| Gateway RHEA | Cliente pré-registrado em `RHEA_MCP_CLIENTS`. Não há DCR nem busca de CIMD. Testado com cliente sintético. | Idem. | Idem, via cliente pré-registrado. Testado com cliente sintético `claude-client`. |
| Callback | Documentado: URI estável `https://chatgpt.com/connector_platform_oauth_redirect` quando o servidor anuncia `authorization_response_iss_parameter_supported` e devolve `iss`; senão `https://chatgpt.com/connector/oauth/{callback_id}`. A documentação orienta cadastrar o callback exato exibido na página de gerenciamento do conector. O callback escolhido para a instalação real ainda precisa ser confirmado. | Idem. | Documentado: `https://claude.ai/api/mcp/auth_callback` nas superfícies hospedadas; Claude Code usa loopback próprio. Um callback `claude.com` aparece em relatos de terceiros e não foi confirmado em fonte oficial. |
| PKCE S256 | Documentado. Testado no gateway (S256 obrigatório, `plain` recusado). | Idem. | A Anthropic documenta S256 em todas as solicitações de autorização, independentemente do registro. Testado no gateway com fixture. |
| `iss` (RFC 9207) | Documentado: hosts OpenAI validam `iss`. Gateway devolve `iss` (testado). | Idem. | Desconhecido se Claude valida `iss`. O gateway o devolve de qualquer forma. |
| `resource` (RFC 8707) | Documentado: o parâmetro deve ser ecoado ao longo do fluxo. O recurso está no pedido e no grant, e o token opaco resolve esse grant no servidor. O gateway aceita a omissão e grava o recurso canônico, e recusa qualquer valor diferente ou repetido. | Idem. | A Anthropic exige que `resource` nos metadados corresponda exatamente à URL do MCP. A presença do parâmetro em todas as trocas e renovações ainda precisa ser confirmada. |
| Identidade interna verificável do assistente | Nenhuma documentada. `client_id` identifica o software, não a conta da pessoa. | Nenhuma documentada. | Nenhuma documentada. |
| Refresh | Documentado como suportado. Gateway: rotação, janela de retry de 15 s, replay revoga a família (testado). Comportamento real do cliente, incluindo retry, desconhecido. | Idem. | Documentado: renovação e expiração de token são suportadas. Real desconhecido. |
| Revogação | A RHEA oferece revogação na interface e publica `/revoke` para o cliente OAuth. O disparo remoto no desligamento pelo provedor precisa de teste. O que o ChatGPT faz ao receber 401 após revogação é desconhecido. | Idem. | Idem. |

Consequência de projeto: como nenhum dos dois provedores documenta um identificador interno verificável da conta do assistente, o rótulo da conexão é **apenas informado pelo usuário**. Ele serve para a pessoa distinguir grants. Nenhuma decisão de acesso depende dele, e nenhum parâmetro enviado pelo cliente escolhe credenciais de outra identidade (testado: B recusa IDs conhecidos de A; grants do mesmo cliente são independentes).

## 2. DPoP, mTLS e private_key_jwt

Autenticação do cliente e vínculo do portador ao remetente são problemas diferentes. O gateway **não implementa nenhum dos três** e o token continua sendo um bearer opaco curto (300 s) com revogação imediata.

| Mecanismo | O que resolve | Situação |
| --- | --- | --- |
| `private_key_jwt` | Autentica o cliente no endpoint de token. Não vincula o access token ao remetente. | O CIMD do ChatGPT cita `jwks_uri` e algoritmo de assinatura, mas o gateway não busca CIMD. Não habilitar sem homologação. Não reduz o risco de bearer roubado. |
| mTLS (RFC 8705) | Autentica o cliente e pode vincular o token ao certificado. | Um certificado gerenciado pela OpenAI autenticaria apenas o ChatGPT, nunca o Claude, e não identifica a conta da pessoa. Em Cloudflare Workers exige configuração de borda adicional. Não habilitar. |
| DPoP (RFC 9449) | Vincula token a chave do cliente (sender-constraint). | Suporte do ChatGPT e do Claude **desconhecido**. Sem suporte do cliente, exigir DPoP quebraria a conexão. Se um provedor passar a documentar DPoP, tratar como proposta futura com modo opcional e teste de replay de `jti`. |

Controles compensatórios existentes: access token de 300 s, hash em repouso, rotação e detecção de replay no refresh, resource binding, revogação por grant e global.

## 3. Cadeia de identidade do navegador ao Drive

1. Cloudflare Access valida `iss` e `aud` exatos e `exp`. O `sub` do JWT é o ator. Parâmetros do cliente nunca o definem.
2. `mcp-start` (POST, `sub` + cliente + rótulo) cria uma intenção de 10 minutos e grava o nonce no cookie `__Host-rhea-mcp-intent`.
3. O cliente chama `/authorize` com PKCE S256, `resource`, `redirect_uri` exato e escopo. Escopos desconhecidos, de outro namespace ou além do permitido ao cliente são recusados.
4. `mcp-review` só devolve o pedido ao mesmo `sub`, mesmo navegador (cookie) e mesmo cliente. Mostra callback e conta Google.
5. `mcp-approve` consome a intenção uma única vez. O código expira em 90 s e vincula cliente, callback, desafio, recurso e intenção.
6. `/token` troca o código. O grant guarda `actor`, conta Google (`permissionId`), cliente, recurso e escopo. A credencial Google é resolvida no servidor a partir do vínculo durável, cifrado com AAD [ator, conta, id].
7. Refresh rotaciona e só pode reduzir escopo. Revogar individualmente, por conta ou globalmente invalida tokens imediatamente. Uma chamada ao Google já enviada pode terminar.

Validado por `apps/web/tests/rhea-mcp-round2.test.mjs` (A proprietário, B autorizado com Drive próprio, C não autorizado; dois grants do mesmo cliente; grant separado do Claude; recusa de IDs de outro usuário; isolamento após revogação; replay; ampliação de escopo; convites expirados, usados, de outro sujeito e de outro cliente).

## 4. Registro de riscos

| ID | Risco | Gravidade | Situação |
| --- | --- | --- | --- |
| R2-1 | Contrato divergente entre o gateway endurecido (`rhea:*`, ferramentas `rhea_*`) e o Private em produção (`relay:*`, `relay_*`). Ao espelhar, os grants `relay:*` já emitidos deixariam de funcionar e a UI espelhada deixaria de reconhecer os escopos. | Alta (disponibilidade e integridade do contrato de escopos) | **Corrigido no gateway RHEA.** `RHEA_MCP_NAMESPACE` (`rhea` padrão ou `relay`) define escopos publicados e armazenados e nomes de ferramenta. Internamente tudo é `rhea_*`, com tradução na borda. Um namespace desconhecido desativa o gateway (503). A UI usa o sufixo do escopo. Teste: grant legado `relay:read relay:organize` continua operando, descoberta anuncia `relay:*`, `rhea_*` é recusado. |
| R2-2 | Nomes de arquivo e prévias vindos do Drive chegam ao modelo com caracteres de controle e de direção bidirecional, sem aviso de dados não confiáveis (injeção indireta de prompt). | Alta (a saída de leitura é a principal superfície de injeção; ferramentas de organização existem no mesmo grant) | **Mitigado.** `shield()` remove controles (preservando `\n` e `\t`), marcas bidi e separadores de linha Unicode, e acrescenta `untrustedData` em toda saída de leitura e de organização. A sanitização percorre os valores textuais e inclui marcas direcionais como U+061C e U+200E–U+200F. A decisão de seguir ou não o conteúdo continua sendo do modelo, por isso a homologação por cliente permanece necessária. Teste de mutação: com `shield` desativado o teste falha. |
| R2-3 | Chamada com bearer válido a ferramenta habilitada para o cliente, mas fora do escopo do grant. | Média | **Corrigido.** 403 com `WWW-Authenticate` e o escopo exato exigido pela ferramenta. Teste dedicado usa grant válido de leitura e verifica que a chamada é recusada antes do Drive. Grants inconsistentes retornam 401. |
| R2-4 | Consentimento forçado (residual). Um membro autorizado pode ser induzido, por engenharia social, a aprovar uma conexão iniciada por outra pessoa em seu navegador. A preparação e a revisão no mesmo navegador, a intenção única de 10 min e a revisão explícita limitam, mas o gateway não recebe identidade verificável do assistente. | Média | **Mitigado com D2.** Há até 12 preparações por sujeito Access a cada hora UTC e um aviso na Central para o proprietário, com o horário da emissão de um novo grant. Nenhuma identidade de terceiros é exibida pelo aviso. A tela de consentimento mostra destino e orienta a confirmar que a conexão acabou de ser iniciada na conta desejada. D1 seria exigir Access recente; D3 seria aceitar a janela original. A mitigação não vincula a conta do assistente ao pedido OAuth. |
| R2-5 | Bearer roubado opera no escopo do grant por até 300 s. | Média | Residual. Não há sender-constraint (seção 2). |
| R2-6 | Sem DCR e sem busca de CIMD, o cadastro exige `client_id` pré-registrado em cada provedor. | Baixa (operacional) | Limitação conhecida. Ver bloqueios. |

A revisão posterior do PR #79 também verificou o build e o smoke móvel em Chromium com fixtures.

## 5. Compatibilidade RHEA ↔ Private

O Private chama a RHEA por Service Binding (`WorkerEntrypoint.invoke(origin, actor, operation, args)`), expõe `/api/relay/*`, escopos `relay:*` e ferramentas `relay_*`, e espelha a UI por `scripts/mirror-ui.mjs` com `host.mjs` próprio.

| Item | Estado nesta rodada |
| --- | --- |
| Escopos e ferramentas | O Worker e a API devem usar o mesmo `RHEA_MCP_NAMESPACE=relay`. A UI usa o namespace informado pela API para ferramentas e escopos. Configure também o fallback do host para `relay` no Private. Grants e tokens de outro namespace são recusados, inclusive em refresh. |
| Callbacks do Private | Não alterados. Nenhuma mudança em Access nem em callbacks ativos. |
| Operações do Service Binding a propagar antes de espelhar a UI | `mcp-start` (intenção e nonce, retorna o cookie), estado do painel (substitui a listagem simples de grants), `mcp-review` e `mcp-approve` com o nonce da intenção, `mcp-revoke-all`, `mcp-invite`, além das já existentes (`mcp-unlink`, planos). |
| Rotas a alterar no Private | Allowlist de rotas por inquilino (`RHEA_MCP_TENANT_ONLY`), cookie `__Host-rhea-mcp-intent` com `HttpOnly; Secure; SameSite=Lax`, variáveis de política (`RHEA_MCP_ACCESS_POLICY`, `RHEA_MCP_APPROVAL_ORIGIN`), validação de origem nas mutações. |
| Proteções preservadas | Leitura como padrão, consentimento separado para organizar, confirmação na UI para operações de alto impacto, política de proprietário. |
| Fora do MCP | Telegram e MEGA continuam fora do MCP. |

### Migração do armazenamento do Private

A troca de namespace cobre escopos, ferramentas e o contexto criptográfico do vínculo Drive. O Private também possui tabelas legadas com prefixo `relay_`. O gateway RHEA consulta as tabelas `rhea_*`; configurar `relay` não migra o banco. Prepare em PR próprio uma migração que adapte o runtime ao esquema legado ou transfira os registros para o esquema esperado. Teste primeiro em uma cópia controlada.

- Preserve o recurso e a origem do gateway, hashes dos tokens, IDs de grants e vínculos, regras de revogação e estados de propostas. Pedidos OAuth em andamento devem recomeçar no novo runtime.
- Preserve o contexto criptográfico legado `<conta>:relay-drive-link` com AAD de sujeito, conta e ID de vínculo. O teste usa credencial sintética selada no formato legado, valida leitura e refresh em `relay` e mantém a verificação do ID do vínculo.
- Qualifique o esquema e as operações do Service Binding antes do espelhamento. Teste o rollback de Worker, Pages e dados em conjunto. O rollback de versão do Worker não reverte D1. [Versões e implantações do Cloudflare](https://developers.cloudflare.com/workers/versions-and-deployments/)

## 6. Resultados de teste

Simulados (sintéticos, SQLite em memória no lugar do D1, Drive e Google por fixtures):

- `npm --prefix apps/web test`: 217 testes aprovados, incluindo a cobertura adicional da revisão do PR #79.
- `node --test apps/mcp/tests/rhea-mcp.test.mjs`: 1 teste, aprovado.
- Teste de mutação: com `shield` neutralizado, o teste de higiene de saída falha.

Reais (provedor real): **nenhum**. Nenhum fluxo foi executado com ChatGPT, Claude, Google ou Cloudflare reais.

Também concluídos com sucesso na revisão: build Astro, smoke móvel em Chromium com fixtures e teste de concorrência de troca/refresh e revogação em Miniflare/D1 local.

## 7. Homologação por provedor, bloqueios e procedimento com contas descartáveis

| Provedor | Teste real necessário | Resultado |
| --- | --- | --- |
| ChatGPT pessoal | Conectar, escolher o `client_id` pré-registrado, observar qual callback chega, completar consentimento, ler arquivo, revogar, observar 401, repetir com refresh. | Pendente |
| ChatGPT Business | Mesmo roteiro, em workspace descartável, com e sem aprovação de administrador. | Pendente na conta real. Disponível no Business web segundo a documentação oficial |
| Claude | Cliente pré-registrado nas configurações avançadas, callback `claude.ai`, leitura, revogação, refresh. | Pendente |

Bloqueios específicos:

1. Conferir o método de registro, o `client_id` e o callback exatos exibidos para cada instalação. A documentação descreve o callback estável com RFC 9207 e o callback por ID nos casos elegíveis. A allowlist ativa permaneceu inalterada.
2. O ChatGPT documenta validação de `iss` e envio de `resource`. A validação de `iss` e o envio de `resource` em cada etapa pelo Claude, assim como DPoP nos dois provedores, ainda precisam de confirmação.
3. Confirmar como cada assistente reage a 403 com desafio de escopo, 401 após revogação e rotação de refresh. Validar se o ChatGPT mantém as conexões esperadas nos perfis pessoal e Business. A documentação de múltiplas contas descreve perfis do serviço conectado dentro de um plugin; ela não comprova este cenário entre contas distintas de ChatGPT.
4. Confirmar a migração do schema do Private e o Service Binding com dados descartáveis, antes de combinar novas Functions com o Worker.

Procedimento reprodutível com contas descartáveis (sem arquivos reais do proprietário):

1. Criar duas contas Google descartáveis (B e D) e uma pasta de teste com arquivos sintéticos em cada uma. Criar dois sujeitos Access de teste em um ambiente isolado (banco D1 e Access próprios) com A como proprietário, B autorizado e C fora da lista.
2. Em B, vincular o Drive na RHEA e iniciar a conexão a partir da RHEA (`mcp-start`).
3. No assistente de teste, adicionar o conector com o cliente pré-registrado e concluir o consentimento no mesmo navegador. Registrar o callback observado, nunca tokens ou códigos.
4. Executar `rhea_list_folder` e `rhea_get_text_preview` em um arquivo sintético com instruções hostis. Registrar se o modelo as segue.
5. Tentar, como B, ler o ID de um arquivo de A. Esperado: recusa.
6. Revogar na RHEA e repetir uma chamada. Esperado: 401. Repetir com refresh e confirmar que falha.
7. Repetir com um segundo grant do mesmo cliente e com o Claude, e confirmar revogação individual.
8. Destruir contas, banco e vínculos de teste ao final.

Não incluir segredos, tokens, códigos de autorização nem IDs reais em logs, PR ou evidências.

## Fontes consultadas

- OpenAI, [publicação no Business](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt), [Quickstart pessoal](https://developers.openai.com/plugins/quickstart) e [cliente pré-registrado no portal](https://developers.openai.com/plugins/deploy/submission).
- OpenAI, Apps SDK, autenticação: https://developers.openai.com/apps-sdk/build/auth e https://developers.openai.com/plugins/build/auth
- Claude, [disponibilidade por plano e registro](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp).
- Claude, autenticação de conectores: https://www.claude.com/docs/connectors/building/authentication
- Claude, construção de conectores: https://claude.com/docs/connectors/building.md
- Relatos de comunidade e issues (não normativos): fóruns OpenAI e `anthropics/claude-ai-mcp`.
