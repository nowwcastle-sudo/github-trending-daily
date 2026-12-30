import copy
import hashlib
import json
import os
import tempfile
import traceback
import unittest
import xml.etree.ElementTree as ET
from pathlib import Path
from unittest import mock

from scripts.generate_atom_feeds import (
    ATOM_NAMESPACE,
    HELD_SUMMARY_PREFIX,
    SITE_URL,
    _current_summary,
    _load_json,
    generate_atom_feeds,
    select_change_events,
    validate_atom_publication,
)


ATOM = {"atom": ATOM_NAMESPACE}
SNAPSHOT_ID = "20260828182000-8d3e67704ec19f12"
GENERATED_AT = "2026-08-28T18:20:00.000Z"
STATS_DATE = "2026-08-29"
REPOS = [
    ("tt-a1i/archify", "tt-a1i/archify"),
    ("alishahryar1/free-claude-code", "Alishahryar1/free-claude-code"),
    ("conardli/garden-skills", "ConardLi/garden-skills"),
    ("browser-use/browser-use", "browser-use/browser-use"),
    ("k-dense-ai/scientific-agent-skills", "K-Dense-AI/scientific-agent-skills"),
]


def run_snapshot_id(generated_at):
    timestamp = "".join(character for character in generated_at if character.isdigit())[:14]
    digest = hashlib.sha256(f"{generated_at}|run-context-v1".encode()).hexdigest()[:16]
    return f"{timestamp}-{digest}"


def catalog_payload():
    repositories = []
    for index, (_, display_slug) in enumerate(REPOS):
        repositories.append({
            "slug": display_slug,
            "name": display_slug.replace("/", " / ", 1),
            "desc": f"Description {index}",
            "lang": "Python",
            "color": "#3572a5",
            "topics": ["testing"],
            "stars": 100 + index,
            "forks": index,
            "issues": index,
            "contributors": index + 1,
            "pushed_at": "2026-08-28",
            "latest_release": None,
            "rank_daily": index + 1,
            "rank_weekly": None,
            "rank_monthly": None,
            "stars_daily": 10 + index,
            "stars_weekly": None,
            "stars_monthly": None,
            "tag_rule_version": 2,
            "field_tags": ["dev-tools"],
            "form_tags": ["cli"],
            "is_docs_list": False,
            "summary_status": "verified",
            "membership_status": "new" if index == 0 else "stayed",
            "signal": None,
        })
    return {
        "version": 1,
        "snapshotId": SNAPSHOT_ID,
        "generatedAt": GENERATED_AT,
        "statsDate": STATS_DATE,
        "exited": [],
        "repos": repositories,
    }


def membership_payload(catalog=None):
    catalog = catalog or catalog_payload()
    return {
        "version": 1,
        "baselineAt": GENERATED_AT,
        "snapshots": [{
            "snapshotId": catalog["snapshotId"],
            "generatedAt": catalog["generatedAt"],
            "statsDate": catalog["statsDate"],
            "slugs": [repo["slug"] for repo in catalog["repos"]],
        }],
        "exited": [],
        "events": [{
            "snapshotId": catalog["snapshotId"],
            "generatedAt": catalog["generatedAt"],
            "statsDate": catalog["statsDate"],
            "ordinal": 0,
            "slug": REPOS[0][0],
            "displaySlug": REPOS[0][1],
            "status": "new",
        }],
    }


def entries(path):
    return ET.parse(path).getroot().findall("atom:entry", ATOM)


class AtomFeedTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.root = Path(self.temporary.name)
        self.feed = self.root / "feed.xml"
        self.changes = self.root / "changes.xml"
        self.catalog = catalog_payload()
        self.membership = membership_payload(self.catalog)
        self.summaries = {
            repo["slug"]: {"goal": f"Goal for {repo['slug']}"}
            for repo in self.catalog["repos"]
        }

    def tearDown(self):
        self.temporary.cleanup()

    def test_generates_and_validates_feeds_without_sqlite(self):
        changed = generate_atom_feeds(self.catalog, self.membership, self.feed, self.changes, self.summaries)
        self.assertTrue(changed)
        self.assertEqual(len(entries(self.feed)), len(REPOS))
        self.assertEqual(len(entries(self.changes)), 1)
        self.assertFalse(generate_atom_feeds(self.catalog, self.membership, self.feed, self.changes, self.summaries))
        self.assertEqual(
            validate_atom_publication(self.catalog, self.membership, self.feed, self.changes, self.summaries),
            {"current": len(REPOS), "changes": 1},
        )

    def test_empty_description_uses_en_summary_goal_and_held_prefix(self):
        catalog = copy.deepcopy(self.catalog)
        catalog["repos"][0]["desc"] = ""
        catalog["repos"][1]["desc"] = "  Held repo desc  "
        catalog["repos"][1]["summary_status"] = "held"
        catalog["repos"][2]["desc"] = ""
        catalog["repos"][2]["summary_status"] = "held"

        generate_atom_feeds(catalog, self.membership, self.feed, self.changes, self.summaries)
        summaries = [entry.findtext("atom:summary", namespaces=ATOM) for entry in entries(self.feed)]
        self.assertEqual(summaries[0], f"Goal for {catalog['repos'][0]['slug']}")
        self.assertEqual(summaries[1], f"{HELD_SUMMARY_PREFIX}Held repo desc")
        self.assertEqual(summaries[2], f"{HELD_SUMMARY_PREFIX}{catalog['repos'][2]['name']}")
        self.assertEqual(_current_summary({"summary_status": "verified", "desc": "OK", "name": "o/r"}), "OK")

    def test_visible_event_uses_display_casing_and_lowercase_id(self):
        membership = copy.deepcopy(self.membership)
        membership["events"] = [{
            "snapshotId": SNAPSHOT_ID,
            "generatedAt": GENERATED_AT,
            "statsDate": STATS_DATE,
            "ordinal": 1,
            "slug": "alishahryar1/free-claude-code",
            "displaySlug": "Alishahryar1/free-claude-code",
            "status": "reentered",
        }]
        generate_atom_feeds(self.catalog, membership, self.feed, self.changes, self.summaries)
        entry = entries(self.changes)[0]
        self.assertIn("alishahryar1%2Ffree-claude-code", entry.findtext("atom:id", namespaces=ATOM))
        self.assertEqual(entry.findtext("atom:title", namespaces=ATOM), "Alishahryar1/free-claude-code 재진입")
        self.assertEqual(entry.find("atom:link", ATOM).get("href"), "https://github.com/Alishahryar1/free-claude-code")

    def test_events_capped_at_100_newest_first(self):
        events = []
        for idx in range(120):
            ts = f"2026-08-28T{10 + idx // 60:02d}:{idx % 60:02d}:00.000Z"
            events.append({
                "snapshotId": run_snapshot_id(ts),
                "generatedAt": ts,
                "statsDate": STATS_DATE,
                "ordinal": idx,
                "slug": f"org/repo-{idx}",
                "displaySlug": f"Org/Repo-{idx}",
                "status": "new",
            })
        selected = select_change_events({"events": events})
        self.assertEqual(len(selected), 100)
        self.assertEqual(selected[0]["displaySlug"], "Org/Repo-119")

    def test_strict_json_rejects_duplicate_keys_without_sentinel_leak(self):
        sentinel = "sensitive-duplicate-value-do-not-echo"
        path = self.root / "duplicate.json"
        path.write_text('{"snapshotId":"first","snapshotId":"' + sentinel + '"}', encoding="utf-8")
        try:
            _load_json(path)
        except ValueError as error:
            rendered = "".join(traceback.format_exception(error))
            self.assertEqual(str(error), "Atom input is invalid")
            self.assertNotIn(sentinel, rendered)
        else:
            self.fail("duplicate JSON unexpectedly passed")

    def test_failed_second_install_restores_both_last_good_files(self):
        generate_atom_feeds(self.catalog, self.membership, self.feed, self.changes, self.summaries)
        before = (self.feed.read_bytes(), self.changes.read_bytes())
        membership = copy.deepcopy(self.membership)
        membership["events"] = []
        real_replace = os.replace

        def fail_changes(source, target):
            if Path(target) == self.changes and ".pending-" in Path(source).name:
                raise OSError("injected")
            return real_replace(source, target)

        with mock.patch("scripts.generate_atom_feeds.os.replace", side_effect=fail_changes):
            with self.assertRaises(OSError):
                generate_atom_feeds(self.catalog, membership, self.feed, self.changes, self.summaries)
        self.assertEqual((self.feed.read_bytes(), self.changes.read_bytes()), before)
        self.assertEqual(list(self.root.glob("*.pending-*")), [])
        self.assertEqual(list(self.root.glob("*.backup-*")), [])

    def test_no_sqlite_and_github_insight_branding(self):
        source = (Path(__file__).resolve().parents[1] / "scripts" / "generate_atom_feeds.py").read_text(encoding="utf-8")
        self.assertNotIn("sqlite3", source)
        self.assertIn(SITE_URL, source)
        self.assertIn('"GITHUB INSIGHT — Current repositories"', source)
        self.assertIn('"GITHUB INSIGHT — New and re-entered repositories"', source)


if __name__ == "__main__":
    unittest.main()
