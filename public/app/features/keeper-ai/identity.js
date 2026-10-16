// Display-role fallbacks are not authority to send real data to a provider.
export function canUseKeeperProvider(auth) {
  return auth?.enabled === true && auth.authenticated === true && typeof auth.userId === 'string'
    && auth.userId.trim().length > 0 && ['owner', 'keeper'].includes(auth.role);
}

export function keeperIdentityKey(auth) {
  return JSON.stringify([auth?.enabled, auth?.authenticated, auth?.userId, auth?.role]);
}
