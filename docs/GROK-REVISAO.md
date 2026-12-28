# Revisão Grok — transferência de arquivos P2P

Frente: `packages/core/src/file-transfer.ts`, `packages/ui/src/controllers/chat-files-controller.ts` e testes `tests/grok-*.test.ts`.

`docs/NEON-REVISAO.md` ainda não existia no momento desta revisão. `docs/CODEX-REVISAO.md` só descreve a divisão de trabalho; não há conflito de arquivos com Codex ou Neon.

## Bugs reproduzidos

Os testes em `tests/grok-file-transfer.test.ts` falharam no código original e passaram depois das correções.

1. **Pacote duplicado abortava o download.** Reenviar o mesmo chunk (`offset` já coberto) caía em `offset !== expectedOffset` e marcava a transferência como erro. Isso é plausível com os dois canais `litecord-file` mantidos em `rtc.ts`.
2. **Cancelamento durante leitura em stream não abortava o reader.** Em arquivos `> 4 MiB`, `pumpOutbound` ficava preso em `reader.read()` até o bloco atual terminar. `cancelTransfer` não chamava `reader.cancel()`.
3. **Object URLs de download sobreviviam à saída da sala.** `triggerBlobDownload` agendava `URL.revokeObjectURL` em 60 s e `destroy()` não cancelava o timer nem revogava a URL.
4. **Arquivo vazio era bloqueado na UI.** `handleFileSelected` rejeitava `file.size <= 0`, embora o motor já concluísse upload/download de 0 bytes só com `file-eof`.
5. **Anexos locais permaneciam registrados após reset do chat.** `sendChatMessage` chamava `registerLocalFile`, mas `resetChatListPatcher` não fazia `unregisterLocalFile`. Na troca de sala, o arquivo da sessão anterior continuava servível.

## Comportamentos revisados que já estavam corretos

- Cancelamento durante `file.slice().arrayBuffer()` não envia pacotes depois do abort.
- Offset futuro / fora de ordem continua falhando fechado, sem aplicar o buraco.
- Progresso de download permanece em `0..100` e `transferred <= size`.
- Desconexão marca erro; após o peer voltar, um novo `startDownload` conclui com outro `transferNumId`.
- `destroy()` já limpava `connectTimer`, `eofTimer` e o stall sweeper.
- Upload e download de arquivo vazio no núcleo já fechavam com `progress: 100`.

O protocolo (`file-req` / `file-accept` / chunks binários de 12 bytes + payload / `file-eof` / `file-cancel` / `file-written`) foi preservado. Duplicatas totalmente cobertas agora são ignoradas; lacunas continuam inválidas.

## Arquivos alterados

- `packages/core/src/file-transfer.ts`
  - ignora retransmissão cujo intervalo já foi recebido;
  - guarda o `ReadableStreamDefaultReader` no job e cancela a leitura em `stopOutbound`;
  - rastreia object URLs e timers de download e revoga tudo em `destroy()`.
- `packages/ui/src/controllers/chat-files-controller.ts`
  - aceita anexo com 0 bytes;
  - registra IDs locais e os remove no reset da sessão / exclusão da mensagem.
- `tests/grok-file-transfer.test.ts` (novo)

## Testes executados

```
npx vitest run tests/grok-file-transfer.test.ts tests/file-transfer.test.ts tests/file-transfer-lifecycle.test.ts tests/preview-and-transfer-races.test.ts tests/chat-search-and-session.test.ts
npx vitest run tests/r2-regressions.test.ts tests/app-controller-modularization.test.ts
npx tsc -b packages/protocol packages/core packages/ui --pretty false
```

Resultado: 13 testes Grok + 28 testes de transferência pré-existentes + regressões de chat passaram; typecheck dos pacotes alterados passou.

## Pendências para o Codex

Não alterei `rtc.ts`, `room-session-controller.ts` nem `app-controller.ts`. Pontos exatos:

1. **`packages/ui/src/controllers/room-session-controller.ts` ~1011–1028 (`changingCommunity`)**  
   A troca de sala chama `teardownAllRtcPeers()` e `resetChatListPatcher()`, mas **não** chama `getFileTransfer().destroy()`. `leaveRoom` (~1179) chama `destroy()`.  
   Reprodução: concluir um download (cria object URL / OPFS retido), entrar em outra comunidade sem passar pelo leave. Sem `destroy()`, URLs, arquivos OPFS de preview e `activeByFileId` da sala anterior só somem depois dos timeouts internos.  
   Pedido: chamar `getFileTransfer().destroy()` no bloco `changingCommunity`, no mesmo espírito do leave.

2. **`packages/core/src/rtc.ts` `releaseFileChannels` ~1710–1722**  
   `onclose` é anulado antes de `dc.close()`, então esse caminho **não** dispara `onFileChannelClose`. `removePeer` (~5361–5362) chama `onFileChannelClose` depois, então a remoção de peer está coberta.  
   Reprodução: se algum fluxo só fizer `releaseFileChannels` sem `removePeer`, o download fica em `connecting`/`downloading` até o stall de 30 s.  
   Pedido: notificar `onFileChannelClose` ao liberar o último canal, ou garantir que todo teardown passe por `removePeer`.

3. **`packages/core/src/rtc.ts` `fileDc.onclose` ~1578–1581**  
   Quando o último canal `litecord-file` fecha, `onFileChannelClose` é tratado pela UI como desconexão completa do peer (`handlePeerDisconnected`), mesmo que o canal de controle continue aberto.  
   Reprodução: fechar só o canal de arquivo no meio de um download; a transferência aborta. O retry funciona se o peer ainda estiver em `rtc.peers`.  
   Pedido: distinguir queda do canal de arquivo de saída do peer, se a reconexão do canal dever retomar a transferência.

`destroy()` continua sem enviar `file-cancel` de propósito: testes existentes contam chamadas a `sendToPeerById`, e a saída da sala já derruba o RTC em seguida.
