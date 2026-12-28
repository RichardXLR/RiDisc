# Code Signing Policy

Free code signing provided by [SignPath.io](https://signpath.io/), certificate by [SignPath Foundation](https://signpath.org/).

## 1. Purpose and Scope

This policy governs the cryptographic code signing of official Windows release binaries of **RiDisc** (`RiDisc.exe` and `RiDisc_<version>_x64-setup.exe`), ensuring users can verify the authenticity and integrity of official builds distributed through GitHub Releases.

## 2. Team Roles

| Role | GitHub Account / Scope | Responsibilities |
| --- | --- | --- |
| **Committers** | Project maintainers & open-source contributors via Pull Requests | Submit source code changes to the public GitHub repository |
| **Reviewers** | Project maintainer (`Richard`) | Review all code changes, automated CI test results, and security checks before merge to `main` |
| **Approvers** | Project maintainer (`Richard`) | Create signed release tags (`v*`) and approve release signing requests in SignPath |

*(Maintainer note: Update the GitHub handle above to match your exact GitHub username before submitting your SignPath Foundation application.)*

## 3. Trusted Build & Signing Process

1. **Public Source Only:** All signed binaries are built exclusively from publicly auditable source code in this repository under the [MIT License](LICENSE).
2. **GitHub-Hosted Runners Only:** Official Windows binaries are compiled exclusively inside GitHub Actions on GitHub-hosted `windows-latest` runners via [.github/workflows/release-windows.yml](.github/workflows/release-windows.yml). Locally compiled executables are never submitted for production signing.
3. **Automated Quality & Security Gate:** Before any artifact is submitted to SignPath, the workflow runs:
   - Full TypeScript typechecking (`npm run typecheck`)
   - The full Vitest security, protocol, and regression suite (`npm run test:ts`)
   - The full Rust workspace test suite (`cargo test --workspace`)
4. **Two-Stage Executable + Installer Signing:**
   - First, the standalone native application executable (`RiDisc.exe`) is uploaded as a GitHub workflow artifact and signed via SignPath.
   - Second, the NSIS installer is bundled around the already-signed `RiDisc.exe` (`tauri bundle --bundles nsis --no-sign --no-binary-patching` to preserve the inner Authenticode signature), and the resulting installer (`RiDisc_<version>_x64-setup.exe`) is signed via SignPath.
   - Both signed binaries are verified with `Get-AuthenticodeSignature` and published alongside `SHA256SUMS.txt` on GitHub Releases.

## 4. Privacy Policy

This program will **not** transfer any personal information to other networked systems unless specifically requested by the user (for example, joining a peer-to-peer room or sending a message/file to peers in that room). Full details are documented in [PRIVACY.md](PRIVACY.md).

## 5. Security & Vulnerability Reporting

If you discover a security vulnerability, compromised release, or suspicious binary signed under this project, please report it immediately via **GitHub Security Advisories** in this repository so it can be investigated and, if necessary, reported to SignPath for certificate revocation.
