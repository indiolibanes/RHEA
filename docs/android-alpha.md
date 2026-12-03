# RHEA para Android · 0.2.0-alpha.3

A alpha reúne a RHEA web e as ferramentas locais do Android em uma tela inicial.
Cada instalação continua usando o próprio domínio, políticas de acesso e serviços
conectados. Informe o endereço HTTPS da RHEA web em **Workspace web** ou use
**Alterar endereço** para migrar para outro domínio mais tarde.

| No app | O que abre |
| --- | --- |
| Arquivos do Drive | Navegação, busca, prévias, downloads e organização |
| Enviar ao Drive | Seletor de arquivos e fila de envios da RHEA |
| Conexão Google Drive | Conexão OAuth, verificação e desconexão |
| MEGA | Navegação de pastas compartilhadas |
| Telegram | Biblioteca, metadados, inventário, reconstrução e acompanhamento |
| Íris | Descoberta de mídia e criação de pacotes |
| Catálogo do Drive | Coleções de ilustrações e comparação por referência |
| Conexões MCP | Sessões de assistentes, autorizações e permissões |
| Organizar biblioteca | [Shaft no aparelho e arquivos do Pixiv no Drive](android-full-drive.md) |
| Arquivos locais | Abrir, receber, compartilhar e salvar cópias de arquivos, além de guardar atalhos |

O Drive, a organização da biblioteca e as consultas de mídia usam telas
nativas. O login do Access e o consentimento Google abrem no navegador.
Para preparar o servidor e conferir o escopo de cada conexão, consulte o
[guia do Drive completo](android-full-drive.md). As imagens organizadas pelo
Shaft ficam no aparelho.

Ao escolher **RHEA** no menu de compartilhamento do Android, os arquivos
aparecem em **Arquivos locais**, na seção **Arquivos desta sessão**. Use
**Salvar uma cópia** para guardar um arquivo recebido na pasta escolhida.

## Compilar

Use JDK 21, Android SDK 35 e Build Tools 35.0.0. Para testar e compilar a partir de
`apps/android`:

```sh
./gradlew :app:testDebugUnitTest :app:lintDebug :app:assembleDebug
```

Use `-PrheaWorkspaceOrigin=https://workspace.example.com` para predefinir a origem
numa compilação de teste. O endereço também pode ser definido no app. Configure
o workspace e as integrações pelos guias do projeto antes de testar os módulos
conectados com uma conta autorizada.
