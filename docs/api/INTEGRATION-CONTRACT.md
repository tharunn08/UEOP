# Website integration contract (v1)

This is what a website such as sakeofhealth.in implements to connect to UEOP. Nothing changes in how the website takes orders: after it saves an order, it sends UEOP an event.

## 1. Connect the website in UEOP

Integrations → **Connect a website** → choose the business and a code (for example `sakeofhealth-in`). UEOP shows a webhook secret **once**. Store it on the website server as an environment variable (for example `UEOP_WEBHOOK_SECRET`), never in code or in the browser.

Then map each website product code to a UEOP SKU (Catalogue → **Map a website SKU**). Orders with unmapped codes wait and retry; after 8 attempts they show as failed so someone can map the code and replay them.

## 2. Send events

```
POST https://ixinutra.in/api/v1/integrations/{channel-code}/events
Content-Type: application/json
X-UEOP-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>
```

Body (envelope):

```json
{
  "id": "evt_8f1c2d",              // unique per event, reuse it on retries
  "type": "order.created",
  "version": 1,
  "occurred_at": "2026-12-09T10:15:00Z",
  "data": { ... }
}
```

Responses: `202` stored and queued, `200` duplicate (already stored; safe), `400` invalid envelope, `401` bad or stale signature (more than 5 minutes old), `403` channel disconnected, `409` the same id was sent with a different body, `429` too many requests (600 per minute per channel). Retry `5xx`, `429` and network errors with backoff and the **same** event id. A `202` means "stored", not "processed": processing status is visible in the Integration Control Centre.

### Event types

| Type                 | `data`                                                                                                                                                                                                                             | Effect in UEOP                                                  |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| `order.created`      | `order_id`, `lines[{sku, quantity, unit_price?, name?}]`, `payment{status}`, `customer{id?, name?, email?, phone?, city?, state?, postal_code?}`, `placed_at?`, `currency?`, `total?` (paise), `historical?`, `historical_status?` | Creates the order once per `order_id` and reserves stock        |
| `order.updated`      | `order_id`, `payment_status?`, `customer?`                                                                                                                                                                                         | Updates customer details or payment                             |
| `order.cancelled`    | `order_id`, `reason?`                                                                                                                                                                                                              | Cancels and releases stock (ignored after dispatch)             |
| `payment.updated`    | `order_id`, `status` (`pending`, `authorized`, `paid`, `cod`, `failed`, `refunded`, `partially_refunded`)                                                                                                                          | Failed releases stock and holds the order; paid resumes it      |
| `delivery.updated`   | `order_id`, `status` (`in_transit`, `delivered`)                                                                                                                                                                                   | Marks a dispatched order delivered                              |
| `return.initiated`   | `order_id`                                                                                                                                                                                                                         | Recorded on the order history (returns module: Stage 5+)        |
| `refund.recorded`    | `order_id`, `full?`                                                                                                                                                                                                                | Sets payment to refunded or partially refunded                  |
| `inventory.reported` | `items[{sku, available}]`                                                                                                                                                                                                          | Stored as an observation and compared; never changes UEOP stock |
| `product.upserted`   | `sku`, `product_id?`                                                                                                                                                                                                               | Updates the website product id of an existing mapping           |

Events may arrive out of order; UEOP retries an event whose order has not arrived yet. Unknown event types are stored and marked _ignored_.

**Importing history:** send old orders as `order.created` with `"historical": true` (and `historical_status`). They appear in reports but never reserve or deduct stock.

### Node.js example (website side)

```js
import { createHmac, randomUUID } from 'node:crypto';

export async function sendToUeop(type, data, id = randomUUID()) {
  const body = JSON.stringify({ id, type, version: 1, occurred_at: new Date().toISOString(), data });
  const t = Math.floor(Date.now() / 1000);
  const v1 = createHmac('sha256', process.env.UEOP_WEBHOOK_SECRET).update(`${t}.${body}`).digest('hex');
  const res = await fetch(`https://ixinutra.in/api/v1/integrations/${process.env.UEOP_CHANNEL}/events`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-UEOP-Signature': `t=${t},v1=${v1}` },
    body,
  });
  if (res.status >= 500 || res.status === 429)
    throw new Error(`UEOP busy (${res.status}); retry later with id ${id}`);
  return res.json();
}

// After the website saves an order:
// await sendToUeop('order.created', { order_id: order.number, payment: { status: 'paid' },
//   customer: { id: user.id, name, city, state, postal_code }, lines: [{ sku: 'iron-gummies-lychee-30', quantity: 2, unit_price: 49900 }] },
//   `order-created-${order.number}`);
```

Use a deterministic id (for example `order-created-<order number>`) so a retry after a timeout is recognised as the same event. Keep a small "unsent events" table on the website and retry it from a cron job, so orders are never lost if UEOP is unreachable.

## 3. Receive stock levels

Either:

- **Push:** set the website's stock push address (`https://…`) on the channel. UEOP POSTs `{"id","type":"inventory.availability_changed","version":1,"data":{"sku","available","as_of"}}` signed with the same header scheme. Verify the signature, update the website's stock, answer 2xx. Non-2xx responses are retried with backoff.
- **Pull:** `GET /api/v1/integrations/{channel-code}/availability` with `X-UEOP-Signature` computed over an **empty** body. Returns `{"items":[{"sku","available"}]}` for every mapped SKU.

UEOP's available number already excludes stock reserved for other orders. The website should not subtract its own pending orders again.
