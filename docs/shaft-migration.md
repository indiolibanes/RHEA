# Migrar imagens antigas do Shaft por artista

O utilitário local da RHEA lê os IDs das obras nos nomes dos arquivos de
`Pictures/ShaftImages` e organiza as imagens em
`Pictures/Shaft/Illusts/Artista (ID)/`. Ele mantém o nome original de cada
imagem e coloca todas as páginas da mesma obra na pasta do artista.

O organizador reaproveita pastas existentes pelo ID do artista. Primeiro busca
a mesma obra entre os arquivos já organizados. Quando precisa consultar o Pixiv,
envia somente o ID da obra e guarda os pares obra–autor num cache local.

## Pelo app Android da RHEA

1. Na tela inicial do app da RHEA, toque em **Organizar biblioteca** e escolha **Neste aparelho · Shaft**.
2. Selecione **Pictures** no armazenamento interno e permita o acesso à pasta.
3. A RHEA prepara a prévia assim que você autoriza. Confira **Ver prévia por artista**,
   toque em **Mover** e confirme para aplicar.

O seletor do Android concede à RHEA acesso à pasta. O app move os arquivos
diretamente no armazenamento do aparelho. As obras são consultadas uma por vez
e a autoria confirmada fica no cache do app. Você pode pausar a consulta,
mover as imagens já prontas e retomar o restante usando a mesma pasta.
Ao pausar uma movimentação, o app termina o arquivo em andamento e mostra o
total movido. A prévia e o trabalho em andamento acompanham as mudanças de
configuração da tela. Se o Android encerrar o processo, reabra a pasta para
montar uma prévia dos arquivos restantes.

## Pelo terminal, como alternativa

Instale o [Termux](https://github.com/termux/termux-app#installation), coloque
[`shaft_migrate.py`](../tools/shaft_migrate.py) em `Download` e rode:

```sh
pkg install python less
termux-setup-storage
```

Conceda ao Termux acesso ao armazenamento e gere a prévia offline.

```sh
python ~/storage/downloads/shaft_migrate.py ~/storage/shared/Pictures --offline
```

Para resolver as obras pendentes, gere a prévia com consulta aos metadados públicos do Pixiv.

```sh
python ~/storage/downloads/shaft_migrate.py ~/storage/shared/Pictures
```

A prévia lista o nome, a pasta prevista e o estado de cada imagem. Por padrão,
o plano e o cache ficam em `~/.cache/rhea/shaft/`. Use `--state-dir` nas duas
etapas se precisar salvar o plano em outra pasta fora de `Pictures`.

```sh
less ~/.cache/rhea/shaft/previa.json
```

Depois de conferir, aplique a última prévia. Essa etapa usa somente o plano
local e move os itens marcados como `pronto`.

```sh
python ~/storage/downloads/shaft_migrate.py ~/storage/shared/Pictures --apply
```

Em um computador com Python 3.11 ou mais recente, o mesmo script aceita o caminho
da pasta `Pictures` de uma cópia local que contenha `ShaftImages` e, se disponível,
`Shaft/Illusts`.

## Pendências e retomada

- Obras indisponíveis, nomes sem ID, autoria ambígua e destinos ocupados ficam
  na origem. Se uma pasta de artista mudar depois da prévia, gere outra prévia.
- Nomes típicos de câmera e capturas de tela, como `IMG_20240131.jpg`, ficam
  na origem sem consulta ao Pixiv.
- O modo online faz consultas sequenciais, com pelo menos um segundo entre
  pedidos. Em caso de limitação do Pixiv, aguarde e rode a prévia de novo.
  A próxima execução reaproveita as autorias já confirmadas.
- No Android, o sistema move cada arquivo diretamente e ainda não há como desfazer.
- Ao aplicar pelo terminal, a RHEA grava cada arquivo em um destino livre, verifica a cópia e
  só então remove a origem. O armazenamento precisa ter espaço para uma cópia
  temporária do maior arquivo a migrar. Se uma interrupção brusca deixar a origem
  e o destino presentes, confira a cópia. O script trata esse caso como destino
  ocupado.
