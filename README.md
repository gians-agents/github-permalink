# GitHub Permalink

Extensão leve e sem dependências externas para copiar:

- **GitHub Permalink** (com SHA do commit atual — permanente)
- **GitHub Branch Link** (link do branch atual)

Aparece no menu de contexto do **editor** e do **Explorer**.

## Características

- Sem autenticação
- Sem chamadas de rede por padrão
- Usa apenas `git` local
- Sempre usa o commit/branch atual (sem cache)
- Avisa quando o link pode dar 404 (arquivo não commitado, commit ou branch não enviados) ou quando há alterações locais no arquivo
- Opcional: `githubPermalink.verifyRemote` confirma no GitHub via `git ls-remote` (usa suas credenciais do git, sem fetch); se o remote SSH falhar (comum em editores sem acesso ao ssh-agent), tenta via HTTPS, que funciona sem credenciais em repositórios públicos; se nada funcionar, avisa e registra o erro do git no output "GitHub Permalink"
- Suporte a seleção de linhas (range)
- Funciona com remotes SSH e HTTPS

## Como instalar

```bash
cd github-permalink
npm install
npm run compile
npx @vscode/vsce package
```
