# Instalar a RHEA em várias contas

## Para quem vai conectar

1. Acesse a RHEA protegida e entre com sua própria identidade Access. Em **Armazenamento**, conecte o seu Google Drive. Confirme a conta no Google e confira a pasta RHEA com um arquivo sintético.
2. Em **Assistentes conectados**, encontre a URL HTTPS em **URL do MCP**. Use a mesma URL para cada conta do mesmo ambiente RHEA. Separe os ambientes se quiser Drives, política ou operadores diferentes.
3. Na **Central de segurança MCP**, escolha o cliente OAuth indicado pelo operador, dê um nome como **ChatGPT pessoal** ou **ChatGPT Business** e selecione **Preparar conexão**.
4. No mesmo navegador, abra o assistente na conta desejada. Inicie a conexão com o MCP. Na RHEA, confira o navegador, a conta Google e o destino do retorno. Autorize leitura ou escolha explicitamente outra permissão disponível.
5. Em nova conversa, execute `rhea_connection_status` e liste o arquivo sintético. Volte à Central e verifique a atividade. Repita os passos 3 a 5 para cada conta. Prepare uma conexão por vez. Se o provedor já tiver um vínculo, inicie uma nova autorização pela interface dele.
6. Para interromper uma conexão, selecione **Revogar** ao lado do rótulo. **Revogar minhas autorizações** encerra os grants da identidade Access atual. O proprietário pode acionar a revogação de emergência de toda a instância. A revogação MCP mantém o vínculo Google. Para suspender novas autorizações durante um incidente, o operador deve bloquear a política no Worker e nas Functions. Para removê-lo, desconecte o Drive no painel de Armazenamento.

## Distribuição por provedor

| Contexto | Instalação e autorização |
| --- | --- |
| ChatGPT pessoal | Em conta elegível no ChatGPT Work web, abra **Plugins → Adicionar servidor MCP personalizado** e indique a URL. Confira a disponibilidade na conta antes de depender dela. O guia oficial demonstra um plugin pessoal. A disponibilidade exata e o OAuth da conta pessoal precisam de homologação. |
| ChatGPT Business | Proprietário ou administrador revisa, testa e publica a configuração para o workspace. Cada usuário que vai usar o Drive passa pelo próprio consentimento na RHEA. Uma publicação em um workspace não instala o plugin em contas pessoais ou em outros workspaces. |
| Distribuição pública | A OpenAI documenta empacotamento, submissão e revisão no diretório de plugins. A publicação torna a configuração encontrável. Mantenha a autorização de dados na RHEA e só distribua para terceiros após a homologação do modo pretendido. |
| Claude | Acesso em **Customize → Connectors** nas contas elegíveis. Configure a identidade publicada do Claude ou um cliente pré-registrado conforme a implantação. Use o callback oficial exibido ou documentado. Confirme consentimento no navegador. |
| Gemini CLI | Reutilize a configuração JSON mostrada na RHEA e execute `/mcp auth rheaDrive` na instalação que precisa de consentimento. O cliente loopback só pode variar a porta se isso estiver explicitamente configurado. |

[OpenAI (conectar e testar)](https://developers.openai.com/plugins/deploy/connect-chatgpt) · [OpenAI (plugin pessoal)](https://developers.openai.com/plugins/quickstart) · [OpenAI (Business e Enterprise/Edu)](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt) · [OpenAI (submissão)](https://developers.openai.com/plugins/deploy/submission) · [Anthropic (conectores)](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp)

## Para quem opera

| Modo | Quem pode autorizar | Configuração |
| --- | --- | --- |
| Privado (padrão) | Sujeitos Access listados pelo operador | Defina `owners` e, se necessário, `allowed`. Se a política estiver ausente ou inválida, o MCP fica bloqueado. |
| Convite | Usuários listados e sujeitos com convite aceito para o cliente selecionado | `mode: "invite"`, vínculo persistente e `RHEA_MCP_TENANT_ONLY=true` em uma implantação separada. O proprietário gera um código válido por 24 h para o `sub` Access e o cliente. O destinatário informa o código na própria RHEA. A permissão de leitura permanece até revogação. Revogue o convite na Central para encerrar os grants desse par. |
| Multiusuário | Sujeitos aceitos pelo Access no ambiente dedicado, com consentimento e Drive próprios | `mode: "multi-user"`, vínculo persistente e `RHEA_MCP_TENANT_ONLY=true`. Contas não listadas ficam em leitura. O modo é opt-in. |

```json
{"mode":"private","owners":["synthetic-owner-subject"],"allowed":[]}
```

Armazene o JSON em `RHEA_MCP_ACCESS_POLICY` no Worker e nas Functions. Use o `sub` da aplicação Access verificada, exibido ao próprio sujeito na Central. Configure este valor num ambiente protegido. Convites são códigos de inscrição, sem credenciais do Google ou MCP. Envie o código apenas ao destinatário. Os modos Convite e Multiusuário não substituem a política Access. Não adicione terceiros à implantação privada de administração. Use domínio, Access, consentimento Google, D1 e segredos dedicados e audite também as rotas host-owned.

Cadastre a identidade do cliente com o callback exato mostrado no provedor. A OpenAI documenta um par estável compatível com identificação de emissor RFC 9207, `https://chatgpt.com/oauth/client.json` e `https://chatgpt.com/connector_platform_oauth_redirect`. Alguns cadastros usam URLs específicas. A RHEA permite IDs HTTPS pré-configurados sem buscar documentos arbitrários, aceita `none` e o cliente confidencial já configurado com `client_secret_post`. Não oferece registro dinâmico ou assertions `private_key_jwt`. Selecione no provedor uma opção compatível com as capacidades reais do gateway e confira o método na conta em que será instalado. Em clientes confidenciais, entregue o segredo somente à integração autorizada, pelo fluxo protegido do provedor. [Autenticação oficial OpenAI](https://developers.openai.com/plugins/build/auth)

A RHEA guarda grants independentes, inclusive sob o mesmo ID de cliente. O provedor pode reutilizar uma conexão existente conforme suas regras. A RHEA não recebe por este OAuth um identificador interno verificável da conta ou do workspace do ChatGPT ou Claude. Os nomes são etiquetas fornecidas pelo usuário. Compartilhar uma configuração não compartilha tokens, autorizações ou sessões. Um mesmo grant permanece destinado ao contexto em que o usuário concluiu o consentimento; o acesso a um Drive por múltiplas contas é uma decisão explícita do usuário.

| Sintoma | Verificação |
| --- | --- |
| Conexão não pode ser preparada | Consulte política, sujeito Access, modo e cliente selecionado. Em Convite, verifique se o destinatário aceitou o código para esse cliente. |
| Revisão expirou ou não abriu | Prepare novamente e inicie no assistente no mesmo navegador, dentro de dez minutos. Verifique o callback registrado. |
| `invalid_client` | Confira o ID, callback e método configurados no cliente e no Worker. Registre exatamente o ID emitido ou exibido pelo provedor. |
| Drive persistente pede nova autorização | Reconecte a conta Google na RHEA. O operador deve conferir o consentimento offline, o vínculo e as credenciais Google das duas aplicações. |
| Ferramenta ausente | Verifique o escopo do grant e atualize as ferramentas no provedor. Confirme as políticas do workspace Business. |

[Plano de implantação, rollback e homologação](mcp-security.md)
