# Data model and dictionary

Conventions: UUID text keys, ISO-8601 UTC timestamps, quantities as integers in the SKU's base unit, money as integer paise. Every table that holds business data carries its owning business (directly or through its parent) for tenant scoping.

```mermaid
erDiagram
  organizations ||--o{ businesses : has
  organizations ||--o{ warehouses : has
  businesses }o--o{ warehouses : "business_warehouses"
  warehouses ||--o{ warehouse_locations : "zone > rack > shelf > bin"
  businesses ||--o{ sales_channels : sells_through
  users ||--o{ role_assignments : "role for org / business / warehouse"
  users ||--o{ sessions : has
  organizations ||--o{ products : catalogue
  organizations ||--o{ categories : "category > subcategory"
  categories ||--o{ products : groups
  products ||--o{ skus : variants
  products ||--o{ product_media : images
  products ||--o{ product_versions : "snapshot per change"
  products ||--o{ product_tax_rates : "HSN + GST by date"
  products ||--o{ product_publications : "per website"
  sales_channels ||--o{ product_publications : offers
  skus ||--o{ sku_prices : "base, MRP, business; by date"
  sales_channels ||--o{ channel_sku_mappings : "website SKU -> SKU + stock owner"
  businesses ||--o{ stock_sharing_grants : "owner -> grantee"
  inventory_balances }o--|| skus : of
  inventory_balances }o--|| warehouses : in
  inventory_balances }o--|| businesses : owned_by
  inventory_ledger }o--|| inventory_balances : "explains (by key)"
  orders ||--o{ order_lines : has
  orders ||--o{ order_events : history
  orders ||--o{ shipments : dispatched_as
  order_lines ||--o{ reservations : holds
  reservations }o--|| warehouses : at
  stock_transfers ||--o{ stock_transfer_lines : has
  goods_receipts ||--o{ goods_receipt_lines : has
  sales_channels ||--o{ integration_inbox : receives
  sales_channels ||--o{ integration_outbox : sends
  sales_channels ||--o{ channel_stock_observations : reports
```

## Key tables

| Table                        | Purpose                                                                                                                                                          | Integrity rules                                                                                              |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `inventory_balances`         | Current position per owner × SKU × warehouse × status                                                                                                            | `on_hand ≥ 0`, `reserved + allocated ≤ on_hand`, non-sellable has no holds, unique key, optimistic `version` |
| `inventory_ledger`           | Every movement with before/after for on hand, reserved, allocated, plus actor, reason, reference, approval and correlation id                                    | Immutable (triggers), `after = before + delta` checks, `quantity > 0`                                        |
| `reservations`               | Stock held for an order line in one warehouse                                                                                                                    | `active` requires `expires_at`; status lifecycle active → allocated → consumed, or released/expired          |
| `approvals`                  | Sensitive requests waiting for a second person                                                                                                                   | `decided_by <> requested_by`                                                                                 |
| `stock_transfers` / `_lines` | Dispatch, in transit, receipt, discrepancy, return                                                                                                               | `received + discrepancy + returned ≤ dispatched ≤ requested`                                                 |
| `orders` / `order_lines`     | Separate `fulfilment_status` and `payment_status`; `is_historical` imports                                                                                       | `UNIQUE(channel_id, external_order_id)`; line quantities can never exceed the ordered quantity               |
| `integration_inbox`          | Durable, deduplicated website events with retry state and lease                                                                                                  | `UNIQUE(channel_id, external_event_id)`                                                                      |
| `integration_outbox`         | Latest availability per channel + website SKU                                                                                                                    | One open message per subject (partial unique index)                                                          |
| `audit_log`                  | Append-only record of critical and denied actions                                                                                                                | Immutable (triggers)                                                                                         |
| `schema_migrations`          | Applied migrations with checksums                                                                                                                                | Edited migrations stop startup                                                                               |
| `products` (product master)  | Permanent `product_code` (`UEOP-P001`), category, brand, manufacturer, descriptions, specifications and attributes (JSON), `version`, archive and merge pointers | Code unique and unchangeable; products never deleted (triggers)                                              |
| `skus`                       | Universal SKU per sellable variant, variant attributes (JSON), barcode, unit, cost (internal), reorder point                                                     | `sku_code` unique per organization and unchangeable; never deleted (triggers); barcode unique                |
| `categories`                 | Two levels: category and subcategory                                                                                                                             | `UNIQUE(organization_id, path_key)`                                                                          |
| `sku_prices`                 | Base price, MRP and per-business prices with effective dates                                                                                                     | Append-only (triggers); application rule: no selling price above the MRP in force                            |
| `product_tax_rates`          | HSN and GST rate by effective date, optionally per business; review stamp                                                                                        | Only the review stamp may change; never deleted (triggers)                                                   |
| `product_media`              | Images stored as `<sha256>.<ext>` in `<data dir>/media`, with alt text, order and one main image                                                                 | One main image per product (partial unique index); removal is a timestamp, the file stays                    |
| `product_publications`       | Product × website: state, price policy, stock buffer, maximum shown, published and synced version, sync status                                                   | `UNIQUE(product_id, channel_id)`                                                                             |
| `product_versions`           | Full snapshot of the product as websites receive it, for every change, with source and actor                                                                     | Append-only (triggers); `UNIQUE(product_id, version)`                                                        |

Movement types: `RECEIPT`, `ADJUSTMENT_IN/OUT`, `RESERVE`, `RELEASE`, `ALLOCATE`, `DEALLOCATE`, `DISPATCH`, `TRANSFER_OUT/IN`, `STATUS_OUT/IN`, `RETURN_IN`, `REVERSAL`.

## MySQL 8 portability notes (for KI-001)

| SQLite feature used                          | MySQL 8 equivalent                                                                      |
| -------------------------------------------- | --------------------------------------------------------------------------------------- |
| `ON CONFLICT (...) DO NOTHING / DO UPDATE`   | `INSERT IGNORE` / `ON DUPLICATE KEY UPDATE`                                             |
| Partial unique index on outbox open messages | Generated column `open_subject` (NULL when closed) + unique index                       |
| `UPDATE ... RETURNING` for claims            | `SELECT ... FOR UPDATE SKIP LOCKED` then `UPDATE`                                       |
| Triggers with `RAISE(ABORT)`                 | `SIGNAL SQLSTATE '45000'` triggers, plus revoking UPDATE/DELETE grants on ledger tables |
| TEXT timestamps                              | `DATETIME(3)` in UTC                                                                    |
