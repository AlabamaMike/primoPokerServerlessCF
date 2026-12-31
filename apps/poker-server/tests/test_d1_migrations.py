"""Exercise the live D1 upgrade path with synthetic records and SQLite only."""
from pathlib import Path
import sqlite3
import unittest


MIGRATIONS = Path(__file__).resolve().parents[1] / "migrations"
# These filenames are recorded in this order in the deployed d1_migrations table.
BASELINE = ("0001_simple_schema.sql", "0001_initial.sql", "0002_simple_schema.sql")


class MigrationTest(unittest.TestCase):
    def setUp(self):
        db = self.db = sqlite3.connect(":memory:")
        self.addCleanup(db.close)
        for name in BASELINE:
            db.executescript((MIGRATIONS / name).read_text())

        # Seed the legacy seat before enabling enforcement. Its broken
        # foreign key would otherwise prevent inserting even a valid seat.
        db.executescript("""
            INSERT INTO players(id, username, email, password_hash, password_salt)
            VALUES ('a','alice','a@example.invalid','test','test'),
                   ('b','bob','b@example.invalid','test','test');
            INSERT INTO table_configs(id, name, game_type, betting_structure,
                game_format, max_players, min_buy_in, max_buy_in, small_blind, big_blind)
            VALUES ('t','test','texas_holdem','no_limit','cash',6,10,100,1,2);
            INSERT INTO games(table_id,game_id,phase,min_raise)
            VALUES ('t','g','waiting',2);
            INSERT INTO game_players VALUES ('g','a',3,500,'[]',10,1,0);
            PRAGMA foreign_keys=ON;
        """)
        self.assertEqual(db.execute("PRAGMA foreign_keys").fetchone(), (1,))

    def test_staff_delivery_replays_and_offboarding_revokes_pending_messages(self):
        self.upgrade()
        db = self.db
        db.execute("INSERT INTO staff_accounts VALUES('ops','staff',?,'admin',NULL)", ('a'*64,))
        db.execute("INSERT INTO ops_contacts VALUES('ops','ops@example.invalid',NULL,1,2)")
        db.execute("INSERT INTO ops_dispatch(staff,event,topic,stamp,kind,message,updated) VALUES('ops','day','daily',1,'summary','daily',1)")
        db.executescript((MIGRATIONS / '0029_staff_delivery.sql').read_text())
        self.assertEqual(db.execute("SELECT count(*) FROM ops_dispatch").fetchone(), (1,))
        db.execute("DELETE FROM staff_accounts WHERE id='ops'")
        self.assertEqual(db.execute("SELECT count(*) FROM ops_contacts").fetchone(), (0,))
        self.assertEqual(db.execute("SELECT count(*) FROM ops_dispatch").fetchone(), (0,))
        self.assertFalse(db.execute('PRAGMA foreign_key_check').fetchall())

    def test_community_upgrade_preserves_invitations_and_blocks_exclude_members(self):
        self.upgrade()
        db = self.db
        db.execute("INSERT INTO friend_groups VALUES('friends','a','Friday',1,NULL)")
        db.execute("INSERT INTO group_people VALUES('friends','b','t','viewer',NULL)")
        db.execute("INSERT INTO community_games(id,series,organizer,circle,settings,starts,zone,created,state) VALUES('night','s','a','friends','{}',1,'UTC',1,'scheduled')")
        query = "SELECT player,role FROM community_access WHERE room='night'"
        self.assertFalse(db.execute(query).fetchall())
        db.execute("UPDATE group_people SET accepted=1 WHERE ticket='t'")
        db.executescript((MIGRATIONS / '0028_community.sql').read_text())
        self.assertEqual(db.execute(query).fetchall(), [('b','viewer')])
        db.execute("INSERT INTO block_list(blocker_id,blocked_id) VALUES('b','a')")
        self.assertFalse(db.execute(query).fetchall())
        self.assertEqual(db.execute('PRAGMA foreign_key_check').fetchall(), [])

    def test_acquisition_migration_replays_without_touching_players_or_receipts(self):
        self.upgrade()
        db = self.db
        db.execute("INSERT INTO promo_campaigns VALUES('CODE','Campaign',1,2,100,25,5,1,0,1,1,'audit')")
        db.execute("INSERT INTO referral_codes VALUES('a','share','owner',1)")
        with self.assertRaises(sqlite3.IntegrityError):
            db.execute("INSERT INTO acquisitions VALUES('a','a','CODE','owner',1)")
        db.execute("INSERT INTO acquisitions VALUES('b','a','CODE','new',1)")
        db.execute("INSERT INTO promo_awards VALUES('b','new','CODE','a',100,25,1,2,'first','second')")
        db.executescript((MIGRATIONS / '0027_acquisition.sql').read_text())
        self.assertEqual(db.execute("SELECT welcome_tx,bonus_tx FROM promo_awards").fetchall(), [('first','second')])
        self.assertEqual(db.execute('SELECT count(*) FROM players').fetchone(), (2,))
        self.assertEqual(db.execute('PRAGMA foreign_key_check').fetchall(), [])

    def test_launch_review_retry_preserves_evidence_and_players(self):
        self.upgrade()
        db = self.db
        db.execute("INSERT INTO launch_proofs VALUES(1,'p','build',1,'run','{}')")
        db.execute("INSERT INTO launch_reviews VALUES(1,'r',2,'staff','hold','reason','build',0,'p','{}','{}')")
        db.executescript((MIGRATIONS / "0026_launch_review.sql").read_text())
        self.assertEqual(db.execute("SELECT decision FROM launch_reviews JOIN launch_proofs ON proof=launch_proofs.id").fetchone(), ('hold',))
        self.assertEqual(db.execute("SELECT COUNT(*) FROM players").fetchone(), (2,))
        with self.assertRaises(sqlite3.IntegrityError):
            db.execute("UPDATE launch_reviews SET decision='publish'")
        self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])

    def test_league_calendar_is_retryable_and_scoped(self):
        self.upgrade()
        db = self.db
        db.execute("INSERT INTO poker_clubs VALUES('club','test','','code','active',1,1,'s')")
        db.execute("INSERT INTO club_templates VALUES('t','club','weekly','{}',1)")
        db.execute("INSERT INTO club_seasons VALUES('s','club','league','spring','t','{}','{}',1,2,1,'active',NULL,NULL)")
        db.execute("INSERT INTO league_events(room,season,starts,due) VALUES('r','s',2,1)")
        db.executescript((MIGRATIONS / "0021_leagues.sql").read_text())
        with self.assertRaises(sqlite3.IntegrityError):
            db.execute("INSERT INTO league_events(room,season,starts,due) VALUES('r2','s',2,1)")
        self.assertEqual(db.execute("SELECT room FROM league_events").fetchall(), [('r',)])
        self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])

    def test_title_lookup_survives_index_replay_and_archive(self):
        self.upgrade()
        db = self.db
        db.executescript('''
            INSERT INTO poker_clubs VALUES('club','test','','code','active',1,1,'s');
            INSERT INTO club_templates VALUES('t','club','weekly','{}',1);
            INSERT INTO club_seasons VALUES('s','club','league','winter','t','{}','{}',1,2,1,'finalized',3,'[{"playerId":"a"},{"playerId":"b"}]');
            UPDATE club_seasons SET status='archived';
        ''')
        db.executescript((MIGRATIONS / "0022_season_champions.sql").read_text())
        sql = "SELECT count(*),min(finalized) FROM club_seasons WHERE finalized IS NOT NULL AND json_extract(standings,'$[0].playerId')=?"
        self.assertEqual(db.execute(sql, ('a',)).fetchone(), (1, 3))
        self.assertEqual(db.execute(sql, ('b',)).fetchone(), (0, None))
        self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])

    def test_club_upgrade_and_single_owner(self):
        self.upgrade()
        db = self.db
        db.executescript((MIGRATIONS / "0020_clubs.sql").read_text())
        db.execute("INSERT INTO poker_clubs VALUES('club','test','','code','active',1,1,'s')")
        db.execute("INSERT INTO club_members VALUES('club','a','owner','active',1)")
        with self.assertRaises(sqlite3.IntegrityError):
            db.execute("INSERT INTO club_members VALUES('club','b','owner','active',1)")
        self.assertEqual(db.execute('PRAGMA foreign_key_check').fetchall(), [])

    def upgrade(self):
        for file in sorted(MIGRATIONS.glob("*.sql")):
            if file.name in BASELINE:
                continue
            self.db.executescript("BEGIN;\n" + file.read_text() + "\nCOMMIT;")
            if file.name == "0003_phase2_features.sql":
                self.db.executescript("""
                    INSERT INTO chat_messages(id,player_id,message)
                    VALUES ('m','a','test');
                """)

    def test_device_labels_are_optional_and_follow_revocation(self):
        db = self.db
        db.execute("INSERT INTO sessions(id,player_id,access_token,refresh_token,expires_at) VALUES('old','a','','','2099-01-01')")
        self.upgrade()
        db.executescript((MIGRATIONS / "0019_session_devices.sql").read_text())
        self.assertEqual(db.execute("SELECT id,coalesce(browser,'Unknown') FROM sessions LEFT JOIN session_devices ON session_id=id").fetchall(), [('old','Unknown')])
        db.execute("INSERT INTO session_devices VALUES('old','Mobile','Firefox')")
        db.execute("DELETE FROM sessions WHERE id='old'")
        self.assertEqual(db.execute("SELECT count(*) FROM session_devices").fetchone(), (0,))
        self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])

    def test_staff_separation(self):
        self.upgrade()
        db = self.db
        db.executescript("""
            INSERT INTO staff_roles VALUES ('a','admin',NULL);
            INSERT INTO moderation_actions(id,player_id,type,reason,applied_by,applied_at)
              VALUES ('legacy','b','BAN','legacy ban','a',1);
        """)
        db.executescript((MIGRATIONS / "0012_staff_identity.sql").read_text())
        self.assertEqual(db.execute("SELECT * FROM staff_accounts").fetchall(), [])
        db.executescript("""
            INSERT INTO staff_accounts VALUES ('staff','operator',hex(zeroblob(32)),'moderator',NULL);
            INSERT INTO staff_sessions VALUES ('token','staff',1);
            INSERT INTO staff_restrictions(id,player_id,type,reason,applied_by,applied_at)
              VALUES ('current','b','MUTE','chat','staff',2);
            DELETE FROM staff_accounts WHERE id='staff';
        """)
        self.assertEqual(db.execute("SELECT * FROM staff_sessions").fetchall(), [])
        self.assertEqual(db.execute("SELECT type FROM account_restrictions ORDER BY applied_at").fetchall(),
                         [('BAN',), ('MUTE',)])
        self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])

    def test_feedback_metadata_requires_a_case_and_preserves_case_data(self):
        self.upgrade()
        db = self.db
        db.execute("INSERT INTO support_cases VALUES('f','a','support','title',NULL,NULL,1)")
        db.execute("INSERT INTO beta_feedback VALUES('f','bug','lobby',4,'build',1)")
        db.executescript((MIGRATIONS / "0024_beta_feedback.sql").read_text())
        self.assertEqual(db.execute("SELECT rating FROM beta_feedback").fetchall(), [(4,)])
        with self.assertRaises(sqlite3.IntegrityError):
            db.execute("INSERT INTO beta_feedback VALUES('missing','bug','lobby',4,'build',2)")
        db.execute("DELETE FROM support_cases WHERE id='f'")
        self.assertEqual(db.execute("SELECT count(*) FROM beta_feedback").fetchone(), (0,))
        self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])

    def test_engagement_is_opt_in_and_replay_safe(self):
        self.upgrade()
        db = self.db
        self.assertEqual(db.execute('SELECT * FROM engagement_preferences').fetchall(), [])
        db.execute("INSERT INTO engagement_preferences VALUES('a',3,NULL)")
        db.executescript((MIGRATIONS / '0025_engagement.sql').read_text())
        self.assertEqual(db.execute('SELECT * FROM engagement_preferences').fetchall(), [('a',3,None)])
        for goal in [0, 1.5, 8]:
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute("UPDATE engagement_preferences SET goal_days=?", (goal,))
        with self.assertRaises(sqlite3.IntegrityError):
            db.execute("INSERT INTO engagement_preferences VALUES('unknown',NULL,NULL)")
        self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])

    def test_upgrade(self):
        db = self.db
        self.upgrade()
        self.assertEqual(db.execute("PRAGMA integrity_check").fetchall(), [("ok",)])
        self.assertEqual(db.execute("PRAGMA foreign_key_check").fetchall(), [])
        self.assertEqual(db.execute("SELECT * FROM game_players").fetchall(),
                         [('g', 'a', 3, 500, '[]', 10, 1, 0)])
        self.assertEqual(db.execute("SELECT message_type, updated_at = created_at "
                                    "FROM chat_messages").fetchone(), ("chat", 1))
        with self.assertRaises(sqlite3.IntegrityError):
            db.execute("UPDATE game_players SET game_id='missing'")
        db.executescript("""
            INSERT INTO friend_relationships(sender_id,receiver_id,status)
            VALUES ('a','b','accepted');
            INSERT INTO player_notes(author_id,subject_id,note) VALUES ('a','b','test');
            INSERT INTO player_statistics(id,player_id,period,game_type,period_start)
            VALUES ('s1','a','all_time','all','2025-01-01'),
                   ('s2','a','weekly','all','2025-01-01');
        """)
        for name, in db.execute("SELECT name FROM sqlite_schema WHERE type='view'"):
            db.execute(f'SELECT * FROM "{name}"').fetchall()
        db.execute("DELETE FROM players WHERE id='b'")
        for table in ("friend_relationships", "player_notes"):
            self.assertEqual(db.execute(f"SELECT count(*) FROM {table}").fetchone(), (0,))

    def test_orphan_seat_aborts_rebuild(self):
        db = self.db
        db.executescript("""
            PRAGMA foreign_keys=OFF;
            UPDATE game_players SET game_id='orphan';
            PRAGMA foreign_keys=ON;
        """)
        with self.assertRaisesRegex(sqlite3.IntegrityError, "FOREIGN KEY"):
            self.upgrade()
        db.rollback()
        self.assertEqual(db.execute("SELECT game_id FROM game_players").fetchone(), ("orphan",))


if __name__ == "__main__":
    unittest.main()
