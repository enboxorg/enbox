# Security Policy

## Research Preview Notice

Enbox is under active development and **has not yet received an external
security audit**. APIs, wire formats, and cryptographic key management details
may change, and data stored on the hosted development node
(`https://dev.dwn.enbox.id`) may be wiped at any time without notice. Do not
rely on Enbox for sensitive or irreplaceable production data until formal
audits are completed and announced on [enbox.id](https://enbox.id).

## Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitHub issues,
discussions, or pull requests.**

Report vulnerabilities privately using **GitHub Security Advisories**:

- [Open a private security advisory on GitHub](https://github.com/enboxorg/enbox/security/advisories/new)

### What to include

To help us reproduce and assess the issue quickly, please include:

- Affected repository, package name(s), and version(s) or commit SHA
- Clear description of the vulnerability and potential impact
- Minimal reproduction steps or proof-of-concept
- Any relevant logs, payloads, or environment details (OS, runtime, browser)

### Scope

This policy covers:

- All public repositories under [`github.com/enboxorg`](https://github.com/enboxorg) (including `enbox`, `enbox-react`, `web-wallet`, `dapp-demo`, `enbox-rust-core`, `enbox-crdt`, `enbox-contexts`, and wire specifications)
- Hosted Enbox infrastructure (`enbox.id`, `dev.dwn.enbox.id`, `dev-wallet.enbox.id`, `demo-dapp.enbox.id`)

### Response Process

- We aim to acknowledge new reports within **3 business days**.
- We will work with you to validate the issue, develop and verify a fix, and
  coordinate responsible disclosure once patched versions are published.
- Please avoid testing against other users' data or performing denial-of-service
  testing against hosted preview endpoints.
