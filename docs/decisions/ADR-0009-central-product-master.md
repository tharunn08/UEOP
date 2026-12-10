# ADR-0009: UEOP owns the product master

**Status:** Accepted (10 December 2026). Supersedes the product-content rows of `docs/architecture/DATA-OWNERSHIP.md`.

## Context

Until now each website owned its product pages, prices and images, and UEOP held only identity (SKU codes) and stock. The master implementation instructions of 10 December 2026 require the opposite: one product master in UEOP, one universal SKU per sellable variant on every website, central prices, and controlled two-way updates. The audit found four storefronts on three different technologies (JSON files, MySQL with an ERP, and a B2B trade platform), so the master must not assume any website's data model.

## Decision

**Ownership.** UEOP owns product identity and content: product code, SKU codes, name, brand, manufacturer, category, short and full description, specifications, attributes, images, base price, MRP, HSN and GST, status and publication. Websites keep SEO text, layout, banners and promotions. Ixitek keeps its own price policy (cost plus margin, several currencies) through the `website` price policy.

**Identifiers are permanent.** Each product gets a readable code (`UEOP-P001`) at creation, or at startup for products created before codes existed. Database triggers stop any change to a product code or SKU code and any delete of a product or SKU. Duplicates are archived or merged, never deleted. A merge moves SKUs, images and publications to the kept product and archives the duplicate with a pointer to it. Orders and ledger rows reference SKUs, so their history is untouched.

**Every change is a version.** A content change runs through `CatalogService.changeProduct`, which records a new version with a full snapshot of the product as websites will receive it. Unit cost and other internal fields are never in a snapshot. Snapshots are append-only. An edit that changes nothing creates no version. In Phase 2 websites will receive the full latest snapshot, not a difference, and confirm the version they applied.

**Prices are a dated history.** `sku_prices` is append-only, with `base`, `mrp` and per-business prices, each with an effective date. The current price is the latest row in force; future rows are scheduled prices. No selling price may exceed the MRP in force on the same date, and an MRP may not drop below a selling price already set (Legal Metrology: nothing sells above MRP). Changing prices needs the `catalog.price` permission; a business price also needs it for that business.

**Tax is dated and reviewed.** `product_tax_rates` holds HSN and GST rate with an effective date, optionally for one business (its own registration or treatment). Rows cannot change except for the review stamp, which needs `catalog.tax_review`. UEOP stores and shows tax data but does not calculate tax for websites until a professional has reviewed it.

**Images are content-addressed.** Uploads are identified by their bytes (PNG, JPEG or WebP only, at most 5 MB, at most 12,000 pixels a side) and stored as `<sha256>.<ext>` in the data folder's `media` directory. They are served at `/media/<file>` with a one-year immutable cache and `Cross-Origin-Resource-Policy: cross-origin`. Removing an image hides it from the product but keeps the file, so pages already showing it keep working.

**Publishing is recorded per website.** `product_publications` holds state, price policy (`central`, `business`, `website`), a stock buffer, a maximum shown quantity, the version published and a sync status. Only active products with an active SKU can be published. Under the central or business policy every active SKU must have that price. A product owned by one business can be published only on that business's websites, or on those of a business holding a stock-sharing grant. Until the Phase 2 sync engine exists the sync status is `waiting`.

## Consequences

- Websites stop being the source of product content. Phase 2 adds website proposals (edits made in a website admin go to UEOP for approval) so website teams do not lose their edits.
- The catalogue screen becomes the place to edit products; the existing CSV import gains the same columns as the new export, and refuses names or SKUs that already exist instead of creating duplicates.
- Without image processing libraries (no package installs on the build host), images are stored at their original size. Thumbnails and resizing are a later improvement (KI-015).
- Scheduled prices take effect in UEOP on their date; websites receive them when the Phase 2 sync engine runs its scheduled check.

## Risks and rollback

- **A wrong price reaches every website at once (Phase 2).** Mitigated by the MRP rule, price rights, the full price history and (Phase 2) approval above a percentage change. Rollback: add a new price row with the previous amount.
- **Migration risk.** Migration `0004` only adds tables, columns, indexes and triggers. Rollback: deploy the previous commit; the older code ignores the new tables and columns. The triggers stay, which is safe because the older code never changes or deletes SKU codes or products.
- **Wrong merge.** The duplicate keeps its product code and version history, and the audit log records which SKUs moved. A merge can be reversed by moving those SKUs back (a support task until a split screen exists).
