import { HttpError, type ApiClient } from './api';
import type { SharingDestination } from './browsing-context';
import type { Entry, FileEntry, Folder, Listing, SearchListing } from './listing';

export function sharingTitle(destination: SharingDestination): string {
  return destination === 'published' ? 'Public' : 'Shared with me';
}

export type GrantPermission = 'read' | 'write';
export type GrantSettings = { permission: GrantPermission; allow_public_link_writes: boolean };
export type WriteGrant = { id: string; version: number };
export type SharedRoot = { entry: Entry; owner: string; grant_id?: string; permission?: GrantPermission };
export type DirectGrant = GrantSettings & { id: string; handle: string; permission_version: number; suspended?: boolean };
export type OutgoingGrant = DirectGrant & { root_id: string; item: string; location: string; suspended?: boolean };
export type OutgoingPublication = { id: string; root_id: string; name: string };
export type OutgoingShares = { grants: OutgoingGrant[]; publications: OutgoingPublication[] };

export function outgoingAudience(grant: OutgoingGrant): string {
  if (grant.suspended) return `${grant.handle} · Access suspended`;
  return grant.permission === 'write' ? `${grant.handle} can edit` : `${grant.handle} can view`;
}
type SharedPath = { items: Folder[]; permission?: GrantPermission; permission_version?: number };
export type SharingConfirmation = {
  token: string;
  new_recipients: string[];
  lost_recipients: string[];
  carried_recipients: string[];
  exposes_to_all: boolean;
  exposes_to_public_links?: boolean;
  removes_access_for_all: boolean;
};

export function sharingConfirmation(error: unknown): SharingConfirmation | undefined {
  if (!(error instanceof HttpError) || error.code !== 'sharing_confirmation_required') return;
  const value = error.details?.confirmation;
  if (!value || !/^[A-Za-z0-9_-]{43}$/.test(value.token) ||
      (value.exposes_to_public_links !== undefined && typeof value.exposes_to_public_links !== 'boolean') ||
      typeof value.exposes_to_all !== 'boolean' || typeof value.removes_access_for_all !== 'boolean' ||
      ![value.new_recipients, value.lost_recipients, value.carried_recipients]
        .every(group => Array.isArray(group) && group.every(handle => typeof handle === 'string'))) return;
  return value;
}

export class DirectSharingApi {
  constructor(private readonly client: ApiClient) {}

  incoming(destination: SharingDestination, signal: AbortSignal): Promise<{ items: SharedRoot[] }> {
    return this.client.request(`/${destination}`, { signal });
  }

  private base(grant?: string): string {
    return grant ? `/shared/grants/${encodeURIComponent(grant)}` : '/shared';
  }

  path(id: string, signal: AbortSignal | undefined, grant?: string): Promise<SharedPath> {
    return this.client.request(`${this.base(grant)}/folders/${encodeURIComponent(id)}/path`, { signal });
  }

  children(id: string, cursor: string | null, signal: AbortSignal, grant?: string): Promise<Listing> {
    const params = new URLSearchParams({ limit: '100' });
    if (cursor) params.set('cursor', cursor);
    return this.client.request(`${this.base(grant)}/folders/${encodeURIComponent(id)}/children?${params}`, { signal });
  }

  search(destination: SharingDestination, query: string, folder: string, cursor: string | null, signal: AbortSignal, grant?: string): Promise<SearchListing> {
    const params = new URLSearchParams({ q: query, limit: '100' });
    if (folder) params.set('folder_id', folder);
    if (cursor) params.set('cursor', cursor);
    return this.client.request(`${grant ? this.base(grant) : `/${destination}`}/search?${params}`, { signal });
  }

  file(id: string, signal: AbortSignal, grant?: string): Promise<{ entry: FileEntry; location: Folder[] }> {
    return this.client.request(`${this.base(grant)}/entries/${encodeURIComponent(id)}`, { signal });
  }

  content(id: string, grant?: string): string {
    return `${this.base(grant)}/entries/${encodeURIComponent(id)}/content`;
  }

  createFolder(grant: WriteGrant, parent: string, name: string): Promise<Folder> {
    return this.client.request(`${this.base(grant.id)}/folders/${encodeURIComponent(parent)}/children`, {
      method: 'POST', headers: { 'X-Direct-Grant-Version': String(grant.version) }, body: { name },
    });
  }

  rename(grant: WriteGrant, entry: Folder | FileEntry, name: string): Promise<Folder | FileEntry> {
    return this.client.request(`${this.base(grant.id)}/entries/${encodeURIComponent(entry.id)}`, {
      method: 'PATCH', headers: this.conditions(grant, entry), body: { name },
    });
  }

  move(grant: WriteGrant, entry: Folder | FileEntry, parent: string): Promise<Folder | FileEntry> {
    return this.client.request(`${this.base(grant.id)}/entries/${encodeURIComponent(entry.id)}/move`, {
      method: 'POST', headers: this.conditions(grant, entry), body: { parent_id: parent },
    });
  }

  trash(grant: WriteGrant, entry: Folder | FileEntry): Promise<void> {
    return this.client.request(`${this.base(grant.id)}/entries/${encodeURIComponent(entry.id)}`, {
      method: 'DELETE', headers: this.conditions(grant, entry),
    });
  }

  private conditions(grant: WriteGrant, entry: Folder | FileEntry): Record<string, string> {
    return { 'X-Direct-Grant-Version': String(grant.version), 'If-Match': entry.etag };
  }

  grants(id: string, signal: AbortSignal): Promise<{ items: DirectGrant[]; publication_id: string | null }> {
    return this.client.request(`/entries/${encodeURIComponent(id)}/direct-grants`, { signal });
  }

  async outgoing(signal: AbortSignal): Promise<OutgoingShares> {
    const result = await this.client.request<OutgoingShares>('/sharing/outgoing', { signal });
    if (!Array.isArray(result?.grants) || !Array.isArray(result?.publications)) throw new Error('Invalid outgoing share list');
    return result;
  }

  recipients(id: string, query: string, signal: AbortSignal): Promise<{ items: string[] }> {
    const params = new URLSearchParams({ q: query });
    return this.client.request(`/entries/${encodeURIComponent(id)}/direct-grants?${params}`, { signal });
  }

  publish(root: string, signal: AbortSignal): Promise<{ id: string }> {
    return this.client.request(`/libraries/${encodeURIComponent(root)}/publication`, { method: 'POST', signal });
  }

  withdraw(id: string, signal: AbortSignal): Promise<void> {
    return this.client.request(`/library-publications/${encodeURIComponent(id)}`, { method: 'DELETE', signal });
  }

  grant(id: string, handle: string, signal: AbortSignal, settings?: GrantSettings): Promise<DirectGrant> {
    return this.client.request(`/entries/${encodeURIComponent(id)}/direct-grants`, { method: 'POST', body: { handle, ...settings }, signal });
  }

  setPermission(id: string, settings: GrantSettings, expectedVersion: number, signal: AbortSignal): Promise<DirectGrant> {
    return this.client.request(`/direct-grants/${encodeURIComponent(id)}`, {
      method: 'PATCH', body: { ...settings, expected_version: expectedVersion }, signal,
    });
  }

  revoke(id: string, signal: AbortSignal): Promise<void> {
    return this.client.request(`/direct-grants/${encodeURIComponent(id)}`, { method: 'DELETE', signal });
  }
}
