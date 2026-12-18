/** The only Drive permission accepted by the folder-sync authorization flow. */
export const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive';

export function hasOnlyScope(scope: unknown, required: string): boolean {
  if (typeof scope !== 'string') return false;
  const scopes = scope.trim().split(/\s+/);
  return scopes.length > 0 && scopes.every(value => value === required);
}
