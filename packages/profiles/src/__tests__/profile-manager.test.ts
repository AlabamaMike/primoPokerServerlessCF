import { ProfileManager, PlayerProfile } from '../profile-manager';
import { ProfileNotFoundError, ProfileAlreadyExistsError } from '@primo-poker/shared';

describe('ProfileManager', () => {
  const playerOne = 'ab127194-b070-4509-b431-efc04af4001e';
  const playerTwo = '8bc6f1bc-e4a2-4983-a803-bfe01200230b';
  let profileManager: ProfileManager;

  afterEach(() => {
    jest.useRealTimers();
  });

  beforeEach(() => {
    profileManager = new ProfileManager();
  });

  describe('createProfile', () => {
    it('should create a new player profile', async () => {
      const profile = await profileManager.createProfile({
        playerId: playerOne,
        displayName: 'Player_One',
        bio: 'I love poker!',
        countryCode: 'US',
        isPublic: true
      });

      expect(profile.playerId).toBe(playerOne);
      expect(profile.displayName).toBe('Player_One');
      expect(profile.bio).toBe('I love poker!');
      expect(profile.countryCode).toBe('US');
      expect(profile.isPublic).toBe(true);
      expect(profile.createdAt).toBeInstanceOf(Date);
      expect(profile.updatedAt).toBeInstanceOf(Date);
    });

    it('should throw error if profile already exists', async () => {
      await profileManager.createProfile({
        playerId: playerOne,
        displayName: 'Player_One',
        isPublic: true
      });

      await expect(profileManager.createProfile({
        playerId: playerOne,
        displayName: 'Duplicate',
        isPublic: true
      })).rejects.toThrow(ProfileAlreadyExistsError);
    });

    it('should set default values for optional fields', async () => {
      const profile = await profileManager.createProfile({
        playerId: playerOne,
        displayName: 'Player_One',
        isPublic: true
      });

      expect(profile.bio).toBe('');
      expect(profile.countryCode).toBeUndefined();
      expect(profile.avatarUrl).toBeUndefined();
    });
  });

  describe('getProfile', () => {
    it('should retrieve an existing profile', async () => {
      const created = await profileManager.createProfile({
        playerId: playerOne,
        displayName: 'Player_One',
        isPublic: true
      });

      const retrieved = await profileManager.getProfile(playerOne);
      expect(retrieved).toEqual(created);
    });

    it('should throw error if profile not found', async () => {
      await expect(profileManager.getProfile('nonexistent'))
        .rejects.toThrow(ProfileNotFoundError);
    });
  });

  describe('updateProfile', () => {
    it('should update an existing profile', async () => {
      jest.useFakeTimers();
      await profileManager.createProfile({
        playerId: playerOne,
        displayName: 'Player_One',
        bio: 'Old bio',
        isPublic: true
      });

      jest.advanceTimersByTime(1000);
      const updated = await profileManager.updateProfile(playerOne, {
        displayName: 'Updated_Name',
        bio: 'New bio',
        countryCode: 'CA'
      });

      expect(updated.displayName).toBe('Updated_Name');
      expect(updated.bio).toBe('New bio');
      expect(updated.countryCode).toBe('CA');
      expect(updated.updatedAt.getTime()).toBeGreaterThan(updated.createdAt.getTime());
    });

    it('should throw error if profile not found', async () => {
      await expect(profileManager.updateProfile('nonexistent', {
        displayName: 'New_Name'
      })).rejects.toThrow(ProfileNotFoundError);
    });

    it('should not update playerId or timestamps directly', async () => {
      const created = await profileManager.createProfile({
        playerId: playerOne,
        displayName: 'Player_One',
        isPublic: true
      });

      const updated = await profileManager.updateProfile(playerOne, {
        playerId: playerTwo as any,
        createdAt: new Date('2020-01-01') as any,
        displayName: 'Updated_Name'
      });

      expect(updated.playerId).toBe(playerOne);
      expect(updated.createdAt).toEqual(created.createdAt);
    });
  });

  describe('deleteProfile', () => {
    it('should soft delete a profile', async () => {
      await profileManager.createProfile({
        playerId: playerOne,
        displayName: 'Player_One',
        isPublic: true
      });

      await profileManager.deleteProfile(playerOne);

      await expect(profileManager.getProfile(playerOne))
        .rejects.toThrow(ProfileNotFoundError);
    });

    it('should throw error if profile not found', async () => {
      await expect(profileManager.deleteProfile('nonexistent'))
        .rejects.toThrow(ProfileNotFoundError);
    });

    it('should not return deleted profiles in listings', async () => {
      await profileManager.createProfile({
        playerId: playerOne,
        displayName: 'Player_One',
        isPublic: true
      });
      await profileManager.createProfile({
        playerId: playerTwo,
        displayName: 'Player_Two',
        isPublic: true
      });

      await profileManager.deleteProfile(playerOne);

      const profiles = await profileManager.listProfiles();
      expect(profiles).toHaveLength(1);
      expect(profiles[0].playerId).toBe(playerTwo);
    });
  });

  it('recreates a deleted profile without restoring old data', async () => {
    const data = { playerId: playerOne, displayName: 'Player_One', isPublic: false };
    await profileManager.createProfile({ ...data, bio: 'deleted', isPublic: true });
    await profileManager.deleteProfile(playerOne);
    expect(await profileManager.createProfile(data)).toMatchObject({ ...data, bio: '' });
  });

  it('rejects an executable avatar URL', async () => {
    await expect(profileManager.createProfile({
      playerId: playerOne, displayName: 'Player_One', isPublic: true, avatarUrl: 'javascript:void(0)'
    })).rejects.toThrow();
  });

  describe('privacy settings', () => {
    it('should respect privacy settings when getting public profile', async () => {
      await profileManager.createProfile({
        playerId: playerOne,
        displayName: 'Private_Player',
        bio: 'Secret bio',
        isPublic: false
      });

      const publicView = await profileManager.getPublicProfile(playerOne);
      expect(publicView.playerId).toBe(playerOne);
      expect(publicView.displayName).toBe('Private_Player');
      expect(publicView.bio).toBeUndefined();
      expect(publicView.isPublic).toBe(false);
    });

    it('should include all fields for public profiles', async () => {
      await profileManager.createProfile({
        playerId: playerTwo,
        displayName: 'Public_Player',
        bio: 'Public bio',
        countryCode: 'US',
        isPublic: true
      });

      const publicView = await profileManager.getPublicProfile(playerTwo);
      expect(publicView.bio).toBe('Public bio');
      expect(publicView.countryCode).toBe('US');
    });
  });
});