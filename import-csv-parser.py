#!/usr/bin/env python3
"""Convert worklog exports to the downloaded-file.csv layout.

The script reads one .xlsx file or a directory of .xlsx files, combines
multiple logs for the same work item on the same day, and writes a CSV with
the target column order.

Assumptions used for the mapping:
- "Issue Key" identifies the work item.
- "Start Date" is the work day.
- "Time Spent (seconds)" is the duration source.
- "Issue Summary", "Author", "Author's Account Id", "Project Name", and
  "Parent Summary" populate the target columns.

The exported CSV "Type" column is driven first by per-issue activity overrides
and then by configurable label matches. The comment prefix uses the source
"Issue Type" and treats "Sub-task" as "Task". If neither an override nor a
label match is found, the exported type is left blank.
"""

from __future__ import annotations

import argparse
import csv
import posixpath
import sys
import zipfile
from collections import OrderedDict
from datetime import date, datetime
from pathlib import Path
from typing import Iterable
from xml.etree import ElementTree as ET

OUTPUT_HEADER = [
    "Minutes",
    "User",
    "User Id",
    "Work Item Id",
    "Work Item Title",
    "Date",
    "Week",
    "Type",
    "Comment",
    "Project",
    "Parent Id",
    "Parent Title",
]

CONFIG = {
    # Edit these two paths when you want to point the script at a different file
    # or write a different output CSV.
    "input_path": Path("tims.xlsx"),
    "output_path": Path("tims-import.csv"),
    "project_name_overrides": {
        "FizioTracker": "FizioTrackr",
    },
    "excluded_issue_ids": {"FIZ-275","FIZ-267"},
    "comment_work_type_map": {
        "task": "Task",
        "subtask": "Task",
        "bug": "Bug",
    },
    # Force a specific exported CSV "Type" for named issue keys.
    "activity_overrides": {
        "FIZ-258": "Meetings",
        "FIZ-546":"Documentation",
        "FIZ-547":"Coding",
        "FIZ-549":"Documentation",
        "FIZ-559": "Documentation",
        "FIZ-561": "Design",
        "FIZ-563": "Design",
        "FIZ-564": "Documentation",
        "FIZ-565": "Documentation",
        "FIZ-566": "Documentation",
        "FIZ-567": "Documentation",
        "FIZ-582": "Meetings",
        "FIZ-558": "Documentation",
        "FIZ-570": "Documentation",
        "FIZ-557": "Documentation",
        # "FIZ-574": "Documentation",
        "FIZ-575": "Documentation",
        "FIZ-576": "Design",
        "FIZ-577": "Coding",
        "FIZ-560": "Documentation",
        "FIZ-569": "Documentation",
        "FIZ-562": "Design",
        "FIZ-580": "Coding",
        "FIZ-584": "Coding",
        "FIZ-589": "Documentation",
        "FIZ-586": "Documentation",
        "FIZ-590": "Coding",
        "FIZ-591": "Analysis",
    },
    # If a label contains one of these values, use it as the exported type.
    "type_labels": [
        "Coding",
        "Meeting",
        "Documentation",
        "Analysis",
        "Design",
    ],
}

SOURCE_COLUMNS = {
    "issue_key": ("Issue Key",),
    "issue_summary": ("Issue Summary",),
    "issue_type": ("Issue Type",),
    "start_date": ("Start Date",),
    "time_spent_seconds": ("Time Spent (seconds)",),
    "time_spent_minutes": ("Minutes",),
    "comment": ("Comment",),
    "author": ("Author",),
    "author_id": ("Author's Account Id",),
    "project_key": ("Project Key",),
    "project_name": ("Project Name",),
    "labels": ("Labels",),
    "parent_key": ("Parent Key",),
    "parent_summary": ("Parent Summary",),
}

XLSX_NS = {"main": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}
REL_NS = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id"


def normalize_text(value: object) -> str:
    if value is None:
        return ""
    return str(value).strip()


def first_non_empty(row: dict[str, str], aliases: tuple[str, ...]) -> str:
    for name in aliases:
        value = normalize_text(row.get(name, ""))
        if value:
            return value
    return ""


def compact_text(value: object) -> str:
    return "".join(ch.lower() for ch in normalize_text(value) if ch.isalnum())


def parse_date(value: object) -> date | None:
    text = normalize_text(value)
    if not text:
        return None

    for parser in (
        lambda s: datetime.fromisoformat(s),
        lambda s: datetime.strptime(s, "%Y-%m-%d"),
        lambda s: datetime.strptime(s, "%d/%m/%Y"),
        lambda s: datetime.strptime(s, "%m/%d/%Y"),
    ):
        try:
            parsed = parser(text)
        except ValueError:
            continue
        return parsed.date()

    return None


def parse_int(value: object) -> int:
    text = normalize_text(value)
    if not text:
        return 0
    try:
        return int(float(text))
    except ValueError:
        return 0


def duration_seconds(row: dict[str, str]) -> int:
    raw_seconds = first_non_empty(row, SOURCE_COLUMNS["time_spent_seconds"])
    if raw_seconds:
        return parse_int(raw_seconds)

    raw_minutes = first_non_empty(row, SOURCE_COLUMNS["time_spent_minutes"])
    if raw_minutes:
        return int(round(float(raw_minutes) * 60))

    return 0


def week_label(day: date) -> str:
    iso_year, iso_week, _ = day.isocalendar()
    return f"{iso_year}-W{iso_week:02d}"


def date_at_midnight(day: date) -> str:
    return f"{day.isoformat()}T00:00:00"


def resolve_project_name(row: dict[str, str]) -> str:
    raw_project = first_non_empty(row, SOURCE_COLUMNS["project_name"])
    if not raw_project:
        raw_project = first_non_empty(row, SOURCE_COLUMNS["project_key"])

    mapped = CONFIG["project_name_overrides"].get(raw_project)
    return mapped or raw_project


def resolve_comment_work_type(row: dict[str, str]) -> str:
    source_type = compact_text(first_non_empty(row, SOURCE_COLUMNS["issue_type"]))
    return CONFIG["comment_work_type_map"].get(source_type, "")


def resolve_export_type(row: dict[str, str]) -> str:
    issue_key = first_non_empty(row, SOURCE_COLUMNS["issue_key"])
    if issue_key:
        override = CONFIG["activity_overrides"].get(issue_key)
        if override:
            return normalize_text(override)

    label_text = compact_text(first_non_empty(row, SOURCE_COLUMNS["labels"]))
    if not label_text:
        return ""

    for type_label in CONFIG["type_labels"]:
        if compact_text(type_label) in label_text:
            return type_label

    return ""


def cell_reference_to_index(reference: str) -> int:
    letters = "".join(ch for ch in reference if ch.isalpha())
    index = 0
    for ch in letters:
        index = index * 26 + (ord(ch.upper()) - 64)
    return index - 1


def cell_value(cell: ET.Element, shared_strings: list[str]) -> str:
    cell_type = cell.attrib.get("t", "")
    value = cell.find("main:v", XLSX_NS)

    if cell_type == "s" and value is not None and value.text is not None:
        idx = int(value.text)
        return shared_strings[idx] if 0 <= idx < len(shared_strings) else ""

    if cell_type == "inlineStr":
        return "".join(node.text or "" for node in cell.iterfind(".//main:t", XLSX_NS))

    if value is None or value.text is None:
        return ""

    return value.text


def read_shared_strings(archive: zipfile.ZipFile) -> list[str]:
    if "xl/sharedStrings.xml" not in archive.namelist():
        return []

    root = ET.fromstring(archive.read("xl/sharedStrings.xml"))
    strings: list[str] = []
    for item in root.findall("main:si", XLSX_NS):
        text = "".join(node.text or "" for node in item.iterfind(".//main:t", XLSX_NS))
        strings.append(text)
    return strings


def read_xlsx_rows(path: Path) -> Iterable[dict[str, str]]:
    with zipfile.ZipFile(path) as archive:
        shared_strings = read_shared_strings(archive)
        workbook = ET.fromstring(archive.read("xl/workbook.xml"))
        rels = ET.fromstring(archive.read("xl/_rels/workbook.xml.rels"))
        rel_map = {rel.attrib["Id"]: rel.attrib["Target"] for rel in rels}

        sheets = workbook.find("main:sheets", XLSX_NS)
        if sheets is None:
            return

        for sheet in sheets.findall("main:sheet", XLSX_NS):
            rel_id = sheet.attrib.get(REL_NS, "")
            target = rel_map.get(rel_id, "").replace("\\", "/").lstrip("/")
            if not target:
                continue
            if not target.startswith("xl/"):
                target = posixpath.normpath(posixpath.join("xl", target))

            sheet_xml = ET.fromstring(archive.read(target))
            sheet_data = sheet_xml.find("main:sheetData", XLSX_NS)
            if sheet_data is None:
                continue

            header: list[str] = []
            for row_index, row in enumerate(sheet_data.findall("main:row", XLSX_NS)):
                values: dict[int, str] = {}
                for cell in row.findall("main:c", XLSX_NS):
                    reference = cell.attrib.get("r", "")
                    if not reference:
                        continue
                    values[cell_reference_to_index(reference)] = cell_value(cell, shared_strings)

                if row_index == 0:
                    max_index = max(values.keys(), default=-1)
                    header = [normalize_text(values.get(i, "")) for i in range(max_index + 1)]
                    continue

                if not header:
                    continue

                row_dict = {
                    header[i]: normalize_text(values.get(i, ""))
                    for i in range(len(header))
                    if header[i]
                }

                if any(row_dict.values()):
                    yield row_dict


def read_source_rows(path: Path) -> Iterable[dict[str, str]]:
    yield from read_xlsx_rows(path)


def collect_input_files(source: Path, output: Path) -> list[Path]:
    if source.is_file():
        if source.suffix.lower() != ".xlsx":
            raise ValueError(f"Unsupported input file: {source}")
        return [source]

    files = []
    for candidate in sorted(source.rglob("*.xlsx")):
        if candidate.name.startswith("~$"):
            continue
        try:
            if candidate.resolve() == output.resolve():
                continue
        except FileNotFoundError:
            pass
        files.append(candidate)
    return files


def aggregate_worklogs(rows: Iterable[dict[str, str]]) -> list[dict[str, str]]:
    aggregates: OrderedDict[tuple[str, ...], dict[str, object]] = OrderedDict()

    for row in rows:
        issue_key = first_non_empty(row, SOURCE_COLUMNS["issue_key"])
        start_date = parse_date(first_non_empty(row, SOURCE_COLUMNS["start_date"]))
        if not issue_key or start_date is None:
            continue

        if issue_key in CONFIG["excluded_issue_ids"]:
            continue

        author = first_non_empty(row, SOURCE_COLUMNS["author"])
        author_id = first_non_empty(row, SOURCE_COLUMNS["author_id"])
        project_key = first_non_empty(row, SOURCE_COLUMNS["project_key"])
        project_name = resolve_project_name(row)
        parent_key = first_non_empty(row, SOURCE_COLUMNS["parent_key"])
        work_type = resolve_comment_work_type(row)
        export_type = resolve_export_type(row)

        key = (
            author,
            author_id,
            issue_key,
            start_date.isoformat(),
            work_type,
            export_type,
            project_key,
            parent_key,
        )

        aggregate = aggregates.get(key)
        if aggregate is None:
            aggregate = {
                "seconds": 0,
                "user": author,
                "user_id": author_id,
                "work_item_id": normalize_text(issue_key),
                "work_item_title": first_non_empty(row, SOURCE_COLUMNS["issue_summary"]),
                "date": date_at_midnight(start_date),
                "week": week_label(start_date),
                "work_type": work_type,
                "export_type": export_type,
                "comments": [],
                "comment_seen": set(),
                "project": project_name or project_key,
                "parent_id": normalize_text(parent_key),
                "parent_title": first_non_empty(row, SOURCE_COLUMNS["parent_summary"]),
            }
            aggregates[key] = aggregate

        aggregate["seconds"] = int(aggregate["seconds"]) + duration_seconds(row)

        if not aggregate["user"]:
            aggregate["user"] = author
        if not aggregate["user_id"]:
            aggregate["user_id"] = author_id
        if not aggregate["work_item_title"]:
            aggregate["work_item_title"] = first_non_empty(row, SOURCE_COLUMNS["issue_summary"])
        if not aggregate["work_item_id"]:
            aggregate["work_item_id"] = normalize_text(issue_key)
        if not aggregate["project"]:
            aggregate["project"] = project_name or project_key
        if not aggregate["parent_id"] and parent_key:
            aggregate["parent_id"] = normalize_text(parent_key)
        if not aggregate["parent_title"]:
            aggregate["parent_title"] = first_non_empty(row, SOURCE_COLUMNS["parent_summary"])
        if not aggregate["work_type"]:
            aggregate["work_type"] = work_type
        if not aggregate["export_type"]:
            aggregate["export_type"] = export_type

        comment = first_non_empty(row, SOURCE_COLUMNS["comment"])
        if comment and comment not in aggregate["comment_seen"]:
            aggregate["comment_seen"].add(comment)
            aggregate["comments"].append(comment)

    output_rows: list[dict[str, str]] = []
    for aggregate in aggregates.values():
        comments = " | ".join(aggregate["comments"])
        seconds = int(aggregate["seconds"])
        minutes = str(int(round(seconds / 60))) if seconds else "0"
        work_item_title = normalize_text(aggregate["work_item_title"])
        work_type = normalize_text(aggregate["work_type"]).upper()
        comment_text = f"{work_type}: {comments}" if work_type and comments else (work_type or comments)

        output_rows.append(
            {
                "Minutes": minutes,
                "User": normalize_text(aggregate["user"]),
                "User Id": normalize_text(aggregate["user_id"]),
                "Work Item Id": normalize_text(aggregate["work_item_id"]),
                "Work Item Title": work_item_title,
                "Date": normalize_text(aggregate["date"]),
                "Week": normalize_text(aggregate["week"]),
                "Type": normalize_text(aggregate["export_type"]),
                "Comment": comment_text,
                "Project": normalize_text(aggregate["project"]),
                "Parent Id": normalize_text(aggregate["parent_id"]),
                "Parent Title": normalize_text(aggregate["parent_title"]),
            }
        )

    return output_rows


def write_csv(rows: list[dict[str, str]], path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", newline="", encoding="utf-8") as handle:
        writer = csv.DictWriter(handle, fieldnames=OUTPUT_HEADER, extrasaction="ignore")
        writer.writeheader()
        writer.writerows(rows)


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Convert worklog XLSX exports into the downloaded-file.csv format."
    )
    parser.add_argument(
        "source",
        nargs="?",
        default=str(CONFIG["input_path"]),
        help="Source .xlsx file or a directory containing .xlsx files.",
    )
    parser.add_argument(
        "-o",
        "--output",
        default=str(CONFIG["output_path"]),
        help="Output CSV file path.",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    source = Path(args.source)
    output = Path(args.output)

    try:
        input_files = collect_input_files(source, output)
    except ValueError as exc:
        print(str(exc), file=sys.stderr)
        return 2

    if not input_files:
        print("No .xlsx files found to convert.", file=sys.stderr)
        return 1

    source_rows = []
    for file_path in input_files:
        source_rows.extend(read_source_rows(file_path))

    output_rows = aggregate_worklogs(source_rows)
    if not output_rows:
        print("No matching worklog rows were found in the input files.", file=sys.stderr)
        return 1

    write_csv(output_rows, output)
    print(f"Wrote {len(output_rows)} rows to {output}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
