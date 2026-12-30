import { 
  FriendRelationship, 
  FriendshipStatus,
  FriendWithUserInfo,
  AlreadyFriendsError,
  FriendRequestAlreadyExistsError,
  FriendRequestNotFoundError,
  CannotBeFriendsWithSelfError,
  PlayerBlockedError
} from '@primo-poker/shared';
import { FriendRelationshipRow, FriendWithUserInfoRow, BlockCheckRow } from './types/database-rows';

export interface IFriendRepository {
  sendFriendRequest(senderId: string, receiverId: string): Promise<FriendRelationship>;
  acceptFriendRequest(requestId: number, accepterId: string): Promise<void>;
  rejectFriendRequest(requestId: number, rejecterId: string): Promise<void>;
  removeFriend(userId: string, friendId: string): Promise<void>;
  getFriends(userId: string): Promise<FriendWithUserInfo[]>;
  getPendingRequests(userId: string): Promise<FriendWithUserInfo[]>;
  isFriend(userId1: string, userId2: string): Promise<boolean>;
  isBlocked(blockerId: string, blockedId: string): Promise<boolean>;
}

export class FriendRepository implements IFriendRepository {
  constructor(private db: D1Database) {}

  async playerExists(id: string): Promise<boolean> {
    return !!await this.db.prepare('SELECT 1 FROM players WHERE id = ?').bind(id).first();
  }

  async sendFriendRequest(senderId: string, receiverId: string): Promise<FriendRelationship> {
    // Validate not sending to self
    if (senderId === receiverId) {
      throw new CannotBeFriendsWithSelfError();
    }

    // The pair check and insert must run in one statement, including crossed invitations.
    // Only a rejected row may be replaced. A fresh ID invalidates any previous invitation.
    const result = await this.db.prepare(`
      INSERT OR REPLACE INTO friend_relationships (sender_id, receiver_id, status)
      SELECT ?1, ?2, 'pending'
      WHERE NOT EXISTS (
        SELECT 1 FROM friend_relationships
        WHERE ((sender_id = ?1 AND receiver_id = ?2) OR (sender_id = ?2 AND receiver_id = ?1))
          AND status IN ('accepted', 'pending')
      ) AND NOT EXISTS (
        SELECT 1 FROM block_list
        WHERE (blocker_id = ?1 AND blocked_id = ?2) OR (blocker_id = ?2 AND blocked_id = ?1)
      )
      RETURNING *
    `).bind(senderId, receiverId).first<FriendRelationshipRow>();

    if (!result) {
      if (await this.isBlocked(receiverId, senderId) || await this.isBlocked(senderId, receiverId)) {
        throw new PlayerBlockedError('Cannot send friend request to this player');
      }
      if (await this.isFriend(senderId, receiverId)) throw new AlreadyFriendsError();
      throw new FriendRequestAlreadyExistsError();
    }

    return this.mapToFriendRelationship(result);
  }

  async acceptFriendRequest(requestId: number, accepterId: string): Promise<void> {
    // D1 batches are transactional. Only notify if this batch changed a pending row.
    const [accepted] = await this.db.batch([
      this.db.prepare(`
        UPDATE friend_relationships SET status = 'accepted', updated_at = datetime('now')
        WHERE id = ? AND receiver_id = ? AND status = 'pending'
          AND NOT EXISTS (SELECT 1 FROM block_list
            WHERE (blocker_id = sender_id AND blocked_id = receiver_id)
               OR (blocker_id = receiver_id AND blocked_id = sender_id))
      `).bind(requestId, accepterId),
      this.db.prepare(`
        INSERT INTO notifications (recipient_id, type, sender_id, message)
        SELECT sender_id, 'friend_accepted', receiver_id, 'Your friend request has been accepted'
        FROM friend_relationships WHERE id = ? AND receiver_id = ? AND status = 'accepted' AND changes() = 1
      `).bind(requestId, accepterId)
    ]);
    if (!accepted?.meta.changes) throw new FriendRequestNotFoundError();
  }

  async rejectFriendRequest(requestId: number, rejecterId: string): Promise<void> {
    const result = await this.db.prepare(`
      UPDATE friend_relationships SET status = 'rejected', updated_at = datetime('now')
      WHERE id = ? AND receiver_id = ? AND status = 'pending'
    `).bind(requestId, rejecterId).run();
    if (!result.meta.changes) throw new FriendRequestNotFoundError();
  }

  async removeFriend(userId: string, friendId: string): Promise<void> {
    const result = await this.db.prepare(`
      DELETE FROM friend_relationships WHERE
        (status='pending' AND sender_id=?1 AND CAST(id AS TEXT)=?2)
        OR (status='accepted' AND (sender_id=?1 OR receiver_id=?1)
            AND (CAST(id AS TEXT)=?2 OR (sender_id=?1 AND receiver_id=?2) OR (receiver_id=?1 AND sender_id=?2)))
    `).bind(userId,friendId).run();
    if (!result.meta.changes) throw new FriendRequestNotFoundError();
  }

  async getFriends(userId: string, limit = -1, offset = 0): Promise<FriendWithUserInfo[]> {
    const results = await this.db.prepare(`
      SELECT 
        fr.id as friendship_id,
        CASE 
          WHEN fr.sender_id = ? THEN fr.receiver_id 
          ELSE fr.sender_id 
        END as user_id,
        u.username,
        u.username as display_name,
        fr.status,
        fr.created_at,
        pos.is_online
      FROM friend_relationships fr
      JOIN players u ON u.id = CASE
        WHEN fr.sender_id = ? THEN fr.receiver_id 
        ELSE fr.sender_id 
      END
      LEFT JOIN player_online_status pos ON pos.player_id = u.id
      WHERE (fr.sender_id = ? OR fr.receiver_id = ?) AND fr.status = 'accepted'
      ORDER BY u.username, fr.id LIMIT ? OFFSET ?
    `).bind(userId, userId, userId, userId, limit, offset).all();

    return results.results.map(row => this.mapToFriendWithUserInfo(row as unknown as FriendWithUserInfoRow));
  }

  async getPendingRequests(userId: string, sent = false, limit = -1, offset = 0): Promise<FriendWithUserInfo[]> {
    const other = sent ? 'receiver_id' : 'sender_id';
    const owner = sent ? 'sender_id' : 'receiver_id';
    const results = await this.db.prepare(`
      SELECT 
        fr.id as friendship_id,
        fr.${other} as user_id,
        u.username,
        u.username as display_name,
        fr.status,
        fr.created_at,
        pos.is_online
      FROM friend_relationships fr
      JOIN players u ON u.id = fr.${other}
      LEFT JOIN player_online_status pos ON pos.player_id = u.id
      WHERE fr.${owner} = ? AND fr.status = 'pending'
      ORDER BY fr.created_at DESC, fr.id DESC LIMIT ? OFFSET ?
    `).bind(userId, limit, offset).all();

    return results.results.map(row => this.mapToFriendWithUserInfo(row as unknown as FriendWithUserInfoRow));
  }

  async isFriend(userId1: string, userId2: string): Promise<boolean> {
    const result = await this.db.prepare(`
      SELECT COUNT(*) as count FROM friend_relationships 
      WHERE ((sender_id = ? AND receiver_id = ?) OR (sender_id = ? AND receiver_id = ?))
        AND status = 'accepted'
    `).bind(userId1, userId2, userId2, userId1).first<{ count: number }>();

    return result?.count ? result.count > 0 : false;
  }

  async isBlocked(blockerId: string, blockedId: string): Promise<boolean> {
    const result = await this.db.prepare(`
      SELECT COUNT(*) as count FROM block_list 
      WHERE blocker_id = ? AND blocked_id = ?
    `).bind(blockerId, blockedId).first<BlockCheckRow>();

    return result?.count ? result.count > 0 : false;
  }

  private mapToFriendRelationship(row: FriendRelationshipRow): FriendRelationship {
    return {
      id: row.id,
      senderId: row.sender_id,
      receiverId: row.receiver_id,
      status: row.status as FriendshipStatus,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  private mapToFriendWithUserInfo(row: FriendWithUserInfoRow): FriendWithUserInfo {
    return {
      friendshipId: row.friendship_id,
      userId: row.user_id,
      username: row.username,
      displayName: row.display_name,
      status: row.status as FriendshipStatus,
      isOnline: Boolean(row.is_online),
      createdAt: row.created_at
    };
  }
}