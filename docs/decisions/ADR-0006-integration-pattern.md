# ADR-0006: Website integration pattern

**Status:** Accepted

## Decision

- **Inbound:** websites POST signed JSON envelopes `{id, type, version, occurred_at, data}` to `/api/v1/integrations/{channel}/events`. Signature: `X-UEOP-Signature: t=<unix>,v1=<hex HMAC-SHA256 of "t.body">`, 5-minute tolerance. Secrets are per channel, shown once, stored encrypted (AES-256-GCM) and rotatable.
- The event is stored in the inbox **before** the 202 response. `UNIQUE(channel, event id)` turns re-deliveries into 200 "duplicate". Re-using an id with a different body is rejected (409).
- Handlers are idempotent: one order per `(channel, external order id)`, and reservations are tied to order lines. Out-of-order events (payment before order) are retried. Unmapped SKUs are retried, then dead-lettered for a person to map and replay.
- Historical imports (`data.historical: true`) create orders already marked fulfilled, so they can never reserve or deduct stock.
- **Outbound:** every sellable stock change writes the new availability for each mapped website SKU to the outbox **in the same transaction**. One open message per SKU, always the latest number. The worker pushes it (signed) to the website's `outbound_url`, or the website pulls `/api/v1/integrations/{channel}/availability`.
- **Field ownership:** UEOP owns stock and the SKU master. Websites own their product pages and prices. Website stock reports (`inventory.reported`) are stored as observations and compared, never applied.

See [docs/api/INTEGRATION-CONTRACT.md](../api/INTEGRATION-CONTRACT.md).
