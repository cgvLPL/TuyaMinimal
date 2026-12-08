// Cross-household home invitations (2.94.00).
// A household admin invites another account (by email) to ONE home in their
// household, as a member or an admin — the host decides the guest's power.
// The invitee keeps their own household untouched; accepting only adds a
// grant to their tenant record, and the guest role applies solely inside the
// shared home (http.js switches context per request via x-home-tenant).
// Records: invite:<id> global keys; grants live on the invitee tenant:
//   tenant.grants = [{ inviteId, hostTenantId, hostName, homeId, homeName, role }]
const crypto = require('crypto');
const store = require('./store');
const tenants = require('./tenants');
const { TuyaError } = require('./tuya');

const bad = (m) => new TuyaError(m, 'bad_request', 400);
const inviteKey = (id) => 'invite:' + id;
const ROLES = ['member', 'admin'];

async function allInvites() {
  const rows = await store.listPrefix('invite:').catch(() => []);
  return rows.map((r) => r.value).filter((v) => v && v.id);
}
async function getInvite(id) {
  if (!id || !/^[A-Za-z0-9_-]{1,64}$/.test(String(id))) return null;
  return store.rawGetJSON(inviteKey(id), null);
}
const publicInvite = (inv) => ({
  id: inv.id, hostTenantId: inv.hostTenantId, hostName: inv.hostName,
  homeId: inv.homeId, homeName: inv.homeName, email: inv.email,
  inviteeName: inv.inviteeName || '', role: inv.role, status: inv.status,
  created: inv.created
});
const publicGrant = (g) => ({
  inviteId: g.inviteId, hostTenantId: g.hostTenantId, hostName: g.hostName,
  homeId: g.homeId, homeName: g.homeName, role: g.role
});
function grantsOf(tenant) {
  return tenant && Array.isArray(tenant.grants) ? tenant.grants.filter((g) => g && g.hostTenantId && g.homeId) : [];
}

// Invites this household has sent (pending + accepted guests), for People.
async function hostInvites(hostTenantId) {
  return (await allInvites()).filter((i) => i.hostTenantId === hostTenantId)
    .sort((a, b) => a.created - b.created).map(publicInvite);
}
// Pending invites waiting for this account, for Me > Account.
async function pendingFor(email) {
  return (await allInvites()).filter((i) => i.email === email && i.status === 'pending')
    .sort((a, b) => a.created - b.created).map(publicInvite);
}

async function createInvite(req, { hostTenantId, hostName, hostEmail, homeId, homeName, email, role }) {
  await tenants.rateLimit(req, 'invite', 20, 3600);
  const normalized = tenants.normalizeEmail(email);
  if (!ROLES.includes(role)) throw bad('Pick member or admin for the guest.');
  if (hostEmail && normalized === hostEmail) throw bad('That is your own account — you already have this home.');
  const invitee = await tenants.tenantByEmail(normalized);
  if (!invitee || invitee.disabled) {
    throw bad('No account with that email yet — ask them to sign up first.');
  }
  if (invitee.id === hostTenantId) throw bad('That is your own account — you already have this home.');
  const existing = (await allInvites()).some((i) =>
    i.hostTenantId === hostTenantId && String(i.homeId) === String(homeId) && i.email === normalized);
  const granted = grantsOf(invitee).some((g) =>
    g.hostTenantId === hostTenantId && String(g.homeId) === String(homeId));
  if (existing || granted) throw bad('That person already has an invite or access to this home.');
  const invite = {
    id: 'inv_' + crypto.randomBytes(9).toString('hex'),
    hostTenantId, hostName: hostName || 'Home', homeId: String(homeId),
    homeName: homeName || 'Home', email: normalized,
    inviteeTenantId: invitee.id, inviteeName: invitee.name || '',
    role, status: 'pending', created: Date.now()
  };
  await store.rawSetJSON(inviteKey(invite.id), invite);
  return invite;
}

async function acceptInvite(tenant, inviteId) {
  const inv = await getInvite(inviteId);
  if (!inv || inv.email !== tenant.email || inv.status !== 'pending') {
    throw bad('That invitation is no longer available.');
  }
  tenant.grants = grantsOf(tenant);
  if (!tenant.grants.some((g) => g.inviteId === inv.id)) {
    tenant.grants.push({
      inviteId: inv.id, hostTenantId: inv.hostTenantId, hostName: inv.hostName,
      homeId: String(inv.homeId), homeName: inv.homeName, role: inv.role
    });
  }
  inv.status = 'accepted';
  inv.acceptedAt = Date.now();
  await tenants.saveTenant(tenant);
  await store.rawSetJSON(inviteKey(inv.id), inv);
  return inv;
}

async function declineInvite(tenant, inviteId) {
  const inv = await getInvite(inviteId);
  if (!inv || inv.email !== tenant.email || inv.status !== 'pending') {
    throw bad('That invitation is no longer available.');
  }
  await store.rawDel(inviteKey(inv.id));
  return inv;
}

// Remove a grant from the invitee tenant (host revoke, guest leave, cleanup).
async function removeGrant(inviteeTenantId, inviteId) {
  const invitee = await tenants.getTenant(inviteeTenantId);
  if (!invitee) return;
  const before = grantsOf(invitee);
  invitee.grants = before.filter((g) => g.inviteId !== inviteId);
  if (invitee.grants.length !== before.length) await tenants.saveTenant(invitee);
}

async function revokeInvite(hostTenantId, inviteId) {
  const inv = await getInvite(inviteId);
  if (!inv || inv.hostTenantId !== hostTenantId) throw bad('That invitation doesn\'t exist anymore.');
  await removeGrant(inv.inviteeTenantId, inv.id);
  await store.rawDel(inviteKey(inv.id));
  return inv;
}

async function leaveGrant(tenant, inviteId) {
  const grant = grantsOf(tenant).find((g) => g.inviteId === inviteId);
  if (!grant) throw bad('You don\'t have access to that shared home anymore.');
  tenant.grants = grantsOf(tenant).filter((g) => g.inviteId !== inviteId);
  await tenants.saveTenant(tenant);
  const inv = await getInvite(inviteId);
  if (inv && inv.hostTenantId === grant.hostTenantId) await store.rawDel(inviteKey(inv.id)).catch(() => null);
  return grant;
}

// Household deletion: drop invites it sent or received, and grants other
// households hold into it, so nobody keeps access to a deleted household.
async function cleanupTenant(tenantId) {
  for (const inv of await allInvites()) {
    if (inv.hostTenantId === tenantId || inv.inviteeTenantId === tenantId) {
      await store.rawDel(inviteKey(inv.id)).catch(() => null);
    }
  }
  for (const id of await tenants.listTenantIds()) {
    if (id === tenantId) continue;
    const other = await tenants.getTenant(id).catch(() => null);
    if (!other) continue;
    const before = grantsOf(other);
    other.grants = before.filter((g) => g.hostTenantId !== tenantId);
    if (other.grants.length !== before.length) await tenants.saveTenant(other).catch(() => null);
  }
}

module.exports = {
  ROLES, grantsOf, publicInvite, publicGrant, hostInvites, pendingFor,
  createInvite, acceptInvite, declineInvite, revokeInvite, leaveGrant, cleanupTenant
};
