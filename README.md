# yapack

Site estático que ajuda a escolher a melhor combinação entre **header (banner)** e **foto de perfil** do Twitter/X.

- Você envia várias headers e um ou mais ícones.
- O site monta um mockup realista do perfil para cada combinação, nos modos desktop e mobile, com tema claro ou escuro.
- Cada par recebe uma nota de 0 a 100, e o ranking vai da melhor para a pior.

**Privacidade:** tudo roda no seu navegador. Nenhuma imagem é enviada para servidor nenhum. Os arquivos ficam salvos no **IndexedDB** do próprio navegador.

## Arquivos

| Arquivo | Conteúdo |
| --- | --- |
| `index.html` | Estrutura da página e os 3 passos (Headers → Ícone → Ranking) |
| `style.css` | Visual inspirado no X, mockup do perfil e layout responsivo |
| `app.js` | IndexedDB, uploads, recorte do ícone, mockups, ranking, favoritos e exportação PNG |
| `analysis.js` | Análise de cor e de bordas em `<canvas>` e a pontuação (código comentado) |

Não há build, npm nem dependências externas.

## Publicar no GitHub Pages

1. Crie um repositório no GitHub (pode ser público ou, em planos pagos, privado).
2. Envie os arquivos para a raiz da branch `main`:
   ```bash
   git init
   git add index.html style.css app.js analysis.js README.md
   git commit -m "yapack"
   git branch -M main
   git remote add origin https://github.com/SEU-USUARIO/SEU-REPO.git
   git push -u origin main
   ```
   Se preferir, use **Add file → Upload files** na página do repositório e arraste os arquivos.
3. No repositório, abra **Settings → Pages**.
4. Em **Build and deployment → Source**, escolha **Deploy from a branch**.
5. Em **Branch**, selecione `main` e a pasta `/ (root)`. Clique em **Save**.
6. Em um ou dois minutos o site fica disponível em `https://SEU-USUARIO.github.io/SEU-REPO/`. O endereço aparece no topo da página **Settings → Pages**.

Cada novo `git push` na `main` publica a atualização automaticamente.

## Testar localmente

Dá para abrir o `index.html` direto no navegador, mas alguns navegadores restringem o IndexedDB em arquivos locais (`file://`). O jeito mais confiável é um servidor simples:

```bash
python -m http.server 8000
# depois abra http://localhost:8000
```

## Como funciona

### 1. Biblioteca de headers
- Upload com arrastar e soltar ou pelo seletor, aceitando várias imagens PNG, JPG ou WEBP, com até 15 MB cada.
- Duplicatas são ignoradas pela comparação do hash SHA-256 do arquivo.
- Imagens fora da proporção 3:1 recebem um aviso e um botão **Cortar ao centro (3:1)**. Também existe a opção **Cortar todas**.

### 2. Ícone
- Vários ícones ficam salvos, e um deles fica **ativo**.
- O recorte quadrado central é automático. Dá para ajustar o enquadramento arrastando, com a roda do mouse, com o controle de zoom ou pelo teclado (setas e `+` / `−`).

### 3. Ranking
A nota é uma média ponderada de cinco critérios. Os pesos ficam em sliders e o ranking é recalculado na hora.

| Critério | O que mede | Peso padrão |
| --- | --- | --- |
| Harmonia de cores | Paletas extraídas por k-means em CIELAB, comparadas na roda de cores (monocromáticas, análogas, triádicas, complementares) e pela distância perceptual ΔE2000 | 25 |
| Contraste no avatar | ΔE2000 entre a borda e a média do ícone e o anel do header ao redor do avatar. A faixa ideal fica entre 20 e 55: abaixo disso o ícone some, acima fica brusco | 25 |
| Área coberta | Densidade de bordas (Sobel) e textura na área escondida pelo avatar, em valor absoluto e comparada com o restante do header | 20 |
| Temperatura e saturação | Diferença de temperatura (quente × fria), saturação média e brilho médio | 15 |
| Equilíbrio visual | Penaliza header e ícone igualmente "ocupados" ou um header que chama muito mais atenção que o ícone | 15 |

Cada card mostra a posição, o mockup, a nota, uma barra por critério, as paletas e uma frase que explica a nota. Também tem os botões de favoritar (salvo no IndexedDB) e de baixar o mockup em PNG.

### Desempenho
- A análise usa versões reduzidas das imagens: 150 × 50 px para headers e 96 × 96 px para ícones.
- Os resultados ficam em cache por hash da imagem, no IndexedDB, então nada é recalculado ao recarregar a página.
- As imagens são processadas uma a uma com `requestIdleCallback`, com barra de progresso, sem travar a interface.

### Geometria do mockup
As proporções do avatar estão em `Analysis.LAYOUTS` (`analysis.js`). O CSS do mockup e a análise da região coberta usam esses mesmos números:

- **Desktop:** o avatar ocupa 25% da largura, sobe 15% da largura sobre o header, fica a 16 px da borda esquerda e tem borda de 4 px.
- **Mobile:** o avatar ocupa 21% da largura, metade dele fica sobre o header e a borda tem 3 px.

São aproximações do layout atual do X. Se o X mudar o layout, basta ajustar esses valores.

## Compatibilidade
Funciona em navegadores atuais: Chrome, Edge, Firefox e Safari 16 ou mais recente. O mockup usa *container queries*.

## Limpar os dados
Use **Limpar tudo** no passo 1 ou remova os itens um a um. Para apagar tudo, incluindo cache e favoritos, limpe os dados do site nas configurações do navegador.
