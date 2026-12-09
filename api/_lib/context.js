// Per-request tenant context (2.94.00 multi-household).
// The owner household ('owner') is Ray's original single-user deployment:
// env credentials and unprefixed storage keys, exactly as before. Every
// public sign-up household gets its own tenant id, Tuya credentials and
// t:<tenantId>: prefixed storage keys. AsyncLocalStorage carries the context
// through existing routes so they don't each need a new parameter.
const { AsyncLocalStorage } = require('async_hooks');

const als = new AsyncLocalStorage();
const OWNER_TENANT = 'owner';

function run(ctx, fn) { return als.run(ctx || { tenantId: OWNER_TENANT }, fn); }
function current() { return als.getStore() || { tenantId: OWNER_TENANT }; }
function tenantId() { return current().tenantId || OWNER_TENANT; }
function isOwnerTenant() { return tenantId() === OWNER_TENANT; }
// Storage/cache key prefix: '' for the owner (zero data movement on upgrade),
// 't:<id>:' for public households.
function prefix() { const id = tenantId(); return id === OWNER_TENANT ? '' : 't:' + id + ':'; }

module.exports = { run, current, tenantId, isOwnerTenant, prefix, OWNER_TENANT };
