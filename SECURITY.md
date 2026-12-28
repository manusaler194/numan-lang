# Security Policy

## Reporting a Vulnerability

NUMAN includes capability-manifest auditing (`numan audit`) and host-side bridge sandboxing (`allow="..."` in `runtime/volt-bridge.mjs`).

If you discover a security issue — especially a sandbox escape, XSS bypass in the bridge, or capability-policy bypass:

1. **Do not** open a public issue with exploit details.
2. Report privately via GitHub Security Advisories ("Report a vulnerability" in the **Security** tab) or contact the maintainers directly.
3. Include a minimal `.volt` / `.numan` snippet or `.voltreplay` file if possible.

We will acknowledge receipt within 48 hours and coordinate a fix before public disclosure.
