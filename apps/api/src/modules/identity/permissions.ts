/**
 * Permission and role catalogue (plan section 2.2). Roles are granted per scope
 * (organization, business or warehouse). The UI reads this list from GET /api/v1/roles.
 */
export const PERMISSIONS = [
  'org.read',
  'org.manage',
  'warehouse.manage',
  'users.read',
  'users.manage',
  'catalog.read',
  'catalog.manage',
  'catalog.price',
  'catalog.publish',
  'catalog.tax_review',
  'inventory.read',
  'inventory.receive',
  'inventory.adjust.request',
  'inventory.adjust.approve',
  'inventory.move_status',
  'inventory.reconcile',
  'transfers.read',
  'transfers.manage',
  'transfers.receive',
  'orders.read',
  'orders.manage',
  'orders.fulfil',
  'integrations.read',
  'integrations.manage',
  'audit.read',
  'analytics.read',
] as const;

export type Permission = (typeof PERMISSIONS)[number];
export type ScopeType = 'organization' | 'business' | 'warehouse';

export interface RoleDefinition {
  label: string;
  description: string;
  scopes: ScopeType[];
  permissions: readonly Permission[];
}

const READ_ALL: Permission[] = [
  'org.read',
  'catalog.read',
  'inventory.read',
  'transfers.read',
  'orders.read',
  'analytics.read',
];

export const ROLES = {
  org_admin: {
    label: 'Organization administrator',
    description: 'Manages businesses, warehouses, users and integrations across one organization.',
    scopes: ['organization'],
    permissions: PERMISSIONS,
  },
  business_admin: {
    label: 'Business administrator',
    description: 'Full control of one business: users, catalogue, stock, orders and integrations.',
    scopes: ['business'],
    permissions: PERMISSIONS.filter((p) => p !== 'warehouse.manage'),
  },
  business_manager: {
    label: 'Business manager',
    description: 'Runs day-to-day operations of a business and approves sensitive stock changes.',
    scopes: ['business'],
    permissions: [
      ...READ_ALL,
      'users.read',
      'catalog.manage',
      'catalog.price',
      'catalog.publish',
      'inventory.adjust.request',
      'inventory.adjust.approve',
      'transfers.manage',
      'orders.manage',
      'orders.fulfil',
      'integrations.read',
      'audit.read',
    ],
  },
  inventory_manager: {
    label: 'Inventory manager',
    description: 'Owns stock accuracy: receipts, adjustments, approvals, transfers and reconciliation.',
    scopes: ['organization', 'business'],
    permissions: [
      ...READ_ALL,
      'catalog.manage',
      'inventory.receive',
      'inventory.adjust.request',
      'inventory.adjust.approve',
      'inventory.move_status',
      'inventory.reconcile',
      'transfers.manage',
      'transfers.receive',
      'integrations.read',
    ],
  },
  warehouse_manager: {
    label: 'Warehouse manager',
    description: 'Runs one warehouse: locations, receiving, fulfilment, transfers and counts.',
    scopes: ['warehouse'],
    permissions: [
      ...READ_ALL,
      'warehouse.manage',
      'inventory.receive',
      'inventory.adjust.request',
      'inventory.move_status',
      'transfers.manage',
      'transfers.receive',
      'orders.fulfil',
    ],
  },
  warehouse_supervisor: {
    label: 'Warehouse supervisor',
    description: 'Supervises receiving, picking, packing and dispatch in one warehouse.',
    scopes: ['warehouse'],
    permissions: [
      ...READ_ALL,
      'inventory.receive',
      'inventory.adjust.request',
      'inventory.move_status',
      'transfers.receive',
      'orders.fulfil',
    ],
  },
  warehouse_staff: {
    label: 'Warehouse staff',
    description: 'Receives, picks, packs and dispatches in one warehouse.',
    scopes: ['warehouse'],
    permissions: [
      'org.read',
      'catalog.read',
      'inventory.read',
      'inventory.receive',
      'orders.read',
      'orders.fulfil',
    ],
  },
  procurement_manager: {
    label: 'Procurement manager',
    description: 'Manages suppliers and purchasing (procurement module arrives in Stage 8).',
    scopes: ['organization', 'business'],
    permissions: [...READ_ALL, 'inventory.receive'],
  },
  procurement_staff: {
    label: 'Procurement staff',
    description: 'Raises purchase requests (procurement module arrives in Stage 8).',
    scopes: ['business'],
    permissions: READ_ALL,
  },
  salesperson: {
    label: 'Salesperson',
    description: 'Views stock availability and creates orders for a business.',
    scopes: ['business'],
    permissions: ['org.read', 'catalog.read', 'inventory.read', 'orders.read', 'orders.manage'],
  },
  operations_staff: {
    label: 'Customer support / operations',
    description: 'Follows up orders, payments and integration problems.',
    scopes: ['organization', 'business'],
    permissions: [...READ_ALL, 'orders.manage', 'integrations.read'],
  },
  auditor: {
    label: 'Auditor',
    description: 'Read-only access to records, ledgers and the audit trail.',
    scopes: ['organization', 'business'],
    permissions: [...READ_ALL, 'users.read', 'integrations.read', 'audit.read'],
  },
  executive_readonly: {
    label: 'Read-only executive',
    description: 'Read-only dashboards and reports.',
    scopes: ['organization', 'business'],
    permissions: READ_ALL,
  },
  supplier: {
    label: 'Supplier',
    description: 'Supplier portal user (portal arrives with procurement).',
    scopes: ['business'],
    permissions: ['org.read'],
  },
  delivery_agent: {
    label: 'Delivery agent',
    description: 'Updates deliveries (mobile app arrives in Stage 9).',
    scopes: ['warehouse'],
    permissions: ['org.read', 'orders.read'],
  },
} satisfies Record<string, RoleDefinition>;

export type RoleName = keyof typeof ROLES;

export function isRole(name: string): name is RoleName {
  return Object.hasOwn(ROLES, name);
}

export function roleHas(role: string, permission: Permission): boolean {
  return isRole(role) && (ROLES[role].permissions as readonly string[]).includes(permission);
}
