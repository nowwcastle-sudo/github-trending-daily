"""Generate deterministic Atom feeds from catalog.json and membership-history.json."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sys
import uuid
import xml.etree.ElementTree as ET
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import quote


ATOM_NAMESPACE = "http://www.w3.org/2005/Atom"
SITE_URL = "https://nowwcastle-sudo.github.io/github-trending-daily/"
SNAPSHOT_SCHEME = f"{SITE_URL}snapshot"
STATS_DATE_SCHEME = f"{SITE_URL}stats-date"
FEED_TITLE_CURRENT = "GITHUB INSIGHT — Current repositories"
FEED_TITLE_CHANGES = "GITHUB INSIGHT — New and re-entered repositories"
FEED_AUTHOR_NAME = "GITHUB INSIGHT"
HELD_SUMMARY_PREFIX = "[요약 검증 중] "
TAG_RULE_VERSION = 2
FIELD_TAGS = ("ai-ml", "web-app", "dev-tools", "data", "devops", "security", "productivity", "systems", "learning")
FORM_TAGS = ("agent", "mcp", "plugin-skill", "ide", "library", "framework", "cli")
SUMMARY_STATUSES = {"verified", "retained", "held", "degraded"}
MEMBERSHIP_STATUSES = {"baseline_present", "new", "reentered", "stayed"}

REPOSITORY_ROOT = Path(__file__).resolve().parents[1]
DEFAULT_CATALOG = REPOSITORY_ROOT / "data" / "catalog.json"
DEFAULT_MEMBERSHIP = REPOSITORY_ROOT / "data" / "membership-history.json"
DEFAULT_SUMMARIES = REPOSITORY_ROOT / "data" / "summaries" / "en.json"
DEFAULT_FEED = REPOSITORY_ROOT / "feed.xml"
DEFAULT_CHANGES = REPOSITORY_ROOT / "changes.xml"
ET.register_namespace("", ATOM_NAMESPACE)

_SNAPSHOT_RE = re.compile(r"\d{14}-[a-f0-9]{16}")
_SLUG_RE = re.compile(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+")
_UTC_RE = re.compile(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z")
_DATE_RE = re.compile(r"\d{4}-\d{2}-\d{2}")


def _input_error() -> ValueError:
    return ValueError("Atom input is invalid")


def _atom(name: str) -> str:
    return f"{{{ATOM_NAMESPACE}}}{name}"


def _child(parent, name, text=None, **attributes):
    element = ET.SubElement(parent, _atom(name), attributes)
    if text is not None:
        element.text = text
    return element


def _timestamp(value):
    if not isinstance(value, str) or not _UTC_RE.fullmatch(value):
        raise _input_error()
    try:
        parsed = datetime.strptime(value, "%Y-%m-%dT%H:%M:%S.%fZ").replace(tzinfo=timezone.utc)
    except ValueError as error:
        raise _input_error() from error
    if parsed.strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z" != value:
        raise _input_error()
    return parsed


def _date(value):
    if not isinstance(value, str) or not _DATE_RE.fullmatch(value):
        raise _input_error()
    try:
        parsed = datetime.strptime(value, "%Y-%m-%d")
    except ValueError as error:
        raise _input_error() from error
    if parsed.strftime("%Y-%m-%d") != value:
        raise _input_error()
    return value


def _slug(value, *, canonical=False):
    if not isinstance(value, str) or not _SLUG_RE.fullmatch(value):
        raise _input_error()
    if canonical and value != value.lower():
        raise _input_error()
    return value


def _ordered_tags(value, allowed, *, field=False):
    if not isinstance(value, list) or any(not isinstance(item, str) for item in value) or len(value) != len(set(value)):
        raise _input_error()
    if field and value == ["unclassified"]:
        return value
    if field and (not value or "unclassified" in value):
        raise _input_error()
    if any(item not in allowed for item in value) or value != [item for item in allowed if item in value]:
        raise _input_error()
    return value


def _snapshot_id(value, generated_at):
    if not isinstance(value, str) or not _SNAPSHOT_RE.fullmatch(value):
        raise _input_error()
    expected = hashlib.sha256(f"{generated_at}|run-context-v1".encode()).hexdigest()[:16]
    digits = re.sub(r"\D", "", generated_at)[:14]
    if value != f"{digits}-{expected}":
        raise _input_error()
    return value


def _validate_catalog(catalog):
    if not isinstance(catalog, dict) or catalog.get("version") != 1:
        raise _input_error()
    generated_at = catalog.get("generatedAt")
    parsed_time = _timestamp(generated_at)
    snapshot_id = _snapshot_id(catalog.get("snapshotId"), generated_at)
    stats_date = _date(catalog.get("statsDate"))
    kst_date = datetime.fromtimestamp(parsed_time.timestamp() + 9 * 60 * 60, tz=timezone.utc).strftime("%Y-%m-%d")
    if kst_date != stats_date:
        raise _input_error()
    repos = catalog.get("repos")
    if not isinstance(repos, list) or not 1 <= len(repos) <= 75:
        raise _input_error()
    seen = set()
    for repo in repos:
        if not isinstance(repo, dict):
            raise _input_error()
        slug = _slug(repo.get("slug"))
        if slug.lower() in seen:
            raise _input_error()
        seen.add(slug.lower())
        if not isinstance(repo.get("name"), str) or not repo["name"].strip():
            raise _input_error()
        if not isinstance(repo.get("desc"), str) or len(repo["desc"]) > 10_000:
            raise _input_error()
        if repo.get("summary_status") not in SUMMARY_STATUSES:
            raise _input_error()
        if repo.get("tag_rule_version") != TAG_RULE_VERSION or isinstance(repo.get("tag_rule_version"), bool):
            raise _input_error()
        _ordered_tags(repo.get("field_tags"), FIELD_TAGS, field=True)
        _ordered_tags(repo.get("form_tags"), FORM_TAGS)
    return snapshot_id


def _validate_membership(history, catalog):
    if not isinstance(history, dict) or history.get("version") != 1:
        raise _input_error()
    snapshots = history.get("snapshots")
    if not isinstance(snapshots, list) or not snapshots:
        raise _input_error()
    latest_snap = snapshots[-1]
    if (
        not isinstance(latest_snap, dict)
        or latest_snap.get("snapshotId") != catalog["snapshotId"]
        or latest_snap.get("generatedAt") != catalog["generatedAt"]
        or latest_snap.get("statsDate") != catalog["statsDate"]
        or latest_snap.get("slugs") != [repo["slug"] for repo in catalog["repos"]]
    ):
        raise _input_error()
    events = history.get("events", [])
    if not isinstance(events, list):
        raise _input_error()
    seen_events = set()
    target_time = _timestamp(catalog["generatedAt"])
    for event in events:
        if not isinstance(event, dict):
            raise _input_error()
        if event.get("status") not in {"new", "reentered"}:
            raise _input_error()
        if isinstance(event.get("ordinal"), bool) or not isinstance(event.get("ordinal"), int) or event["ordinal"] < 0:
            raise _input_error()
        slug = _slug(event.get("slug"), canonical=True)
        display_slug = _slug(event.get("displaySlug"))
        if display_slug.lower() != slug:
            raise _input_error()
        event_time = _timestamp(event.get("generatedAt"))
        if event_time > target_time:
            raise _input_error()
        _date(event.get("statsDate"))
        _snapshot_id(event.get("snapshotId"), event["generatedAt"])
        identity = (str(event["snapshotId"]), slug, event["status"])
        if identity in seen_events:
            raise _input_error()
        seen_events.add(identity)
    return history


def select_change_events(history):
    events = list(history.get("events", []))
    events.sort(key=lambda row: (-int(_timestamp(row["generatedAt"]).timestamp() * 1000), row["ordinal"]))
    return events[:100]


def _feed(feed_id, title, updated, snapshot_id, stats_date):
    root = ET.Element(_atom("feed"))
    _child(root, "id", feed_id)
    _child(root, "title", title)
    _child(root, "updated", updated)
    author = _child(root, "author")
    _child(author, "name", FEED_AUTHOR_NAME)
    _child(root, "category", scheme=SNAPSHOT_SCHEME, term=snapshot_id)
    _child(root, "category", scheme=STATS_DATE_SCHEME, term=stats_date)
    _child(root, "link", rel="self", type="application/atom+xml", href=feed_id)
    _child(root, "link", rel="alternate", type="text/html", href=SITE_URL)
    return root


def _current_summary(repo, summaries_map=None):
    prefix = HELD_SUMMARY_PREFIX if repo["summary_status"] == "held" else ""
    description = repo.get("desc", "").strip()
    if description:
        return f"{prefix}{description}"
    if repo["summary_status"] != "held" and summaries_map and repo["slug"] in summaries_map:
        goal = (summaries_map[repo["slug"]] or {}).get("goal", "").strip()
        if goal:
            return f"{prefix}{goal}"
    return f"{prefix}{repo['name']}"


def _current_document(catalog, summaries_map=None):
    root = _feed(
        f"{SITE_URL}feed.xml",
        FEED_TITLE_CURRENT,
        catalog["generatedAt"],
        catalog["snapshotId"],
        catalog["statsDate"],
    )
    for repo in catalog["repos"]:
        entry = _child(root, "entry")
        display_slug = repo["slug"]
        repository_url = f"https://github.com/{display_slug}"
        _child(entry, "id", f"https://github.com/{display_slug.lower()}")
        _child(entry, "title", display_slug)
        _child(entry, "updated", catalog["generatedAt"])
        _child(entry, "link", rel="alternate", type="text/html", href=repository_url)
        _child(entry, "summary", _current_summary(repo, summaries_map), type="text")
    return root


def _change_id(event):
    identity = f"{event['generatedAt']}|{event['status']}|{event['slug']}"
    return f"{SITE_URL}changes.xml#{quote(identity, safe='')}"


def _changes_document(catalog, events):
    root = _feed(
        f"{SITE_URL}changes.xml",
        FEED_TITLE_CHANGES,
        catalog["generatedAt"],
        catalog["snapshotId"],
        catalog["statsDate"],
    )
    labels = {"new": "신규", "reentered": "재진입"}
    summaries = {
        "new": "baseline 이후 처음 관측된 저장소입니다.",
        "reentered": "직전 목록에서 빠졌다가 다시 등장한 저장소입니다.",
    }
    for event in events:
        entry = _child(root, "entry")
        repository_url = f"https://github.com/{event['displaySlug']}"
        _child(entry, "id", _change_id(event))
        _child(entry, "title", f"{event['displaySlug']} {labels[event['status']]}")
        _child(entry, "updated", event["generatedAt"])
        _child(entry, "link", rel="alternate", type="text/html", href=repository_url)
        _child(entry, "category", term=event["status"])
        _child(entry, "summary", summaries[event["status"]], type="text")
    return root


def _document_bytes(root):
    ET.indent(root, space="  ")
    return ET.tostring(root, encoding="utf-8", xml_declaration=True, short_empty_elements=True) + b"\n"


def _one_text(root, name):
    values = root.findall(_atom(name))
    if len(values) != 1 or not isinstance(values[0].text, str) or not values[0].text:
        raise _input_error()
    return values[0].text


def _one_link(parent):
    links = parent.findall(_atom("link"))
    if len(links) != 1 or links[0].get("rel") != "alternate" or links[0].get("type") != "text/html":
        raise _input_error()
    return links[0].get("href")


def _parse_document(path):
    try:
        payload = Path(path).read_bytes()
    except OSError as error:
        raise _input_error() from error
    if b"<!DOCTYPE" in payload.upper() or b"<!ENTITY" in payload.upper():
        raise _input_error()
    try:
        root = ET.fromstring(payload)
    except ET.ParseError as error:
        raise _input_error() from error
    if root.tag != _atom("feed"):
        raise _input_error()
    return root


def _validate_header(root, feed_id, title, catalog):
    if _one_text(root, "id") != feed_id or _one_text(root, "title") != title or _one_text(root, "updated") != catalog["generatedAt"]:
        raise _input_error()
    categories = root.findall(_atom("category"))
    expected = {(SNAPSHOT_SCHEME, catalog["snapshotId"]), (STATS_DATE_SCHEME, catalog["statsDate"])}
    if len(categories) != 2 or {(item.get("scheme"), item.get("term")) for item in categories} != expected:
        raise _input_error()
    names = root.findall(f"{_atom('author')}/{_atom('name')}")
    if len(names) != 1 or names[0].text != FEED_AUTHOR_NAME:
        raise _input_error()
    links = {(link.get("rel"), link.get("type"), link.get("href")) for link in root.findall(_atom("link"))}
    if links != {("self", "application/atom+xml", feed_id), ("alternate", "text/html", SITE_URL)}:
        raise _input_error()


def _validate_documents(catalog, events, feed_root, changes_root, summaries_map=None):
    _validate_header(feed_root, f"{SITE_URL}feed.xml", FEED_TITLE_CURRENT, catalog)
    _validate_header(changes_root, f"{SITE_URL}changes.xml", FEED_TITLE_CHANGES, catalog)
    current_entries = feed_root.findall(_atom("entry"))
    if len(current_entries) != len(catalog["repos"]):
        raise _input_error()
    current_ids = []
    for entry, repo in zip(current_entries, catalog["repos"]):
        current_ids.append(_one_text(entry, "id"))
        if (
            current_ids[-1] != f"https://github.com/{repo['slug'].lower()}"
            or _one_text(entry, "title") != repo["slug"]
            or _one_text(entry, "updated") != catalog["generatedAt"]
            or _one_link(entry) != f"https://github.com/{repo['slug']}"
        ):
            raise _input_error()
        summaries = entry.findall(_atom("summary"))
        if len(summaries) != 1 or summaries[0].get("type") != "text" or (summaries[0].text or "") != _current_summary(repo, summaries_map):
            raise _input_error()
    if len(current_ids) != len(set(current_ids)):
        raise _input_error()

    change_entries = changes_root.findall(_atom("entry"))
    if len(change_entries) != len(events) or len(change_entries) > 100:
        raise _input_error()
    labels = {"new": "신규", "reentered": "재진입"}
    change_ids = []
    for entry, event in zip(change_entries, events):
        entry_id = _one_text(entry, "id")
        change_ids.append(entry_id)
        if (
            entry_id != _change_id(event)
            or _one_text(entry, "title") != f"{event['displaySlug']} {labels[event['status']]}"
            or _one_text(entry, "updated") != event["generatedAt"]
            or _one_link(entry) != f"https://github.com/{event['displaySlug']}"
        ):
            raise _input_error()
        categories = entry.findall(_atom("category"))
        if len(categories) != 1 or categories[0].get("term") != event["status"]:
            raise _input_error()
    if len(change_ids) != len(set(change_ids)):
        raise _input_error()
    return {"current": len(current_entries), "changes": len(change_entries)}


def _write_pending(path, payload):
    with Path(path).open("xb") as handle:
        handle.write(payload)
        handle.flush()
        os.fsync(handle.fileno())


def _install_pair(feed_path, changes_path, pending_feed, pending_changes):
    suffix = uuid.uuid4().hex
    backups = {
        feed_path: feed_path.with_name(f"{feed_path.name}.backup-{suffix}"),
        changes_path: changes_path.with_name(f"{changes_path.name}.backup-{suffix}"),
    }
    installed = []
    backed_up = []
    try:
        for target in (feed_path, changes_path):
            if target.exists():
                os.replace(target, backups[target])
                backed_up.append(target)
        os.replace(pending_feed, feed_path)
        installed.append(feed_path)
        os.replace(pending_changes, changes_path)
        installed.append(changes_path)
    except Exception:
        for target in reversed(installed):
            target.unlink(missing_ok=True)
        for target in reversed(backed_up):
            if backups[target].exists():
                os.replace(backups[target], target)
        raise
    finally:
        pending_feed.unlink(missing_ok=True)
        pending_changes.unlink(missing_ok=True)
        for backup in backups.values():
            backup.unlink(missing_ok=True)


def generate_atom_feeds(catalog, membership_history, feed_path, changes_path, summaries_map=None):
    _validate_catalog(catalog)
    _validate_membership(membership_history, catalog)
    events = select_change_events(membership_history)
    feed_root = _current_document(catalog, summaries_map)
    changes_root = _changes_document(catalog, events)
    _validate_documents(catalog, events, feed_root, changes_root, summaries_map)
    feed_bytes = _document_bytes(feed_root)
    changes_bytes = _document_bytes(changes_root)
    feed_path = Path(feed_path)
    changes_path = Path(changes_path)
    if feed_path.is_file() and changes_path.is_file() and feed_path.read_bytes() == feed_bytes and changes_path.read_bytes() == changes_bytes:
        return False
    feed_path.parent.mkdir(parents=True, exist_ok=True)
    changes_path.parent.mkdir(parents=True, exist_ok=True)
    suffix = uuid.uuid4().hex
    pending_feed = feed_path.with_name(f"{feed_path.name}.pending-{suffix}")
    pending_changes = changes_path.with_name(f"{changes_path.name}.pending-{suffix}")
    try:
        _write_pending(pending_feed, feed_bytes)
        _write_pending(pending_changes, changes_bytes)
        _install_pair(feed_path, changes_path, pending_feed, pending_changes)
    finally:
        pending_feed.unlink(missing_ok=True)
        pending_changes.unlink(missing_ok=True)
    return True


def validate_atom_publication(catalog, membership_history, feed_path, changes_path, summaries_map=None):
    _validate_catalog(catalog)
    _validate_membership(membership_history, catalog)
    events = select_change_events(membership_history)
    return _validate_documents(catalog, events, _parse_document(feed_path), _parse_document(changes_path), summaries_map)


def _unique_json_object(pairs):
    value = {}
    for key, item in pairs:
        if key in value:
            raise ValueError("duplicate JSON key")
        value[key] = item
    return value


def _load_json(path):
    try:
        payload = Path(path).read_text(encoding="utf-8")
        return json.loads(payload, object_pairs_hook=_unique_json_object)
    except (OSError, UnicodeError, ValueError):
        raise _input_error() from None


def main(argv=None):
    parser = argparse.ArgumentParser(description="Generate static Atom feeds")
    parser.add_argument("--catalog", type=Path, default=DEFAULT_CATALOG)
    parser.add_argument("--membership", type=Path, default=DEFAULT_MEMBERSHIP)
    parser.add_argument("--summaries", type=Path, default=DEFAULT_SUMMARIES)
    parser.add_argument("--feed", type=Path, default=DEFAULT_FEED)
    parser.add_argument("--changes", type=Path, default=DEFAULT_CHANGES)
    parser.add_argument("--validate-only", action="store_true")
    args = parser.parse_args(argv)
    try:
        catalog = _load_json(args.catalog)
        membership = _load_json(args.membership)
        summaries_map = _load_json(args.summaries).get("summaries", {}) if args.summaries.is_file() else {}
        if args.validate_only:
            counts = validate_atom_publication(catalog, membership, args.feed, args.changes, summaries_map)
            print(f"atom_validated=current:{counts['current']} changes:{counts['changes']}")
        else:
            changed = generate_atom_feeds(catalog, membership, args.feed, args.changes, summaries_map)
            print(f"atom_changed={str(changed).lower()}")
    except (OSError, UnicodeError, ValueError, ET.ParseError):
        print("error: Atom generation failed", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
