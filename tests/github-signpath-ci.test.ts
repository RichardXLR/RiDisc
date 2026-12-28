import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { readText, repoPath } from './helpers.ts';

describe('GitHub + SignPath Foundation — conformidade, segurança e workflow Windows', () => {
  it('.gitignore protege segredos locais, certificados, caches e artefatos de build antes de publicar no GitHub', () => {
    const gi = readText('.gitignore');
    for (const required of [
      'node_modules/',
      'target/',
      'release-output/',
      'apps/web/dist/',
      'apps/desktop/dist/',
      '.ridisc-build-cache.json',
      '.env.deploy.local',
      '*.pfx',
      '*.pem',
      '*.key',
    ]) {
      expect(gi, `.gitignore deve conter ${required}`).toContain(required);
    }
  });

  it('LICENSE (MIT), README.md, CODE_SIGNING_POLICY.md e PRIVACY.md atendem aos requisitos da SignPath Foundation', () => {
    expect(existsSync(repoPath('LICENSE'))).toBe(true);
    expect(existsSync(repoPath('README.md'))).toBe(true);
    expect(existsSync(repoPath('CODE_SIGNING_POLICY.md'))).toBe(true);
    expect(existsSync(repoPath('PRIVACY.md'))).toBe(true);
    expect(existsSync(repoPath('docs', 'GITHUB_SIGNPATH_SETUP.md'))).toBe(true);

    const license = readText('LICENSE');
    const readme = readText('README.md');
    const policy = readText('CODE_SIGNING_POLICY.md');
    const privacy = readText('PRIVACY.md');

    expect(license).toContain('MIT License');
    expect(readme).toContain('SignPath.io');
    expect(readme).toContain('SignPath Foundation');
    expect(readme).toContain('CODE_SIGNING_POLICY.md');
    expect(readme).toContain('PRIVACY.md');

    expect(policy).toContain('Free code signing provided by');
    expect(policy).toContain('SignPath.io');
    expect(policy).toContain('SignPath Foundation');
    expect(policy).toContain('Committers');
    expect(policy).toContain('Reviewers');
    expect(policy).toContain('Approvers');
    expect(policy).toContain('PRIVACY.md');

    expect(privacy).toContain('Zero Telemetry');
    expect(privacy).toContain('WebRTC');
  });

  it('workflows GitHub Actions (ci.yml e release-windows.yml) aplicam gates de teste e assinatura em 2 etapas via SignPath', () => {
    const ci = readText('.github', 'workflows', 'ci.yml');
    const rel = readText('.github', 'workflows', 'release-windows.yml');

    expect(ci).toContain('npm run typecheck');
    expect(ci).toContain('npm run test:ts');
    expect(ci).toContain('cargo test --workspace');

    expect(rel).toContain('uses: signpath/github-action-submit-signing-request@v3');
    expect(rel).toContain('api-token: ${{ secrets.SIGNPATH_API_TOKEN }}');
    expect(rel).toContain('organization-id: ${{ vars.SIGNPATH_ORGANIZATION_ID }}');
    expect(rel).toContain('--no-bundle');
    expect(rel).toContain('--bundles nsis --no-sign --no-binary-patching');
    expect(rel).toContain('Get-AuthenticodeSignature');
    expect(rel).toContain('SHA256SUMS.txt');
    // Never trigger release signing on pull_request
    expect(rel).not.toMatch(/^\s*pull_request\s*:/m);
  });
});
