# Contributing to NUMAN

Thank you for your interest in contributing to NUMAN!

## Local Setup

1. Install Node.js 20+.
2. Clone the repository and run the test suite:
   ```bash
   npm test
   ```
3. Run the local demo server and browser playground:
   ```bash
   npm run dev
   ```
   Open `http://localhost:4321` for the demos and `http://localhost:4321/playground` for the live playground.

## Guidelines

- Keep `src/` zero-dependency and browser-compatible (no `node:*` imports inside `src/`).
- Every language feature or bug fix must include a test in `test/run.mjs`.
- Any performance claim in docs must be reproducible with `npm test` or the live benchmark.
- Format code consistently with existing modules (2-space indentation, ES modules `.mjs`).
