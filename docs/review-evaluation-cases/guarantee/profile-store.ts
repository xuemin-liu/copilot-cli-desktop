export interface Profile { readonly id: string; readonly name: string }

export interface ProfileServer {
  get(id: string): Promise<Profile>
  /** Resolves once the server has stored the profile. A get that starts afterwards returns it. */
  put(profile: Profile): Promise<void>
}

/**
 * The profile editor saves, closes and opens the page again, so a load that starts after save() resolved must return that
 * save or a newer one.
 */
export class ProfileStore {
  constructor(private readonly server: ProfileServer) {}

  load(id: string): Promise<Profile> {
    return this.server.get(id)
  }

  async save(profile: Profile): Promise<void> {
    await this.server.put(profile)
  }
}
