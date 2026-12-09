# Terraform

Not used yet. Phase 1 runs on Hostinger shared Node.js hosting, which has nothing Terraform can provision (ADR-0002, KI-011).

When UEOP moves to a VPS or cloud (trigger: a second app instance, MySQL, or Hostinger resource limits), this folder will hold:

- `environments/staging` and `environments/production`, with remote state and locking
- the VM or container service, a managed MySQL 8 database, object storage for backups, DNS records for `ixinutra.in`
- monitoring (Prometheus or Grafana Cloud) wired to `/api/metrics` and the alert rules in `infrastructure/monitoring/alerts.yml`

Infrastructure changes will then go through pull requests like application code.
