# ADR-0007: Web admin stack

**Status:** Accepted

## Decision

React 19 + TypeScript, bundled by esbuild into hashed files served by the API (same origin, so cookies stay SameSite=Strict and the CSP can be `'self'` only). The plan proposes Tailwind; we use a small hand-written CSS design system instead (white/blue tokens, Fira Sans under the SIL Open Font License, served locally). The reason: Tailwind could not be installed in the phase-1 build environment, and the UI needs only a few dozen components. Routing is hash-based, so no server-side route table is needed.

## Consequences

- Single origin, no CORS, a strict CSP, and no third-party requests from the browser.
- Moving to Tailwind or a component library later is a styling change, not an architectural one.
