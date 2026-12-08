# Adaptadores SLWS

O runtime principal permanece em `../slws.js`. Adaptadores de outras linguagens devem chamar o protocolo JSON documentado em `../slws-host.mjs`, sem duplicar o interpretador.

Cada adaptador futuro deve:
- enviar uma solicitação JSON com `op: "run"` e `source`;
- ler uma única resposta JSON;
- preservar os códigos de erro SLWS;
- não executar nem avaliar código recebido como JavaScript.
