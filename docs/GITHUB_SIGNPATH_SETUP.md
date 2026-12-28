# Guia Completo: GitHub Releases + SignPath Foundation (Assinatura Grátis do `RiDisc.exe`)

Este guia mostra passo a passo como publicar o código do **RiDisc** no GitHub, gerar releases automáticos do `RiDisc.exe` + instalador NSIS na nuvem do GitHub e ativar a **assinatura digital gratuita da SignPath Foundation** (para o Windows 11 / Controle Inteligente de Aplicativos confiar no aplicativo).

---

## Etapa 1 — Criar o repositório público no GitHub e subir o código

1. Crie um repositório **Público** no GitHub chamado `ridisc` (sem marcar README nem License, pois já criamos aqui).
2. Abra o **CODE_SIGNING_POLICY.md** e troque `Richard` pelo seu `@usuario` real do GitHub (ex: `Richard (@seu-usuario)`).
3. No PowerShell, dentro da pasta do projeto (`C:\Users\SnyX\.gemini\antigravity\scratch\litecord`), rode:

```powershell
git init -b main
git status
```

> **Conferência de segurança obrigatória:** verifique no `git status` que `.env.deploy.local`, `.ridisc-build-cache.json`, `node_modules/`, `target/` e `release-output/` **NÃO aparecem** (o `.gitignore` já bloqueia todos eles).

4. Faça o primeiro commit e envie para o GitHub:

```powershell
git add .
git commit -m "RiDisc v2.1.0: Initial public open-source release"
git remote add origin https://github.com/SEU_USUARIO/ridisc.git
git push -u origin main
```

---

## Etapa 2 — Gerar o primeiro GitHub Release (exigido antes de pedir a SignPath)

A SignPath Foundation exige que o projeto já tenha pelo menos 1 release funcional publicado no GitHub no formato que será assinado. O workflow `.github/workflows/release-windows.yml` já faz tudo sozinho mesmo **antes** de configurar os segredos da SignPath!

```powershell
git tag v2.1.0
git push origin v2.1.0
```

Acompanhe na aba **Actions** do GitHub:
- Ele vai rodar `typecheck`, `vitest` (35 suítes) e `cargo test`.
- Vai compilar `RiDisc.exe` + `RiDisc_2.1.0_x64-setup.exe` no runner `windows-latest` da Microsoft/GitHub.
- Vai publicar automaticamente o Release **`v2.1.0`** com `RiDisc.exe`, `RiDisc_2.1.0_x64-setup.exe` e `SHA256SUMS.txt`.

*(Dica para aumentar muito a chance de aprovação na SignPath: ative Branch Protection na branch `main` em **Settings → Branches** e mantenha o README + Releases ativos.)*

---

## Etapa 3 — Solicitar assinatura grátis na SignPath Foundation

1. Acesse **[https://signpath.org](https://signpath.org)** e clique em **Apply for free open-source code signing**.
2. Preencha o formulário apontando para:
   - **Repository URL:** `https://github.com/SEU_USUARIO/ridisc`
   - **License:** `MIT`
   - **Code Signing Policy URL:** `https://github.com/SEU_USUARIO/ridisc/blob/main/CODE_SIGNING_POLICY.md`
   - **Privacy Policy URL:** `https://github.com/SEU_USUARIO/ridisc/blob/main/PRIVACY.md`
   - **Build System:** `GitHub Actions (GitHub-hosted windows-latest runners)`
3. Aguarde o e-mail de aprovação da SignPath Foundation (normalmente ~1 semana).

---

## Etapa 4 — Configurar a SignPath no GitHub (após aprovação)

Quando a SignPath aprovar seu projeto:

1. **Instale o SignPath GitHub App** no repositório `SEU_USUARIO/ridisc` (link fornecido no painel da SignPath).
2. No painel da SignPath, crie uma **Artifact Configuration** com slug **`windows-zip`** usando este XML (ele assina qualquer `.exe` dentro do `.zip` enviado pelo GitHub Actions):

```xml
<?xml version="1.0" encoding="utf-8"?>
<artifact-configuration xmlns="http://signpath.io/artifact-configuration/v1">
  <zip-file>
    <pe-file path="*.exe" />
  </zip-file>
</artifact-configuration>
```

3. No GitHub, abra **Settings → Secrets and variables → Actions**:

   **Na aba `Secrets` (Repository secrets):**
   - `SIGNPATH_API_TOKEN` → token de API do usuário CI gerado no painel da SignPath

   **Na aba `Variables` (Repository variables):**
   - `SIGNPATH_ORGANIZATION_ID` → ID da sua organização na SignPath (GUID)
   - `SIGNPATH_PROJECT_SLUG` → slug do projeto na SignPath (ex: `ridisc`)
   - `SIGNPATH_SIGNING_POLICY_SLUG` → `release-signing`
   - `SIGNPATH_ARTIFACT_CONFIGURATION_SLUG` → `windows-zip`

---

## Etapa 5 — Testar e gerar o primeiro `RiDisc.exe` ASSINADO!

1. Primeiro teste com **`test-signing`** (opcional, recomendado):
   - No GitHub, vá em **Actions → Release Windows Desktop (SignPath) → Run workflow** e escolha `signing_policy: test-signing`.
2. Depois gere o release oficial assinado:

```powershell
npm run bump 2.1.1
git add .
git commit -m "Release v2.1.1 (SignPath signed)"
git push origin main
git tag v2.1.1
git push origin v2.1.1
```

O workflow vai automaticamente:
1. Compilar o `RiDisc.exe` nativo em Rust/Tauri (`LTO=thin`).
2. Enviar o `RiDisc.exe` para a SignPath e baixar o **`RiDisc.exe` assinado**.
3. Empacotar o instalador NSIS com `--no-sign --no-binary-patching` (**preservando a assinatura interna do `RiDisc.exe`**!).
4. Enviar o instalador `RiDisc_2.1.1_x64-setup.exe` para a SignPath e baixar o **instalador assinado**.
5. Validar as duas assinaturas com `Get-AuthenticodeSignature` e publicar tudo pronto no **GitHub Releases**!
