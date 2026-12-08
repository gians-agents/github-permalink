# GitHub Permalink

Extensão leve e sem dependências externas para copiar:

- **GitHub Permalink** (com SHA do commit atual — permanente)
- **GitHub Branch Link** (link do branch atual)

Aparece no menu de contexto do **editor** e do **Explorer**.

## Características

- Sem autenticação
- Sem chamadas de rede
- Usa apenas `git` local
- Cache de 30s das informações do repositório
- Suporte a seleção de linhas (range)
- Funciona com remotes SSH e HTTPS

## Como instalar

```bash
cd github-permalink
npm install
npm run compile
npx @vscode/vsce package
