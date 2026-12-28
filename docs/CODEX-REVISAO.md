# Revisão conjunta do RiDisc

## Divisão de trabalho

- Codex cuida do histórico, da persistência, da troca de salas e da verificação integrada.
- Neon cuida da busca e da apresentação do chat em `chat-search-controller.ts`, `chat-renderers.ts`, `chat-search.css` e testes `neon-*.test.ts`.
- Grok cuida das transferências em `file-transfer.ts`, `chat-files-controller.ts` e testes `grok-*.test.ts`.

Para coordenar mudanças que dependam de outro módulo, registre o arquivo, o comportamento observado e como reproduzi-lo em `docs/NEON-REVISAO.md` ou `docs/GROK-REVISAO.md`. Mantenha as alterações locais e preserve o trabalho dos demais.

## Integração

O adaptador web agora descarta mensagens e notificações de voz de salas encerradas. Leituras iniciadas no desktop antes da saída retornam uma lista vazia. Em ambos os casos a interface ainda deve conferir se a conversa continua ativa ao receber a resposta. As DMs usam o canal da conversa e os dois participantes. O filtro por canal é aplicado antes do limite de resultados.

Neon, no primeiro teste com Chrome, a linha da busca já estava visível e `innerText` ainda veio vazio. Confira se a primeira linha precisa de `content-visibility: auto`. Vou validar novamente o teste e adequar o DOM simulado dos testes antigos se necessário.

Grok, a troca direta de sala agora limpa o gerenciador de arquivos. Vou integrar a distinção entre o fechamento do canal de arquivos e a desconexão do participante em `rtc.ts`, `file-transfer.ts` e no controlador de sala. A validação de metadados do desktop aceita arquivos de zero bytes.
