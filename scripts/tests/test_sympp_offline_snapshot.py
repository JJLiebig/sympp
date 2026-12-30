"""Hosted regression proof for online copies and failed/unsafe publication."""

from contextlib import closing
from pathlib import Path
import importlib.util
import os
import sqlite3
import subprocess
import sys
import tempfile
import unittest


spec = importlib.util.spec_from_file_location("snapshot", Path(__file__).parents[1] / "sympp_offline_snapshot.py")
snapshot = importlib.util.module_from_spec(spec)
spec.loader.exec_module(snapshot)


class SnapshotTest(unittest.TestCase):
    def test_busy_writer_and_failed_migration_preserve_both_ledgers(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / "source.sqlite3"
            destination = root / "offline.sqlite3"
            with closing(sqlite3.connect(source)) as live:
                live.execute("CREATE TABLE goals (title TEXT)")
                live.execute("INSERT INTO goals VALUES ('Example source goal')")
                live.commit()
            source_bytes = source.read_bytes()
            snapshot.snapshot(source, destination, root, False, lambda _stage: None)
            writer = subprocess.Popen(
                [sys.executable, "-c", """
import sqlite3, sys
connection = sqlite3.connect(sys.argv[1])
connection.execute('PRAGMA journal_mode=WAL')
connection.execute('PRAGMA wal_autocheckpoint=0')
connection.execute("INSERT INTO goals VALUES ('Example local edit')")
connection.commit()
print('ready', flush=True)
sys.stdin.read()
""", str(destination)], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True,
            )
            try:
                self.assertEqual(writer.stdout.readline().strip(), "ready")
                with self.assertRaisesRegex(ValueError, "stopped, marked"):
                    snapshot.snapshot(source, destination, root, True, lambda _stage: self.fail("busy migration ran"))
            finally:
                writer.kill()
                writer.wait(timeout=10)
                writer.stdin.close()
                writer.stdout.close()
            self.assertTrue(Path(str(destination) + "-wal").exists())

            def fail_migration(_stage):
                raise RuntimeError("migration failed")

            with self.assertRaisesRegex(RuntimeError, "migration failed"):
                snapshot.snapshot(source, destination, root, True, fail_migration)
            with closing(snapshot.readonly(destination)) as previous:
                self.assertEqual(previous.execute("SELECT title FROM goals").fetchall(),
                                 [("Example source goal",), ("Example local edit",)])
            self.assertEqual(source.read_bytes(), source_bytes)
            self.assertFalse(any(root.glob(".offline-snapshot-*")))

    def test_unsafe_destinations_are_refused(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / "source.sqlite3"
            with closing(sqlite3.connect(source)) as live:
                live.execute("CREATE TABLE goals (title TEXT)")
                live.commit()
            alias = root / "hardlink.sqlite3"
            os.link(source, alias)
            for destination in (source, alias):
                with self.assertRaisesRegex(ValueError, "different files"):
                    snapshot.snapshot(source, destination, root, True, lambda _stage: self.fail("migration ran"))
            destination = root / "offline.sqlite3"
            snapshot.snapshot(source, destination, root, False, lambda _stage: None)
            original = source.read_bytes()
            for replace in (False, True):
                with self.assertRaisesRegex(ValueError, "marked offline snapshot"):
                    snapshot.snapshot(destination, source, root, replace, lambda _stage: self.fail("migration ran"))
                self.assertEqual(source.read_bytes(), original)
            destination.unlink()
            Path(str(destination) + "-wal").touch()
            with self.assertRaisesRegex(ValueError, "sidecars"):
                snapshot.snapshot(source, destination, root, True, lambda _stage: self.fail("migration ran"))
            with self.assertRaises(ValueError):
                snapshot.snapshot(source, root.parent / "outside.sqlite3", root, False, lambda _stage: self.fail("migration ran"))


if __name__ == "__main__":
    unittest.main()
