#!/usr/bin/env python3
"""Import the mappable parts of a Notion Reading List export into the local Archive API."""

import argparse
import csv
import io
import json
import posixpath
import re
import sys
import urllib.parse
import urllib.request
import uuid
import zipfile
from concurrent.futures import ThreadPoolExecutor, as_completed


CHILD_LINK_RE = re.compile(r"\[[^\]]+\]\(([^)]+\.md)\)")
METADATA_RE = re.compile(r"^(CP|Author|완|그룹):")
PLACEHOLDER_GROUP = "미지정"
PLACEHOLDER_PAIRING = "미지정"


def request_json(url, method="GET", payload=None, headers=None):
    body = None
    request_headers = {"User-Agent": "TagSpark-Archive-Importer/1.0", **(headers or {})}
    if payload is not None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        request_headers["Content-Type"] = "application/json"
    request = urllib.request.Request(url, data=body, headers=request_headers, method=method)
    try:
        with urllib.request.urlopen(request, timeout=120) as response:
            return json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as error:
        message = error.read().decode("utf-8", "replace")
        raise RuntimeError(f"{method} {url} -> {error.code}: {message}") from error


def multipart(fields, filename, content):
    boundary = f"----TagSparkImport{uuid.uuid4().hex}"
    chunks = []
    for name, value in fields.items():
        chunks.extend([
            f"--{boundary}\r\n".encode(),
            f'Content-Disposition: form-data; name="{name}"\r\n\r\n'.encode(),
            str(value).encode("utf-8"),
            b"\r\n",
        ])
    chunks.extend([
        f"--{boundary}\r\n".encode(),
        f'Content-Disposition: form-data; name="file"; filename="{filename}"\r\n'.encode(),
        b"Content-Type: text/plain\r\n\r\n",
        content,
        b"\r\n",
        f"--{boundary}--\r\n".encode(),
    ])
    return b"".join(chunks), f"multipart/form-data; boundary={boundary}"


def create_work(api, work, created_by, dry_run=False):
    content = work["content"].encode("utf-8")
    fields = {
        "title": work["title"],
        "author": work["author"] or "익명",
        "groupName": work["group"],
        "pairing": work["pairing"],
        "createdBy": created_by,
        "collection": "archive",
    }
    if work.get("series_id"):
        fields["seriesId"] = work["series_id"]
        fields["seriesOrder"] = work["series_order"]
    if dry_run:
        return {"dry_run": True}
    body, content_type = multipart(fields, f'{work["title"]}.txt', content)
    request = urllib.request.Request(
        f"{api}/api/works",
        data=body,
        headers={"Content-Type": content_type, "User-Agent": "TagSpark-Archive-Importer/1.0"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=180) as response:
            return json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as error:
        message = error.read().decode("utf-8", "replace")
        raise RuntimeError(f'{work["title"]} -> {error.code}: {message}') from error


def assign_work_to_series(api, work_id, series_id, series_order, created_by):
    return request_json(
        f"{api}/api/works/{work_id}/series/{series_id}",
        "POST",
        {"seriesOrder": series_order, "createdBy": created_by},
    )


def markdown_body(text):
    lines = text.replace("\r\n", "\n").split("\n")
    if lines and lines[0].startswith("# "):
        lines = lines[1:]
    while lines:
        line = lines[0].strip()
        if not line or METADATA_RE.match(line) or line.startswith("http://") or line.startswith("https://") or re.match(r"^\[[^\]]+\]\([^)]*\)$", line):
            lines.pop(0)
            continue
        break
    return "\n".join(lines).strip()


def markdown_title(text):
    return next((line[2:].strip() for line in text.splitlines() if line.startswith("# ")), "").strip()


def resolve_zip_path(parent_path, link):
    link_path = urllib.parse.unquote(link.split("#", 1)[0])
    return posixpath.normpath(posixpath.join(posixpath.dirname(parent_path), link_path))


def load_export(zip_path):
    archive = zipfile.ZipFile(zip_path)
    csv_name = next(name for name in archive.namelist() if name.endswith("Media 4a61dd044d5f83cfa15e812280357183.csv"))
    rows = list(csv.DictReader(io.TextIOWrapper(archive.open(csv_name), encoding="utf-8-sig")))
    rows_by_name = {row.get("Name", "").strip(): row for row in rows if row.get("Name", "").strip()}
    names = set(archive.namelist())
    roots = [name for name in names if name.startswith("Reading List/Media/") and name.endswith(".md") and name.count("/") == 2]
    works = []
    skipped = []
    placeholder_count = 0
    for root in sorted(roots):
        root_text = archive.read(root).decode("utf-8", "replace")
        title = markdown_title(root_text)
        title = title or "제목 없음"
        row = rows_by_name.get(title) or {}
        group = row.get("그룹", "").strip() or PLACEHOLDER_GROUP
        pairing = row.get("CP", "").strip() or PLACEHOLDER_PAIRING
        if not rows_by_name.get(title) or not row.get("그룹", "").strip() or not row.get("CP", "").strip():
            placeholder_count += 1
        links = CHILD_LINK_RE.findall(root_text)
        children = []
        for link in links:
            child_path = resolve_zip_path(root, link)
            if child_path not in names:
                skipped.append((title, f"missing child: {child_path}"))
                continue
            child_text = archive.read(child_path).decode("utf-8", "replace")
            body = markdown_body(child_text)
            if body:
                children.append((markdown_title(child_text) or title, body))
        author = row.get("Author", "").strip() or "익명"
        if children:
            series = {
                "title": title,
                "group": group,
                "pairing": pairing,
                "author": author,
                "children": children,
            }
            works.append(series)
        else:
            body = markdown_body(root_text)
            if body:
                works.append({
                    "title": title,
                    "group": group,
                    "pairing": pairing,
                    "author": author,
                    "body": body,
                })
            else:
                works.append({
                    "title": title,
                    "group": group,
                    "pairing": pairing,
                    "author": author,
                    "body": "본문 없음",
                })
                placeholder_count += 1
    return works, skipped, placeholder_count


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("zip_path")
    parser.add_argument("--api", default="http://localhost:8787")
    parser.add_argument("--created-by", default="notion-import")
    parser.add_argument("--workers", type=int, default=4)
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()

    grouped, skipped, placeholder_count = load_export(args.zip_path)
    total = sum(len(item.get("children", [])) if "children" in item else 1 for item in grouped)
    print(f"prepared {len(grouped)} source entries -> {total} Archive works")
    print(f"skipped {len(skipped)} entries")
    print(f"using placeholders for {placeholder_count} entries")
    if skipped:
        for title, reason in skipped[:20]:
            print(f"  skip: {title} ({reason})")
        if len(skipped) > 20:
            print(f"  ... and {len(skipped) - 20} more")
    if args.dry_run:
        return

    existing_series = {item["title"]: item["id"] for item in request_json(f"{args.api}/api/series?limit=1000")}
    existing_works = request_json(f"{args.api}/api/works?collection=archive&sort=new")
    existing_keys = {(item.get("title"), item.get("author"), item.get("group_name"), item.get("series_title")) for item in existing_works}
    pending = []
    imported_series = 0
    for item in grouped:
        series_id = None
        if item.get("children"):
            series_id = existing_series.get(item["title"])
            if not series_id:
                result = request_json(f"{args.api}/api/series", "POST", {"title": item["title"], "createdBy": args.created_by})
                series_id = result["id"]
                existing_series[item["title"]] = series_id
                imported_series += 1
            for index, (title, body) in enumerate(item["children"], 1):
                key = (title, item["author"], item["group"], item["title"])
                if key not in existing_keys:
                    pending.append({**item, "title": title, "content": body, "series_id": series_id, "series_order": index})
        else:
            key = (item["title"], item["author"], item["group"], None)
            if key not in existing_keys:
                pending.append({**item, "content": item["body"]})
    print(f"creating {len(pending)} works and {imported_series} series")
    failures = []
    with ThreadPoolExecutor(max_workers=max(1, args.workers)) as executor:
        futures = [executor.submit(create_work, args.api, work, args.created_by) for work in pending]
        for index, future in enumerate(as_completed(futures), 1):
            try:
                future.result()
            except Exception as error:
                failures.append(str(error))
            if index % 25 == 0 or index == len(futures):
                print(f"progress {index}/{len(futures)}")
    if failures:
        print(f"failures {len(failures)}", file=sys.stderr)
        for failure in failures[:20]:
            print(f"  {failure}", file=sys.stderr)
        raise SystemExit(1)

    # Duplicate titles are chapters/parts of one Archive series. Reconcile these
    # after creation so rerunning the importer also repairs existing imports.
    refreshed_works = request_json(f"{args.api}/api/works?collection=archive&sort=new")
    title_groups = {}
    for item in refreshed_works:
        title_groups.setdefault(item.get("title", "").strip(), []).append(item)
    grouped_count = 0
    for title, items in title_groups.items():
        if not title or len(items) < 2:
            continue
        series_id = existing_series.get(title)
        if not series_id:
            result = request_json(
                f"{args.api}/api/series",
                "POST",
                {"title": title, "createdBy": args.created_by},
            )
            series_id = result["id"]
            existing_series[title] = series_id
        ordered = sorted(items, key=lambda item: (item.get("created_at", ""), item.get("id", 0)))
        for order, item in enumerate(ordered, 1):
            if item.get("series_id") == series_id and item.get("series_order") == order:
                continue
            assign_work_to_series(args.api, item["id"], series_id, order, args.created_by)
        grouped_count += len(ordered)
    if grouped_count:
        print(f"grouped {grouped_count} duplicate-title works into series")
    print("import complete")


if __name__ == "__main__":
    main()
