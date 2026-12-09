# Data ownership matrix

"Owner" is the system whose value wins. Other systems may read or report the value but never overwrite it silently (plan module 11).

| Data                                            | Owner                             | Websites may                                                                     | UEOP sends to websites                |
| ----------------------------------------------- | --------------------------------- | -------------------------------------------------------------------------------- | ------------------------------------- |
| Stock on hand, reserved, allocated, available   | UEOP inventory ledger             | Report what they show (`inventory.reported`) as an observation only              | Availability per mapped SKU           |
| SKU master (codes, units, cost, reorder point)  | UEOP catalogue                    | –                                                                                | –                                     |
| Website SKU identifiers                         | Website                           | Send `product.upserted` to update the external product id of an existing mapping | –                                     |
| Product page content, selling price, promotions | Website                           | Own completely                                                                   | –                                     |
| Order header, lines, customer contact           | Website (origin)                  | Create and update via events                                                     | –                                     |
| Fulfilment status (reserved → delivered)        | UEOP                              | Send `delivery.updated` from the courier                                         | Planned: fulfilment updates (Stage 7) |
| Payment status                                  | Payment gateway via website       | Send `payment.updated` / `refund.recorded`                                       | –                                     |
| Inventory ownership and sharing grants          | Owning business, recorded in UEOP | –                                                                                | –                                     |
| Users, roles, permissions                       | UEOP                              | –                                                                                | –                                     |
| Audit trail and ledger                          | UEOP (append-only)                | –                                                                                | –                                     |

Personal data minimisation: UEOP stores only the customer fields needed for fulfilment (name, contact, city, state, postal code). Payment card or UPI details are never sent to or stored by UEOP.
